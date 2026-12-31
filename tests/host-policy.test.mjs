// These tests use the runtime's real defineTool module; every session, request and event below is a fixture.
// No server writes or external model calls are involved.
import test from 'node:test';
import {EventEmitter} from 'node:events';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { BoardStore } from '../store.mjs';
import { DatabaseSync } from 'node:sqlite';
const own = process.env.DSH_TEST_CLI || fileURLToPath(new URL('../../DSH-Board-Studio/node_modules/@deepseek-ai/dsh/lib/bin.js',import.meta.url));
const dshRequire = createRequire(resolve(own));
const dshToolsUrl=pathToFileURL(dshRequire.resolve('@deepseek-ai/dsh-tools')).href;
const hook=registerHooks({resolve(specifier, context, next) {
  if(specifier==='@deepseek-ai/dsh-tools')return {url:dshToolsUrl,shortCircuit:true};
  return next(specifier,context);
}});
const {linkedEvent, boardHandler,linkedTaskView,createBoardWatch,checkRenameProfile,apply,name}=await import('../host.mjs');
hook.deregister();
const fixtureDirs=new WeakMap();
function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'dsh-plugin-policy-')),store=new BoardStore(dir);
 fixtureDirs.set(store,dir);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return store;
}
// A fully known, unstarted cold Session; only official passive methods are
// available to the adapter. No create/resolve/submit/cancel API or provider.
function idleJournal(sessions,observed=[]){
 const ids=new Set(sessions);
 const requireId=(id,method)=>{assert.ok(ids.has(id),'unexpected session: '+id);observed.push([method,id]);};
 return {
  agents:{get:()=>undefined}, sessions:{get:()=>undefined},
  sessionController:{
   async state({sessionId}){requireId(sessionId,'state');return {cursor:-1,running:false,queue:[],pendingInput:[]};},
   async projections({sessionId}){requireId(sessionId,'projections');return {asOfSeq:-1,values:{userQuestions:{active:[],settled:[]}}};}
  },
  sessionQuery:{async readSession(id){requireId(id,'read');return {events:[],inheritedEventCount:0};}}
 };
}
// Manufacture a historical duplicate *only* in this disposable fixture DB.
// Current API must reject creating the same data.
function historicalLink(store,w,id,sessionId){
 const db=new DatabaseSync(join(fixtureDirs.get(store),'board.sqlite'));
 try{
  const {body}=db.prepare('SELECT body FROM board_cards WHERE workspace=? AND id=?').get(w,id);
  db.prepare('UPDATE board_cards SET body=? WHERE workspace=? AND id=?')
    .run(JSON.stringify({...JSON.parse(body),sessionId}),w,id);
 }finally{db.close();}
}
test('legacy linked card without exact request is never auto-promoted by ordinary or native turn/end',t=>{
  const store=setup(t),w='wa',sid='sa';
  const a=store.create(w,{title:'Review',sessionId:sid});
  const doing=store.update(w,a.id,{version:a.version,status:'doing'});
  for(const kind of ['error','blocked','aborted','forked','completed']){
    assert.equal(linkedEvent(store,w,sid,{type:'turn/end',data:{reason:{kind}}}),false);
    assert.equal(store.list(w)[0].status,'doing');
  }
  // Existing clear owner transition remains available for a manual legacy task.
  const review=store.update(w,a.id,{version:doing.version,status:'review'});
  assert.equal(review.status,'review');
  assert.equal(linkedEvent(store,w,sid,{type:'turn/end',data:{reason:{kind:'completed'}}}),false);
});
test('host route policy: owner, local binding, exact origin, workspace membership, CAS',async t=>{
  const store=setup(t);
  const ws={id:'wa',title:'A',getSessionHeaders:()=>[{id:'sa',origin:'human'}]};
  const w2={id:'wb',title:'B',getSessionHeaders:()=>[{id:'sb',origin:'human'}]};
  const owner={principal:{kind:'owner'},signal:new AbortController().signal};
  let bound='http://127.0.0.1:4317';
  const observed=[];
  const ctx={...idleJournal(['sa','sb'],observed),logger:{warn(){}},webServer:{getOrigin:()=>bound},workspaceRegistry:{list:()=>[ws,w2],get:id=>[ws,w2].find(w=>w.id===id),archivedSessionIds:[]},
    sessionProjections:{getProjectionsFromCache:()=>({values:{title:'test'}})}};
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
  assert.equal(a.data.sessionShared,false);
  assert.equal(a.data.sessionTrack.sessionId,'sa');assert.equal(a.data.sessionTrack.baselineSeq,-1);
  assert.ok(Number.isSafeInteger(a.data.sessionTrack.baselineAt));assert.ok(observed.some(([method,id])=>method==='state'&&id==='sa'));
  assert.equal((await invoke(cards+'?workspace=wa','POST',{title:'Duplicate',sessionId:'sa'})).status,409);
  const draft=await invoke(cards+'?workspace=wa','POST',{title:'Unlinked'});
  assert.equal(draft.status,201);
  assert.equal((await invoke(cards+'/'+draft.data.id+'?workspace=wa','PATCH',{version:1,sessionId:'sa'})).status,409);
  assert.equal(store.list('wa').find(c=>c.id===draft.data.id).sessionId,null);
  assert.equal(store.list('wa').find(c=>c.id===draft.data.id).version,1);
  assert.equal((await invoke(cards+'/'+draft.data.id+'?workspace=wa','DELETE',{version:1})).status,200);
  assert.equal(store.list('wa').length,1);
  assert.equal((await invoke(cards+'/'+a.data.id+'?workspace=wb','PATCH',{version:1,title:'Cross-workspace'})).status,404);
  const change=await invoke(cards+'/'+a.data.id+'?workspace=wa','PATCH',{version:1,status:'doing'});
  assert.equal(change.status,200);
  assert.equal((await invoke(cards+'/'+a.data.id+'?workspace=wa','PATCH',{version:1,status:'review'})).status,409);
  const b=await invoke(cards+'?workspace=wb','POST',{title:'B task',sessionId:'sb'});
  assert.equal(b.status,201);
  const gone=store.create('gone',{title:'Previously removed project task'});
  const allResponse=await invoke(root+'/state');assert.equal(allResponse.status,200,JSON.stringify(allResponse.data));
  const all=allResponse.data;assert.equal(all.workspace,'');
  assert.deepEqual(all.cards.map(c=>c.workspaceId).sort(),['gone','wa','wb']);
  assert.equal(all.cards.find(c=>c.id===a.data.id).workspaceTitle,'A');
  assert.equal(all.cards.find(c=>c.id===b.data.id).workspaceTitle,'B');
  assert.equal(all.cards.find(c=>c.id===gone.id).workspaceAvailable,false);
  assert.deepEqual(all.sessions.map(s=>s.workspaceId).sort(),['wa','wb']);
  for(const [id,card] of [['sa',a.data],['sb',b.data]]){
   const x=all.sessions.find(x=>x.id===id);
   assert.equal(x.boundCount,1);assert.equal(x.boundCardId,card.id);assert.equal(x.boundCardTitle,card.title);
   assert.equal(x.sessionShared,false);
  }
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

test('Desktop forwarding: strict same-origin fallback requires reauthentication of official private credential to same owner Peer',async t=>{
  const store=setup(t);
  const owner={id:'desktop-owner-fixture',principal:{kind:'owner'},signal:new AbortController().signal};
  const ordinaryOwner={id:'browser-owner-fixture',principal:{kind:'owner'},signal:new AbortController().signal};
  const guest={id:'guest-fixture',principal:{kind:'guest'},signal:new AbortController().signal};
  const fixtureCredential='A'.repeat(43), wrongCredential='B'.repeat(43);
  const desktopCookie='dsh-desktop-session='+fixtureCredential;
  const w={id:'wa',title:'A',getSessionHeaders:()=>[]};
  const presented=[];
  // The real desktop provider validates the random credential and selects one stable
  // owner Peer. Isolated fixture substitutes deterministic dummy bytes only.
  const ctx={profileContext:{name:'desktop'},webServer:{getOrigin:()=> 'http://127.0.0.1:4317'},
    connection:{authentication:{authenticate(request){
      presented.push(request.headers);
      return request.headers.cookie===desktopCookie?{peer:owner}:{rejection:401};
    }}},
    logger:{warn(){}},workspaceRegistry:{list:()=>[w],get:id=>id===w.id?w:undefined,archivedSessionIds:[]}};
  const run=boardHandler(ctx,store),root='/studio-taskboard-api/cards';
  const forwarded={'host':'127.0.0.1:4317','content-type':'application/json','x-board-request':'local',cookie:desktopCookie};
  // Desktop's real Electron forwarder has already removed Origin and Sec-Fetch-Site.
  async function invoke(p,method,body,headers=forwarded,peer=owner){
    const req={url:p+'?workspace=wa',method,headers,async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(body));}};
    let ans;await run(req,{writeHead(status){ans={status};},end(data){ans.data=JSON.parse(data);}},peer);
    return ans;
  }
  const create=async(headers,peer=owner)=>invoke(root,'POST',{title:'Should not create'},headers,peer);
  // Regression: absent Origin is not a blanket exemption or a browser-login fallback.
  let a=await create(forwarded);assert.equal(a.status,201);
  assert.deepEqual(presented.at(-1),{cookie:desktopCookie});
  const id=a.data.id;
  assert.equal((await invoke(root+'/'+id,'PATCH',{version:1,title:'Updated desktop card'})).status,200);
  assert.equal((await invoke(root+'/'+id,'DELETE',{version:2})).status,200);
  assert.equal(store.listAll().length,0);
  const candidates=[
    {...forwarded,'x-board-request':undefined}, {...forwarded,'x-board-request':'forged'},
    {...forwarded,origin:'https://foreign.invalid'}, {...forwarded,origin:'null'},
    {...forwarded,origin:'dsh-app://app'}, // must be removed by the trusted forwarder, not whitelisted on HTTP.
    {...forwarded,'sec-fetch-site':'cross-site'}, {...forwarded,'sec-fetch-site':'same-site'},
    {...forwarded,'sec-fetch-site':'cross-site',origin:'http://127.0.0.1:4317'},
    {...forwarded,cookie:undefined}, {...forwarded,cookie:'dsh-desktop-session='+wrongCredential},
    {...forwarded,cookie:'dsh-auth-fixture=otherwise-valid-web-cookie; dsh-desktop-session='+wrongCredential},
    {...forwarded,cookie:desktopCookie+'; '+desktopCookie}, {...forwarded,cookie:'dsh-desktop-session=not-canonical'},
    {...forwarded,host:'foreign.invalid:4317'}, {...forwarded,host:'127.0.0.1:4318'},
  ];
  for(const [index,headers] of candidates.entries())assert.equal((await create(headers)).status,403,'must refuse fixture #'+index);
  assert.equal((await create(forwarded,null)).status,403);
  assert.equal((await create(forwarded,guest)).status,403);
  assert.equal((await create(forwarded,ordinaryOwner)).status,403,'desktop credential may not confer a different admitted peer');
  assert.equal((await invoke(root,'POST',{title:'Wrong content type'},{...forwarded,'content-type':'text/plain'})).status,415);
  assert.equal(store.listAll().length,0);
  ctx.profileContext.name='web';
  assert.equal((await create(forwarded,owner)).status,403,'missing Origin still refused in Web, even with Desktop-shaped credential');
  // Ordinary authenticated Web browser remains compatible with the same-origin path.
  assert.equal((await create({...forwarded,cookie:undefined,origin:'http://127.0.0.1:4317','sec-fetch-site':'same-origin'},ordinaryOwner)).status,201);
  assert.equal(store.listAll().length,1);
  // Reauthentication never includes a second credential, host cookie or request origin.
  assert.ok(presented.every(headers=>Object.keys(headers).length===1&&Object.hasOwn(headers,'cookie')));
});

