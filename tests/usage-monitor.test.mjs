import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { UsageMonitor } from '../usage-monitor.mjs';
import { usageDefinition,localDay } from '../usage-fold.mjs';
import { analyticsDefinition } from '../analytics-fold.mjs';

const sample={inputTokens:7,cacheReadTokens:5,cacheWriteTokens:3,outputTokens:2,totalTokens:17};
const header=(id,isSeeded=false)=>({id,createdAt:100,version:4,isSeeded});
const message=(seq,time,usage=sample)=>({type:'assistant/message',seq,time,data:{turn:seq+1,step:0,usage}});
const absent=(seq,time)=>({type:'assistant/message',seq,time,data:{turn:seq+1,step:0}});
function stateFor(header,events,cut=0,definition=usageDefinition){
  let s=definition.init(header,cut);
  for(const e of events)s=definition.apply(s,e);
  return s;
}
function fixture(t,dir=mkdtempSync(join(tmpdir(),'dsh-usage-monitor-'))){
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let now=new Date(2026,11,29,12).getTime(),listCalls=0,openCalls=0,active=0,maxActive=0,modelCalls=0,brokenList=false,detailRegisters=0;
  const rows=new Map(),states=new Map(),live=new Map();
  const ctx={sessions:{list:()=>[...live.values()],get:id=>live.get(id)}};
  const identity=Symbol('store');
  const persist={identity,persistenceId:'fixture-corpus',list:async()=>{
    listCalls++;if(brokenList)throw Error('listing failure');return [...rows.values()].map(row=>({...row}));
  },stat:async id=>rows.get(id)};
  const data={
    register(def){assert.ok(def===usageDefinition||def===analyticsDefinition);if(def===analyticsDefinition)detailRegisters++;return Promise.resolve({stateOf:source=>def===usageDefinition?source.state:source.analytics,dispose(){}});},
    async open(id,{mode,signal}){assert.equal(mode,'read');signal.throwIfAborted();openCalls++;active++;maxActive=Math.max(maxActive,active);
      try{await sleep(12);signal.throwIfAborted();const row=states.get(id);if(!row)throw Error('unreadable');return row;}
      finally{active--;}
    }
  };
  ctx.get=name=>name==='sessionData'?data:name==='sessionPersistence'?persist:undefined;
  ctx.sessionController={prompt(){modelCalls++;throw Error('must never prompt');}};
  function add(id,events,{seeded=false,cut=0,revision='r1',broken=false,liveSource=false,parentSession,origin}={}){
    const h={...header(id,seeded),...(parentSession?{parentSession}:{}),...(origin?{origin}:{})};
    if(!liveSource)rows.set(id,{header:h,revision,eventCount:events.length});
    if(!broken)states.set(id,{header:h,state:stateFor(h,events,cut),analytics:stateFor(h,events,cut,analyticsDefinition)});
    if(liveSource)live.set(id,{id,header:h,state:stateFor(h,events,cut),analytics:stateFor(h,events,cut,analyticsDefinition)});
  }
  const monitors=[];
  function make(){const m=new UsageMonitor(ctx,dir,{clock:()=>now,refreshMs:100,retryMs:50});monitors.push(m);return m;}
  t.after(()=>monitors.forEach(m=>m.close()));
  async function ready(m){
    for(let i=0;i<100;i++){
      const snap=m.read();
      if(m.inventory&&!m.scanning)return snap;
      await sleep(10);
    }
    assert.fail('usage inventory did not finish');
  }
  return {ctx,dir,add,make,ready,rows,states,live,get now(){return now;},advance:ms=>{now+=ms;},
    counts:()=>({listCalls,openCalls,maxActive,modelCalls,detailRegisters}),failList:()=>{brokenList=true;}};
}

