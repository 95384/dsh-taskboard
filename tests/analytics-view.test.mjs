import test from 'node:test';
import assert from 'node:assert/strict';
import {analyticsView,dailyActivity,daySelection,validAnalyticsDay} from '../analytics-view.mjs';
import {spawnSync} from 'node:child_process';
import {emptyBucket,normalizeUsage,localDay,mergeBuckets} from '../usage-fold.mjs';
import {emptyAnalyticsBucket} from '../analytics-fold.mjs';

const now=new Date(2026,11,29,12).getTime(),day=localDay(now),prev=localDay(new Date(2026,11,28,12).getTime());
const exact=normalizeUsage({inputTokens:7,cacheReadTokens:5,cacheWriteTokens:3,outputTokens:2,totalTokens:17});
const missing={...emptyBucket(),missingCalls:1};
const zero=normalizeUsage({inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,totalTokens:0});
const base=(bucket,date=day,signature='r')=>({source:'cold',signature,summary:{totals:bucket,days:{[date]:bucket}}});
function detail(n,signature='r',name='skill-test'){
 const b=emptyAnalyticsBucket();b.composition.userMessage=n;b.skills[name]=1;
 return {source:'cold',signature,summary:{totals:b,days:{[day]:b}}};
}
test('heatmap uses host local calendar, includes 365 or 366 consecutive dates, distinguishes no use, missing and partial',()=>{
 const rows=new Map([['mixed',base(mergeBuckets(exact,missing))],['missing',base(missing,prev)],['zero',base(zero,'2026-12-27')]]);
 const calendar=dailyActivity(rows,now,false);
 assert.ok([365,366].includes(calendar.length));assert.equal(calendar.at(-1).day,day);
 assert.deepEqual(calendar.find(c=>c.day===day),{day,tokens:17,status:'partial'});
 assert.deepEqual(calendar.find(c=>c.day===prev),{day:prev,tokens:null,status:'unknown'});
 assert.deepEqual(calendar.find(c=>c.day==='2026-12-27'),{day:'2026-12-27',tokens:0,status:'ready'});
 assert.equal(calendar[0].tokens,0);
 // An unknowable historical session may contain usage on any calendar day.
 const uncertain=dailyActivity(rows,now,true);
 assert.equal(uncertain[0].tokens,null);assert.equal(uncertain[0].status,'unknown');
 assert.equal(new Set(calendar.map(c=>c.day)).size,calendar.length);
});
test('workspace IDs avoid same-title merges, parent lookup groups subagents; stale detail stays unattributed',()=>{
 const spaces=[{id:'w1',title:'Same',sessionIds:['main']},{id:'w2',title:'Same',sessionIds:['independent']}];
 const ctx={workspaceRegistry:{list:()=>spaces}};
 const entries=new Map([['main',base(exact)],['child',base(exact)],['independent',base(exact)],['unmapped',base(exact)]]);
 const details=new Map([['main',detail(17)],['child',detail(17,'old','do-not-use-stale')],['independent',detail(17)],['unmapped',detail(17)]]);
 const meta=new Map([['child',{origin:'subagent',parentSession:'main'}]]);
 const total=mergeBuckets(mergeBuckets(exact,exact),mergeBuckets(exact,exact));
 const view=analyticsView(ctx,entries,details,meta,{day,today:total,total},now,{status:'partial',baseUnknown:false});
 const p=view.periods.total;
 assert.equal(p.composition.userMessage,51);assert.equal(p.composition.unattributed,17);
 assert.equal(p.compositionPartial,true);
 assert.equal(p.skills.some(x=>x.name==='do-not-use-stale'),false);
 assert.equal(p.projects[0].id,'w1');
 assert.deepEqual(p.projects.map(r=>[r.id,r.name,r.sessions,r.tokens]).sort((a,b)=>a[0].localeCompare(b[0])),[['__unassigned__','未归属项目',1,17],['w1','Same',2,34],['w2','Same',1,17]].sort((a,b)=>a[0].localeCompare(b[0])));
 assert.equal(p.projects.reduce((s,p)=>s+p.tokens,0),total.totalTokens);
});
test('when detail overcounts the measured aggregate, only exact measured unattributed survives',()=>{
 const entries=new Map([['main',base(exact)]]);
 const details=new Map([['main',detail(18)]]);
 const v=analyticsView({},entries,details,new Map(),{day,today:exact,total:exact},now,{status:'ready',baseUnknown:false});
 assert.equal(v.periods.total.composition.unattributed,17);
 assert.equal(v.periods.total.composition.userMessage,0);
 assert.equal(v.periods.total.compositionPartial,true);
});

test('a recorded but untimed model call does not manufacture a zero-duration pie',()=>{
 const b=emptyAnalyticsBucket();b.composition.unattributed=17;b.timing.counts.modelCalls=1;b.timing.partial=true;
 const entries=new Map([['main',base(exact)]]),details=new Map([['main',{source:'cold',signature:'r',summary:{totals:b,days:{[day]:b}}}]]);
 const p=analyticsView({},entries,details,new Map(),{day,today:exact,total:exact},now,{status:'ready',baseUnknown:false}).periods.total;
 assert.equal(p.timing,null);assert.equal(p.composition.unattributed,17);assert.equal(p.countsPartial,true);
 // A truly closed zero-duration step, if recorded, remains a valid zero.
 b.timing.counts.steps=1;
 assert.equal(analyticsView({},entries,details,new Map(),{day,today:exact,total:exact},now,{status:'ready',baseUnknown:false}).periods.total.timing.activeMs,0);
});


