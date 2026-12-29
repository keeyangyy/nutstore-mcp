import test from 'node:test'
import assert from 'node:assert/strict'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {createServer} from '../src/server.ts'
import {dav, normalizeRoot} from '../src/dav.ts'

test('all operations reject unsafe paths before transport',async()=>{
  let calls=0
  const f=dav('test','test','/',async()=>{calls++;throw Error()})
  for(const p of ['../x','/../x','a/../../x','//host','a//b','https://host','a\\..\\x',
    '%2e%2e/x','%252e%252e/x','a%2fb','a?b','a#b','a;foo','a/.. /b','．．/b',
    '.env','.env.local','a/.ssh/config','x.key','a\0b','/','']) {
    for(const op of [f.read(p),f.write(p,'x'),f.mkdir(p),f.move(p,'x'),f.move('x',p)])
      await assert.rejects(op)
    if(p!=='/') await assert.rejects(f.list(p))
  }
  await assert.rejects(f.write('x','y','*'))
  await assert.rejects(f.write('x','中'.repeat(400000)))
  assert.equal(calls,0)
})

test('redirects, conflicts and remote error bodies never pass through',async()=>{
  const cases:[number,string][]=[[301,'UPSTREAM_REDIRECT_BLOCKED'],[307,'UPSTREAM_REDIRECT_BLOCKED'],[412,'CONFLICT'],[500,'UPSTREAM_ERROR']]
  for(const [status,message] of cases){
    const f=dav('u','p','/',async(url,opts)=>{
      assert.equal(opts.redirect,'manual')
      return new Response('private',{status,headers:{Location:'https://example.org/'}})
    })
    await assert.rejects(f.read('a'),{message})
  }
})

test('SDK exercises all tools and enforces the DAV boundary',async()=>{
  const root='https://dav.jianguoyun.com/dav/'
  const file=encodeURIComponent('中文 a.md')
  const calls=[]
  const f=dav('test','test','/',async(url,o)=>{
    assert.ok(url.startsWith(root))
    assert.equal(o.redirect,'manual')
    calls.push(o.method)
    switch(o.method){
      case 'PROPFIND':
        assert.equal(o.headers.Depth,'1')
        return new Response('<D:multistatus xmlns:D="DAV:">'+
          ['/dav/','/dav/'+file,'/dav/other/x','/dav/.env','/dav/a%2Fb'].map(h=>
          '<D:response><D:href>'+h+'</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>').join('')+'</D:multistatus>',{status:207})
      case 'GET':
        if(url===root+file)return new Response('中文\r\n',{headers:{etag:'v1'}})
        assert.equal(url,root+'new')
        return new Response('new',{headers:{etag:'n1'}})
      case 'HEAD':
        return new Response(null,{status:404})
      case 'PUT':
        if(o.body==='new') assert.equal(o.headers['If-None-Match'],'*')
        else assert.equal(o.headers['If-Match'],'"v1"')
        break
      case 'MOVE':
        assert.equal(o.headers.Destination,root+'b')
        assert.equal(o.headers.Overwrite,'F')
        break
    }
    return new Response(null,{status:201})
  })
  const [a,b]=InMemoryTransport.createLinkedPair()
  const client=new Client({name:'test',version:'1'})
  const server=createServer(f)
  try {
    await server.connect(b)
    await client.connect(a)
    const invoke=async(name,args)=>{
      const r=await client.callTool({name,arguments:args})
      assert.ok(!r.isError,JSON.stringify(r))
      return JSON.parse(r.content[0].text)
    }
    const path='中文 a.md'
    assert.deepEqual((await invoke('list_files',{})).entries,[{name:path,folder:false}])
    const doc=await invoke('read_file',{path})
    assert.equal(doc.file_text,'中文\r\n')
    assert.equal(doc.etag,'"v1"')
    assert.deepEqual(Object.keys(doc).sort(),['etag','file_text'])
    await invoke('write_file',{path,content:'edit',etag:doc.etag})
    await invoke('write_file',{path:'new',content:'new'})
    await invoke('create_folder',{path:'folder'})
    await invoke('move_file',{path,to:'b'})
    assert.deepEqual(calls,['PROPFIND','GET','PUT','GET','PROPFIND','PUT','GET','MKCOL','PROPFIND','PROPFIND','MOVE'])
  } finally {await client.close();await server.close()}
})