test('cold aggregate uses official revisions, distinct live id precedence, fork cut, date, missing and bounded reads',async t=>{
  const f=fixture(t),old=f.now-24*3600000,today=f.now;
  f.add('original',[message(0,old)]);
  f.add('fork',[message(0,old),message(1,today)],{seeded:true,cut:1});
  f.add('no-report',[absent(0,today)]);
  f.add('archived',[message(0,today)]);
  f.add('unreadable',[],{broken:true});
  // One logical id seen in both storage and live = current live source only.
  f.add('live',[message(0,old)]);f.add('live',[message(0,old),message(1,today)],{liveSource:true});
  const m=f.make(),initial=m.read();assert.equal(initial.status,'loading');assert.equal(initial.total,null);
  const x=await f.ready(m);
  assert.equal(x.scope,'retained-profile-sessions');assert.equal(x.day,localDay(today));
  assert.deepEqual(x.sessions,{total:6,scanned:5,unavailable:1});
  assert.equal(x.status,'partial');assert.equal(x.total.totalTokens,85);assert.equal(x.today.totalTokens,51);
  assert.equal(x.total.inputTokens,75);assert.equal(x.total.outputTokens,10);
  assert.equal(x.total.cacheReadTokens,25);assert.equal(x.total.missingCalls,1);assert.equal(x.today.missingCalls,1);
  assert.equal(f.counts().maxActive,2);assert.equal(f.counts().openCalls,5);
  const before=f.counts();for(let i=0;i<20;i++)assert.deepEqual(m.read(),x);
  assert.deepEqual(f.counts(),before);assert.equal(before.modelCalls,0);
  // Full service restart reuses verified cold revisions; only unreadable is retried.
  m.close();const reboot=f.make(),again=await f.ready(reboot);
  assert.deepEqual(again,x);assert.equal(f.counts().openCalls,6);
  // Live progress uses current official state; no history rescan or duplicate id.
  const newer=[message(0,old),message(1,today),message(2,today)];
  f.add('live',newer,{liveSource:true});
  assert.equal(reboot.read().total.totalTokens,102);assert.equal(f.counts().openCalls,6);
  // Stored new revision is read once, deletion nowhere in retained corpus.
  f.rows.delete('fork');f.add('archived',[message(0,today),message(1,today)],{revision:'r2'});
  f.advance(120);let changed=await f.ready(reboot);
  assert.equal(changed.sessions.total,5);assert.equal(changed.total.totalTokens,102);
  assert.equal(f.counts().openCalls,8);assert.equal(f.counts().modelCalls,0);
});
test('unknown report remains unknown, genuine recorded zero and empty inventory are distinct',async t=>{
  const f=fixture(t),m=f.make();
  const empty=await f.ready(m);assert.equal(empty.status,'ready');assert.equal(empty.total.totalTokens,0);
  f.add('missing',[absent(0,f.now)]);f.advance(120);
  const unknown=await f.ready(m);assert.equal(unknown.status,'partial');assert.equal(unknown.total,null);assert.equal(unknown.today,null);
  const zero={inputTokens:0,outputTokens:0,totalTokens:0,cacheReadTokens:0,cacheWriteTokens:0};
  f.add('zero',[message(0,f.now,zero)]);f.advance(120);
  const reported=await f.ready(m);assert.equal(reported.status,'partial');assert.equal(reported.total.totalTokens,0);assert.equal(reported.total.reportedCalls,1);
});
test('cache identity and changed revisions are never reused as a current snapshot; failed listing marked partial',async t=>{
  const f=fixture(t),m=f.make();f.add('s',[message(0,f.now)]);
  const a=await f.ready(m);assert.equal(a.total.totalTokens,17);assert.equal(a.status,'ready');
  f.add('s',[message(0,f.now),message(1,f.now)],{revision:'changed'});f.advance(120);
  const b=await f.ready(m);assert.equal(b.total.totalTokens,34);assert.equal(f.counts().openCalls,2);
  f.failList();f.advance(120);
  const failed=await f.ready(m);assert.equal(failed.status,'partial');assert.equal(failed.total.totalTokens,34);
});
test('timezone day changes recompute without a corpus read; unknown date never becomes a false today zero',async t=>{
  const f=fixture(t);f.add('old',[message(0,f.now)]);
  const m=f.make(),initial=await f.ready(m);assert.equal(initial.today.totalTokens,17);
  f.advance(24*3600000);const next=await f.ready(m);
  assert.equal(next.today.totalTokens,0);assert.equal(next.total.totalTokens,17);
  // One malformed old timestamp remains in lifetime, not a fabricated day.
  f.add('unknown-day',[message(0,NaN)]);f.advance(120);
  const undated=await f.ready(m);assert.equal(undated.status,'partial');assert.equal(undated.today,null);assert.equal(undated.total.totalTokens,34);
});

