import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {BoardStore} from '../store.mjs';
import {BoardExecution,executionProof,exclusiveTaskTurn} from '../execution.mjs';

const selected={provider:'local',model:'mock',reasoningEffort:'high'};
const msg=id=>({id:'message-'+id,role:'user',content:[{type:'text',text:'Task'}],source:{kind:'user',rpcId:id}});
const ev=(type,data)=>({type,data});
const log=(id,kind='completed',route=selected)=>[
 ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:0,inserted:[msg(id)]}),
 ev('turn/start',{turn:7}),ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]}),
 {...ev('user/message',msg(id)),surfaceOp:'append'},ev('request/header',{header:{config:route}}),
 {...ev('assistant/message',{turn:7,step:0,message:{role:'assistant',source:{kind:'model',provider:route.provider,model:route.model},content:[{type:'text',text:'Fixture result'}]}}),surfaceOp:'append'},ev('turn/end',{turn:7,reason:{kind}}),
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
 const sessions=new Map(),agents=new Map(),headers=[],calls=[],cancelCalls=[],queueCalls=[];
 const ws={id:'w',getSessionHeaders:()=>headers};
 const ctx={workspaceRegistry:{get:id=>id==='w'?ws:null,archivedSessionIds:[]},sessions,agents,
  sessionQuery:{readSession:async id=>({events:sessions.get(id).snapshotEvents()})},
  llm:{isModelInCatalog:async()=>routeAllowed,resolveCallConfig:async x=>({...x,reasoningEffort:x.reasoningEffort??'low'})},
  sessionController:{
   async create({workspaceId,sessionId}){assert.equal(workspaceId,'w');headers.push({id:sessionId,origin:'human'});const events=[];sessions.set(sessionId,{id:sessionId,events,snapshotEvents:()=>events});agents.set(sessionId,{id:sessionId,status:'idle',inbox:{nextTurn:[],nextStep:[]},model:{current:()=>current,select:x=>{current=x;}}});return {sessionId};},
   async resolveAgent(sid){return {agent:agents.get(sid)};},
   cancel(payload){cancelCalls.push(payload);return {accepted:true};},
   async updateQueue(payload){queueCalls.push(payload);return {accepted:true};},
   async prompt(payload){calls.push(payload);const s=sessions.get(payload.sessionId);s.events.push({...log(payload.requestId)[0],seq:s.events.length,time:Date.now()});if(hold)throw Error('ack lost');return {accepted:true};}
  }};
 const engine=new BoardExecution(ctx,store);
 t.after(()=>{engine.close();store.close();rmSync(dir,{recursive:true,force:true});});
 return {dir,store,engine,calls,sessions,agents,cancelCalls,queueCalls,disableModel:()=>{routeAllowed=false;},enableModel:()=>{routeAllowed=true;},lostAck:()=>{hold=true;}};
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
 assert.deepEqual(calls[0].content,[{type:'text',text:'Test\n\nUse exact text  '}]);
 assert.equal(c.description,'Work');
 const s=sessions.get(c.sessionId),a=agents.get(c.sessionId);
 a.status='running';
 const data=log(c.execution.id).map((x,i)=>({...x,seq:i}));
 s.events.push(...data.slice(1,4));engine.onClaim({agent:a,message:msg(c.execution.id),turn:7});
 engine.onPause({agent:a,id:'wait'});c=store.list('w')[0];assert.equal(c.execution.phase,'waiting');
 engine.onResume({agent:a,id:'wait'});assert.equal(store.list('w')[0].execution.phase,'running');
 s.events.push(...data.slice(4));engine.onSessionEvent(s,data.at(-1));a.status='idle';engine.onAgentStatus({agent:a,status:'idle'});
 c=store.list('w')[0];assert.equal(c.status,'review');assert.equal(c.execution.phase,'finished');
 const old=c.execution.id,sessionId=c.sessionId;
 assert.throws(()=>store.update('w',c.id,{version:c.version,status:'doing'}),{status:409});
 await assert.rejects(engine.start('w',c.id,{version:c.version}),{status:409});
 await assert.rejects(engine.rework('w',c.id,{version:c.version,feedback:' \n '}),{status:400});
 assert.equal(calls.length,1);
 const feedback='  New user instruction\nOnly feedback here  ';
 const v=c.version;
 const rework=engine.rework('w',c.id,{version:v,feedback});
 await assert.rejects(engine.rework('w',c.id,{version:v,feedback}),{status:409});
 c=await rework;
 assert.equal(calls.length,2);assert.notEqual(c.execution.id,old);assert.equal(c.sessionId,sessionId);
 assert.deepEqual(calls[1].content,[{type:'text',text:feedback}]);
 assert.equal(calls[1].sessionId,sessionId);
 assert.equal(c.comments.length,1);
 assert.equal(c.comments[0].attemptId,c.execution.id);
 assert.equal(c.comments[0].id,c.execution.feedbackId);
 assert.equal(c.comments[0].text,feedback);
 await assert.rejects(engine.rework('w',c.id,{version:v,feedback}),{status:409});
 assert.equal(calls.length,2);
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
 c=store.list('w')[0];assert.equal(c.execution.phase,'running');assert.equal(c.execution.sessionProgress.kind,'queued');assert.equal(calls.length,1);
 await assert.rejects(engine.start('w',c.id,{version:c.version,resume:true}),{status:409});assert.equal(calls.length,1);
});


