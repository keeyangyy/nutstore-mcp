import {Miniflare,convertV4MiniflareOptions} from 'miniflare'
import assert from 'node:assert/strict'
const ORIGIN='https://example.org'
const NUTSTORE_ROOT='/notes/'
const mf=new Miniflare(convertV4MiniflareOptions({
  modules:true, scriptPath:'dist/index.js',compatibilityDate:'2026-06-01',
  compatibilityFlags:['nodejs_compat','global_fetch_strictly_public'],
  kvNamespaces:['OAUTH_KV'],
  bindings:{ORIGIN,NUTSTORE_ROOT,ALLOWED_GITHUB_USER_ID:'1',GITHUB_CLIENT_ID:'test',
    GITHUB_CLIENT_SECRET:'test',NUTSTORE_USER:'test',NUTSTORE_PASSWORD:'test'},
  outboundService:()=>new Response(null,{status:500})
}))
try {
  for(const headers of [{},{Authorization:'Bearer invalid'}]){
    const r=await mf.dispatchFetch(ORIGIN+'/mcp',{headers})
    assert.equal(r.status,401)
  }
  const r=await mf.dispatchFetch(ORIGIN+'/.well-known/oauth-authorization-server')
  assert.equal(r.status,200)
  assert.ok((await r.json()).scopes_supported.includes('files:manage'))
  console.log('Worker OAuth discovery and token rejection passed')
} finally {await mf.dispose()}
import {build} from 'esbuild'
const bundle=await build({stdin:{resolveDir:process.cwd(),contents:`
import {dav} from './src/dav.ts'
export default {async fetch(){
 const f=dav('test','test','/notes/')
 await f.list('/')
 await f.mkdir('folder')
 await f.write('folder/test','text')
 await f.read('folder/test')
 await f.move('folder/test','folder/moved')
 return new Response('ok')
}}`},format:'esm',bundle:true,write:false})
const methods=[]
const worker=new Miniflare(convertV4MiniflareOptions({
  modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-06-01',
  compatibilityFlags:['nodejs_compat','global_fetch_strictly_public'],
  outboundService:(()=>{
    let fileExists=false
    return async req=>{
      assert.ok(req.url.startsWith('https://dav.jianguoyun.com/dav/notes/'))
      methods.push(req.method)
      if(req.method==='PROPFIND'){
        if(fileExists && req.url==='https://dav.jianguoyun.com/dav/notes/folder/'){
          return new Response('<multistatus><response><href>/dav/notes/folder/</href></response><response><href>/dav/notes/folder/test</href><propstat><prop><resourcetype/></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>',{status:207})
        }
        return new Response('<multistatus><response><href>/dav/notes/</href></response></multistatus>',{status:207})
      }
      if(req.method==='PUT')fileExists=true
      return new Response('ok',{status:req.method==='GET'?200:201})
    }
  })(),
}))
try {
 const res=await worker.dispatchFetch(ORIGIN)
 assert.equal(await res.text(),'ok')
 assert.deepEqual(methods,['PROPFIND','MKCOL','PROPFIND','PUT','GET','GET','PROPFIND','PROPFIND','MOVE'])
 console.log('Worker DAV methods passed')
} finally {await worker.dispose()}