test('detail, explicit rework and cancel routes retain owner/local/workspace/version boundaries; stale annotation endpoints do not dispatch',async t=>{
 const store=setup(t),ws={id:'a',title:'A',getSessionHeaders:()=>[{id:'s',origin:'human'}]},other={id:'b',title:'B',getSessionHeaders:()=>[]};
 const owner={principal:{kind:'owner'},signal:new AbortController().signal},guest={principal:{kind:'guest'},signal:new AbortController().signal};
 const origin='http://127.0.0.1:4317',seen=[];
 const ctx={logger:{warn(){}},webServer:{getOrigin:()=>origin},workspaceRegistry:{list:()=>[ws,other],get:id=>[ws,other].find(w=>w.id===id),archivedSessionIds:[]},sessions:{get:()=>undefined},sessionProjections:{}};
 const exec={
  async synchronize(){},
  async detail(w,id){seen.push(['detail',w,id]);const c=store.list(w).find(c=>c.id===id);if(!c)throw Object.assign(Error('not found'),{status:404});return c;},
  async rework(w,id,body){const c=store.beginRework(w,id,body);seen.push(['rework',w,id,body]);return c;},
  async cancel(w,id,body){seen.push(['cancel',w,id,body]);throw Object.assign(Error('No live task execution'),{status:409});},
 };
 const run=boardHandler(ctx,store,exec),base='/studio-taskboard-api/cards/';
 let c=store.create('a',{title:'Task',sessionId:'s'});
 c=store.update('a',c.id,{version:c.version,status:'doing'});
 c=store.submitForReview('a',c.id,{version:c.version,note:'review'});
 const headers={host:'127.0.0.1:4317',origin,'x-board-request':'local','content-type':'application/json'};
 async function send(op,method='GET',body,workspace='a',h=headers,peer=owner){
  const req={url:base+c.id+'/'+op+'?workspace='+workspace,method,headers:h,async *[Symbol.asyncIterator](){if(body!==undefined)yield Buffer.from(JSON.stringify(body));}};
  let result;await run(req,{writeHead(status){result={status};},end(s){result.data=JSON.parse(s);}},peer);return result;
 }
 assert.equal((await send('detail','GET',undefined,'a',headers,guest)).status,403);assert.equal(seen.length,0);
 assert.equal((await send('detail','GET',undefined,'b')).status,404);assert.equal((await send('detail')).status,200);
 const body={version:c.version,feedback:'  Exact opinion  \n'};
 assert.equal((await send('rework','POST',body,'a',{...headers,origin:'https://foreign.invalid'})).status,403);
 assert.equal((await send('rework','POST',body,'a',headers,guest)).status,403);
 assert.equal((await send('rework','POST',body,'b')).status,404);
 assert.equal((await send('rework','POST',{...body,execution:{phase:'finished'}})).status,400);
 // Stale v105 UI cannot accidentally save an opinion without launching it,
 // nor continue sending old intervention mutations.
 assert.equal((await send('intervention','POST',{version:c.version,mode:'required'})).status,409);
 assert.equal((await send('comments','POST',{version:c.version,text:'Should not dispatch'})).status,409);
 assert.equal(store.list('a')[0].status,'review');assert.equal(store.list('a')[0].comments.length,0);
 const submitted=await send('rework','POST',body);assert.equal(submitted.status,200);
 assert.equal(submitted.data.execution.prompt,body.feedback);assert.equal(submitted.data.comments[0].text,body.feedback);
 assert.equal(submitted.data.status,'doing');
 assert.equal((await send('rework','POST',body)).status,409);assert.equal(seen.filter(x=>x[0]==='rework').length,1);
 c=submitted.data;
 assert.equal((await send('cancel','POST',{version:c.version},'a',{...headers,'x-board-request':undefined})).status,403);
 assert.ok(!seen.some(x=>x[0]==='cancel'));assert.equal((await send('cancel','POST',{version:c.version})).status,409);
 assert.equal(seen.filter(x=>x[0]==='cancel').length,1);
 assert.equal(store.list('a')[0].comments.length,1);
});


