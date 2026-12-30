import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { UsageMonitor } from '../usage-monitor.mjs';
import { usageDefinition,localDay } from '../usage-fold.mjs';

const sample={inputTokens:7,cacheReadTokens:5,cacheWriteTokens:3,outputTokens:2,totalTokens:17};
const header=(id,isSeeded=false)=>({id,createdAt:100,version:4,isSeeded});
const message=(seq,time,usage=sample)=>({type:'assistant/message',seq,time,data:{turn:seq+1,step:0,usage}});
const absent=(seq,time)=>({type:'assistant/message',seq,time,data:{turn:seq+1,step:0}});
function stateFor(header,events,cut=0){
  let s=usageDefinition.init(header,cut);
  for(const e of events)s=usageDefinition.apply(s,e);
  return s;
}
function fixture(t,dir=mkdtempSync(join(tmpdir(),'dsh-usage-monitor-'))){
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let now=new Date(2026,11,29,12).getTime(),listCalls=0,openCalls=0,active=0,maxActive=0,modelCalls=0,brokenList=false;
  const rows=new Map(),states=new Map(),live=new Map();
  const ctx={sessions:{list:()=>[...live.values()],get:id=>live.get(id)}};
  const identity=Symbol('store');
  const persist={identity,persistenceId:'fixture-corpus',list:async()=>{
    listCalls++;if(brokenList)throw Error('listing failure');return [...rows.values()].map(row=>({...row}));
  },stat:async id=>rows.get(id)};
  const data={
    register(def){assert.equal(def,usageDefinition);return Promise.resolve({stateOf:source=>source.state,dispose(){}});},
    async open(id,{mode,signal}){assert.equal(mode,'read');signal.throwIfAborted();openCalls++;active++;maxActive=Math.max(maxActive,active);
      try{await sleep(12);signal.throwIfAborted();const row=states.get(id);if(!row)throw Error('unreadable');return row;}
      finally{active--;}
    }
  };
  ctx.get=name=>name==='sessionData'?data:name==='sessionPersistence'?persist:undefined;
  ctx.sessionController={prompt(){modelCalls++;throw Error('must never prompt');}};
  function add(id,events,{seeded=false,cut=0,revision='r1',broken=false,liveSource=false}={}){
    const h=header(id,seeded);
    if(!liveSource)rows.set(id,{header:h,revision,eventCount:events.length});
    if(!broken)states.set(id,{header:h,state:stateFor(h,events,cut)});
    if(liveSource)live.set(id,{id,header:h,state:stateFor(h,events,cut)});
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
    counts:()=>({listCalls,openCalls,maxActive,modelCalls}),failList:()=>{brokenList=true;}};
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