test('owner details lazily share revision-aware corpus, preserve exact totals, heatmap and project membership',async t=>{
  const f=fixture(t),old=f.now-24*3600000,today=f.now;
  const project={id:'a',title:'Project A',sessionIds:['parent','fork'],getSessionHeaders(){return [];}};
  f.ctx.workspaceRegistry={list:()=>[project],get:id=>id===project.id?project:null};
  f.add('parent',[message(0,old)]);
  f.add('fork',[message(0,old),message(1,today)],{seeded:true,cut:1});
  f.add('child',[message(0,today)],{origin:'subagent',parentSession:'parent'});
  f.add('missing',[absent(0,old)]);
  const m=f.make(),initial=await f.ready(m);
  assert.equal(initial.total.totalTokens,51);
  assert.equal(initial.today.totalTokens,34);
  assert.equal(f.counts().detailRegisters,0,'compact meter must not register expensive details');
  const baseOpen=f.counts().openCalls;
  const first=m.readAnalytics();
  assert.equal(first.analytics.status,'loading');
  async function ready(instance){
    for(let i=0;i<150;i++){
      const snap=instance.readAnalytics();
      if(snap.analytics.status!=='loading')return snap;
      await sleep(10);
    }
    assert.fail('detail inventory did not finish');
  }
  const x=await ready(m);
  assert.equal(f.counts().detailRegisters,1);
  assert.equal(f.counts().openCalls,baseOpen+4);
  assert.equal(x.total.totalTokens,51);assert.equal(x.today.totalTokens,34);
  const p=x.analytics.periods.total;
  assert.equal(Object.values(p.composition).reduce((a,b)=>a+b,0),51);
  assert.equal(p.compositionEstimated,true);
  const a=p.projects.find(x=>x.name==='Project A');
  assert.equal(a.sessions,3);assert.equal(a.tokens,51);
  assert.equal(p.projects.find(x=>x.name==='未归属项目').tokens,null);
  const days=x.analytics.days, todayCell=days.find(d=>d.day===localDay(today)), oldCell=days.find(d=>d.day===localDay(old));
  assert.ok(days.length>=365&&days.length<=366);assert.equal(todayCell.tokens,34);assert.equal(todayCell.status,'ready');
  assert.equal(oldCell.tokens,17);assert.equal(oldCell.status,'partial');
  assert.ok(days.some(d=>d.tokens===0&&d.status==='ready'));
  const before=f.counts();for(let i=0;i<8;i++)m.readAnalytics();assert.deepEqual(f.counts(),before);
  // Separate detail cache survives restart. Reopen only changed revision, not
  // all sessions; no provider calls.
  m.close();const reboot=f.make();await f.ready(reboot);const afterBase=f.counts().openCalls;
  const again=await ready(reboot);assert.equal(again.total.totalTokens,51);assert.equal(f.counts().openCalls,afterBase);
  f.advance(31000);
  f.add('parent',[message(0,old),message(1,today)],{revision:'r2'});
  await f.ready(reboot);const compactOpen=f.counts().openCalls;
  assert.equal(reboot.read().today.totalTokens,51);
  const updated=await ready(reboot);assert.equal(updated.today.totalTokens,51);
  assert.equal(f.counts().openCalls,compactOpen+1,'after inactivity only changed detail revision should reopen');
  assert.equal(f.counts().modelCalls,0);assert.equal(f.counts().maxActive,2);
});


