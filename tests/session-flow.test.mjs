import test from 'node:test';
import assert from 'node:assert/strict';
import {sessionFlowProof} from '../session-flow.mjs';

const now=Date.parse('2026-12-30T00:00:00.000Z'), cfg={provider:'p',model:'m',reasoningEffort:'high'};
const card={sessionId:'s',status:'todo',sessionTrack:{sessionId:'s',baselineSeq:-1,baselineAt:new Date(now).toISOString()}};
const exec={id:'request',sessionId:'s',kind:'initial',phase:'running',submittedAt:new Date(now).toISOString(),actualModelSelection:cfg};
const explicit={...card,status:'doing',execution:exec};
const event=(type,data,surfaceOp)=>({type,data,...(surfaceOp?{surfaceOp}:{})});
const stamp=(events)=>events.map((e,i)=>({...e,seq:i,time:now+i+1}));
const splice=(inserted=[],removedCount=0,target='next-turn',outcome)=>event('agent/inbox/spliced',{target,start:0,inserted,removedCount,...(outcome?{outcome}:{})});
const msg=(id,rpcId)=>({id,role:'user',source:{kind:'user',...(rpcId?{rpcId}:{})},content:[{type:'text',text:'text'}]});
const reply=(id,call='q',item='i')=>({id,role:'user',source:{kind:'user-question-reply',callId:call,outcome:'answered'},content:[{type:'text',text:JSON.stringify({kind:'answer_to_pending_question',tool:'ask_user_question',callId:call,answers:[{id:item,selected:['yes']}]})}]});
const begin=(turn,msgs,target='next-turn')=>[splice(msgs,0,target),event('turn/start',{turn}),splice([],msgs.length,target),...msgs.map(m=>event('user/message',m,'append'))];
const header=(timed=false,config=cfg)=>event('request/header',{header:{config,tools:timed?[{name:'ask_user_question',parameters:{properties:{timeout:{type:'number'}}}}]:[]}});
const answer=(turn,text='visible',config=cfg)=>event('assistant/message',{turn,step:2,message:{role:'assistant',source:{kind:'model',provider:config.provider,model:config.model},content:[{type:'reasoning',text:'secret'},{type:'text',text}]}},'append');
const end=(turn,kind='completed')=>event('turn/end',{turn,reason:{kind}});
const ask=(turn,id='q',item='i')=>event('tool/call',{turn,step:1,callId:id,name:'ask_user_question',arguments:JSON.stringify({questions:[{id:item,question:'Choose one'}]})});
const result=(turn,id,value,fields={})=>event('tool/result',{turn,step:1,message:{role:'tool',toolCallId:id,content:[{type:'text',text:JSON.stringify(value)}]},...fields});
const pending=(turn,id='q')=>result(turn,id,{pending:true,callId:id});
const resolved=(turn,id='q',item='i')=>result(turn,id,{answers:[{id:item,selected:['yes']}]});
const view=(active=[],settled=[])=>({active,settled});
const vActive=(id='q',item='i')=>({callId:id,state:'continued',questions:[{id:item,question:'Choose one'}]});
const vSettled=(id='q',item='i')=>({callId:id,answers:[{id:item,selected:['yes']}]});
const op=(events,c=card,opts={})=>sessionFlowProof(stamp(events),c,{liveKnown:true,liveRunning:false,projection:view(),...opts});
const live=(events,c=card,opts={})=>op(events,c,{liveRunning:true,...opts});
const carry=(p,c=card)=>({...c,status:'doing',execution:{...c.execution,kind:c.execution?.kind??'observed',phase:p.phase,sessionProgress:p.progress}});
const root=()=>[...begin(1,[msg('root','request')]),header()];
const manual=(turn=1)=>[...begin(turn,[msg('manual'+turn,'manual-'+turn)]),header()];
const handoffContent=p=>p.handoffs.map(({at,...h})=>h);

