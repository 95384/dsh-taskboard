import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BoardStore} from '../store.mjs';
import {BoardExecution,executionProof} from '../execution.mjs';

const selected={provider:'local',model:'mock',reasoningEffort:'high'};
const msg=id=>({content:[{type:'text',text:'Task'}],source:{kind:'user',rpcId:id}});
const ev=(type,data)=>({type,data});
const log=(id,kind='completed',route=selected)=>[
 ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:0,inserted:[msg(id)]}),
 ev('turn/start',{turn:7}),ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]}),
 ev('user/message',msg(id)),ev('request/header',{header:{config:route}}),
 ev('assistant/message',{turn:7,step:0,message:{}}),ev('turn/end',{turn:7,reason:{kind}}),
];
test('only the exact request plus actual selected-model response and successful turn proves review',()=>{
 const e={id:'a',actualModelSelection:selected};
 for(const kind of ['error','blocked','max-tokens'])assert.equal(executionProof(log('a',kind),e).terminal,'failed');
 assert.equal(executionProof(log('a','aborted'),e).terminal,'canceled');
 assert.equal(executionProof(log('a','interrupted'),e).terminal,'uncertain');
 assert.equal(executionProof(log('elsewhere'),e).terminal,null);
 assert.equal(executionProof(log('a'),e).terminal,'finished');
 assert.equal(executionProof(log('a','completed',{...selected,reasoningEffort:'low'}),e).terminal,'failed');
 assert.equal(executionProof(log('a').filter(x=>x.type!=='assistant/message'),e).terminal,'failed');
 assert.equal(executionProof(log('a').filter(x=>x.type!=='request/header'),e).terminal,'failed');
 const acceptedOnly=executionProof(log('a').slice(0,1),e);assert.equal(acceptedOnly.queued,true);assert.equal(acceptedOnly.terminal,null);
 const cancelled=executionProof([log('a')[0],ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[],outcome:'canceled'})],e);assert.equal(cancelled.terminal,'canceled');
 const later=executionProof([...log('a','error'),...log('elsewhere')],e);assert.equal(later.terminal,'failed');
});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'board-execution-'));
 const store=new BoardStore(dir);
 let current={provider:'local',model:'mock',reasoningEffort:'low'},routeAllowed=true,hold=false;
 const sessions=new Map(),agents=new Map(),headers=[],calls=[];
 const ws={id:'w',getSessionHeaders:()=>headers};
 const ctx={workspaceRegistry:{get:id=>id==='w'?ws:null,archivedSessionIds:[]},sessions,agents,
  sessionQuery:{readSession:async id=>({events:sessions.get(id).snapshotEvents()})},
  llm:{isModelInCatalog:async()=>routeAllowed,resolveCallConfig:async x=>({...x,reasoningEffort:x.reasoningEffort??'low'})},
  sessionController:{
   async create({workspaceId,sessionId}){assert.equal(workspaceId,'w');headers.push({id:sessionId,origin:'human'});const events=[];sessions.set(sessionId,{id:sessionId,events,snapshotEvents:()=>events});agents.set(sessionId,{id:sessionId,status:'idle',inbox:{nextTurn:[],nextStep:[]},model:{current:()=>current,select:x=>{current=x;}}});return {sessionId};},
   async resolveAgent(sid){return {agent:agents.get(sid)};},
   async prompt(payload){calls.push(payload);const s=sessions.get(payload.sessionId);s.events.push(...log(payload.requestId).map((x,i)=>({...x,seq:i})).slice(0,1));if(hold)throw Error('ack lost');return {accepted:true};}
  }};
 const engine=new BoardExecution(ctx,store);
 t.after(()=>{engine.close();store.close();rmSync(dir,{recursive:true,force:true});});
 return {store,engine,calls,sessions,agents,disableModel:()=>{routeAllowed=false;},lostAck:()=>{hold=true;}};
}
test('explicit start binds real session fixture, applies local selection, deduplicates, verifies waiting/review and rework',async t=>{
 const {store,engine,calls,sessions,agents}=fixture(t);
 let c=store.create('w',{title:'Test',description:'Work',executionPrompt:'Use exact text  ',checklist:[{text:'Do not send this',done:false}],modelSelection:selected});
 assert.equal(calls.length,0);
 await engine.synchronize();assert.equal(calls.length,0);
 const first=engine.start('w',c.id,{version:c.version});
 await assert.rejects(engine.start('w',c.id,{version:c.version}),{status:409});
 c=await first;
 assert.equal(c.execution.phase,'submitted');assert.deepEqual(c.execution.actualModelSelection,selected);
 assert.equal(calls.length,1);assert.equal(calls[0].requestId,c.execution.id);
 assert.equal(calls[0].sessionId,c.sessionId);
 assert.deepEqual(calls[0].content,[{type:'text',text:'Test\n\nWork\n\nUse exact text  '}]);
 const s=sessions.get(c.sessionId),a=agents.get(c.sessionId);
 a.status='running';
 const data=log(c.execution.id).map((x,i)=>({...x,seq:i}));
 s.events.push(...data.slice(1,4));engine.onClaim({agent:a,message:msg(c.execution.id),turn:7});
 engine.onPause({agent:a,id:'wait'});c=store.list('w')[0];assert.equal(c.execution.phase,'waiting');
 engine.onResume({agent:a,id:'wait'});assert.equal(store.list('w')[0].execution.phase,'running');
 s.events.push(...data.slice(4));engine.onSessionEvent(s,data.at(-1));a.status='idle';
 c=store.list('w')[0];assert.equal(c.status,'review');assert.equal(c.execution.phase,'finished');
 const old=c.execution.id,sessionId=c.sessionId;
 c=store.update('w',c.id,{version:c.version,status:'doing',executionPrompt:'New user instruction'});
 assert.equal(calls.length,1);
 c=await engine.start('w',c.id,{version:c.version});
 assert.equal(calls.length,2);assert.notEqual(c.execution.id,old);assert.equal(c.sessionId,sessionId);
 assert.deepEqual(calls[1].content,[{type:'text',text:'Test\n\nWork\n\nNew user instruction'}]);
});
test('unavailable route does not send; retry is explicit',async t=>{
 const {store,engine,calls,disableModel}=fixture(t);
 let c=store.create('w',{title:'Test',modelSelection:selected});disableModel();
 c=await engine.start('w',c.id,{version:c.version});assert.equal(c.execution.phase,'failed');assert.equal(calls.length,0);
 await assert.rejects(engine.start('w',c.id,{version:c.version}),{status:409});
});
test('lost acknowledgement and passive sync never resend; accepted request cannot append again',async t=>{
 const {store,engine,calls,lostAck}=fixture(t);lostAck();
 let c=store.create('w',{title:'Test',modelSelection:selected});
 c=await engine.start('w',c.id,{version:c.version});
 assert.equal(calls.length,1);
 await engine.synchronize();
 c=store.list('w')[0];assert.equal(c.execution.phase,'uncertain');assert.equal(calls.length,1);
 c=await engine.start('w',c.id,{version:c.version,resume:true});assert.equal(calls.length,1);
});