test('create without etag stops before PUT when the target exists',async()=>{
  const methods=[]
  const f=dav('u','p','/',async(url,o)=>{
    methods.push(o.method)
    if(o.method==='PROPFIND')return new Response('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/exists</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',{status:207})
    return new Response(null,{status:201})
  })
  await assert.rejects(f.write('exists','text'),{message:'CONFLICT'})
  assert.deepEqual(methods,['PROPFIND'])
})

test('create without etag writes after listing shows the target is missing and normalizes etag',async()=>{
  const calls=[]
  const f=dav('u','p','/',async(url,o)=>{
    calls.push([o.method,o.headers['If-None-Match']??o.headers['If-Match']??null])
    if(o.method==='PROPFIND')return new Response('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/</D:href></D:response></D:multistatus>',{status:207})
    if(o.method==='PUT')return new Response(null,{status:201,headers:{etag:'fresh'}})
    throw Error('unexpected')
  })
  const r=await f.write('new','text')
  assert.deepEqual(calls,[['PROPFIND',null],['PUT','*']])
  assert.equal(r.etag,'"fresh"')
})

test('quoted If-Match retries with Nutstore-style unquoted ETag after 412',async()=>{
  const seen=[]
  const f=dav('u','p','/',async(url,o)=>{
    seen.push(o.headers['If-Match'])
    if(o.headers['If-Match']==='"v1"')return new Response(null,{status:412})
    if(o.headers['If-Match']==='v1')return new Response(null,{status:204,headers:{etag:'v2'}})
    throw Error('unexpected')
  })
  const r=await f.write('a','x','"v1"')
  assert.deepEqual(seen,['"v1"','v1'])
  assert.equal(r.etag,'"v2"')
})

test('a stale ETag still conflicts after the unquoted retry',async()=>{
  const seen=[]
  const f=dav('u','p','/',async(url,o)=>{
    seen.push(o.headers['If-Match'])
    return new Response(null,{status:412})
  })
  await assert.rejects(f.write('a','x','"v1"'),{message:'ETAG_CONFLICT'})
  assert.deepEqual(seen,['"v1"','v1'])
})

test('WebDAV statuses map to distinct tool errors',async()=>{
  const cases:[string,number,string][]=[
    ['read',400,'INVALID_REQUEST'],['read',401,'AUTH_FAILED'],['read',403,'PERMISSION_DENIED'],
    ['read',404,'NOT_FOUND'],['read',423,'LOCKED'],['read',429,'RATE_LIMITED'],
    ['read',503,'UPSTREAM_ERROR'],['read',302,'UPSTREAM_REDIRECT_BLOCKED'],
    ['list',404,'NOT_FOUND'],['write',409,'PARENT_NOT_FOUND'],['mkdir',409,'PARENT_NOT_FOUND'],
    ['move',404,'NOT_FOUND'],['move',409,'CONFLICT'],['move',412,'CONFLICT'],
  ]
  const empty = '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/</D:href></D:response></D:multistatus>'
  const withSource = '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/a</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>'
  for(const [op,status,expected] of cases){
    const f=dav('u','p','/',async(url,o)=>{
      if(o.method==='PROPFIND' && op!=='list')return new Response(op==='move'?withSource:empty,{status:207})
      return new Response(null,{status})
    })
    const call=op==='read'?f.read('a'):op==='list'?f.list('a'):op==='write'?f.write('a','x'):op==='mkdir'?f.mkdir('a'):f.move('a','b')
    await assert.rejects(call,{message:expected})
  }
})

test('move refuses existing file and folder targets before MOVE',async()=>{
  for(const href of ['/dav/target/','/dav/target']){
    let moved=false
    const type=href.endsWith('/')?'<D:resourcetype><D:collection/></D:resourcetype>':'<D:resourcetype/>'
    const xml='<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/source</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response><D:response><D:href>'+href+'</D:href><D:propstat><D:prop>'+type+'</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>'
    const f=dav('u','p','/',async(url,o)=>{
      if(o.method==='PROPFIND')return new Response(xml,{status:207})
      if(o.method==='MOVE'){moved=true;return new Response(null,{status:201})}
      throw Error('unexpected '+o.method)
    })
    await assert.rejects(f.move('source','target'),{message:'CONFLICT'})
    assert.equal(moved,false)
  }
})