test('exact explicit dispatch anchors its real task; manual and host messages in subsequent actual rounds belong to one session',()=>{
  const history=[...root(),answer(1,'first'),end(1),...manual(2),answer(2,'second')];
  const p=live(history,explicit);
  assert.equal(p.phase,'running');assert.equal(p.rootTurn,1);assert.equal(p.progress.currentTurn,2);
  assert.deepEqual(handoffContent(p),[{turn:1,text:'first'}]);
  const host={id:'notice',role:'user',source:{kind:'repeat-tool-reminder',form:'notice',summary:'bash × 3'}};
  const done=op([...history,splice([host],0,'next-step'),splice([],1,'next-step'),event('user/message',host,'append'),answer(2,'final'),end(2)],carry(p,explicit));
  assert.equal(done.phase,'finished');assert.deepEqual(handoffContent(done),[{turn:1,text:'first'},{turn:2,text:'final'}]);
  assert.equal(done.handoffs[0].at,p.handoffs[0].at);
  assert.ok(done.handoffs[0].at<done.userMessages[0].at&&done.userMessages[0].at<done.handoffs[1].at);
  assert.equal(done.progress.startTurn,1);
  assert.equal(done.progress.lastTurn,2);
  assert.deepEqual(op([...manual(),answer(1),end(1)],explicit),{submissionUncertain:true});
  assert.equal(live(manual(),explicit),null);
  assert.equal(op([],explicit,{liveKnown:false}),null);
  assert.deepEqual(op([],explicit),{submissionUncertain:true});
  const preparing={...explicit,execution:{...exec,phase:'preparing',submittedAt:undefined}};
  assert.deepEqual(op([],preparing),{submissionUncertain:true});
  assert.equal(live(manual(),preparing),null);
  assert.equal(op([splice([msg('other','other-rpc')])],explicit),null);
});
test('new linked task excludes previous rounds and follows only genuinely new work, including manual queue',()=>{
  const old=[...manual(),answer(1),end(1)];
  const linked={...card,sessionTrack:{...card.sessionTrack,baselineSeq:old.length-1}};
  assert.deepEqual(op(old,linked),{baselineCursor:old.length-1});
  const work=[...old,splice([msg('later','id')])];
  const p=op(work,linked);
  assert.equal(p.phase,'running');assert.equal(p.progress.kind,'queued');assert.equal(p.reopen,true);assert.equal(p.progress.startTurn,null);
  const full=[...work,event('turn/start',{turn:2}),splice([],1),event('user/message',msg('later','id'),'append'),answer(2,'new'),end(2)];
  const done=op(full,carry(p,linked));
  assert.equal(done.phase,'finished');assert.equal(done.progress.startTurn,2);assert.deepEqual(handoffContent(done),[{turn:2,text:'new'}]);
});
test('settled review or accepted card restarts only on real later activity; replay does not duplicate old handoffs',()=>{
  const history=[...manual(),answer(1,'old'),end(1)];
  const previous=op(history);
  const done={...carry(previous),status:'done'};
  assert.deepEqual(op(history,done),{baselineCursor:history.length-1});
  const later=[...history,...manual(2),answer(2,'actual')];
  const running=live(later,done);
  assert.equal(running.reopen,true);assert.equal(running.phase,'running');assert.equal(running.progress.startTurn,2);assert.deepEqual(running.handoffs,[]);
  const review=op([...later,end(2)],carry(running,done));
  assert.equal(review.phase,'finished');assert.deepEqual(handoffContent(review),[{turn:2,text:'actual'}]);
});
test('new manually observed cycle after old explicit dispatch never reassigns original RPC or model selection',()=>{
  const history=[...root(),answer(1,'old'),end(1)];
  const previous=op(history,explicit);
  const review={...carry(previous,explicit),status:'review'};
  const model={provider:'p',model:'different'};
  const later=[...history,...manual(2),header(false,model),answer(2,'new model',model)];
  const running=live(later,review);
  assert.equal(running.phase,'running');assert.equal(running.rootTurn,undefined);
  const done=op([...later,end(2)],carry(running,review));
  assert.equal(done.phase,'finished');assert.equal(done.rootTurn,undefined);
  assert.equal(done.progress.startTurn,2);assert.deepEqual(handoffContent(done),[{turn:2,text:'new model'}]);
});
test('pre-baseline open turn not adopted until a new native user steer is actually admitted and answered',()=>{
  const old=[...manual(),answer(1,'old reply')];
  const linked={...card,sessionTrack:{...card.sessionTrack,baselineSeq:old.length-1}};
  assert.deepEqual(live(old,linked),{baselineCursor:old.length-1});
  const host={id:'notice',role:'user',source:{kind:'repeat-tool-reminder'}};
  assert.deepEqual(live([...old,splice([host],0,'next-step')],linked),{baselineCursor:old.length});
  const input=msg('steer','new-rpc');
  const queued=[...old,splice([input],0,'next-step')];
  const q=live(queued,linked);
  assert.equal(q.phase,'running');assert.equal(q.progress.startTurn,null);assert.equal(q.progress.kind,'queued');
  const admitted=[...queued,splice([],1,'next-step'),event('user/message',input,'append')];
  const p=live(admitted,carry(q,linked));
  assert.equal(p.phase,'running');assert.equal(p.progress.startTurn,1);assert.equal(p.progress.currentTurn,1);
  assert.deepEqual(p.handoffs,[]);
  assert.equal(op([...admitted,end(1)],carry(p,linked)).phase,'uncertain');
  const full=[...admitted,answer(1,'after steer'),end(1)];
  const done=op(full,carry(p,linked));
  assert.equal(done.phase,'finished');assert.deepEqual(handoffContent(done),[{turn:1,text:'after steer'}]);
  const fast=op(full,linked);
  assert.equal(fast.phase,'finished');assert.deepEqual(fast.handoffs,done.handoffs);
});
test('legacy review/done only adopts independently timestamped later events',()=>{
  const history=[...manual(),answer(1,'old'),end(1)];
  for(const status of ['review','done']){
    const legacy={sessionId:'s',status,updatedAt:new Date(now+history.length).toISOString(),
      execution:{...exec,phase:'finished',updatedAt:new Date(now+history.length).toISOString()}};
    assert.deepEqual(op(history,legacy),{baselineCursor:history.length-1});
    const p=op([...history,...manual(2),answer(2,'new'),end(2)],legacy);
    assert.equal(p.phase,'finished');assert.equal(p.reopen,true);assert.deepEqual(handoffContent(p),[{turn:2,text:'new'}]);
  }
});
test('legacy review falsely finalized with actual native own-root pending work recovers; accepted history is not revoked',()=>{
  const history=[...root(),header(true),ask(1),pending(1),answer(1),end(1)];
  const boundary=new Date(now+history.length).toISOString();
  const legacy={sessionId:'s',status:'review',updatedAt:boundary,
    execution:{...exec,phase:'finished',turn:1,updatedAt:boundary},
    sessionTrack:{sessionId:'s',baselineSeq:history.length-1}};
  const p=op(history,legacy,{projection:view([vActive()])});
  assert.equal(p.phase,'waiting');assert.equal(p.reopen,true);assert.equal(p.progress.startTurn,1);
  assert.equal(p.legacyRecovery,true);assert.equal(p.rootTurn,1);
  assert.deepEqual(op(history,{...legacy,status:'done'},{projection:view([vActive()])}),{baselineCursor:history.length-1});
  const active=history.slice(0,-3);
  assert.equal(live(active,legacy,{livePending:true}).phase,'waiting');
  const earlier=[...manual(),header(true),ask(1),pending(1),answer(1),end(1),
    ...begin(2,[msg('root','request')]),header(),answer(2),end(2)];
  const later={...legacy,sessionTrack:{sessionId:'s',baselineSeq:earlier.length-1},execution:{...legacy.execution,turn:2}};
  assert.deepEqual(op(earlier,later,{projection:view([vActive()])}),{baselineCursor:earlier.length-1});
});
test('synchronizes actual visible manual user messages without duplicating explicit dispatch, rework, hidden or native payloads',()=>{
  const other=msg('actual-manual','manual-rpc');other.content=[{type:'reasoning',text:'secret'},{type:'text',text:'my visible manual message'}];
  const feedback=msg('already-card-feedback','feedback-id');
  const system={id:'host-msg',role:'user',source:{kind:'runtime-context'},content:[{type:'text',text:'host context'}]};
  const history=[...root(),answer(1,'initial'),end(1),...begin(2,[other,feedback,system]),header(),answer(2,'new'),end(2)];
  const p=op(history,{...explicit,reworkAttemptIds:['feedback-id']});
  const index=stamp(history).find(e=>e.type==='user/message'&&e.data.id===other.id);
  assert.deepEqual(p.userMessages,[{messageId:'actual-manual',turn:2,text:'my visible manual message',at:new Date(index.time).toISOString(),truncated:false}]);
});
test('legacy shared cutoff cannot reactivate a shared-era task or mirror that old pending question',()=>{
  const old=[...root(),header(true),ask(1),pending(1),answer(1),end(1)];
  const sharedTrack={sessionId:'s',baselineSeq:old.length-1,sharedCutoff:true};
  assert.deepEqual(op(old,{...explicit,sessionTrack:sharedTrack}),{sharedBlocked:true});
  const legacyReview={...explicit,status:'review',sessionTrack:sharedTrack,
    execution:{...exec,phase:'finished'}};
  assert.deepEqual(op(old,legacyReview,{projection:view([vActive()])}),{baselineCursor:old.length-1});
  const fresh={...card,sessionTrack:sharedTrack};
  const newer=[...old,...manual(2),answer(2,'new after the shared cutoff'),end(2)];
  const observed=op(newer,fresh,{projection:view([vActive()])});
  assert.equal(observed.phase,'uncertain');assert.deepEqual(observed.progress.questions,[]);
  assert.deepEqual(handoffContent(observed),[{turn:2,text:'new after the shared cutoff'}]);
  const newDispatch={...explicit,sessionTrack:sharedTrack,execution:{...exec,id:'fresh-request'}};
  const next=[...old,...begin(2,[msg('fresh','fresh-request')]),header(),answer(2,'fresh')];
  const p=live(next,newDispatch,{projection:view([vActive()])});
  assert.equal(p.phase,'running');assert.equal(p.rootTurn,2);
  assert.equal(p.progress.startTurn,2);assert.deepEqual(p.progress.questions,[]);
  const freshNoReceipt={...newDispatch,sessionTrack:{...sharedTrack,baselineAt:now+old.length},
    execution:{...newDispatch.execution,createdAt:new Date(now+old.length+1).toISOString()}};
  assert.deepEqual(op(old,freshNoReceipt),{submissionUncertain:true});
});
test('raw blocking, official approval and normal text response behavior',()=>{
  const history=[...root(),ask(1)];
  assert.equal(live(history,explicit,{livePending:true}).phase,'waiting');
  assert.equal(live(root(),explicit,{livePending:true}).progress.kind,'live');
  const done=op([...history,resolved(1),answer(1,'Are you satisfied?'),end(1)],explicit);
  assert.equal(done.phase,'finished');assert.equal(done.handoffs[0].text,'Are you satisfied?');
  assert.equal(op([...root(),answer(1,'A regular final question?'),end(1)],explicit).phase,'finished');
});
test('delayed native questions survive other ordinary rounds, queued answers, restarts and out-of-order multiple answers',()=>{
  const a=[...manual(),header(true),ask(1,'q','i'),pending(1,'q'),ask(1,'q2','i2'),pending(1,'q2'),answer(1),end(1)];
  const projection=view([vActive(),vActive('q2','i2')]);
  let p=op(a,card,{projection});assert.equal(p.phase,'waiting');assert.equal(p.progress.questions.length,2);
  const b=[...a,...manual(2),answer(2,'manual answer'),end(2)];
  p=op(b,carry(p),{projection});assert.equal(p.phase,'waiting');assert.equal(p.handoffs.length,2);
  const c=[...b,...begin(3,[reply('later2','q2','i2'),msg('another','another-id')]),answer(3),end(3)];
  p=op(c,carry(p),{projection:view([vActive()],[vSettled('q2','i2')])});
  assert.equal(p.phase,'waiting');assert.equal(p.progress.questions.length,1);
  const q=[...c,splice([reply('later')])];
  p=op(q,carry(p),{projection:view([vActive()],[vSettled('q2','i2')])});assert.equal(p.phase,'running');assert.equal(p.progress.kind,'queued');
  const d=[...q,event('turn/start',{turn:4}),splice([],1),event('user/message',reply('later'),'append'),answer(4,'really finished'),end(4)];
  const session=carry(p);
  assert.equal(op(d,session,{projection:undefined}).phase,'uncertain');
  const finished=op(d,session,{projection:view([],[vSettled('q2','i2'),vSettled()])});
  assert.equal(finished.phase,'finished');assert.equal(finished.progress.questions.length,0);assert.equal(finished.handoffs.at(-1).text,'really finished');
});
test('over 200 real rounds in one unresolved cycle keep bounded recent mirrors and still finish from whole official journal',()=>{
  const a=[...root(),header(true),ask(1),pending(1),answer(1,'waiting'),end(1)];
  const prev=op(a,explicit,{projection:view([vActive()])});
  assert.equal(prev.phase,'waiting');
  for(let t=2;t<=207;t++)a.push(...manual(t),answer(t,'round '+t),end(t));
  const many=op(a,carry(prev,explicit),{projection:view([vActive()])});
  assert.equal(many.phase,'waiting');assert.equal(many.handoffs.length,200);assert.equal(many.userMessages.length,200);
  assert.equal(many.handoffs[0].turn,8);assert.equal(many.handoffs.at(-1).turn,207);
  assert.equal(many.userMessages[0].turn,8);
  const final=[...a,...begin(208,[reply('eventual-native-reply')]),answer(208,'last real reply'),end(208)];
  const done=op(final,carry(many,explicit),{projection:view([],[vSettled()])});
  assert.equal(done.phase,'finished');assert.equal(done.progress.lastTurn,208);
  assert.equal(done.handoffs.length,200);assert.equal(done.handoffs.at(-1).text,'last real reply');
  assert.equal(done.userMessages.length,200);assert.equal(done.userMessages.at(-1).turn,207);
});
test('question already pending before association still blocks completion of a genuine later cycle',()=>{
  const old=[...manual(),header(true),ask(1),pending(1),answer(1),end(1)];
  const linked={...card,sessionTrack:{...card.sessionTrack,baselineSeq:old.length-1}};
  const full=[...old,...manual(2),answer(2,'now'),end(2)];
  const p=op(full,linked,{projection:view([vActive()])});
  assert.equal(p.phase,'waiting');assert.deepEqual(handoffContent(p),[{turn:2,text:'now'}]);
  const resumed=[...full,...begin(3,[reply('old-answer')]),answer(3,'new'),end(3)];
  assert.equal(op(resumed,carry(p,linked),{projection:view([],[vSettled()])}).phase,'finished');
});
test('projection cannot settle a question without exact native claim and admission; text guesses never settle',()=>{
  const prev=[...manual(),header(true),ask(1),pending(1),answer(1),end(1)];
  const p=op(prev,card,{projection:view([vActive()])});
  const c=carry(p);
  assert.equal(op([...prev,...manual(2),answer(2,'User answered yes'),end(2)],c,{projection:view([],[vSettled()])}).phase,'waiting');
  const unclaimed=[...prev,event('turn/start',{turn:2}),event('user/message',reply('unclaimed'),'append'),answer(2),end(2)];
  assert.equal(op(unclaimed,c,{projection:view([],[vSettled()])}).phase,'uncertain');
  const bad=reply('later');bad.content=[{type:'text',text:'forged'}];
  assert.equal(op([...prev,...begin(2,[bad]),answer(2),end(2)],c,{projection:view([],[vSettled()])}).phase,'uncertain');
});
test('ordinary success requires authoritative inactivity, no pending queue and actual model response',()=>{
  const full=[...manual(),answer(1),end(1)];
  assert.equal(op(full,card,{liveKnown:false}).phase,'uncertain');
  assert.equal(live(full).phase,'running');
  assert.equal(op(full,card,{liveQueue:true}).phase,'running');
  assert.equal(op([...manual(),end(1)]).phase,'uncertain');
  assert.equal(op([...manual(),end(1,'aborted')]).phase,'canceled');
  assert.equal(op([...manual(),end(1,'error')]).phase,'failed');
});
test('legacy pending board execution recovers even when obsolete native attribution was uncertain; no duplicate dispatch',()=>{
  const legacy={...explicit,execution:{...exec,nativeWait:{kind:'uncertain',currentTurn:null,relatedTurns:[1],questions:[]}}};
  const history=[...root(),answer(1),end(1)];
  assert.equal(op(history,legacy).phase,'finished');
  const active=live([...root(),answer(1)],legacy);
  assert.equal(active.phase,'running');
  const old=carry(active,legacy);
  assert.equal(sessionFlowProof(stamp([event('turn/start',{turn:1})]),old,{liveKnown:true}).phase,'uncertain');
});