test('linked agent task tool exposes title and optional prompt, never hidden description, legacy priority or another session/workspace',t=>{
 const store=setup(t);
 const mine=store.create('w',{title:'Mine',description:'Historical hidden desc',executionPrompt:'Visible Prompt',priority:'high',sessionId:'s',checklist:[{text:'Check',done:false}]});
 store.create('w',{title:'Another session',description:'other private',sessionId:'s2'});
 assert.throws(()=>store.create('other',{title:'Other project duplicate',sessionId:'s'}),{status:409});
 const other=store.create('other',{title:'Other project',sessionId:'foreign'});
 // Existing duplicate data is retained, but the passive tool is workspace
 // scoped: even a previous-version duplicate must not expose another card.
 historicalLink(store,'other',other.id,'s');
 const rows=linkedTaskView(store,'w','s');
 assert.deepEqual(rows,[{id:mine.id,title:'Mine',executionPrompt:'Visible Prompt',status:'todo',version:1,checklist:mine.checklist}]);
 assert.equal(store.list('w').find(c=>c.id===mine.id).description,'Historical hidden desc');
 assert.equal(store.list('w').find(c=>c.id===mine.id).priority,'high');
 assert.ok(!rows.some(c=>Object.hasOwn(c,'priority')));
});


test('owner watch sends fixed post-commit invalidations; conditional state checks task, workspace and session metadata without full unchanged history',async t=>{
 const store=setup(t),watch=createBoardWatch(store);
 t.after(()=>watch.close());
 let title='Workspace A',sessionTitle='Session A';
 const w={id:'w',get title(){return title;},getSessionHeaders:()=>[{id:'s',origin:'human'}]};
 const owner={principal:{kind:'owner'},signal:new AbortController().signal};
 const ctx={logger:{warn(){}},webServer:{getOrigin:()=> 'http://127.0.0.1:4317'},
  workspaceRegistry:{list:()=>[w],get:id=>id==='w'?w:undefined,archivedSessionIds:[]},
  sessions:{get:()=>undefined},sessionProjections:{getProjectionsFromCache:()=>({values:{title:sessionTitle}})}};
 const run=boardHandler(ctx,store,{synchronize:async()=>{}},watch),base='/studio-taskboard-api/';
 const headers={host:'127.0.0.1:4317','sec-fetch-site':'same-origin','x-board-watch':'local'};
 async function get(path,head=headers,peer=owner){
  const req={url:base+path,method:'GET',headers:head};
  class Response extends EventEmitter{
    constructor(){super();this.frames=[];this.writableEnded=false;this.destroyed=false;}
    writeHead(status,h){this.status=status;this.headers=h;}
    write(frame){this.frames.push(frame);return true;}
    end(body){this.writableEnded=true;if(body)this.data=JSON.parse(body);this.emit('close');}
  }
  const res=new Response();
  await run(req,res,peer);
  return res;
 }
 assert.equal((await get('watch',headers,null)).status,403);
 assert.equal((await get('watch',{...headers,'x-board-watch':undefined})).status,403);
 assert.equal((await get('watch',{...headers,origin:'http://other.invalid'})).status,403);
 assert.equal((await get('watch',{...headers,'sec-fetch-site':'cross-site'})).status,403);
 const stream=await get('watch');
 assert.equal(stream.status,200);assert.match(stream.headers['Content-Type'],/text\/event-stream/);
 assert.deepEqual(stream.frames,['data: change\n\n']);
 const first=(await get('state')).data;
 assert.ok(/^[0-9a-f]{64}$/.test(first.revision));
 const originalListAll=store.listAll.bind(store);
 store.listAll=()=>{throw Error('unchanged request unexpectedly loaded histories');};
 assert.deepEqual((await get('state?known='+first.revision)).data,{unchanged:true,revision:first.revision});
 store.listAll=originalListAll;
 const a=store.create('w',{title:'Private task',sessionId:'s'});
 assert.deepEqual(stream.frames,['data: change\n\n','data: change\n\n']);
 const next=(await get('state?known='+first.revision)).data;
 assert.notEqual(next.revision,first.revision);assert.equal(next.cards[0].id,a.id);
 store.update('w',a.id,{version:a.version,title:a.title});
 assert.equal(stream.frames.length,2);
 title='Renamed workspace';
 const renamed=(await get('state?known='+next.revision)).data;
 assert.notEqual(renamed.revision,next.revision);assert.equal(renamed.cards[0].workspaceTitle,title);
 sessionTitle='Renamed conversation';
 const session=(await get('state?known='+renamed.revision)).data;
 assert.notEqual(session.revision,renamed.revision);assert.equal(session.sessions[0].title,sessionTitle);
 const updated=store.update('w',a.id,{version:a.version,title:'New title'});
 assert.equal(stream.frames.length,3);
 store.remove('w',a.id,{version:updated.version});assert.equal(stream.frames.length,4);
 const removed=(await get('state?known='+session.revision)).data;
 assert.deepEqual(removed.cards,[]);
 stream.emit('close');store.create('w',{title:'After disconnect'});
 assert.equal(stream.frames.length,4);assert.ok(stream.frames.every(x=>x==='data: change\n\n'));
});


