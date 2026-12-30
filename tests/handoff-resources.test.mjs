import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, stat, symlink, realpath, rm } from 'node:fs/promises';
import { HandoffResources, localHandoffPath, visibleMarkdownReferences } from '../handoff-resources.mjs';

test('server token parser matches frontend exact Markdown image/link targets, never interprets code blocks as images',()=>{
  const refs=visibleMarkdownReferences('![a](<./a photo.png>) [file](./file.txt)\n\n'+'\x60\x60\x60md\n![no](./private.png)\n\x60\x60\x60\n![x](https://test.example/image.png)');
  assert.deepEqual(Array.from(refs.references,x=>({kind:x.kind,target:x.target})),[
    {kind:'image',target:'./a photo.png'},{kind:'file',target:'./file.txt'},{kind:'image',target:'https://test.example/image.png'}
  ]);
});
test('local Markdown destinations never resolve external schemes, file/data URIs, UNC, encoded traversal or missing cwd',()=>{
  const root=path.resolve(os.tmpdir(),'owner-project');
  assert.equal(localHandoffPath('./a%20photo.png',root),path.join(root,'a photo.png'));
  for(const raw of ['https://test.invalid/a.png','file:///etc/passwd','data:image/png;base64,AAAA','//server/share/a.png',
    '\\\\server\\share\\a.png','../secret.png','%2E%2E/secret.png','a/../b.png','~/.ssh/id_rsa','%00file.png','image.svg:secret']){
    assert.equal(localHandoffPath(raw,root),null,raw);
  }
  assert.equal(localHandoffPath('./foo.png',null),null);
});
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip9kAAAAASUVORK5CYII=','base64');
test('opaque resources enforce exact current card binding, source event, workspace roots, type and bytes; paths cannot be requested',async()=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'board-media-test-'));
  const root=path.join(base,'workspace'),other=path.join(base,'other');
  await mkdir(root);await mkdir(other);
  try{
    await writeFile(path.join(root,'real.png'),png);
    await writeFile(path.join(root,'not.png'),Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    await writeFile(path.join(other,'private.png'),png);
    await symlink(path.join(other,'private.png'),path.join(root,'escape.png'));
    const sessionId='one-session',wid='project',cid='card',eid='execution';
    const t=Date.parse('2026-12-30T10:00:00Z'),events=[],add=(type,data,extra={})=>events.push({seq:events.length,time:t+events.length,type,data,...extra});
    const user={id:'u',role:'user',source:{kind:'user',rpcId:eid},content:[{type:'text',text:'input'}]};
    add('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:0,inserted:[user]});
    add('turn/start',{turn:1});add('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]});
    add('user/message',user,{surfaceOp:'append'});add('request/header',{header:{config:{provider:'p',model:'m'}}});
    const text='![real](./real.png) ![escape](./escape.png) ![outside](<'+path.join(other,'private.png')+'>) ![bad](./not.png) ![network](https://test.invalid/file.png)';
    add('assistant/message',{turn:1,step:1,message:{id:'a',role:'assistant',source:{kind:'model',provider:'p',model:'m'},content:[{type:'text',text}]}},{surfaceOp:'append'});
    add('turn/end',{turn:1,reason:{kind:'completed'}});
    const session={id:sessionId,origin:'user',cwd:root};
    let card={id:cid,workspaceId:wid,sessionId,version:1,status:'review',createdAt:new Date(t).toISOString(),updatedAt:new Date(t+10000).toISOString(),
      handoffs:[{sessionId,attemptId:eid,turn:1,text}],comments:[],history:[],
      execution:{id:eid,sessionId,turn:1,submittedAt:new Date(t).toISOString(),phase:'finished',
        sessionProgress:{scope:'session',startSeq:1,startTurn:1,lastTurn:1,throughSeq:events.length-1,kind:'settled',currentTurn:null,questions:[]}}};
    let unique=true,reads=0;
    const ctx={sessionQuery:{
      async readSession(id){assert.equal(id,sessionId);return {session,inheritedEventCount:0,events};},
      async readEvent(q){assert.equal(q.sessionId,sessionId);return {session,target:events[q.seq],inheritedEventCount:0};}},
      workspaceRegistry:{get:id=>id===wid?{defaultEnvironmentId:'env'}:null,environments:{mainDirectory:()=>root}},
      workspaceFiles:{scopeOf:async id=>({sessionId:id,roots:[{host:{kind:'local'},rootDir:root}]})},
      fs:{resolve:async p=>({p:await realpath(p)}),processPath:x=>x.p,stat:async x=>{const s=await stat(x.p);return {type:s.isFile()?'file':'directory',size:s.size,version:String(s.mtimeMs)};},
        readBytes:async x=>{reads++;return readFile(x.p);}},
      attachments:{validateImage:async ({mediaType,data})=>{assert.equal(mediaType,'image/png');assert.deepEqual(Buffer.from(data),png);}}
    };
    const execution={card:(w,id)=>{if(w!==wid||id!==cid)throw Object.assign(Error('not found'),{status:404});return card;},unique:()=>unique};
    const service=new HandoffResources(ctx,execution);
    const page=await service.page(wid,cid,new URLSearchParams());
    assert.equal(page.rows[0].text,text);
    assert(!('originalText'in page.rows[0]));assert(!('presented'in page));assert(!('resourceRef'in page.rows[0]));
    const resources=page.rows[0].resources;
    assert.deepEqual(resources.map(r=>r.target),['./real.png','./not.png']);
    assert.equal(reads,0,'page must not read image bytes');
    const real=resources[0],bad=resources[1];
    assert.match(real.id,/^[a-f0-9]{32}$/);
    assert.deepEqual((await service.image(wid,cid,real.id)).bytes,png);
    await assert.rejects(service.image(wid,cid,bad.id),e=>e.status===415);
    await assert.rejects(service.image(wid,cid,'/etc/passwd'),e=>e.status===404);
    await assert.rejects(service.image(wid,'other-card',real.id),e=>e.status===404);
    unique=false;await assert.rejects(service.image(wid,cid,real.id),e=>e.status===409);
    unique=true;card={...card,version:2};await assert.rejects(service.image(wid,cid,real.id),e=>e.status===404);
    service.close();
  }finally{await rm(base,{recursive:true,force:true});}
});
