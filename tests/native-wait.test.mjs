import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeQuestionProof} from '../native-wait.mjs';
const cfg={provider:'p',model:'m',reasoningEffort:'high'};
const exe={id:'attempt',turn:1,actualModelSelection:cfg};
const e=(type,data,surfaceOp)=>({type,data,...(surfaceOp?{surfaceOp}:{})});
const msg=(id,rpcId)=>({role:'user',id,source:{kind:'user',rpcId},content:[{type:'text',text:'question?'}]});
const answer=(id,call='q',item='i')=>({role:'user',id,source:{kind:'user-question-reply',callId:call,outcome:'answered'},content:[{type:'text',text:JSON.stringify({kind:'answer_to_pending_question',tool:'ask_user_question',callId:call,questions:[{id:item,question:'Choose one'}],answers:[{id:item,selected:['Yes']}]})}]});
const splice=(inserted=[],removedCount=0,target='next-turn',outcome)=>e('agent/inbox/spliced',{target,start:0,inserted,removedCount,...(outcome?{outcome}: {})});
const start=(turn,messages,target='next-turn')=>[splice(messages,0,target),e('turn/start',{turn}),splice([],messages.length,target),...messages.map(m=>e('user/message',m,'append'))];
const head=(timed=true,config=cfg)=>e('request/header',{header:{config,tools:[{name:'ask_user_question',parameters:{properties:timed?{timeout:{type:'number'}}:{}}}]}});
const question=(turn,callId='q',id='i')=>e('tool/call',{turn,step:1,callId,name:'ask_user_question',arguments:JSON.stringify({questions:[{id,question:'Choose one'}]})});
const text=(turn,value='real answer',config=cfg)=>e('assistant/message',{turn,step:2,message:{role:'assistant',source:{kind:'model',provider:config.provider,model:config.model},content:[{type:'reasoning',text:'secret reasoning'},{type:'text',text:value}]}},'append');
const result=(turn,callId,payload,extra={})=>e('tool/result',{turn,step:1,message:{role:'tool',toolCallId:callId,content:[{type:'text',text:JSON.stringify(payload)}]},...extra},'append');
const pending=(turn,callId='q')=>result(turn,callId,{pending:true,callId,message:'native'});
const resolved=(turn,callId='q',id='i')=>result(turn,callId,{answers:[{id,selected:['Yes']}]});
const end=(turn,kind='completed')=>e('turn/end',{turn,reason:{kind}});
const active=(callId='q')=>({callId,state:'continued',questions:[{id:'i',question:'Choose one'}]});
const settled=(callId='q',id='i')=>({callId,answers:[{id,selected:['Yes']}]});
const projection=(active=[],settled=[])=>({active,settled});
const root=(timed=true)=>[...start(1,[msg('root','attempt')]),head(timed)];
const timedRoot=(calls=['q'])=>[...root(),...calls.flatMap(call=>[question(1,call),pending(1,call)]),text(1,'Pending actual'),end(1)];
const ask=(events,opts={},execution=exe)=>nativeQuestionProof(events,execution,opts);
test('plain text questions remain ordinary proof, no semantic inference',()=>{
 assert.equal(ask([...root(false),text(1,'Please answer yes?'),end(1)]),null);
});
test('blocking ask waits on same turn, resolved normal finish captures visible text',()=>{
 const base=[...root(false),question(1)];
 const a=ask(base,{livePending:true,liveRunning:true,projection:projection()});
 assert.equal(a.phase,'waiting');assert.equal(a.nativeWait.kind,'live');assert.equal(a.nativeWait.currentTurn,1);assert.deepEqual(a.nativeWait.questions,[{callId:'q',turn:1,state:'open',items:[{id:'i',question:'Choose one'}]}]);
 const b=ask([...base,resolved(1),text(1),end(1)],{projection:projection()},{...exe,nativeWait:a.nativeWait});
 assert.equal(b.phase,'finished');assert.equal(b.nativeWait.questions[0].state,'resolved');assert.deepEqual(b.handoffs,[{turn:1,text:'real answer'}]);
});
test('approval on exclusive current turn without ask call uses live native signal',()=>{
 const a=ask(root(false),{livePending:true,liveRunning:true});
 assert.equal(a.phase,'waiting');assert.deepEqual(a.nativeWait.questions,[]);
 const b=ask([...root(false),text(1),end(1)],{}, {...exe,nativeWait:a.nativeWait});
 assert.equal(b.phase,'finished');assert.equal(b.nativeWait.kind,'settled');
});
test('timed continued holds despite completed original and unrelated user; only exact native reply closes',()=>{
 const a=timedRoot();
 const w=ask(a,{projection:projection([active()])});assert.equal(w.phase,'waiting');assert.equal(w.nativeWait.kind,'continued');assert.equal(w.nativeWait.currentTurn,null);
 const independent=[...a,...start(2,[msg('ordinary','different')]),text(2,'unrelated'),end(2)];
 const b=ask(independent,{projection:projection([active()])},{...exe,nativeWait:w.nativeWait});
 assert.deepEqual(b.nativeWait.relatedTurns,[1]);assert.equal(b.phase,'waiting');assert.deepEqual(b.handoffs,[{turn:1,text:'Pending actual'}]);
 const queued=[...independent,splice([answer('late')])];
 assert.equal(ask(queued,{projection:projection([active()])},{...exe,nativeWait:w.nativeWait}).phase,'waiting');
 const drop=[...queued,splice([],1,'next-turn','canceled')];
 assert.equal(ask(drop,{projection:projection([active()])},{...exe,nativeWait:w.nativeWait}).phase,'waiting');
 const resumed=[...drop,...start(3,[answer('late2')],'next-step')];
 const running=ask(resumed,{liveRunning:true,projection:projection([],[settled()])},{...exe,nativeWait:w.nativeWait});
 assert.equal(running.phase,'running');assert.deepEqual(running.nativeWait.relatedTurns,[1,3]);assert.equal(running.nativeWait.questions[0].replyMessageId,'late2');
 const done=ask([...resumed,text(3,'final real'),end(3)],{projection:projection([],[settled()])},{...exe,nativeWait:running.nativeWait});
 assert.equal(done.phase,'finished');assert.equal(done.nativeWait.questions[0].replyTurn,3);assert.deepEqual(done.handoffs,[{turn:1,text:'Pending actual'},{turn:3,text:'final real'}]);
});
test('multiple timed calls reverse reply order, later question, intervening unrelated turns',()=>{
 const a=timedRoot(['q','q2']);
 const b=[...a,...start(2,[answer('late2','q2')]),text(2),end(2)];
 const before=ask(b,{projection:projection([active()],[settled('q2')])});
 assert.equal(before.phase,'waiting');assert.deepEqual(before.nativeWait.relatedTurns,[1,2]);
 const c=[...b,...start(3,[answer('late','q')]),question(3,'new'),pending(3,'new'),text(3),end(3)];
 const mid=ask(c,{projection:projection([active('new')],[settled('q2'),settled()])},{...exe,nativeWait:before.nativeWait});
 assert.equal(mid.phase,'waiting');assert.deepEqual(mid.nativeWait.questions.map(x=>x.state),['answered','answered','continued']);
 const d=ask([...c,...start(4,[answer('new-late','new')]),text(4),end(4)],{projection:projection([],[settled('q2'),settled(),settled('new')])},{...exe,nativeWait:mid.nativeWait});
 assert.equal(d.phase,'finished');assert.deepEqual(d.nativeWait.relatedTurns,[1,2,3,4]);
});
test('same-turn late native response keeps root identity; actual answer settles',()=>{
 const seq=[...root(),question(1),pending(1),splice([answer('same-turn')],0,'next-step'),splice([],1,'next-step'),e('user/message',answer('same-turn'),'append'),text(1),end(1)];
 const a=ask(seq,{projection:projection([],[settled()])});assert.equal(a.phase,'finished');assert.equal(a.nativeWait.questions[0].replyTurn,1);assert.deepEqual(a.nativeWait.relatedTurns,[1]);
});
test('batch containing other ordinary/new task messages cannot absorb answer or publish handoff',()=>{
 const a=timedRoot(),before=ask(a,{projection:projection([active()])});
 const mixed=[...a,...start(2,[answer('late'),msg('foreign','other')],'next-step'),text(2,'do not adopt'),end(2)];
 const x=ask(mixed,{projection:projection([],[settled()])},{...exe,nativeWait:before.nativeWait});
 assert.equal(x.phase,'uncertain');assert.deepEqual(x.nativeWait.relatedTurns,[1]);assert.deepEqual(x.handoffs,[{turn:1,text:'Pending actual'}]);assert.equal(x.nativeWait.questions[0].state,'continued');
});
test('unrelated active native waiting does not become task live wait',()=>{
 const a=[...timedRoot(),...start(2,[msg('foreign','other')]),question(2,'foreign-call')];
 const x=ask(a,{livePending:true,liveRunning:true,projection:projection([active()])});assert.equal(x.phase,'waiting');assert.equal(x.nativeWait.kind,'continued');assert.deepEqual(x.nativeWait.relatedTurns,[1]);
});
test('wrong answer call ID, malformed payload, and lack of matching claim cannot settle',()=>{
 const a=timedRoot(),pre=ask(a,{projection:projection([active()])});
 const other=[...a,...start(2,[answer('foreign','foreign')]),text(2),end(2)];
 assert.equal(ask(other,{projection:projection([active()])},{...exe,nativeWait:pre.nativeWait}).phase,'waiting');
 const forged=answer('forged');forged.content=[{type:'text',text:'fake'}];
 const bad=[...a,...start(2,[forged]),text(2),end(2)];
 assert.equal(ask(bad,{projection:projection([],[settled()])},{...exe,nativeWait:pre.nativeWait}).phase,'uncertain');
 const unclaimed=[...a,e('turn/start',{turn:2}),e('user/message',answer('phantom'),'append'),text(2),end(2)];
 assert.equal(ask(unclaimed,{projection:projection([],[settled()])},{...exe,nativeWait:pre.nativeWait}).phase,'uncertain');
});
test('PTC subcall pending attached only by recorded root call, valid late reply',()=>{
 const p=[...root(false),e('tool/call',{turn:1,step:1,callId:'root-ptc',name:'run_code',arguments:'{}'}),
 e('tool/ptc-dispatch-start',{rootCallId:'root-ptc',parentCallId:'root-ptc',subCallId:'q',name:'ask_user_question',arguments:{questions:[{id:'i',question:'Choose one'}]}}),
 e('tool/ptc-dispatch',{rootCallId:'root-ptc',parentCallId:'root-ptc',subCallId:'q',name:'ask_user_question',arguments:{questions:[{id:'i',question:'Choose one'}]},isError:false,content:[{type:'text',text:'{"pending":true,"callId":"q"}'}]}),text(1),end(1)];
 const a=ask(p,{projection:projection([active()])});assert.equal(a.phase,'waiting');
 const b=ask([...p,...start(2,[answer('late')]),text(2),end(2)],{projection:projection([],[settled()])},{...exe,nativeWait:a.nativeWait});assert.equal(b.phase,'finished');
 const foreign=[...root(),e('tool/ptc-dispatch',{rootCallId:'foreign',subCallId:'q',name:'ask_user_question',isError:false,arguments:{questions:[{id:'i',question:'Choose one'}]},content:[{type:'text',text:'{"pending":true,"callId":"q"}'}]}),text(1),end(1)];
 assert.equal(ask(foreign,{projection:projection([active()])}),null);
});
test('missing/stale projections do not turn native timed completed into review',()=>{
 const a=timedRoot(),pre=ask(a);assert.equal(pre.phase,'waiting');
 const full=[...a,...start(2,[answer('late')]),text(2),end(2)];
 assert.equal(ask(full,{}, {...exe,nativeWait:pre.nativeWait}).phase,'uncertain');
 assert.equal(ask(full,{projection:projection([active()])},{...exe,nativeWait:pre.nativeWait}).phase,'uncertain');
 assert.equal(ask(full,{projection:projection([],[settled()])},{...exe,nativeWait:pre.nativeWait}).phase,'finished');
 const truncated=ask([],{}, {...exe,nativeWait:pre.nativeWait});assert.equal(truncated.phase,'uncertain');assert.deepEqual(truncated.nativeWait.questions,pre.nativeWait.questions);
});
test('model route mismatch, abort, noncompleted follow-up fail closed',()=>{
 const a=timedRoot(),pre=ask(a);
 const badcfg={...cfg,model:'different'};
 const mismatch=ask([...a,...start(2,[answer('late')]),head(true,badcfg),text(2,'not selected',badcfg),end(2)],{projection:projection([],[settled()])},{...exe,nativeWait:pre.nativeWait});
 assert.equal(mismatch.phase,'uncertain');assert.equal(mismatch.handoffs.length,1);
 const cancel=ask([...root(false),question(1),end(1,'aborted')]);assert.equal(cancel.phase,'canceled');assert.equal(cancel.nativeWait.questions[0].state,'closed');
 const fault=ask([...a,...start(2,[answer('late')]),end(2,'error')],{projection:projection([],[settled()])},{...exe,nativeWait:pre.nativeWait});assert.equal(fault.phase,'failed');
});