test('renamed package rejects legacy dependency, selected bundle or startup layer before touching the dedicated DB',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'dsh-taskboard-rename-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const manifest=(extra={})=>({dependencies:{'dsh-taskboard':'1.0.16'},dsh:{profile:{bundles:['dsh-taskboard']}},...extra});
 const save=value=>writeFileSync(join(dir,'package.json'),JSON.stringify(value));
 save(manifest());
 assert.equal(name,'dsh-taskboard');
 assert.deepEqual(await checkRenameProfile({dir,startedBundles:['dsh-taskboard']}),{ready:true,profile:dir});
 for(const [value,startedBundles] of [
  [manifest({dependencies:{'dsh-taskboard':'1.0.16','dsh-taskboard-studio':'1.0.15'}}),['dsh-taskboard']],
  [manifest({dsh:{profile:{bundles:['dsh-taskboard-studio','dsh-taskboard']}}}),[]],
  [manifest(),new Set(['dsh-taskboard-studio'])],
 ]) {
  save(value);
  const status=await checkRenameProfile({dir,startedBundles});
  assert.equal(status.ready,false);assert.match(status.reason,/卸载旧插件/);
  for(const runtimeVersion of ['0.4.0-rc.1','0.4.0-rc.2']){
  const registered=[],warnings=[];
  const ctx={profileContext:{dir,startedBundles,runtimeVersion},
    webServer:{getOrigin:()=> 'http://127.0.0.1:4317',register:r=>registered.push(r)},
    logger:{warn:note=>warnings.push(note)},effect:fn=>fn()};
  await apply(ctx);
  assert.equal(registered.length,1);assert.equal(registered[0].path,'/dsh-taskboard-package-status');
  assert.equal(warnings.length,1);assert.ok(!existsSync(join(dir,'taskboard-studio-data')));
  const owner={principal:{kind:'owner'},signal:new AbortController().signal};
  async function statusCall(peer,host='127.0.0.1:4317'){
    const req={method:'GET',headers:{host}},out={};
    const res={writeHead(s){out.status=s;},end(body){out.body=JSON.parse(body);}};
    await registered[0].handler(req,res,peer);return out;
  }
  assert.deepEqual(await statusCall(owner),{status:200,body:{ready:false,reason:status.reason}});
  assert.equal((await statusCall(null)).status,403);
  assert.equal((await statusCall(owner,'other.invalid:4317')).status,403);
  }
 }
 const own=join(dir,'taskboard-studio-data'),other=join(dir,'other-third-party-data');
 mkdirSync(own);mkdirSync(other);
 writeFileSync(join(own,'board.sqlite'),'KEEP OUR OLD DATA');
 writeFileSync(join(other,'dsh-taskboard.json'),'DO NOT READ OR MIGRATE');
 save(manifest({dependencies:{'dsh-taskboard':'1.0.16','dsh-taskboard-studio':'1.0.15'}}));
 assert.equal((await checkRenameProfile({dir})).ready,false);
 assert.equal(readFileSync(join(own,'board.sqlite'),'utf8'),'KEEP OUR OLD DATA');
 assert.equal(readFileSync(join(other,'dsh-taskboard.json'),'utf8'),'DO NOT READ OR MIGRATE');
 writeFileSync(join(dir,'package.json'),'broken');
 assert.equal((await checkRenameProfile({dir})).ready,false);
 save(manifest());
 assert.equal((await checkRenameProfile({dir,startedBundles:'dsh-taskboard-studio'})).ready,false);
});

