import test from 'node:test';
import assert from 'node:assert/strict';
import {analyticsDefinition as def,analyticsSummary,emptyAnalyticsBucket,mergeAnalyticsBuckets,isAnalyticsSummary,compositionKeys,timingKeys} from '../analytics-fold.mjs';
import {usageDefinition,localDay} from '../usage-fold.mjs';

const T=Date.parse('2026-12-30T12:00:00');
const clock=(time=T)=>{
  let seq=0;
  return (type,data={},offset=0,surfaceOp)=>({seq:seq++,type,data,time:time+offset,...(surfaceOp!==undefined?{surfaceOp}:{})});
};
const text=x=>({type:'text',text:x});
const reasoning=x=>({type:'reasoning',text:x});
const msg=(role,content,source)=>({role,content,...(source?{source}:{})});
const report=(inputTokens,outputTokens,cacheReadTokens=0,cacheWriteTokens=0,reasoningTokens)=>({
  inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,totalTokens:inputTokens+outputTokens+cacheReadTokens+cacheWriteTokens,
  ...(reasoningTokens===undefined?{}:{reasoningTokens}),
});
const coord={turn:1,step:1};
const request=(e,tools=[])=>e('request/header',{header:{tools,config:{model:'native'}}});
const system=(e,c,op='append')=>e('system/message',{message:msg('system',[text(c)])},0,op);
const user=(e,c,source={kind:'user'},offset=0)=>e('user/message',{content:[text(c)],source},offset,'append');
const step=(e,offset=0)=>e('step/start',coord,offset);
const finish=(e,offset)=>e('step/end',coord,offset);
const chunk=(type,offset,extra={})=>({type:'chunk',time:T+offset,chunk:{type,...extra}});
const assembly=(e,usage,content,offset,stream=[])=>e('assistant/message',{...coord,usage,message:msg('assistant',content,{kind:'model'}),stream},offset,'append');
function fold(events,cut=0){
  return events.reduce((s,event)=>def.apply(s,event),def.init({},cut));
}
const total=x=>Object.values(x).reduce((a,b)=>a+b,0);
const from=(events,cut)=>analyticsSummary(fold(events,cut));
function compareUsage(events,cut=0){
  const actual=events.reduce((s,event)=>usageDefinition.apply(s,event),usageDefinition.init({},cut));
  const detail=from(events,cut);
  assert.equal(total(detail.totals.composition),actual.totals.totalTokens);
  for(const [date,b] of Object.entries(actual.days))
    assert.equal(total(detail.days[date]?.composition??{}),b.totalTokens);
  return detail;
}