test('rapid selected day reads use the same cached numeric summaries, fork cut and local settlement boundaries',async t=>{
 const f=fixture(t),today=f.now,midnight=new Date(today);midnight.setHours(0,0,0,0);
 const before=midnight.getTime()-1,after=midnight.getTime()+1;
 const prev=localDay(before),day=localDay(after);
 const project={id:'main',title:'Main project',sessionIds:['original','fork']};
 f.ctx.workspaceRegistry={list:()=>[project]};
 f.add('original',[message(0,before),message(1,after)]);
 f.add('fork',[message(0,before),message(1,after)],{seeded:true,cut:1});
 f.add('no-report',[absent(0,before)]);
 const m=f.make(),loading=m.readAnalytics(prev);
 assert.equal(loading.analytics.selectedDay.day,prev);assert.equal(loading.analytics.selectedDay.status,'unknown');
 assert.equal(loading.analytics.selectedDay.usage,null);
 let settled;
 for(let i=0;i<150;i++){
   settled=m.readAnalytics(prev);
   if(settled.analytics.status!=='loading')break;
   await sleep(10);
 }
 assert.ok(settled&&settled.analytics.status!=='loading');
 const last=settled.analytics.selectedDay;
 assert.equal(last.usage.totalTokens,17);assert.equal(last.usage.missingCalls,1);assert.equal(last.status,'partial');
 assert.equal(last.details.projects.find(x=>x.id==='main').tokens,17);
 assert.ok(last.details.projects.find(x=>x.id==='__unassigned__').tokens===null);
 assert.equal(last.details.composition.unattributed,17);
 assert.equal(last.details.compositionPartial,true);
 assert.equal(settled.total.totalTokens,51);assert.equal(settled.today.totalTokens,34);
 const counts=f.counts();
 for(let i=0;i<18;i++){
   const x=m.readAnalytics(i%2===0?day:prev),d=x.analytics.selectedDay;
   assert.equal(d.day,i%2===0?day:prev);assert.equal(d.usage.totalTokens,i%2===0?34:17);
   assert.equal(x.analytics.days.find(c=>c.day===d.day).tokens,d.usage.totalTokens);
   assert.equal(x.analytics.days.find(c=>c.day===d.day).status,d.status);
 }
 assert.deepEqual(f.counts(),counts);assert.equal(counts.modelCalls,0);
 assert.throws(()=>m.readAnalytics('2026-02-30'),/unsupported analytics day/);
 assert.throws(()=>m.readAnalytics('2027-01-01'),/unsupported analytics day/);
 m.close();
 assert.deepEqual(m.readAnalytics(prev).analytics.selectedDay,{day:prev,usage:null,details:null,status:'unknown'});
});

test('fully scanned empty corpus and failed detail registration keep selected-day truth independent',async t=>{
 const f=fixture(t),day=localDay(f.now),m=f.make();
 await f.ready(m);
 const d=m.readAnalytics(day).analytics.selectedDay;assert.equal(d.day,day);assert.equal(d.usage.totalTokens,0);assert.equal(d.status,'ready');
 // Force optional analytics projection error while retained daily billing remains available.
 const f2=fixture(t),m2=f2.make();f2.add('original',[message(0,f2.now)]);
 await f2.ready(m2);
 const data=f2.ctx.get('sessionData'),original=data.register;
 data.register=def=>{if(def===analyticsDefinition)throw Error('optional detail unavailable');return original(def);};
 m2.readAnalytics(day);
 let snap;
 for(let i=0;i<80;i++){snap=m2.readAnalytics(day);if(snap.analytics.status==='unavailable')break;await sleep(10);}
 assert.equal(snap.analytics.status,'unavailable');
 assert.equal(snap.analytics.selectedDay.usage.totalTokens,17);
 assert.equal(snap.analytics.selectedDay.status,'ready');
 assert.equal(snap.analytics.selectedDay.details,null);
 assert.equal(f2.counts().modelCalls,0);
});