test('Task-only DELETE is owner-local and rejects old true option, caller-supplied session ID and wrong workspace',async t=>{
 const store=setup(t), owner={principal:{kind:'owner'},signal:new AbortController().signal};
 const origin='http://127.0.0.1:4317', ws={id:'wa',title:'A',getSessionHeaders:()=>[{id:'sa',origin:'human'}]},other={id:'wb',title:'B',getSessionHeaders:()=>[]};
 const observed=[];
 const ctx={...idleJournal(['sa'],observed),logger:{warn(){}},webServer:{getOrigin:()=>origin},workspaceRegistry:{list:()=>[ws,other],get:id=>[ws,other].find(w=>w.id===id),archivedSessionIds:[]},sessionProjections:{}};
 const run=boardHandler(ctx,store),card=store.create('wa',{title:'Delete',sessionId:'sa'});
 const headers={host:'127.0.0.1:4317',origin,'x-board-request':'local','content-type':'application/json'};
 async function send(body,workspace='wa',h=headers,peer=owner){
   let result; const req={url:'/studio-taskboard-api/cards/'+card.id+'?workspace='+workspace,method:'DELETE',headers:h,async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(body));}};
   await run(req,{writeHead(status){result={status};},end(s){result.data=JSON.parse(s);}},peer);
   return result;
 }
 const checked={version:1,deleteSession:true};
 assert.equal((await send(checked,'wa',headers,null)).status,403);
 assert.equal((await send(checked,'wa',{...headers,origin:'https://foreign.invalid'})).status,403);
 assert.equal((await send(checked,'wa',{...headers,'x-board-request':undefined})).status,403);
 assert.equal((await send({version:1},'wb')).status,404);
 assert.equal((await send(checked)).status,400);
 assert.equal((await send({...checked,sessionId:'sa'})).status,400);
 assert.equal((await send({version:1,deleteSession:'yes'})).status,400);
 assert.deepEqual(store.list('wa').map(c=>[c.id,c.version,c.sessionId]),[[card.id,1,'sa']]);
 assert.deepEqual(observed,[],'denied requests must not read actual sessions');
 const accepted=await send({version:1,deleteSession:false});
 assert.equal(accepted.status,200);assert.deepEqual(accepted.data,{deleted:true,sessionDeleted:false});
 assert.equal(store.list('wa').length,0);
 assert.deepEqual(observed,[['read','sa'],['projections','sa']],'only cold passive session proof; no session mutation');
 assert.deepEqual(ws.getSessionHeaders(),[{id:'sa',origin:'human'}]);
});

