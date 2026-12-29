// These tests use the runtime's real defineTool module; every session, request and event below is a fixture.
// No server writes or external model calls are involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { BoardStore } from '../store.mjs';
const own = process.env.DSH_TEST_CLI || fileURLToPath(new URL('../../DSH-Board-Studio/node_modules/@deepseek-ai/dsh/lib/bin.js',import.meta.url));
const dshRequire = createRequire(resolve(own));
const dshToolsUrl=pathToFileURL(dshRequire.resolve('@deepseek-ai/dsh-tools')).href;
const hook=registerHooks({resolve(specifier, context, next) {
  if(specifier==='@deepseek-ai/dsh-tools')return {url:dshToolsUrl,shortCircuit:true};
  return next(specifier,context);
}});
const {linkedEvent, boardHandler}=await import('../host.mjs');
hook.deregister();
function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'dsh-plugin-policy-')),store=new BoardStore(dir);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return store;
}
test('actual plugin event mapping: ambiguity, noncompleted turns, repeat event; no auto acceptance',t=>{
  const store=setup(t),w='wa', sid='sa';
  const a=store.create(w,{title:'Review',sessionId:sid});
  store.update(w,a.id,{version:a.version,status:'doing'});
  for(const kind of ['error','blocked','aborted','forked'])assert.equal(linkedEvent(store,w,sid,{type:'turn/end',data:{reason:{kind}}}),false);
  const complete={type:'turn/end',data:{reason:{kind:'completed'}}};
  assert.equal(linkedEvent(store,'other',sid,complete),false);
  assert.equal(linkedEvent(store,w,sid,complete),true);
  let saved=store.list(w)[0];
  assert.equal(saved.status,'review');
  assert.equal(linkedEvent(store,w,sid,complete),false);
  store.update(w,a.id,{version:saved.version,status:'doing'});
  const b=store.create(w,{title:'Different',sessionId:sid});
  store.update(w,b.id,{version:b.version,status:'doing'});
  assert.equal(linkedEvent(store,w,sid,complete),false);
});
test('host route policy: owner, local binding, exact origin, workspace membership, CAS',async t=>{
  const store=setup(t);
  const ws={id:'wa',title:'A',getSessionHeaders:()=>[{id:'sa',origin:'human'}]};
  const w2={id:'wb',title:'B',getSessionHeaders:()=>[{id:'sb',origin:'human'}]};
  const owner={principal:{kind:'owner'},signal:new AbortController().signal};
  let bound='http://127.0.0.1:4317';
  const ctx={logger:{warn(){}},webServer:{getOrigin:()=>bound},workspaceRegistry:{list:()=>[ws,w2],get:id=>[ws,w2].find(w=>w.id===id),archivedSessionIds:[]},
    sessions:{get:()=>undefined},sessionProjections:{getProjectionsFromCache:()=>({values:{title:'test'}})}};
  const run=boardHandler(ctx,store),root='/studio-taskboard-api';
  const common={'host':'127.0.0.1:4317',origin:'http://127.0.0.1:4317','x-board-request':'local','content-type':'application/json'};
  async function invoke(url, method='GET',body, headers=common,peer=owner){
    let result;const req={url,method,headers, async *[Symbol.asyncIterator](){if(body!==undefined)yield Buffer.from(JSON.stringify(body));}};
    const res={writeHead(status){result={status};},end(s){result.data=JSON.parse(s);}};
    await run(req,res,peer);return result;
  }
  assert.equal((await invoke(root+'/state','GET',undefined,common,null)).status,403);
  assert.equal((await invoke(root+'/state')).status,200);
  bound='http://192.0.2.1:4317';
  assert.equal((await invoke(root+'/state')).status,403);
  bound='http://127.0.0.1:4317';
  const cards=root+'/cards';
  assert.equal((await invoke(cards+'?workspace=wa','POST',{title:'No header'},{...common,'x-board-request':undefined})).status,403);
  assert.equal((await invoke(cards+'?workspace=wa','POST',{title:'wrong origin'},{...common,origin:'http://other.invalid'})).status,403);
  assert.equal((await invoke(cards+'?workspace=wa','POST',{title:'Wrong session',sessionId:'other'})).status,400);
  assert.equal(store.list('wa').length,0);
  const a=await invoke(cards+'?workspace=wa','POST',{title:'Valid',sessionId:'sa'});
  assert.equal(a.status,201);
  assert.equal((await invoke(cards+'/'+a.data.id+'?workspace=wb','PATCH',{version:1,title:'Cross-workspace'})).status,404);
  const change=await invoke(cards+'/'+a.data.id+'?workspace=wa','PATCH',{version:1,status:'doing'});
  assert.equal(change.status,200);
  assert.equal((await invoke(cards+'/'+a.data.id+'?workspace=wa','PATCH',{version:1,status:'review'})).status,409);
  const b=await invoke(cards+'?workspace=wb','POST',{title:'B task',sessionId:'sb'});
  assert.equal(b.status,201);
  const gone=store.create('gone',{title:'Previously removed project task'});
  const all=(await invoke(root+'/state')).data;
  assert.equal(all.workspace,'');
  assert.deepEqual(all.cards.map(c=>c.workspaceId).sort(),['gone','wa','wb']);
  assert.equal(all.cards.find(c=>c.id===a.data.id).workspaceTitle,'A');
  assert.equal(all.cards.find(c=>c.id===b.data.id).workspaceTitle,'B');
  assert.equal(all.cards.find(c=>c.id===gone.id).workspaceAvailable,false);
  assert.deepEqual(all.sessions.map(s=>s.workspaceId).sort(),['wa','wb']);
  const scoped=(await invoke(root+'/state?workspace=wb')).data;
  assert.equal(scoped.workspace,'wb');
  assert.deepEqual(scoped.cards.map(c=>c.id),[b.data.id]);
  assert.deepEqual(scoped.sessions.map(s=>s.id),['sb']);
  assert.equal((await invoke(cards,'POST',{title:'No workspace'})).status,400);
  assert.equal((await invoke(cards+'?workspace=wb','POST',{title:'Fake project',workspaceId:'wa'})).status,400);
  assert.equal((await invoke(cards+'/'+b.data.id+'?workspace=wb','PATCH',{version:1,sessionId:'sa'})).status,400);
  assert.equal((await invoke(cards+'/'+gone.id+'?workspace=gone','PATCH',{version:1,title:'Write orphan'})).status,404);
  assert.equal(store.list('wb')[0].sessionId,'sb');
});
