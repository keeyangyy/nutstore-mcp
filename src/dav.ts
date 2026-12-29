import { XMLParser } from 'fast-xml-parser'

const DAV_BASE = 'https://dav.jianguoyun.com/dav'
const limit = 1024 * 1024
export class FileError extends Error {}

function segment(name: string) {
  const normalized = name.normalize('NFKC')
  if (!normalized || /[\\/%:?#;\x00-\x1f\x7f]/u.test(normalized) ||
      normalized.trim() !== normalized || normalized.endsWith('.') ||
      /^(?:\.env(?:\.|$)|\.dev\.vars|\.ssh$|\.gnupg$|\.git$|id_rsa$|id_ed25519$)|\.(pem|key|pfx|p12)$/i.test(normalized))
    throw new FileError('INVALID_OR_PRIVATE_PATH')
  return encodeURIComponent(name)
}

export function normalizeRoot(value: string) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 1024)
    throw new FileError('INVALID_ROOT')
  if (value === '/') return '/'
  const parts = value.slice(1).split('/')
  if (parts[parts.length - 1] === '') parts.pop()
  if (!parts.length || parts.some(part => {
    const normalized = part.normalize('NFKC')
    return !part || normalized === '.' || normalized === '..'
  })) throw new FileError('INVALID_ROOT')
  try { parts.forEach(segment) } catch { throw new FileError('INVALID_ROOT') }
  return '/' + parts.join('/') + '/'
}

function rootUrl(root: string) {
  const parts = root === '/' ? [] : root.slice(1, -1).split('/')
  return DAV_BASE + '/' + parts.map(segment).join('/') + (parts.length ? '/' : '')
}

function address(root: string, path: string, folder = false) {
  if (folder && path === '/') return root
  const relative = path.replace(/^\//, '')
  const parts = (folder ? relative.replace(/\/$/, '') : relative).split('/')
  const url = root + parts.map(segment).join('/') + (folder ? '/' : '')
  if (new URL(url).href !== url) throw new FileError('INVALID_PATH')
  return url
}

async function body(response: Response, max: number) {
  const reader = response.body?.getReader()
  const decoder = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true})
  let text = '', size = 0
  if (!reader) return text
  try {
    while (true) {
      const {done,value} = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      if (size > max) throw new FileError('TOO_LARGE')
      text += decoder.decode(value,{stream:true})
    }
  } finally { await reader.cancel() }
}

function listing(xml: string, base: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new FileError('INVALID_LIST')
  const data = new XMLParser({removeNSPrefix:true, parseTagValue:false,
    isArray: name => name === 'response' || name === 'propstat'}).parse(xml)
  const rows = data?.multistatus?.response
  if (!Array.isArray(rows)) throw new FileError('INVALID_LIST')
  const entries = []
  for (const row of rows) {
    try {
      const url = new URL(row.href,base)
      if (!url.href.startsWith(base) || url.search || url.hash) continue
      const name = decodeURIComponent(url.href.slice(base.length).replace(/\/$/,''))
      if (!name) continue
      segment(name)
      const prop = row.propstat?.find((p:any)=>/ 200\b/.test(p.status))?.prop
      if (prop) entries.push({name,folder:prop.resourcetype?.collection !== undefined ||
        url.pathname.endsWith('/'),size:prop.getcontentlength,modified:prop.getlastmodified})
    } catch { /* Ignore malformed or private children. */ }
  }
  return {entries,possiblyTruncated:rows.length >= 750}
}