test('legacy shared binding is visible, passively protected while busy or pending, and permits only explicitly confirmed card cleanup',async t=>{
 const store=setup(t), owner={principal:{kind:'owner'},signal:new AbortController().signal};
 const origin='http://127.0.0.1:4317',ws={id:'wa',title:'A',getSessionHeaders:()=>[{id:'sa',origin:'human'}]};
 const observed=[];
 const ctx={...idleJournal(['sa'],observed),logger:{warn(){}},webServer:{getOrigin:()=>origin},
  workspaceRegistry:{list:()=>[ws],get:id=>id==='wa'?ws:undefined,archivedSessionIds:[]},sessionProjections:{}};
 let running=false,queued=[],pending=[],questionActive=[],cursor=17,bump=false;
 ctx.sessionController.state=async({sessionId})=>{
  assert.equal(sessionId,'sa');observed.push(['state',sessionId]);
  return {cursor:bump?cursor++:cursor,running,queue:queued,pendingInput:pending};
 };
 ctx.sessionController.projections=async({sessionId})=>{
  assert.equal(sessionId,'sa');observed.push(['projections',sessionId]);
  return {asOfSeq:cursor,values:{userQuestions:{active:questionActive,settled:[]}}};
 };
 const a=store.create('wa',{title:'Original task',sessionId:'sa'});
 const b=store.create('wa',{title:'Previous version duplicate'});
 historicalLink(store,'wa',b.id,'sa');
 const run=boardHandler(ctx,store),headers={host:'127.0.0.1:4317',origin,'x-board-request':'local','content-type':'application/json'};
 async function send(path,method='GET',body,h=headers,peer=owner){
   let result; const req={url:'/studio-taskboard-api/'+path+'?workspace=wa',method,headers:h,async *[Symbol.asyncIterator](){if(body!==undefined)yield Buffer.from(JSON.stringify(body));}};
   await run(req,{writeHead(status){result={status};},end(s){result.data=JSON.parse(s);}},peer);
   return result;
 }
 let response=await send('state');
 assert.equal(response.status,200);
 assert.equal(response.data.cards.length,2);assert.ok(response.data.cards.every(c=>c.sessionShared===true));
 assert.equal(response.data.sessions[0].sessionShared,true);assert.equal(response.data.sessions[0].boundCount,2);
 assert.equal(response.data.sessions[0].boundCardId,null);
 const cardPath='cards/'+b.id,initial=store.list('wa').map(c=>[c.id,c.version,c.sessionId,c.status]);
 assert.equal((await send(cardPath+'/start','POST',{version:1})).status,409);
 assert.equal((await send(cardPath+'/cancel','POST',{version:1})).status,409);
 assert.equal((await send('cards','POST',{title:'New duplicate',sessionId:'sa'})).status,409);
 running=true;
 assert.equal((await send(cardPath,'DELETE',{version:1})).status,409);
 assert.equal((await send(cardPath,'PATCH',{version:1,sessionId:null})).status,409);
 running=false;queued=[{id:'queued'}];
 assert.equal((await send(cardPath,'DELETE',{version:1})).status,409);
 queued=[];pending=['question'];
 assert.equal((await send(cardPath,'DELETE',{version:1})).status,409);
 pending=[];questionActive=[{callId:'pending-native'}];
 assert.equal((await send(cardPath,'DELETE',{version:1})).status,409);
 questionActive=[];bump=true;
 assert.equal((await send(cardPath,'DELETE',{version:1})).status,409);
 bump=false;
 assert.deepEqual(store.list('wa').map(c=>[c.id,c.version,c.sessionId,c.status]),initial);
 assert.equal((await send(cardPath,'DELETE',{version:2})).status,409);
 assert.deepEqual(store.list('wa').map(c=>[c.id,c.version,c.sessionId,c.status]),initial);
 assert.equal((await send(cardPath,'DELETE',{version:1,deleteSession:true})).status,400);
 const removed=await send(cardPath,'DELETE',{version:1});
 assert.equal(removed.status,200,JSON.stringify(removed.data));assert.deepEqual(removed.data,{deleted:true,sessionDeleted:false});
 assert.equal(store.list('wa').length,1);assert.equal(store.list('wa')[0].id,a.id);
 assert.ok(store.list('wa')[0].sessionTrack?.sharedCutoff===true);
 assert.ok(store.list('wa')[0].sessionTrack?.baselineSeq>=17);
 assert.deepEqual(ws.getSessionHeaders(),[{id:'sa',origin:'human'}]);
 // Same session is now unique; the formerly shared history was not adopted
 // as a known turn and the surviving task retains the original todo status.
 response=await send('state');assert.equal(response.status,200);
 assert.equal(response.data.cards[0].status,'todo');assert.equal(response.data.cards[0].sessionShared,false);
 assert.equal(response.data.sessions[0].boundCardId,a.id);
 assert.equal(response.data.sessions[0].boundCount,1);
 assert.ok(observed.every(([method,id])=>['state','projections','read'].includes(method)&&id==='sa'));
});