test('move reports PARENT_NOT_FOUND when the destination parent is missing',async()=>{
  let moved=false
  const sourceXml='<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/source</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>'
  const f=dav('u','p','/',async(url,o)=>{
    if(o.method==='PROPFIND'){
      if(url.endsWith('/no_such_parent/'))return new Response(null,{status:404})
      return new Response(sourceXml,{status:207})
    }
    if(o.method==='MOVE'){moved=true;return new Response(null,{status:201})}
    throw Error('unexpected '+o.method)
  })
  await assert.rejects(f.move('source','no_such_parent/target'),{message:'PARENT_NOT_FOUND'})
  assert.equal(moved,false)
})

test('move rejects a missing source before MOVE',async()=>{
  let moved=false
  const f=dav('u','p','/',async(url,o)=>{
    if(o.method==='PROPFIND')return new Response('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/</D:href></D:response></D:multistatus>',{status:207})
    if(o.method==='MOVE'){moved=true;return new Response(null,{status:201})}
    throw Error('unexpected '+o.method)
  })
  await assert.rejects(f.move('missing','target'),{message:'NOT_FOUND'})
  assert.equal(moved,false)
})

test('list flags possiblyTruncated at 750 response rows',async()=>{
  const xml=(children:number)=>{
    const rows=['<D:response><D:href>/dav/</D:href></D:response>']
    for(let i=0;i<children;i++)rows.push('<D:response><D:href>/dav/f'+i+'</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>')
    return '<D:multistatus xmlns:D="DAV:">'+rows.join('')+'</D:multistatus>'
  }
  for(const [children,expected] of [[748,false],[749,true]] as [number,boolean][]){
    const f=dav('u','p','/',async()=>new Response(xml(children),{status:207}))
    const result=await f.list('/')
    assert.equal(result.entries.length,children)
    assert.equal(result.possiblyTruncated,expected)
  }
})

test('root is configurable and rejects unsafe values',async()=>{
  assert.equal(normalizeRoot('/'),'/')
  assert.equal(normalizeRoot('/notes'),'/notes/')
  assert.equal(normalizeRoot('/工作/笔记/'),'/工作/笔记/')
  for(const value of ['', 'notes/', '/../notes/', '/notes//', '/.env/', '/notes/.']) assert.throws(()=>normalizeRoot(value),{message:'INVALID_ROOT'})
  const seen:string[]=[]
  const root='https://dav.jianguoyun.com/dav/notes/'
  const f=dav('u','p','/notes',async(url)=>{
    seen.push(url)
    assert.ok(url.startsWith(root))
    return new Response('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/notes/</D:href></D:response><D:response><D:href>/dav/other/x</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',{status:207})
  })
  const listed=await f.list('/')
  assert.deepEqual(listed.entries,[])
  assert.deepEqual(seen,[root])
  await assert.rejects(f.read('/notes/../x'))
  const seen2:string[]=[]
  const f2=dav('u','p','/工作/笔记/',async(url)=>{
    seen2.push(url)
    return new Response('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/</D:href></D:response></D:multistatus>',{status:207})
  })
  await f2.list('/')
  assert.equal(seen2[0],'https://dav.jianguoyun.com/dav/%E5%B7%A5%E4%BD%9C/%E7%AC%94%E8%AE%B0/')
})

test('write reads the ETag via GET when upstream PUT omits it',async()=>{
  const calls=[]
  const f=dav('u','p','/',async(url,o)=>{
    calls.push(o.method)
    if(o.method==='PROPFIND')return new Response('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/</D:href></D:response></D:multistatus>',{status:207})
    if(o.method==='PUT')return new Response(null,{status:201})
    if(o.method==='GET')return new Response('text',{status:200,headers:{etag:'read-back'}})
    throw Error('unexpected '+o.method)
  })
  assert.deepEqual(await f.write('new','text'),{saved:true,etag:'"read-back"'})
  assert.deepEqual(calls,['PROPFIND','PUT','GET'])
})