test('selected calendar day uses its exact six detail projections and preserves today/total/heatmap independently',()=>{
 const ctx={workspaceRegistry:{list:()=>[{id:'past',title:'Yesterday',sessionIds:['past-session']},{id:'today',title:'Today',sessionIds:['today-session']}]}};
 const first=normalizeUsage({inputTokens:100,outputTokens:11,cacheReadTokens:3,cacheWriteTokens:2,totalTokens:116});
 const second=normalizeUsage({inputTokens:13,outputTokens:2,cacheReadTokens:7,cacheWriteTokens:1,totalTokens:23});
 const entries=new Map([['past-session',base(first,prev)],['today-session',base(second,day)]]);
 function section(bucket,date,name){
   const d=emptyAnalyticsBucket();
   d.composition.userMessage=bucket.totalTokens;
   d.timing.other=d.timing.activeMs=bucket.totalTokens;
   d.timing.counts.steps=1;
   d.skills[name+'-skill']=2;d.tools[name+'-tool']=3;d.commands[name+'-command']=4;
   return {source:'cold',signature:'r',summary:{totals:d,days:{[date]:d}}};
 }
 const details=new Map([['past-session',section(first,prev,'past')],['today-session',section(second,day,'current')]]);
 const u={day,today:second,total:mergeBuckets(first,second)};
 const args=[ctx,entries,details,new Map(),u,now];
 const defaults=analyticsView(...args,{status:'ready',baseUnknown:false});
 const date=analyticsView(...args,{status:'ready',baseUnknown:false,day:prev});
 assert.equal(Object.hasOwn(defaults,'selectedDay'),false);
 assert.deepEqual({...date,selectedDay:undefined},{...defaults,selectedDay:undefined});
 const selected=date.selectedDay,p=selected.details;
 assert.equal(selected.day,prev);assert.equal(selected.status,'ready');assert.deepEqual(selected.usage,first);
 assert.equal(p.composition.userMessage,116);assert.equal(p.timing.activeMs,116);
 assert.deepEqual(p.projects.map(x=>[x.id,x.sessions,x.tokens]),[['past',1,116]]);
 assert.deepEqual(p.skills,[{name:'past-skill',count:2}]);assert.deepEqual(p.tools,[{name:'past-tool',count:3}]);assert.deepEqual(p.commands,[{name:'past-command',count:4}]);
 const current=analyticsView(...args,{status:'ready',baseUnknown:false,day}).selectedDay;
 assert.deepEqual(current.usage,second);assert.deepEqual(current.details,defaults.periods.today);
 const unavailable=analyticsView(...args,{status:'unavailable',baseUnknown:false,day:prev}).selectedDay;
 assert.deepEqual(unavailable,{day:prev,usage:first,details:null,status:'ready'});
});

test('selected date matches ready zero, partial known total, fully unknown or missing heatmap cells exactly',()=>{
 const rows=new Map([['mixed',base(mergeBuckets(exact,missing))],['missing',base(missing,prev)],['zero',base(zero,'2026-12-27')]]);
 for(const globallyUnknown of [false,true]){
  for(const c of dailyActivity(rows,now,globallyUnknown)){
   const d=daySelection(rows,c.day,globallyUnknown);
   assert.equal(d.day,c.day);assert.equal(d.status,c.status);assert.equal(d.usage?.totalTokens??null,c.tokens);
  }
 }
 assert.equal(daySelection(rows,day,false).usage.totalTokens,17);
 assert.equal(daySelection(rows,day,false).usage.missingCalls,1);
 assert.equal(daySelection(rows,prev,false).usage,null);
 const zeroSelection=daySelection(rows,'2026-12-27',false);
 assert.equal(zeroSelection.status,'ready');assert.equal(zeroSelection.usage.reportedCalls,1);assert.equal(zeroSelection.usage.totalTokens,0);
});

test('strict calendar dates and local rolling-year validation include the exact first and last heatmap day',()=>{
 const interval=dailyActivity(new Map(),now,false);
 assert.equal(validAnalyticsDay(interval[0].day,now),true);assert.equal(validAnalyticsDay(day,now),true);
 const older=new Date(interval[0].day+'T00:00:00Z');older.setUTCDate(older.getUTCDate()-1);
 assert.equal(validAnalyticsDay(older.toISOString().slice(0,10),now),false);
 for(const bad of ['2025-02-29','2026-11-31','2026-12-30','2026-2-01','2026-12-29T12:00:00Z','',' 2026-12-29',null,20261229])
   assert.equal(validAnalyticsDay(bad,now),false,String(bad));
 const leap=new Date(2024,2,10,12).getTime();assert.equal(validAnalyticsDay('2024-02-29',leap),true);
});