test('only the two explicitly supported host releases pass the exact runtime gate', async ()=>{
 const manifest=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
 const versions=['0.4.0-rc.1','0.4.0-rc.2'];
 assert.equal(manifest.engines.dsh,versions.join(' || '));
 assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-tools'],manifest.engines.dsh);
 for(const runtimeVersion of ['0.4.0-alpha.3','0.4.0-rc.3','0.4.0','0.4.1-alpha.1','0.4.0-rc.2-other',undefined]){
  const ctx={profileContext:{runtimeVersion},effect(){assert.fail('Unsupported version registered routes or tools');}};
  await assert.rejects(apply(ctx),/仅支持已验证的 DSH 0.4.0-rc.1 和 0.4.0-rc.2/);
 }
});

test('Token usage is independent owner-local GET only; workspace and card/execution state are not read or mutated',async t=>{
 const store=setup(t), origin='http://127.0.0.1:4317', owner={principal:{kind:'owner'},signal:new AbortController().signal};
 let reads=0;
 const ctx={logger:{warn(){}},webServer:{getOrigin:()=>origin},get workspaceRegistry(){assert.fail('usage must not enumerate board projects');}};
 const execution={synchronize(){assert.fail('usage must not synchronize execution');}};
 const value={scope:'retained-profile-sessions',status:'loading',today:null,total:null};
 const run=boardHandler(ctx,store,execution,null,{read(){reads++;return value;}});
 const headers={host:'127.0.0.1:4317'};
 async function invoke(peer=owner,h=headers,method='GET',suffix='?workspace=ignored'){
  let result;
  await run({url:'/studio-taskboard-api/usage'+suffix,method,headers:h},
   {writeHead(status){result={status};},end(body){result.data=JSON.parse(body);}},peer);
  return result;
 }
 assert.equal((await invoke(null)).status,403);
 assert.equal((await invoke(owner,{host:'evil.invalid:4317'})).status,403);
 assert.equal((await invoke(owner,{...headers,origin:'https://foreign.invalid'})).status,403);
 assert.equal((await invoke(owner,{...headers,'sec-fetch-site':'cross-site'})).status,403);
 assert.equal((await invoke(owner,headers,'POST')).status,405);
 assert.equal(reads,0);
 assert.deepEqual(await invoke(),{status:200,data:value});
 assert.deepEqual(await invoke(owner,{...headers,'sec-fetch-site':'same-origin'}),{status:200,data:value});
 assert.equal(reads,2);
 assert.deepEqual(store.listAll(),[]);
});