function strongEtag(value: string | null) {
  const v = value?.trim().replace(/^W\//, '').replaceAll('"', '')
  return v ? '"' + v + '"' : null
}

type Operation = 'list' | 'read' | 'write' | 'mkdir' | 'move'

function statusError(status: number, operation: Operation) {
  if (status === 400) return 'INVALID_REQUEST'
  if (status === 401) return 'AUTH_FAILED'
  if (status === 403) return 'PERMISSION_DENIED'
  if (status === 404) return 'NOT_FOUND'
  if (status === 405) return 'METHOD_NOT_ALLOWED'
  if (status === 409) return operation === 'write' || operation === 'mkdir' ? 'PARENT_NOT_FOUND' : 'CONFLICT'
  if (status === 412) return operation === 'write' ? 'ETAG_CONFLICT' : 'CONFLICT'
  if (status === 423) return 'LOCKED'
  if (status === 429) return 'RATE_LIMITED'
  if (status >= 500) return 'UPSTREAM_ERROR'
  if (status >= 300 && status < 400) return 'UPSTREAM_REDIRECT_BLOCKED'
  return 'DAV_' + status
}

export function dav(user:string, password:string, root:string, send:typeof fetch = fetch) {
  const baseRoot = rootUrl(normalizeRoot(root))
  const authorization = 'Basic ' + btoa(user + ':' + password)
  async function request(method:string,url:string,headers:Record<string,string>,ok:number[],text:string|undefined,operation:Operation) {
    const r = await send(url,{method,headers:{authorization,...headers},body:text,
      redirect:'manual',cache:'no-store',signal:AbortSignal.timeout(15000)})
    if (!ok.includes(r.status)) {
      await r.body?.cancel()
      throw new FileError(statusError(r.status, operation))
    }
    return r
  }
  async function list(path:string) {
    const url = address(baseRoot, path, true)
    const r = await request('PROPFIND',url,{Depth:'1','Content-Type':'application/xml'},[207],
      '<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getlastmodified/></prop></propfind>','list')
    return listing(await body(r,4*limit),url)
  }
  async function read(path:string) {
    const r = await request('GET',address(baseRoot, path),{},[200],undefined,'read')
    const content = await body(r,limit)
    if (/\x00/.test(content)) throw new FileError('NOT_TEXT')
    return {file_text:content,etag:strongEtag(r.headers.get('etag'))}
  }
  // List the parent folder to detect both files and folders before creating or moving.
  async function probe(path:string):Promise<'exists'|'missing'|'parent-missing'> {
    const normalized = path.replace(/^\/+/, '').replace(/\/+$/, '')
    const slash = normalized.lastIndexOf('/')
    const parent = slash >= 0 ? normalized.slice(0, slash) : '/'
    const name = slash >= 0 ? normalized.slice(slash + 1) : normalized
    try {
      const {entries} = await list(parent)
      return entries.some((entry:{name:string}) => entry.name === name) ? 'exists' : 'missing'
    } catch (e) {
      if (e instanceof FileError && e.message === 'NOT_FOUND') return 'parent-missing'
      throw e
    }
  }
  async function write(path:string,content:string,etag?:string) {
    if (etag !== undefined && !/^"[^"\x00-\x20\x7f]+"$/.test(etag)) throw new FileError('INVALID_ETAG')
    if (new TextEncoder().encode(content).length > limit) throw new FileError('TOO_LARGE')
    const url = address(baseRoot, path)
    if (etag === undefined) {
      const state = await probe(path)
      if (state === 'exists') throw new FileError('CONFLICT')
      if (state === 'parent-missing') throw new FileError('PARENT_NOT_FOUND')
    }
    const headers = {'Content-Type':'text/plain;charset=utf-8',
      ...(etag === undefined ? {'If-None-Match':'*'} : {'If-Match':etag})}
    const put = (extra: Record<string,string> = {}) => send(url,{method:'PUT',
      headers:{authorization,...headers,...extra},body:content,redirect:'manual',cache:'no-store',
      signal:AbortSignal.timeout(15000)})
    let r = await put()
    if (r.status === 412 && etag !== undefined) {
      await r.body?.cancel()
      // Nutstore emits unquoted ETags and rejects the quoted form in If-Match.
      r = await put({'If-Match':etag.slice(1,-1)})
    }
    if (![200,201,204].includes(r.status)) {
      await r.body?.cancel()
      throw new FileError(statusError(r.status, 'write'))
    }
    let savedEtag = strongEtag(r.headers.get('etag'))
    if (!savedEtag) {
      // Nutstore PUT responses omit ETag; read it back once so callers get the current validator.
      try {
        const g = await send(url,{method:'GET',headers:{authorization},redirect:'manual',cache:'no-store',
          signal:AbortSignal.timeout(15000)})
        if (g.status === 200) savedEtag = strongEtag(g.headers.get('etag'))
        await g.body?.cancel()
      } catch { /* The write succeeded; return null if the ETag cannot be read back. */ }
    }
    return {saved:true,etag:savedEtag}
  }
  async function mkdir(path:string) {
    const url = address(baseRoot, path, true)
    if (url === baseRoot) throw new FileError('INVALID_PATH')
    await request('MKCOL',url,{},[201],undefined,'mkdir')
    return {created:true}
  }
  async function move(path:string,to:string) {
    const source = address(baseRoot, path), destination = address(baseRoot, to)
    if (await probe(path) !== 'exists') throw new FileError('NOT_FOUND')
    // Nutstore merges a source folder into an existing destination folder on MOVE,
    // so reject any existing target (file or folder) before sending the request.
    const target = await probe(to)
    if (target === 'exists') throw new FileError('CONFLICT')
    if (target === 'parent-missing') throw new FileError('PARENT_NOT_FOUND')
    await request('MOVE',source,{Destination:destination,Overwrite:'F'},[201],undefined,'move')
    return {moved:true}
  }
  return {list,read,write,mkdir,move}
}
