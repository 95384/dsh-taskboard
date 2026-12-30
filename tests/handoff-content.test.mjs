import test from 'node:test';
import assert from 'node:assert/strict';
import { projectHandoffContent } from '../handoff-content.mjs';

const baseTime=Date.parse('2026-12-30T10:00:00Z');
const cfg={provider:'test-provider',model:'test-model'};
const sessionId='owned-session';
const executionId='own-execution';
const btext=text=>({type:'text',text});
const reason=text=>({type:'reasoning',text});
const user=(id,rpcId)=>({id,role:'user',source:{kind:'user',rpcId},content:[btext('USER PRIVATE INPUT')]});
function logBuilder(){
  const events=[];
  const add=(type,data,opts={})=>{
    events.push({seq:events.length,time:baseTime+events.length*10,type,data,...opts});
    return events.at(-1).seq;
  };
  return {
    events,add,
    start(turn,rpcId=executionId,messageId='user-'+turn){
      const m=user(messageId,rpcId);
      add('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:0,inserted:[m]});
      const startSeq=add('turn/start',{turn});
      add('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]});
      add('user/message',m,{surfaceOp:'append'});
      add('request/header',{header:{config:cfg}});
      return startSeq;
    },
    answer(turn,step,content,options={}){
      return add('assistant/message',{turn,step,message:{id:'assistant-'+turn+'-'+step,
          role:'assistant',source:{kind:'model',...cfg,...options.source},content},
          ...(options.interrupted?{interrupted:true}:{})},{surfaceOp:options.surfaceOp??'append'});
    },
    end(turn,kind='completed'){return add('turn/end',{turn,reason:{kind}});},
    snapshot(inheritedEventCount=0){return {session:{id:sessionId,createdAt:baseTime,origin:'user'},inheritedEventCount,events};},
  };
}
const card=(progress,extra={})=>({id:'board-card',workspaceId:'project',sessionId,version:5,
  status:'review',createdAt:new Date(baseTime).toISOString(),updatedAt:new Date(baseTime+60000).toISOString(),
  handoffs:[],comments:[],history:[{at:new Date(baseTime).toISOString(),text:'创建任务：待办'}],
  execution:{id:executionId,sessionId,turn:progress?.startTurn??1,submittedAt:new Date(baseTime).toISOString(),
    phase:'finished',...(progress?{sessionProgress:progress}:{})},...extra});
const progress=(startSeq,startTurn,lastTurn,throughSeq,kind='settled',currentTurn=null)=>({
  scope:'session',startSeq,startTurn,lastTurn,throughSeq,kind,currentTurn,questions:[],
});
const snapshotOptions=(b,extra={})=>({sessionId,inheritedEventCount:0,sessionHeader:b.snapshot().session,...extra});

test('full visible assistant paragraphs in a verified current turn, no hidden reasoning/tool payload or user/system content',()=>{
  const b=logBuilder();const start=b.start(1);
  const first=b.answer(1,1,[reason('HIDDEN FIRST'),btext('First visible progress\n'),{type:'tool-call',name:'private-tool',arguments:'SECRET TOOL ARGS'},btext('second block')]);
  b.add('tool/call',{turn:1,step:1,callId:'tool',name:'bash',arguments:'VERY PRIVATE COMMAND'});
  b.add('tool/result',{turn:1,step:1,message:{role:'tool',toolCallId:'tool',content:[btext('HIDDEN TOOL OUTPUT')]}});
  const final=b.answer(1,2,[btext('Final visible reply'),reason('HIDDEN SECOND')]);
  const end=b.end(1);
  const c=card(progress(start,1,1,end),{handoffs:[{attemptId:executionId,sessionId,turn:1,text:'Final visible reply'}]});
  const out=projectHandoffContent(b.events,c,snapshotOptions(b));
  assert.deepEqual(out.rows.filter(x=>x.kind==='text').map(r=>[r.seq,r.blockIndex,r.text]),[
    [first,1,'First visible progress\n'],[first,3,'second block'],[final,0,'Final visible reply'],
  ]);
  assert.deepEqual(out.coveredTurns,[1]);assert.equal(out.nextCursor,null);
  assert.ok(!/HIDDEN|SECRET|PRIVATE|private-tool/.test(JSON.stringify(out)));
});
test('bound current cycle excludes earlier pre-binding turns and old inherited copied history',()=>{
  const b=logBuilder();b.start(1,'other-rpc');b.answer(1,1,[btext('BEFORE BIND')]);b.end(1);
  const cut=b.events.length;
  const start=b.start(2);const added=b.answer(2,1,[btext('NEW TASK')]);const end=b.end(2);
  const c=card(progress(start,2,2,end));
  const out=projectHandoffContent(b.events,c,snapshotOptions(b,{inheritedEventCount:cut}));
  assert.deepEqual(out.rows.filter(x=>x.kind==='text').map(r=>[r.seq,r.text]),[[added,'NEW TASK']]);
  assert.ok(!JSON.stringify(out).includes('BEFORE BIND'));
});
test('old matching truncated handoff may recover full length across pages; mismatched old mirror never gets replaced',()=>{
  const b=logBuilder();b.start(1);b.answer(1,1,[btext('Old progress')]);const full='a'.repeat(11999)+'😀'+'z'.repeat(45000);
  const final=b.answer(1,2,[btext(full)]);const end=b.end(1);
  const c=card(undefined,{handoffs:[{attemptId:executionId,sessionId,turn:1,text:full.slice(0,11999),truncated:true}]});
  const pieces=[];let page=projectHandoffContent(b.events,c,snapshotOptions(b));
  const snapshot=page.snapshot,throughSeq=page.throughSeq;
  for(let i=0;i<10;i++){
    pieces.push(...page.rows.filter(r=>r.kind==='text'&&r.seq===final));
    if(page.nextCursor===null)break;
    page=projectHandoffContent(b.events,c,snapshotOptions(b,{snapshot,throughSeq,cursor:page.nextCursor}));
  }
  assert.equal(page.nextCursor,null);
  assert.equal(pieces.map(x=>x.text).join(''),full);
  let offset=0;
  for(const p of pieces){assert.equal(p.offset,offset);assert.ok(p.text.isWellFormed());offset+=p.text.length;}
  assert.equal(pieces.at(-1).done,true);
  assert.deepEqual(page.coveredTurns,[1]);
  const mismatch=card(undefined,{handoffs:[{attemptId:executionId,sessionId,turn:1,text:'WRONG MIRROR'}],execution:null});
  const denied=projectHandoffContent(b.events,mismatch,snapshotOptions(b));
  assert.equal(denied.rows.length,0);assert.deepEqual(denied.coveredTurns,[]);
});

test('only completed turns: active, interrupted/failed, duplicate old retry steps excluded; latest stable step preserved',()=>{
  const b=logBuilder();const start=b.start(1);
  b.answer(1,1,[btext('OLD FAILED RETRY')],{interrupted:true});
  b.add('llm/retry',{turn:1,step:1});
  b.add('llm/retry-started',{turn:1,step:1});
  const corrected=b.answer(1,1,[btext('Corrected step')]);
  b.answer(1,2,[btext('OLD DUPLICATE SAME STEP')]);
  const final=b.answer(1,2,[btext('Only latest stable message')]);b.end(1);
  b.start(2,'manual2');b.answer(2,1,[btext('FAILED TURN')]);b.end(2,'error');
  b.start(3,'manual3');b.answer(3,1,[btext('STILL RUNNING DO NOT MIRROR')]);
  const c=card(progress(start,1,3,b.events.length-1,'running',3),{status:'doing'});
  const out=projectHandoffContent(b.events,c,snapshotOptions(b));
  assert.deepEqual(out.rows.map(x=>[x.seq,x.text]),[[corrected,'Corrected step'],[final,'Only latest stable message']]);
  assert.deepEqual(out.coveredTurns,[1]);
});
test('same-session valid old explicit root recovers without old handoff; preceding unrelated steer content stays out',()=>{
  const b=logBuilder();
  b.start(1,'unrelated');
  b.answer(1,1,[btext('OUTPUT BEFORE OUR REQUEST')]);
  const m=user('new-root-input',executionId);
  const root=b.add('agent/inbox/spliced',{target:'next-step',start:0,removedCount:0,inserted:[m]});
  b.add('agent/inbox/spliced',{target:'next-step',start:0,removedCount:1,inserted:[]});
  b.add('user/message',m,{surfaceOp:'append'});
  const good=b.answer(1,2,[btext('ACTUAL OWN RESULT')]);const end=b.end(1);
  const old=card(undefined);
  const output=projectHandoffContent(b.events,old,snapshotOptions(b));
  assert.deepEqual(output.rows.map(r=>[r.seq,r.text]),[[good,'ACTUAL OWN RESULT']]);
  const scoped=card(progress(1,1,1,end));
  assert.deepEqual(projectHandoffContent(b.events,scoped,snapshotOptions(b)).rows.map(r=>r.seq),[good]);
  const observed=card(progress(root,1,1,end),{execution:{id:'observed-cycle',sessionId,kind:'observed',phase:'finished',sessionProgress:progress(root,1,1,end)}});
  assert.deepEqual(projectHandoffContent(b.events,observed,snapshotOptions(b)).rows.map(r=>r.seq),[good]);
});
test('real structured image-only visible and verified direct/PTC present rows preserve actual order; no forged or failed presentation',()=>{
  const b=logBuilder();const start=b.start(1);
  const image={attachmentId:'sha256:'+'a'.repeat(64),mediaType:'image/png',bytes:512,width:8,height:8,name:'actual.png'};
  const first=b.answer(1,1,[reason('secret reasoning'),{type:'image',attachment:{...image,url:'https://untrusted.invalid/leak',path:'/private-secret'}}]);
  const tool=(step,callId,name)=>b.add('tool/call',{turn:1,step,callId,name,arguments:'NEVER EXPOSE TOOL ARGS'});
  const result=(step,id,ok=true)=>b.add('tool/result',{turn:1,step,message:{role:'tool',toolCallId:id,isError:!ok,content:[btext('NEVER EXPOSE TOOL OUTPUT')]}});
  const present=(callId,path)=>b.add('deliverables/presented',{turn:1,callId,files:[{path,description:'Actual user delivery'}]});
  present('no-real-call','/never-show-forged');
  tool(1,'direct','present');const direct=present('direct','C:\\Workspace\\actual.pdf');result(1,'direct');
  tool(1,'fail','present');present('fail','/never-show-failed');result(1,'fail',false);
  tool(1,'root','run_code');
  b.add('tool/ptc-dispatch-start',{rootCallId:'root',parentCallId:'root',subCallId:'nested',name:'present',arguments:'NEVER EXPOSE NESTED ARGS'});
  const nested=present('nested','/workspace/nested.zip');
  b.add('tool/ptc-dispatch',{rootCallId:'root',parentCallId:'root',subCallId:'nested',name:'present',isError:false,content:[btext('NEVER EXPOSE NESTED OUTPUT')]});
  result(1,'root');
  const end=b.end(1);
  const c=card(progress(start,1,1,end));
  const out=projectHandoffContent(b.events,c,snapshotOptions(b));
  assert.deepEqual(out.rows.map(r=>[r.kind,r.seq]),[['image',first],['file',direct],['file',nested]]);
  assert.deepEqual(out.rows[0].resourceRef,image);
  assert.deepEqual(out.rows.slice(1).map(r=>r.path),['C:\\Workspace\\actual.pdf','/workspace/nested.zip']);
  assert.equal(out.partial,true); // rejected presentations are not silently called complete
  assert.ok(!/NEVER|private-secret|untrusted.invalid|never-show/.test(JSON.stringify(out)));
  const clean=logBuilder(),s=clean.start(1);
  clean.answer(1,1,[{type:'image',attachment:image}]);const finish=clean.end(1);
  const pure=projectHandoffContent(clean.events,card(progress(s,1,1,finish)),snapshotOptions(clean));
  assert.equal(pure.rows[0].kind,'image');assert.deepEqual(pure.coveredTurns,[1]);assert.equal(pure.partial,false);
});
test('snapshot pagination stays fixed across append-only new journal events, detects changed card/projection and rejects forged cursor',()=>{
  const b=logBuilder(),start=b.start(1);
  const full='😀x'.repeat(25000);b.answer(1,1,[btext(full)]);const end=b.end(1);
  const c=card(progress(start,1,1,end));
  const first=projectHandoffContent(b.events,c,snapshotOptions(b));
  assert.ok(first.nextCursor!==null);
  b.start(2,'manual');b.answer(2,1,[btext('LATER MUST NOT ENTER PINNED PAGE')]);b.end(2);
  const opts=snapshotOptions(b,{snapshot:first.snapshot,throughSeq:first.throughSeq,cursor:first.nextCursor});
  const second=projectHandoffContent(b.events,c,opts);
  assert.ok(!JSON.stringify(second).includes('LATER MUST'));
  assert.equal(second.snapshot,first.snapshot);
  assert.throws(()=>projectHandoffContent(b.events,{...c,version:c.version+1},opts),{status:409});
  const changed=structuredClone(b.events);changed.find(x=>x.type==='assistant/message').data.message.content=[btext('changed log')];
  assert.throws(()=>projectHandoffContent(changed,c,opts),{status:409});
  assert.throws(()=>projectHandoffContent(b.events,c,{...opts,cursor:999999}),{status:400});
  assert.throws(()=>projectHandoffContent(b.events,c,snapshotOptions(b,{cursor:1})),{status:400});
  assert.throws(()=>projectHandoffContent(b.events,{...c,sessionId:'unrelated'},opts),{status:400});
});
test('legacy shared cutoff, unverifiable route and non-contiguous log fail closed with old fallback',()=>{
  const b=logBuilder(),start=b.start(1);
  const old=b.answer(1,1,[btext('old shared work')]);const end=b.end(1);
  const c=card(progress(start,1,1,end),{handoffs:[{attemptId:executionId,sessionId,turn:1,text:'old shared work'}],
    sessionTrack:{sessionId,baselineSeq:end,sharedCutoff:true}});
  const shared=projectHandoffContent(b.events,c,snapshotOptions(b));
  assert.equal(shared.rows.length,0);assert.ok(shared.partial);
  const bad=structuredClone(b.events);bad[old].data.message.source.model='different-unproven-model';
  const invalid=projectHandoffContent(bad,card(progress(start,1,1,end)),snapshotOptions(b));
  assert.deepEqual(invalid.rows,[]);assert.ok(invalid.partial);
  const missing=b.events.filter(x=>x.seq!==2);
  const gap=projectHandoffContent(missing,card(progress(start,1,1,end)),snapshotOptions(b));
  assert.equal(gap.snapshot,null);assert.ok(gap.partial);assert.deepEqual(gap.rows,[]);
});

test('internal presented refs include later pages but no arbitrary attachment identifiers or failed files',()=>{
  const b=logBuilder(),start=b.start(1);
  b.answer(1,1,[btext('x'.repeat(80000))]);
  b.add('tool/call',{turn:1,step:1,callId:'present-later',name:'present',arguments:'do not expose'});
  const filed=b.add('deliverables/presented',{turn:1,callId:'present-later',files:[{path:'/workspace/final.png'}]});
  b.add('tool/result',{turn:1,step:1,message:{role:'tool',toolCallId:'present-later',content:[]}});
  const end=b.end(1);
  const p=projectHandoffContent(b.events,card(progress(start,1,1,end)),snapshotOptions(b));
  assert.ok(p.nextCursor!==null);
  assert.ok(p.rows.every(x=>x.kind==='text'));
  assert.deepEqual(p.presented.map(x=>[x.seq,x.path]),[[filed,'/workspace/final.png']]);
  const f=logBuilder(),s=f.start(1);
  f.answer(1,1,[{type:'image',attachment:{attachmentId:'../../private.png',mediaType:'image/png',bytes:512,width:8,height:8}}]);
  const t=f.end(1);
  const invalid=projectHandoffContent(f.events,card(progress(s,1,1,t)),snapshotOptions(f));
  assert.ok(invalid.partial);assert.equal(invalid.rows.length,1);
  assert.equal(invalid.rows[0].kind,'image');
  assert.equal(invalid.rows[0].resourceRef,undefined);
  assert.ok(!JSON.stringify(invalid).includes('private.png'));
  assert.deepEqual(invalid.coveredTurns,[1]);assert.deepEqual(invalid.presented,[]);
});

test('legacy truncated full text rehydrates exactly even when media cannot be admitted; invalid text still uses old fallback',()=>{
  const b=logBuilder();
  b.start(1);
  const full='完整回顾'.repeat(15000)+'😀 END';
  b.answer(1,1,[btext('Progress visible before the large answer')]);
  const final=b.answer(1,2,[btext(full),{type:'image',attachment:{attachmentId:'../../secret-local.png',mediaType:'image/png',bytes:5,width:1,height:1}}]);
  b.add('deliverables/presented',{turn:1,callId:'unproved-file',files:[{path:'/never-expose-secret.pdf'}]});
  const end=b.end(1);
  const c=card(undefined,{handoffs:[{attemptId:executionId,sessionId,turn:1,text:full.slice(0,12000),truncated:true}]});
  let page=projectHandoffContent(b.events,c,snapshotOptions(b)),rows=[];
  const pinned={snapshot:page.snapshot,throughSeq:page.throughSeq};
  do{
    rows.push(...page.rows);assert.ok(page.partial);assert.deepEqual(page.coveredTurns,[1]);
    assert.deepEqual(page.presented,[]);
    if(page.nextCursor===null)break;
    page=projectHandoffContent(b.events,c,snapshotOptions(b,{...pinned,cursor:page.nextCursor}));
  }while(true);
  assert.equal(rows.filter(r=>r.kind==='text'&&r.seq===final).map(r=>r.text).join(''),full);
  const placeholder=rows.find(r=>r.kind==='image');
  assert.ok(placeholder);assert.equal(placeholder.resourceRef,undefined);
  assert.ok(!JSON.stringify(rows).includes('secret-local.png'));
  assert.ok(!JSON.stringify(rows).includes('never-expose-secret.pdf'));
  const malformed=structuredClone(b.events);
  malformed[final].data.message.content.unshift({type:'text',text:'\u0000invalid visible text'});
  // Exact final mirror no longer matches, and no partial projected body
  // can displace the persisted fallback.
  const fallback=projectHandoffContent(malformed,c,snapshotOptions(b));
  assert.ok(fallback.partial);assert.deepEqual(fallback.rows,[]);assert.deepEqual(fallback.coveredTurns,[]);
  // Even if the old final excerpt matches (malformed earlier progress),
  // incomplete text cannot be claimed as a complete replacement.
  const earlier=structuredClone(b.events);
  earlier.find(x=>x.type==='assistant/message').data.message.content=[{type:'text',text:'\u0000invalid earlier progress'}];
  const incomplete=projectHandoffContent(earlier,c,snapshotOptions(b));
  assert.ok(incomplete.partial);assert.deepEqual(incomplete.rows,[]);assert.deepEqual(incomplete.coveredTurns,[]);
});
