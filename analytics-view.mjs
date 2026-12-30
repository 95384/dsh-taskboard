// Owner dashboard aggregation. Raw logs and command/message arguments never
// cross this boundary. Actual usage and the heatmap share the existing precise
// usage projection; composition/timing/counts are separately derived.
import { emptyBucket, mergeBuckets, localDay } from './usage-fold.mjs';
import { emptyAnalyticsBucket, mergeAnalyticsBuckets } from './analytics-fold.mjs';

const count=n=>Number.isSafeInteger(n)&&n>=0;
const sum=(a,b)=>{if(!count(a)||!count(b)||!count(a+b))throw new RangeError('analytics count');return a+b;};
const reported=b=>b&&(b.reportedCalls>0||b.missingCalls>0);
const incomplete=b=>!!b&&(b.missingCalls>0||b.incompleteCalls>0);
const periodBucket=(summary,day)=>day?summary.days[day]??null:summary.totals;
const safeTitle=t=>typeof t==='string'&&t.trim()&&t.isWellFormed()
  ?t.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,160).toWellFormed():'未命名项目';

function projectLookup(ctx,meta){
  const bySession=new Map(),byId=new Map();
  try{
    for(const w of ctx.workspaceRegistry?.list?.()??[]){
      if(typeof w?.id!=='string')continue;
      byId.set(w.id,safeTitle(w.title));
      const ids=new Set([...(Array.isArray(w.sessionIds)?w.sessionIds:[]),
        ...(w.getSessionHeaders?.()??[]).map(x=>x?.id)]);
      for(const id of ids)if(typeof id==='string'){
        if(bySession.has(id)&&bySession.get(id)!==w.id)bySession.set(id,null);
        else if(!bySession.has(id))bySession.set(id,w.id);
      }
    }
  }catch{/* unlisted projects remain explicitly unassigned */}
  const find=id=>{
    const visited=new Set();
    // A subagent inherits its real owning main session's project only when
    // the official header has a verifiable parent chain. No path heuristic.
    while(typeof id==='string'&&!visited.has(id)){
      visited.add(id);
      if(bySession.has(id))return bySession.get(id);
      const h=meta.get(id);
      id=h?.origin==='subagent'?h.parentSession:null;
    }
    return null;
  };
  return {find,name:id=>byId.get(id)??'未命名项目'};
}
function projectRows(ctx,entries,meta,day,coverageMissing){
  // Keep distinct workspace IDs separate even for duplicate display names.
  const projects=new Map(),project=projectLookup(ctx,meta);
  for(const [id,row] of entries){
    const b=row.summary?periodBucket(row.summary,day):null;
    if(day&&row.summary&&!reported(b))continue;
    const key=project.find(id)??'__unassigned__',prev=projects.get(key)??{id:key,name:'未归属项目',sessions:0,tokens:0,hasReport:false,unknown:false};
    if(key!=='__unassigned__'){
      prev.name=project.name(key);
    }
    prev.sessions=sum(prev.sessions,1);
    if(!row.summary||incomplete(b))prev.unknown=true;
    if(b&&b.reportedCalls>0){prev.tokens=sum(prev.tokens,b.totalTokens);prev.hasReport=true;}
    projects.set(key,prev);
  }
  return [...projects.values()].map(({id,name,sessions,tokens,hasReport,unknown})=>({
    id,name,sessions,tokens:hasReport?tokens:unknown?null:0,
    status:unknown||coverageMissing?'partial':'ready'
  })).sort((a,b)=>(b.tokens??-1)-(a.tokens??-1)||b.sessions-a.sessions||a.name.localeCompare(b.name,'zh-CN')||a.id.localeCompare(b.id));
}
function ranked(map){
  return Object.entries(map??{}).filter(([,n])=>count(n)&&n>0)
    .map(([name,count])=>({name,count})).sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name,'zh-CN'));
}
function actualTiming(t,partial){
  if(!t)return null;
  const counts=t.counts??{};
  // No closed timing evidence cannot be called a measured zero. Genuine zero
  // length closed steps may still carry a count.
  if(!(t.activeMs>0)&&!(counts.steps>0)&&!(counts.timedModelCalls>0)&&!(counts.timedToolCalls>0)&&!t.outputMs)return null;
  return {...t,partial:partial||t.partial===true};
}
function detailsPeriod(ctx,entries,details,meta,day,actual,status,baseUnknown){
  let bucket=emptyAnalyticsBucket(),covered=0,expected=0,partial=status==='loading'||status==='unavailable'||baseUnknown;
  for(const [id,base] of entries){
    const use=base.summary?periodBucket(base.summary,day):null;
    const detail=details.get(id);
    if(day&&base.summary&&!reported(use)&&!detail?.summary?.days?.[day])continue;
    expected++;
    if(incomplete(use))partial=true;
    if(!detail?.summary){partial=true;continue;}
    // The current base and detail must describe the same official revision.
    // For cold rows verify identity; collectLive refreshes both together.
    if(!base.summary||base.source==='cold'&&(detail.source!=='cold'||detail.signature!==base.signature)||
      base.source==='live'&&detail.source!=='live'){
      partial=true;continue;
    }
    const data=periodBucket(detail.summary,day);
    if(data){bucket=mergeAnalyticsBuckets(bucket,data);covered++;}
  }
  let composition=null,compositionPartial=partial||bucket.compositionPartial===true;
  if(actual&&count(actual.totalTokens)){
    composition={...bucket.composition};
    const seen=Object.values(composition).reduce(sum,0);
    if(seen>actual.totalTokens){
      // Different or incomplete evidence must not display a pie larger than
      // official reported usage. Account it all as unattributed instead.
      for(const key of Object.keys(composition))composition[key]=0;
      composition.unattributed=actual.totalTokens;compositionPartial=true;
    }else if(seen<actual.totalTokens){
      composition.unattributed=sum(composition.unattributed??0,actual.totalTokens-seen);
      compositionPartial=true;
    }
  }
  return {
    composition,compositionEstimated:true,compositionPartial,
    coverage:{covered,expected},timing:actualTiming(bucket.timing,partial),
    projects:projectRows(ctx,entries,meta,day,baseUnknown),
    skills:ranked(bucket.skills),tools:ranked(bucket.tools),commands:ranked(bucket.commands),
    countsPartial:partial||bucket.countsPartial===true||bucket.timing.partial===true
  };
}