test('daily date validation and usage remain host-local across UTC midnight, DST and leap-day rollovers',()=>{
 const module=new URL('../analytics-view.mjs',import.meta.url).href;
 const usageModule=new URL('../usage-fold.mjs',import.meta.url).href;
 const run=spawnSync(process.execPath,['--input-type=module','-e',`
  import assert from 'node:assert/strict';
  import {dailyActivity,daySelection,validAnalyticsDay} from ${JSON.stringify(module)};
  import {normalizeUsage,mergeBuckets,localDay} from ${JSON.stringify(usageModule)};
  const t=Date.parse('2024-03-10T07:59:59Z'),u=t+1000;
  assert.equal(localDay(t),'2024-03-09');assert.equal(localDay(u),'2024-03-10');
  const a=normalizeUsage({inputTokens:4,outputTokens:1,cacheReadTokens:0,cacheWriteTokens:0,totalTokens:5});
  const b=normalizeUsage({inputTokens:8,outputTokens:1,cacheReadTokens:0,cacheWriteTokens:0,totalTokens:9});
  const rows=new Map([['one',{summary:{days:{[localDay(t)]:a,[localDay(u)]:b},totals:mergeBuckets(a,b)}}]]);
  const today=Date.parse('2024-03-10T20:00:00Z'),dates=dailyActivity(rows,today,false);
  assert.equal(dates.at(-1).day,'2024-03-10');
  assert.equal(daySelection(rows,'2024-03-09',false).usage.totalTokens,5);
  assert.equal(daySelection(rows,'2024-03-10',false).usage.totalTokens,9);
  assert.ok(validAnalyticsDay('2024-02-29',today));
  assert.equal(validAnalyticsDay('2023-02-29',today),false);
  assert.equal(dates.length,new Set(dates.map(c=>c.day)).size);
  const leap=Date.parse('2024-02-29T20:00:00Z'),leapDates=dailyActivity(rows,leap,false);
  assert.equal(leapDates.at(-1).day,'2024-02-29');
  assert.ok(validAnalyticsDay(leapDates[0].day,leap));
  assert.equal(validAnalyticsDay('2024-03-01',leap),false);
 `],{env:{...process.env,TZ:'America/Los_Angeles'},encoding:'utf8'});
 assert.equal(run.status,0,run.stderr||run.error?.message);
});

test('daily tool and timing emptiness requires synchronized detail even when no bill is present',()=>{
 const row=base(exact,day),entries=new Map([['s',row]]);
 const u={day,today:exact,total:exact};
 const view=(details,status='partial')=>analyticsView({},entries,details,new Map(),u,now,{status,baseUnknown:false,day:prev}).selectedDay;
 const absent=view(new Map());
 assert.equal(absent.usage.totalTokens,0);assert.equal(absent.status,'ready');
 assert.equal(absent.details.countsPartial,true);assert.deepEqual(absent.details.coverage,{covered:0,expected:1});
 const stale=view(new Map([['s',detail(17,'stale')]]));
 assert.equal(stale.details.countsPartial,true);assert.deepEqual(stale.details.coverage,{covered:0,expected:1});
 const empty=view(new Map([['s',detail(17)]]),'ready');
 assert.equal(empty.details.countsPartial,false);assert.deepEqual(empty.details.coverage,{covered:0,expected:0});
 const d=emptyAnalyticsBucket();d.tools.shell=1;d.timing.other=d.timing.activeMs=1000;d.timing.counts.steps=1;
 const active=view(new Map([['s',{source:'cold',signature:'r',summary:{days:{[prev]:d},totals:d}}]]),'ready');
 assert.equal(active.usage.totalTokens,0);assert.equal(active.details.countsPartial,false);
 assert.deepEqual(active.details.tools,[{name:'shell',count:1}]);
 assert.equal(active.details.timing.activeMs,1000);assert.deepEqual(active.details.coverage,{covered:1,expected:1});
});

test('selected date projects list only actually dated calls, not unreadable sessions on every date',()=>{
 const ctx={workspaceRegistry:{list:()=>[{id:'w1',title:'Read',sessionIds:['known','recorded-missing']},{id:'w2',title:'Unread',sessionIds:['unknown']}] }};
 const entries=new Map([['known',base(exact,prev)],['recorded-missing',base(missing,prev)],['unknown',{source:'cold',error:true}]]);
 const u={day,today:null,total:exact};
 const view=analyticsView(ctx,entries,new Map(),new Map(),u,now,{status:'partial',baseUnknown:true,day:prev}).selectedDay;
 assert.equal(view.status,'partial');assert.equal(view.usage.totalTokens,17);assert.equal(view.details.countsPartial,true);
 assert.deepEqual(view.details.projects,[{id:'w1',name:'Read',sessions:2,tokens:17,status:'partial'}]);
 assert.ok(view.details.projects.every(x=>x.id!=='w2'));
 const none=analyticsView(ctx,entries,new Map(),new Map(),u,now,{status:'partial',baseUnknown:true,day}).selectedDay;
 assert.equal(none.usage,null);assert.deepEqual(none.details.projects,[]);assert.equal(none.details.countsPartial,true);
});