test('detailed analytics is independently gated by owner, local request marker and exact same origin',async t=>{
 const store=setup(t),origin='http://127.0.0.1:4317',owner={principal:{kind:'owner'},signal:new AbortController().signal};
 let reads=0;
 const ctx={logger:{warn(){}},webServer:{getOrigin:()=>origin},get workspaceRegistry(){assert.fail('route must not access cards/workspaces');}};
 const execution={synchronize(){assert.fail('analysis route must not synchronize execution');}};
 const value={scope:'retained-profile-sessions',status:'loading',analytics:{status:'loading',periods:{today:null,total:null},days:[]}};
 const run=boardHandler(ctx,store,execution,null,{read(){assert.fail('base meter route not used');},readAnalytics(){reads++;return value;}});
 const headers={host:'127.0.0.1:4317','x-board-analytics':'local'};
 async function invoke(peer=owner,h=headers,method='GET'){
  let result;
  await run({url:'/studio-taskboard-api/analytics?workspace=ignored',headers:h,method},
   {writeHead(status){result={status};},end(body){result.data=JSON.parse(body);}},peer);
  return result;
 }
 assert.equal((await invoke(null)).status,403);
 assert.equal((await invoke(owner,{host:headers.host})).status,403);
 assert.equal((await invoke(owner,{...headers,origin:'https://foreign.invalid'})).status,403);
 assert.equal((await invoke(owner,{...headers,'sec-fetch-site':'cross-site'})).status,403);
 assert.equal((await invoke(owner,{...headers,host:'external.invalid:4317'})).status,403);
 assert.equal((await invoke(owner,headers,'POST')).status,405);
 assert.equal(reads,0);
 assert.deepEqual(await invoke(),{status:200,data:value});
 assert.deepEqual(await invoke(owner,{...headers,'sec-fetch-site':'same-origin',origin}),{status:200,data:value});
 assert.equal(reads,2);assert.deepEqual(store.listAll(),[]);
});


test('selected analytics day is range-checked before reading, remains owner-local and retains explicit identity on fallback', async t=>{
 const store=setup(t),origin='http://127.0.0.1:4317',owner={principal:{kind:'owner'},signal:new AbortController().signal};
 const now=new Date(2024,2,10,12).getTime(),seen=[];
 const ctx={logger:{warn(){}},webServer:{getOrigin:()=>origin}};
 const usage={clock:()=>now,readAnalytics(day){seen.push(day);if(day==='2024-03-09')throw Error('analysis unavailable');
  return {analytics:{selectedDay:{day,status:'ready',usage:{totalTokens:0},details:null}}};}};
 const run=boardHandler(ctx,store,{},null,usage);
 const headers={host:'127.0.0.1:4317','x-board-analytics':'local'};
 async function invoke(query,peer=owner,h=headers,method='GET'){
  let result;
  await run({url:'/studio-taskboard-api/analytics'+query,headers:h,method},
   {writeHead(status){result={status};},end(body){result.data=JSON.parse(body);}},peer);
  return result;
 }
 for(const bad of ['?day=2024-02-30','?day=2023-02-29','?day=2024-03-11','?day=2023-03-10','?day=','?day=2024-2-29','?day=2024-02-29&day=2024-02-29','?day=2024-02-29T00%3A00%3A00Z'])
  assert.equal((await invoke(bad)).status,400,bad);
 assert.equal((await invoke('?day=2024-02-29',null)).status,403);
 assert.equal((await invoke('?day=2024-02-29',owner,{...headers,origin:'https://foreign.invalid'})).status,403);
 assert.equal((await invoke('?day=2024-02-29',owner,{host:headers.host})).status,403);
 assert.equal((await invoke('?day=2024-02-29',owner,headers,'POST')).status,405);
 assert.deepEqual(seen,[]);
 const leap=await invoke('?day=2024-02-29');assert.equal(leap.status,200);assert.deepEqual(leap.data.analytics.selectedDay,
  {day:'2024-02-29',status:'ready',usage:{totalTokens:0},details:null});
 const fallback=await invoke('?day=2024-03-09');assert.equal(fallback.status,200);assert.deepEqual(fallback.data.analytics.selectedDay,
  {day:'2024-03-09',status:'unknown',usage:null,details:null});
 assert.deepEqual(seen,['2024-02-29','2024-03-09']);assert.deepEqual(store.listAll(),[]);
});