const ownSurface=(type,data)=>({...ev(type,data),surfaceOp:'append'});
const ownStart=(id)=>[
 ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:0,inserted:[msg(id)]}),
 ev('turn/start',{turn:7}),
 ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]}),
 ownSurface('user/message',msg(id)),
 ev('request/header',{header:{config:selected}}),
];
const assistant=(text,extra={})=>ownSurface('assistant/message',{turn:7,step:0,message:{role:'assistant',source:{kind:'model',provider:selected.provider,model:selected.model},content:[
 {type:'reasoning',text:'Private reasoning sentinel'},
 {type:'text',text},
 {type:'tool-call',arguments:'Private tool arguments sentinel'}
]},...extra});
const seq=events=>events.map((e,i)=>({...e,seq:i,time:Date.now()+i+1}));
const doneEvent=kind=>ev('turn/end',{turn:7,reason:{kind}});
test('real final visible responses only, never reasoning/tool args or replaced message; later real input in same session belongs to task',async t=>{
 const {store,engine,sessions,agents}=fixture(t);
 let c=store.create('w',{title:'Task',modelSelection:selected});
 c=await engine.start('w',c.id,{version:c.version});
 const s=sessions.get(c.sessionId),a=agents.get(c.sessionId);
 const messages=[...ownStart(c.execution.id),assistant('Earlier interim output'),assistant('Final visible response\nWith validation',{step:2}),
  {...assistant('Compaction replacement'),surfaceOp:{op:'replace',startSeq:2,endSeq:3}},doneEvent('completed'),
  ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:0,inserted:[msg('manual')]}),ev('turn/start',{turn:8}),ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]}),ownSurface('user/message',msg('manual')),ev('request/header',{header:{config:selected}}),assistant('Manual continuation result',{turn:8}),ev('turn/end',{turn:8,reason:{kind:'completed'}})];
 s.events.splice(0,s.events.length,...seq(messages));a.status='idle';
 engine.onSessionEvent(s,messages.at(-1));
 c=store.list('w')[0];
 assert.equal(c.execution.phase,'finished');assert.equal(c.status,'review');
 assert.equal(c.handoffs.length,2);
 assert.equal(c.handoffs[1].text,'Manual continuation result');
 assert.equal(c.comments.find(x=>x.kind==='session-user').messageId,'message-manual');
 assert.equal(c.handoffs[0].text,'Final visible response\nWith validation');
 assert.equal(c.handoffs[0].attemptId,c.execution.id);
 assert.equal((await engine.detail('w',c.id)).handoffs.length,2);
 // Explicit inspection of a legacy finished card is a passive exact log read;
 // old assistant text is archived without dispatch.
});
test('legacy completed card can recover final real text on detail inspection, once, without sending',async t=>{
 const {store,engine,calls,sessions}=fixture(t);
 let c=store.create('w',{title:'Legacy',modelSelection:selected});
 c=await engine.start('w',c.id,{version:c.version});
 const s=sessions.get(c.sessionId);
 s.events.splice(0,s.events.length,...seq([...ownStart(c.execution.id),assistant('Actual legacy reply'),doneEvent('completed')]).map(e=>({...e,time:Date.now()-60000+e.seq})));
 c=store.recordExecutionTurn('w',c.id,c.execution.id,7);
 c=store.setExecutionPhase('w',c.id,c.execution.id,'finished');
 assert.equal(c.handoffs.length,0);
 c=await engine.detail('w',c.id);
 assert.equal(c.handoffs[0].text,'Actual legacy reply');assert.equal(c.execution.sessionProgress,undefined);assert.equal(c.status,'review');assert.equal(calls.length,1);
 const again=await engine.detail('w',c.id);assert.deepEqual(again.handoffs,c.handoffs);assert.equal(again.version,c.version);
});
test('exclusive cancellation proof rejects another claimed input even before its user/message event',()=>{
 const e={id:'own',turn:7};
 assert.equal(exclusiveTaskTurn(ownStart('own'),e).active,true);
 const mixed=[
  ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:0,inserted:[msg('own'),msg('manual-other')]}),
  ev('turn/start',{turn:7}),
  ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:2,inserted:[]}),
  ownSurface('user/message',msg('own')),
 ];
 assert.equal(exclusiveTaskTurn(mixed,e).active,false);
 assert.equal(exclusiveTaskTurn([...ownStart('own'),ownSurface('user/message',msg('unrelated'))],e).active,false);
 assert.equal(exclusiveTaskTurn([...ownStart('own'),doneEvent('completed')],e).active,false);
 assert.equal(exclusiveTaskTurn(ownStart('own').filter(x=>x.type!=='user/message'),e).active,false);
 assert.equal(exclusiveTaskTurn(ownStart('different'),e).active,false);
 assert.equal(exclusiveTaskTurn([...ownStart('own'),ev('agent/inbox/spliced',{target:'next-step',start:2,removedCount:5,inserted:[]})],e).active,false);
});
test('cancel exact live owned turn only: ack cannot mark canceled; durable abort and no duplicate cancellation',async t=>{
 const {store,engine,sessions,agents,cancelCalls,queueCalls}=fixture(t);
 let c=store.create('w',{title:'Cancel safely',modelSelection:selected});
 await assert.rejects(engine.cancel('w',c.id,{version:c.version}),{status:409});
 c=await engine.start('w',c.id,{version:c.version});
 const s=sessions.get(c.sessionId),a=agents.get(c.sessionId);
 a.status='running';s.events.splice(0,s.events.length,...seq(ownStart(c.execution.id)));
 engine.onClaim({agent:a,message:msg(c.execution.id),turn:7});
 c=store.list('w')[0];
 await assert.rejects(engine.cancel('w',c.id,{version:c.version-1}),{status:409});
 await assert.rejects(engine.cancel('w',c.id,{version:c.version,sessionId:'other'}),{status:400});
 // The uniquely bound session's valid manual steer belongs to the card,
 // but cancellation still only affects this native session's actual turn.
 const m=msg('manual-steer');s.events.push(...[ev('agent/inbox/spliced',{target:'next-step',start:0,removedCount:0,inserted:[m]}),ev('agent/inbox/spliced',{target:'next-step',start:0,removedCount:1,inserted:[]}),ownSurface('user/message',m)].map((e,i)=>({...e,seq:s.events.length+i,time:Date.now()+i})));
 assert.equal(cancelCalls.length,0);
 const ack=await engine.cancel('w',c.id,{version:c.version});
 assert.equal(cancelCalls.length,1);assert.deepEqual(cancelCalls[0],{sessionId:c.sessionId});
 assert.equal(ack.execution.phase,'running');assert.equal(ack.status,'doing');
 await engine.cancel('w',c.id,{version:c.version});assert.equal(cancelCalls.length,1);
 const terminal={...doneEvent('aborted'),seq:s.events.length};s.events.push(terminal);engine.onSessionEvent(s,terminal);a.status='idle';engine.onAgentStatus({agent:a,status:'idle'});
 c=store.list('w')[0];assert.equal(c.execution.phase,'canceled');assert.equal(c.status,'doing');
 assert.equal(queueCalls.length,0);assert.equal(c.handoffs.length,0);
 await assert.rejects(engine.cancel('w',c.id,{version:c.version}),{status:409});
});
test('cancel exact queued message ID, preserving unrelated pending work and awaiting official discard',async t=>{
 const {store,engine,sessions,agents,cancelCalls,queueCalls}=fixture(t);
 let c=store.create('w',{title:'Queued',modelSelection:selected});
 c=await engine.start('w',c.id,{version:c.version});
 const s=sessions.get(c.sessionId),a=agents.get(c.sessionId);
 a.inbox.nextTurn=[msg(c.execution.id),msg('manual-other')];
 s.events.push({...ev('agent/inbox/spliced',{target:'next-turn',start:1,removedCount:0,inserted:[msg('manual-other')]}),seq:s.events.length});
 const ack=await engine.cancel('w',c.id,{version:c.version});
 assert.equal(ack.execution.phase,'submitted');
 assert.deepEqual(queueCalls,[{sessionId:c.sessionId,itemId:'message-'+c.execution.id,action:{kind:'remove'}}]);
 assert.equal(cancelCalls.length,0);
 const gone={...ev('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[],outcome:'canceled'}),seq:s.events.length};
 s.events.push(gone);a.inbox.nextTurn.shift();engine.onSessionEvent(s,gone);
 c=store.list('w')[0];assert.equal(c.execution.phase,'running');assert.equal(c.execution.sessionProgress.kind,'queued');assert.equal(a.inbox.nextTurn[0].source.rpcId,'manual-other');
});


test('pre-admission rework failure keeps exact human feedback; explicit retry in same session sends original feedback once',async t=>{
 const {store,engine,calls,sessions,agents,disableModel,enableModel}=fixture(t);
 let c=store.create('w',{title:'Task',description:'Description',executionPrompt:'Original instructions',modelSelection:selected});
 c=await engine.start('w',c.id,{version:c.version});
 const s=sessions.get(c.sessionId),a=agents.get(c.sessionId),sid=c.sessionId;
 const done=[...ownStart(c.execution.id),assistant('Real reply'),doneEvent('completed')];
 s.events.splice(0,s.events.length,...seq(done));a.status='idle';engine.onSessionEvent(s,done.at(-1));
 c=store.list('w')[0];assert.equal(c.status,'review');
 disableModel();
 const feedback='  Fix the failed validation.\nPreserve formatting.  ';
 c=await engine.rework('w',c.id,{version:c.version,feedback});
 assert.equal(c.execution.phase,'failed');assert.equal(c.status,'doing');
 assert.equal(c.comments.length,1);assert.equal(c.comments[0].text,feedback);assert.equal(calls.length,1);
 const failedId=c.execution.id,feedbackId=c.execution.feedbackId;
 await assert.rejects(engine.rework('w',c.id,{version:c.version,feedback:'other opinion'}),{status:409});
 c=store.update('w',c.id,{version:c.version,description:'Changed original description',executionPrompt:'Changed original instructions'});
 enableModel();c=await engine.start('w',c.id,{version:c.version,retry:true});
 assert.equal(c.execution.phase,'submitted');assert.equal(calls.length,2);assert.equal(c.comments.length,1);
 assert.equal(c.execution.kind,'rework');assert.equal(c.execution.feedbackId,feedbackId);assert.notEqual(c.execution.id,failedId);assert.equal(c.sessionId,sid);
 assert.deepEqual(calls[1].content,[{type:'text',text:feedback}]);assert.equal(calls[1].sessionId,sid);
 await engine.synchronize();assert.equal(calls.length,2);
});
test('lost rework acknowledgement preserves comment + exact request ID, stale submit and passive refresh never replay',async t=>{
 const {store,engine,calls,sessions,agents,lostAck}=fixture(t);
 let c=store.create('w',{title:'Task',modelSelection:selected});
 c=await engine.start('w',c.id,{version:c.version});
 const s=sessions.get(c.sessionId),a=agents.get(c.sessionId);
 const done=[...ownStart(c.execution.id),assistant('Actual'),doneEvent('completed')];
 s.events.splice(0,s.events.length,...seq(done));a.status='idle';engine.onSessionEvent(s,done.at(-1));
 c=store.list('w')[0];assert.equal(c.status,'review');
 const oldVersion=c.version,feedback='Follow-up only';
 lostAck();c=await engine.rework('w',c.id,{version:oldVersion,feedback});
 assert.equal(calls.length,2);assert.equal(c.comments.length,1);
 const id=c.execution.id;
 await assert.rejects(engine.rework('w',c.id,{version:oldVersion,feedback}),{status:409});
 await engine.synchronize();c=store.list('w')[0];assert.equal(c.execution.phase,'running');assert.equal(c.execution.sessionProgress.kind,'queued');
 assert.equal(c.execution.id,id);assert.equal(c.execution.prompt,feedback);
 await assert.rejects(engine.start('w',c.id,{version:c.version,resume:true}),{status:409});
 assert.equal(calls.length,2);assert.equal(c.comments.length,1);assert.equal(c.execution.id,id);
});


test('actual normal retry ignores legacy description; no backfill or original metadata in request',async t=>{
 const {store,engine,calls,disableModel,enableModel}=fixture(t);
 let c=store.create('w',{title:'Legacy title',description:'Preserve old private description',modelSelection:selected});
 disableModel();
 c=await engine.start('w',c.id,{version:c.version});
 assert.equal(c.execution.phase,'failed');assert.equal(c.execution.prompt,'Legacy title');assert.equal(calls.length,0);
 assert.equal(c.executionPrompt,'');assert.equal(c.description,'Preserve old private description');
 const prev=c.execution.id;
 c=store.update('w',c.id,{version:c.version,executionPrompt:'  New prompt only  '});
 enableModel();c=await engine.start('w',c.id,{version:c.version,retry:true});
 assert.notEqual(c.execution.id,prev);assert.equal(calls.length,1);
 assert.deepEqual(calls[0].content,[{type:'text',text:'Legacy title\n\n  New prompt only  '}]);
 assert.equal(c.description,'Preserve old private description');assert.equal(c.executionPrompt,'  New prompt only  ');
});


// Emulate a v1.0.9 on-disk frozen request; migration must not edit the old
// snapshot or issue a different payload using its receipt identity.
function freezeLegacy(dir,cardId,text){
 const raw=new DatabaseSync(join(dir,'board.sqlite'));
 try{
  const row=JSON.parse(raw.prepare('SELECT body FROM board_cards WHERE id=?').get(cardId).body);
  row.execution.prompt=text;
  raw.prepare('UPDATE board_cards SET body=? WHERE id=?').run(JSON.stringify(row),cardId);
 }finally{raw.close();}
}
test('unsubmitted old description-bearing frozen attempt is retired without a send; only explicit new retry uses title and prompt',async t=>{
 const {dir,store,engine,calls}=fixture(t);
 let c=store.create('w',{title:'Old task',description:'Never resend historical desc',executionPrompt:'New user Prompt',modelSelection:selected});
 c=store.beginExecution('w',c.id,{version:c.version});
 const id=c.execution.id,old='Old task\n\nNever resend historical desc\n\nNew user Prompt';
 freezeLegacy(dir,c.id,old);
 c=await engine.start('w',c.id,{version:c.version,resume:true});
 assert.equal(calls.length,0);assert.equal(c.execution.phase,'failed');assert.equal(c.execution.id,id);
 assert.equal(c.execution.prompt,old);assert.match(c.execution.error,/尚未登记提交.*阻止发送/);
 assert.equal(c.description,'Never resend historical desc');
 c=await engine.start('w',c.id,{version:c.version,retry:true});
 assert.equal(calls.length,1);assert.notEqual(c.execution.id,id);
 assert.deepEqual(calls[0].content,[{type:'text',text:'Old task\n\nNew user Prompt'}]);
});
test('submitted old request with absent acceptance evidence stays uncertain, blocks payload replay or replacement',async t=>{
 const {dir,store,engine,calls,sessions}=fixture(t);
 let c=store.create('w',{title:'Old task',description:'Hidden desc',executionPrompt:'Prompt',modelSelection:selected});
 c=await engine.start('w',c.id,{version:c.version});
 const id=c.execution.id,old='Old task\n\nHidden desc\n\nPrompt';
 freezeLegacy(dir,c.id,old);
 // Crash/ack ambiguity: delivery proof unavailable, but claim was persisted.
 sessions.get(c.sessionId).events.splice(0);
 c=store.setExecutionPhase('w',c.id,id,'uncertain','Lost receipt');
 await assert.rejects(engine.start('w',c.id,{version:c.version,resume:true}),{status:409,message:/无法确认 DSH 是否已接收/});
 c=store.list('w')[0];assert.equal(calls.length,1);assert.equal(c.execution.id,id);assert.equal(c.execution.prompt,old);
 assert.equal(c.execution.phase,'uncertain');
 await assert.rejects(engine.start('w',c.id,{version:c.version,retry:true}),{status:409});
 assert.equal(calls.length,1);
});
test('accepted old request can reconcile exact original UUID without another prompt; safe unsubmitted new payload still resumes',async t=>{
 const {dir,store,engine,calls,sessions,agents}=fixture(t);
 let c=store.create('w',{title:'Old task',description:'Hidden desc',executionPrompt:'Prompt',modelSelection:selected});
 c=await engine.start('w',c.id,{version:c.version});
 const id=c.execution.id,old='Old task\n\nHidden desc\n\nPrompt';
 freezeLegacy(dir,c.id,old);
 const s=sessions.get(c.sessionId),a=agents.get(c.sessionId);
 s.events.splice(0,s.events.length,...seq(ownStart(id)));a.status='running';
 c=store.setExecutionPhase('w',c.id,id,'uncertain');
 c=await engine.start('w',c.id,{version:c.version,resume:true});
 assert.equal(calls.length,1);assert.equal(c.execution.id,id);assert.equal(c.execution.prompt,old);
 assert.equal(c.execution.phase,'running');
 // A current allowed snapshot was reserved but not sent before shutdown.
 let other=store.create('w',{title:'Current',description:'Not sent',executionPrompt:'Pure Prompt',modelSelection:selected});
 other=store.beginExecution('w',other.id,{version:other.version});const stable=other.execution.id;
 other=await engine.start('w',other.id,{version:other.version,resume:true});
 assert.equal(calls.length,2);assert.equal(other.execution.id,stable);
 assert.deepEqual(calls[1].content,[{type:'text',text:'Current\n\nPure Prompt'}]);
});

test('explicit task deletion never invokes a native DSH mutation; duplicate new binding and old true refuse',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'board-task-only-delete-')),store=new BoardStore(dir);
 // Any attempt to read or invoke a native provider, session controller,
 // persistence service, archive or deletion API is itself a test failure.
 const prohibited=new Proxy({}, {get(_target,key){throw Error('Task-only delete touched DSH: '+String(key));}});
 const ctx={workspaceRegistry:{get:id=>({getSessionHeaders:()=>[{id:'first'},{id:'second'},{id:'other'}]}),archivedSessionIds:[]},agents:new Map(),sessions:new Map(),sessionQuery:{readSession:async()=>({events:[]})},get llm(){return prohibited;},get sessionController(){return {projections:async()=>({cursor:-1,projections:{userQuestions:{active:[],settled:[]}}})};}};
 const engine=new BoardExecution(ctx,store);
 t.after(()=>{engine.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const a=store.create('w',{title:'One',sessionId:'first'}),b=store.create('w',{title:'Two',sessionId:'second'}),
  other=store.create('other',{title:'Other',sessionId:'other'}),plain=store.create('w',{title:'Standalone'});
 assert.throws(()=>store.create('w',{title:'Duplicate',sessionId:'first'}),{status:409});
 const before=store.listAll();
 for(const body of [{version:1,deleteSession:true},{version:1,deleteSession:'true'},
  {version:1,sessionId:'same'},{version:0}]){
   await assert.rejects(engine.deleteTask('w',a.id,body),{status:400});
   assert.deepEqual(store.listAll(),before);
 }
 await assert.rejects(engine.deleteTask('w',a.id,{version:2}),{status:409});
 await assert.rejects(engine.deleteTask('other',a.id,{version:1}),{status:404});
 assert.deepEqual(await engine.deleteTask('w',a.id,{version:1}),{deleted:true,sessionDeleted:false});
 assert.deepEqual(await engine.deleteTask('w',plain.id,{version:1,deleteSession:false}),{deleted:true,sessionDeleted:false});
 assert.deepEqual(store.listAll().map(c=>[c.id,c.sessionId]),[[other.id,'other'],[b.id,'second']]);
 await assert.rejects(engine.deleteTask('w',a.id,{version:1}),{status:404});
 assert.deepEqual(await engine.deleteTask('w',b.id,{version:1}),{deleted:true,sessionDeleted:false});
});
test('task-only deletion refuses in-flight host operation, unresolved/manual doing and active task attempts',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'board-task-only-guard-')),store=new BoardStore(dir);
 const engine=new BoardExecution({workspaceRegistry:{get:()=>null,archivedSessionIds:[]},get sessionController(){throw Error('Unexpected DSH mutation');}},store);
 t.after(()=>{engine.close();store.close();rmSync(dir,{recursive:true,force:true});});
 let a=store.create('w',{title:'Active',sessionId:'same'});
 a=store.beginExecution('w',a.id,{version:1});
 let b=store.create('w',{title:'Manual doing'});
 b=store.update('w',b.id,{version:1,status:'doing'});
 const before=store.listAll();
 for(const c of [a,b])await assert.rejects(engine.deleteTask('w',c.id,{version:c.version}),{status:409});
 assert.deepEqual(store.listAll(),before);
 let c=store.create('w',{title:'Owner deletion while start entering'});
 const key=engine.key('w',c.id);engine.running.set(key,true);
 await assert.rejects(engine.deleteTask('w',c.id,{version:1}),{status:409});
 assert.equal(store.list('w')[0].id,c.id);
 engine.running.delete(key);
 const results=await Promise.allSettled([engine.deleteTask('w',c.id,{version:1}),engine.deleteTask('w',c.id,{version:1})]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(results.find(x=>x.status==='rejected').reason.status,404);
});