test('known cached input/output total anchors weighted categories without raw text or duplicated reasoning',()=>{
  const e=clock(),events=[request(e,[{name:'bash',parameters:{type:'object'}}]),system(e,'private-system-sample'),
    user(e,'private-owner-sample'),user(e,'private-plugin-data',{kind:'plugin'}),user(e,'private-skill-body',{kind:'skill-invocation',name:'pdf'}),
    step(e,10),assembly(e,report(100,20,70,10,7),[reasoning('private-reasoning'),text('visible answer'),{type:'tool-call',name:'bash',arguments:'private-command-arguments'}],120),finish(e,130)];
  const s=fold(events),{totals,days}=compareUsage(events);
  assert.equal(total(totals.composition),200);assert.equal(totals.composition.modelReasoning,7);
  for(const k of ['systemPrompt','toolDefinitions','userMessage','injectedContent','skillInjection','modelReply','toolCall'])
    assert.ok(totals.composition[k]>0,k);
  assert.equal(totals.composition.unattributed,0);assert.equal(totals.compositionEstimated,true);
  assert.equal(totals.skills.pdf,1);
  assert.equal(Object.keys(days).length,1);
  const serialized=JSON.stringify(s);
  for(const secret of ['private-system-sample','private-owner-sample','private-plugin-data','private-skill-body','private-reasoning','private-command-arguments'])
    assert.ok(!serialized.includes(secret));
  assert.equal(isAnalyticsSummary({totals,days}),true);
});
test('missing or unsupported content is genuinely unattributed, not estimated from an incomplete context',()=>{
  const e=clock(),ev=[request(e,[]),system(e,'known'),e('user/message',{content:[{type:'image',attachment:{secret:'PRIVATE_IMAGE'}}],source:{kind:'user'}},0,'append'),
    step(e,10),assembly(e,report(90,12),[{type:'unrecorded-provider-block'}],40),finish(e,50)];
  const detail=compareUsage(ev).totals;
  assert.equal(detail.composition.unattributed,102);assert.equal(detail.compositionPartial,true);
  assert.equal(detail.timing.other,40);assert.equal(detail.timing.partial,true);
  const missing=clock(),d=compareUsage([assembly(missing,undefined,[text('unknown bill')],1)]).totals;
  assert.equal(total(d.composition),0);assert.equal(d.compositionPartial,true);assert.equal(d.timing.partial,true);
});
test('assistant/attempt replacement, retry, final sample and separate compaction reconcile exact usage and days',()=>{
  const e=clock(),events=[request(e),system(e,'context'),user(e,'question'),step(e,10),
    e('assistant/attempt',{...coord,stream:[chunk('usage',12,{usage:report(10,2)})]},12),
    e('assistant/attempt',{...coord,stream:[chunk('usage',13,{usage:report(20,4)})]},13),
    e('compaction/summary',{usage:report(5,3)},14),
    e('llm/retry-started',coord,15),
    e('assistant/attempt',{...coord,stream:[chunk('usage',17,{usage:report(30,6)})]},17),
    assembly(e,report(40,8),[text('actual final')],21),finish(e,22)];
  const {totals}=compareUsage(events);
  assert.equal(total(totals.composition),80); // 24 + 8 compaction + 48 final
  assert.equal(totals.timing.counts.modelCalls,3);
  assert.ok(totals.composition.unattributed>=8);
  assert.equal(totals.timing.partial,true);
});
test('identical replacement across midnight follows exact settlement day and leaves no bill on earlier day',()=>{
  const anchor=Date.parse('2026-12-30T23:59:58'),e=clock(anchor),bill=report(17,3),events=[
    request(e),system(e,'context'),user(e,'question'),step(e,0),
    e('assistant/attempt',{...coord,stream:[{type:'chunk',chunk:{type:'usage',usage:bill},time:anchor+100}]},100),
    assembly(e,bill,[text('answer')],3000),finish(e,3100)];
  const x=compareUsage(events),d1=localDay(anchor),d2=localDay(anchor+3000);
  assert.equal(total(x.days[d1].composition),0);assert.equal(total(x.days[d2].composition),20);
  assert.equal(x.totals.timing.counts.modelCalls,1);
});
test('inherited parent context weights may be used for new bill, but inherited usage, timing, tools and skills are never counted twice',()=>{
  const e=clock(),parent=[request(e),system(e,'context copied'),user(e,'parent question'),user(e,'skill body',{kind:'skill-invocation',name:'pdf'}),step(e,10),
    e('tool/call',{...coord,callId:'old-bash',name:'bash',arguments:{command:'git status'}},12),
    e('tool/result',{...coord,message:{toolCallId:'old-bash',content:[text('result')]}},14,'append'),
    assembly(e,report(100,30),[text('old answer')],20),finish(e,30)];
  const child=[step(e,40),assembly(e,report(20,5),[text('child answer')],60),finish(e,70)];
  const {totals}=compareUsage([...parent,...child],parent.length);
  assert.equal(total(totals.composition),25);assert.ok(totals.composition.userMessage>0);
  assert.equal(totals.skills.pdf,undefined);assert.deepEqual(totals.commands,{});assert.deepEqual(totals.tools,{});
  assert.equal(totals.timing.counts.steps,1);assert.equal(totals.timing.activeMs,30);
});
test('surface replace removes compacted weight; only replacement content can inform later request',()=>{
  const e=clock(),h=request(e),old=system(e,'x'.repeat(2000)),replacement=system(e,'x',{op:'replace',startSeq:old.seq,endSeq:old.seq});
  const events=[h,old,replacement,user(e,'y'.repeat(100)),step(e,10),assembly(e,report(100,5),[text('answer')],30),finish(e,40)];
  const {composition}=compareUsage(events).totals;
  assert.equal(composition.systemPrompt,1);assert.equal(composition.userMessage,99);
  assert.equal(composition.modelReply,5);
});
test('logged waits/decode/tool execution partition one closed step; parallel/nested duration not duplicated',()=>{
  const e=clock(),stream=[chunk('block-start',20,{blockType:'reasoning'}),
    chunk('reasoning-delta',20,{text:'hidden'}),{type:'reasoning-chunks',time0:T+25,dt:[5],texts:['h','h']},
    chunk('block-end',40),chunk('block-start',40,{blockType:'text'}),chunk('text-delta',40,{text:'reply'}),
    chunk('text-delta',50,{text:'reply'}),chunk('block-end',60),
    chunk('block-start',60,{blockType:'tool-call'}),chunk('tool-call-delta',60,{name:'bash',argumentsDelta:'arg'}),
    chunk('block-end',80),chunk('finish',80)];
  const call=(callId,name,args,at)=>e('tool/call',{...coord,callId,name,arguments:args},at);
  const result=(callId,at)=>e('tool/result',{...coord,message:{toolCallId:callId,content:[text('PRIVATE_OUTPUT')] }},at,'append');
  const events=[request(e),user(e,'task'),step(e,10),assembly(e,report(10,20,0,0,4),[text('reply')],80,stream),
    call('a','bash',{command:'git status --private-secret'},85),call('b','pwsh',JSON.stringify({command:'Get-Content private-file'}),90),
    call('r','run_code',{code:'private code'},92),
    e('tool/ptc-dispatch-start',{rootCallId:'r',parentCallId:'r',subCallId:'nested',name:'skill',arguments:{name:'pdf'}},95),
    e('tool/ptc-dispatch',{rootCallId:'r',parentCallId:'r',subCallId:'nested',name:'skill',isError:false},110),
    result('a',120),result('b',130),result('r',135),call('ask','ask_user_question',{},140),result('ask',170),
    e('approval/asked',{id:'a1'},175),e('approval/decided',{id:'a1'},185),finish(e,200)];
  const s=fold(events),{totals}=compareUsage(events),t=totals.timing;
  assert.equal(t.modelWait,10);assert.equal(t.modelReasoning,20);assert.equal(t.modelReply,20);
  assert.equal(t.toolArguments,20);assert.equal(t.toolExecution,50);
  assert.equal(t.other,30);assert.equal(t.activeMs,150); // 190 wall minus 40 human waits
  assert.equal(t.activeMs,total(Object.fromEntries(timingKeys.map(k=>[k,t[k]]))));
  assert.equal(t.outputTokens,20);assert.equal(t.outputMs,60);assert.equal(t.counts.modelCalls,1);
  assert.equal(t.counts.toolCalls,4);assert.equal(t.counts.timedToolCalls,4);
  assert.equal(totals.tools.run_code,undefined);assert.equal(totals.tools.skill,1);assert.equal(totals.skills.pdf,1);
  assert.deepEqual(totals.commands,{git:1,'get-content':1,run_code:1});
  assert.equal(t.partial,false);
  for(const secret of ['--private-secret','private-file','private code','PRIVATE_OUTPUT'])
    assert.ok(!JSON.stringify(s).includes(secret));
});
test('unknown/missing timing, interrupted open step, malformed times, unsafe names and commands are explicit partial and bounded',()=>{
  const e=clock(),events=[request(e),step(e,10),assembly(e,report(10,4),[text('late')],20,[chunk('text-delta',5,{text:'before step'})]),
    e('tool/call',{...coord,callId:'x',name:'bash',arguments:{command:'super-secret-command --password data'}},25),
    e('tool/call',{...coord,callId:'y',name:'__proto__'},26),
    finish(e,40),step(e,50)];
  const {totals}=compareUsage(events);
  assert.deepEqual(totals.commands,{other:1});assert.equal(totals.tools.__proto__,Object.prototype);
  assert.equal(totals.timing.partial,true);assert.equal(totals.timing.activeMs,30);
  assert.equal(totals.timing.outputMs,0);assert.equal(totals.timing.outputTokens,0);
  assert.ok(!JSON.stringify(fold(events)).includes('super-secret-command'));
});
test('aggregation and cache validator enforce exact nonnegative shapes and disjoint time sums',()=>{
  const e=clock(),s=from([request(e),user(e,'x'),step(e,1),assembly(e,report(5,2),[text('y')],4),finish(e,5)]);
  assert.equal(isAnalyticsSummary(s),true);
  const merged=mergeAnalyticsBuckets(s.totals,s.totals);
  assert.equal(total(merged.composition),14);assert.equal(merged.timing.activeMs,8);
  assert.deepEqual(mergeAnalyticsBuckets(emptyAnalyticsBucket(),s.totals),s.totals);
  for(const invalid of [
    {...s,unexpected:true},
    {...s,totals:{...s.totals,composition:{...s.totals.composition,unattributed:-1}}},
    {...s,totals:{...s.totals,timing:{...s.totals.timing,activeMs:999}}},
    {...s,totals:{...s.totals,commands:{'raw secret path':1}}},
  ])assert.equal(isAnalyticsSummary(invalid),false);
});
test('legacy usage-only assistant settlements without any surface operation preserve state and exact bill',()=>{
  const e=clock(),events=[e('assistant/message',{turn:1,step:1,usage:report(10,5)},1),
    e('assistant/message',{turn:1,step:2,usage:report(20,10)},2),
    e('assistant/message',{turn:1,step:3},3),e('assistant/message',{turn:1,step:4,usage:report(5,2)},4)];
  const {totals}=compareUsage(events);
  assert.equal(total(totals.composition),52);
  assert.equal(totals.composition.unattributed,52);
  assert.equal(totals.compositionPartial,true);
  assert.equal(totals.timing.counts.modelCalls,4);
  assert.equal(totals.timing.partial,true);
});
test('official tool-less header omission is known zero; malformed inherited surface and orphan nested dispatch stay partial without false counts',()=>{
  const e=clock(),header=e('request/header',{header:{config:{model:'m'}}}),userInput=user(e,'x');
  const result=assembly(e,report(9,1),[text('a')],1);
  const valid=compareUsage([header,userInput,result]);
  assert.equal(valid.totals.composition.userMessage,9);assert.equal(valid.totals.composition.toolDefinitions,0);
  const f=clock(),prefix=[f('system/message',{message:{content:[{type:'weird'}]}},1,'append')],events=[...prefix,
    request(f),step(f,10),f('tool/call',{...coord,callId:'r',name:'run_code',arguments:{code:'private'}},11),
    f('tool/ptc-dispatch-start',{rootCallId:'r',parentCallId:'not-real',subCallId:'fake',name:'skill',arguments:{name:'should-not-count'}},12),
    f('tool/ptc-dispatch',{rootCallId:'r',parentCallId:'not-real',subCallId:'fake',name:'skill'},13),
    assembly(f,report(9,1),[text('a')],15),finish(f,20)];
  const detail=compareUsage(events,prefix.length).totals;
  assert.equal(detail.composition.unattributed,9);assert.equal(detail.compositionPartial,true);
  assert.equal(detail.tools.skill,undefined);assert.deepEqual(detail.skills,{});
  assert.equal(detail.timing.partial,true);
});