export function dailyActivity(entries,now,globallyUnknown){
  const days=new Map();
  for(const row of entries.values())if(row.summary){
    for(const [date,bucket] of Object.entries(row.summary.days)){
      days.set(date,mergeBuckets(days.get(date)??emptyBucket(),bucket));
    }
  }
  const end=new Date(now),start=new Date(now);
  end.setHours(12,0,0,0);start.setHours(12,0,0,0);
  // Calendar months in the host's current local timezone. Avoid DST and UTC
  // boundary errors by iterating local dates, not adding 24-hour milliseconds.
  start.setFullYear(start.getFullYear()-1);
  start.setDate(start.getDate()+1);
  const out=[];
  for(let date=start;date<=end;date.setDate(date.getDate()+1)){
    const day=localDay(date.getTime()),b=days.get(day);
    const unknown=globallyUnknown||incomplete(b);
    const tokens=b?.reportedCalls>0?b.totalTokens:unknown||b?.missingCalls>0?null:0;
    out.push({day,tokens,status:tokens===null?'unknown':unknown?'partial':'ready'});
  }
  return out;
}

/** Only reads already folded in-memory rows. Called by analytics on demand;
 * never creates a model request or opens a cold session. */
export function analyticsView(ctx,entries,details,meta,usage,now,{status,baseUnknown}){
  return {status,periods:{
    today:detailsPeriod(ctx,entries,details,meta,usage.day,usage.today,status,baseUnknown),
    total:detailsPeriod(ctx,entries,details,meta,null,usage.total,status,baseUnknown)
  },days:dailyActivity(entries,now,baseUnknown)};
}