test('exclusive ordinary task proof ignores only verified same-turn host tool context, not unknown or independent human input',()=>{
 const e={id:'own',turn:7};
 const callId='tool-actual',notice={id:'notice',role:'user',source:{kind:'repeat-tool-reminder',form:'notice',summary:'bash × 3'},content:[{type:'text',text:'host'}]};
 const tool=[ev('tool/call',{turn:7,step:1,callId,name:'bash',arguments:'{}'}),
  ownSurface('tool/result',{turn:7,step:1,message:{role:'tool',source:{kind:'tool',callId},toolCallId:callId,isError:false,content:[]}})];
 const insert=m=>ev('agent/inbox/spliced',{target:'next-step',start:0,removedCount:0,inserted:[m]});
 const remove=ev('agent/inbox/spliced',{target:'next-step',start:0,removedCount:1,inserted:[]});
 const start=ownStart('own');
 const valid=[...start,...tool,insert(notice),remove,ownSurface('user/message',notice)];
 assert.equal(exclusiveTaskTurn(valid,e).active,true);
 const final=[...valid,assistant('real result'),doneEvent('completed')];
 assert.equal(exclusiveTaskTurn(final,e).finished.output,'real result');
 for(const other of [
   [...start,insert(notice),remove,ownSurface('user/message',notice)],
   [...start,...tool,insert(notice),remove],
   [...valid,insert(msg('manual')),remove,ownSurface('user/message',msg('manual'))],
   [...start,...tool,insert({...notice,source:{...notice.source,rpcId:'other'}}),remove,ownSurface('user/message',notice)],
 ])assert.equal(exclusiveTaskTurn(other,e).active,false);
});