// An actual RC1/RC2 repeat notice is a next-step host context produced
// by the completed ordinary tool. It is not a second human command.
const officialNotice=(id='host-reminder')=>({role:'user',id,source:{kind:'repeat-tool-reminder',form:'notice',summary:'bash × 3'},content:[{type:'text',text:'Host-generated context'}]});
function repeatNotice(turn,notice=officialNotice(),target='next-step',producer=true){
 const callId='repeat-'+turn;
 return [
  ...(producer?[e('tool/call',{turn,step:1,callId,name:'bash',arguments:'{"command":"synthetic"}'}),
    e('tool/result',{turn,step:1,message:{role:'tool',source:{kind:'tool',callId},toolCallId:callId,isError:false,content:[]}},'append')]:[]),
  splice([notice],0,target),splice([],1,target),e('user/message',notice,'append'),
 ];
}
test('legitimate rework with a same-turn official repeat context remains ordinary and repairs old false native uncertainty',()=>{
 const old=[...start(1,[msg('previous','previous-request')]),head(false),text(1,'previous'),end(1)];
 const rework={...exe,id:'attempt',turn:2};
 const history=[...old,...start(2,[msg('feedback',rework.id)]),head(false),...repeatNotice(2)];
 // The primary current request is a normal rework, not a native question.
 assert.equal(ask(history,{liveRunning:true},rework),null);
 // v1.0.21 persisted an empty uncertain native snapshot when it mistook
 // the internal context for another person. Complete proof may recover.
 const prior={kind:'uncertain',currentTurn:null,relatedTurns:[2],questions:[]};
 const repaired=ask(history,{liveRunning:true},{...rework,nativeWait:prior});
 assert.equal(repaired.phase,'running');assert.equal(repaired.nativeWait.currentTurn,2);
 assert.deepEqual(repaired.nativeWait.relatedTurns,[2]);assert.deepEqual(repaired.nativeWait.questions,[]);
 const done=ask([...history,text(2,'actual rework output'),end(2)],{}, {...rework,nativeWait:prior});
 assert.equal(done.phase,'finished');assert.equal(done.nativeWait.kind,'settled');
 assert.deepEqual(done.handoffs,[{turn:2,text:'actual rework output'}]);
});
test('known repeat context does not turn genuine foreign steer, missing producer or foreign queue into exclusive ownership',()=>{
 const own=[...root(false),...repeatNotice(1)];
 const manual=msg('manual-steer','other-request');
 const mixed=[...own,splice([manual],0,'next-step'),splice([],1,'next-step'),e('user/message',manual,'append'),text(1),end(1)];
 const prior={kind:'uncertain',currentTurn:null,relatedTurns:[1],questions:[]};
 for(const events of [
   mixed,
   [...root(false),...repeatNotice(1,officialNotice(),'next-step',false),text(1),end(1)],
   [...root(false),...repeatNotice(1,officialNotice(),'next-turn'),text(1),end(1)],
   [...root(false),...repeatNotice(1,{...officialNotice(),source:{...officialNotice().source,rpcId:'other-request'}}),text(1),end(1)],
 ]){
   const proof=ask(events,{}, {...exe,nativeWait:prior});
   assert.equal(proof.phase,'uncertain');assert.deepEqual(proof.handoffs,[]);
 }
});
test('native continued answer turn may contain its own official repeat context, but still requires exact reply and final settlement',()=>{
 const a=timedRoot(),prior=ask(a,{projection:projection([active()])});
 const follow=[...a,...start(2,[answer('late')]),...repeatNotice(2),text(2,'actual answer followup'),end(2)];
 const x=ask(follow,{projection:projection([],[settled()])},{...exe,nativeWait:prior.nativeWait});
 assert.equal(x.phase,'finished');assert.deepEqual(x.nativeWait.relatedTurns,[1,2]);
 assert.equal(x.nativeWait.questions[0].replyMessageId,'late');
 assert.deepEqual(x.handoffs,[{turn:1,text:'Pending actual'},{turn:2,text:'actual answer followup'}]);
});
