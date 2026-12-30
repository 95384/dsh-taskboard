import test from 'node:test';
import assert from 'node:assert/strict';
import {analyticsView,dailyActivity} from '../analytics-view.mjs';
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
