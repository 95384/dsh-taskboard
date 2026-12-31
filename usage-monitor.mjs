// Read-only token statistics for the exact session corpus mounted by DSH.
// The only durable plugin data here is a disposable numeric cache keyed by
// the official persistence revision. Do not read user settings or raw files.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { usageDefinition, emptyBucket, mergeBuckets, isUsageBucket, localDay } from './usage-fold.mjs';
import { analyticsDefinition, analyticsSummary, isAnalyticsSummary } from './analytics-fold.mjs';
import { analyticsView, dailyActivity, daySelection, validAnalyticsDay } from './analytics-view.mjs';

const SCOPE='retained-profile-sessions';
const REFRESH_MS=20000, RETRY_MS=4000, CONCURRENCY=2, DETAIL_IDLE_MS=30000;
const CACHE_FORMAT='usage-v1';
const hash=(...values)=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
const zone=()=>Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
const isObject=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const validDateKey=x=>/^\d{4}-\d{2}-\d{2}$/.test(x);
function isSummary(x){
  if(!isObject(x)||!isUsageBucket(x.totals)||!isObject(x.days)||Object.keys(x.days).length>100000)return false;
  try {
    let days=emptyBucket();
    for(const [day,bucket] of Object.entries(x.days)){
      if(!validDateKey(day)||!isUsageBucket(bucket))return false;
      days=mergeBuckets(days,bucket);
    }
    return Object.keys(days).every(key=>days[key]<=x.totals[key]);
  }catch{return false;}
}
function summaryOf(state){
  if(!isSummary(state))throw new Error('usage projection unavailable');
  return {totals:state.totals,days:state.days};
}
function sameHeader(a,b){
  return a?.id===b?.id&&a?.createdAt===b?.createdAt&&a?.version===b?.version&&
    a?.isSeeded===b?.isSeeded&&a?.origin===b?.origin;
}
function signature(record,timezone){
  const h=record.header;
  return hash(CACHE_FORMAT,timezone,record.revision,h.id,h.createdAt,h.version,h.isSeeded,h.origin,record.eventCount??null,record.sizeBytes??null);
}
function countBucket(bucket){
  // No numeric usage recorded for any call: do not turn missing reports into
  // a fabricated zero. An actually empty, fully scanned corpus is truly zero.
  return bucket.reportedCalls===0&&bucket.missingCalls>0?null:bucket;
}
function incomplete(bucket){return bucket.missingCalls>0||bucket.incompleteCalls>0||
  bucket.cacheReadIncomplete>0||bucket.cacheWriteIncomplete>0;}

export function unavailableUsage(now=Date.now(),timezone=zone()){
  return {scope:SCOPE,status:'unavailable',day:localDay(now),timezone,
    sessions:{total:0,scanned:0,unavailable:0},today:null,total:null};
}

/** One disposable cache. It is never the source of truth. A corrupted or
 * locked cache disables persistence without affecting the board or DSH. */
class UsageCache {
  constructor(dir){
    this.db=null;
    if(!dir)return;
    try {
      const filename=join(dir,'usage-cache.sqlite');
      // The profile's data directory was verified by the existing host
      // admission gate. Never follow a preexisting cache symlink.
      try{const st=lstatSync(filename);if(!st.isFile()||st.isSymbolicLink())return;}
      catch(e){if(e.code!=='ENOENT')throw e;const fd=openSync(filename,'wx',0o600);closeSync(fd);}
      for(const suffix of ['-journal','-wal','-shm']){
        try{const st=lstatSync(filename+suffix);if(st.isSymbolicLink()||!st.isFile())return;}
        catch(e){if(e.code!=='ENOENT')throw e;}
      }
      const db=this.db=new DatabaseSync(filename);
      db.exec('PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS usage_cache_v1 (store_key TEXT NOT NULL, session_id TEXT NOT NULL, signature TEXT NOT NULL, summary TEXT NOT NULL, PRIMARY KEY(store_key,session_id)); CREATE TABLE IF NOT EXISTS analytics_cache_v1 (store_key TEXT NOT NULL, session_id TEXT NOT NULL, signature TEXT NOT NULL, summary TEXT NOT NULL, PRIMARY KEY(store_key,session_id))');
      this.select=db.prepare('SELECT signature,summary FROM usage_cache_v1 WHERE store_key=? AND session_id=?');
      this.upsert=db.prepare('INSERT INTO usage_cache_v1(store_key,session_id,signature,summary) VALUES(?,?,?,?) ON CONFLICT(store_key,session_id) DO UPDATE SET signature=excluded.signature,summary=excluded.summary');
      this.ids=db.prepare('SELECT session_id FROM usage_cache_v1 WHERE store_key=?');
      this.drop=db.prepare('DELETE FROM usage_cache_v1 WHERE store_key=? AND session_id=?');
      this.detailSelect=db.prepare('SELECT signature,summary FROM analytics_cache_v1 WHERE store_key=? AND session_id=?');
      this.detailUpsert=db.prepare('INSERT INTO analytics_cache_v1(store_key,session_id,signature,summary) VALUES(?,?,?,?) ON CONFLICT(store_key,session_id) DO UPDATE SET signature=excluded.signature,summary=excluded.summary');
      this.detailIds=db.prepare('SELECT session_id FROM analytics_cache_v1 WHERE store_key=?');
      this.detailDrop=db.prepare('DELETE FROM analytics_cache_v1 WHERE store_key=? AND session_id=?');
    }catch{this.close();}
  }
  get(store,id,sig){
    if(!this.db||!store)return null;
    try {
      const row=this.select.get(store,id);
      if(!row||row.signature!==sig||typeof row.summary!=='string'||row.summary.length>8*1024*1024)return null;
      const result=JSON.parse(row.summary);
      return isSummary(result)?result:null;
    }catch{return null;}
  }
  put(store,id,sig,value){
    if(!this.db||!store)return;
    try {
      const encoded=JSON.stringify(value);
      if(encoded.length<=8*1024*1024)this.upsert.run(store,id,sig,encoded);
    }catch{/* cache is disposable */}
  }
  getDetail(store,id,sig){
    if(!this.db||!store)return null;
    try {
      const row=this.detailSelect.get(store,id);
      if(!row||row.signature!==sig||typeof row.summary!=='string'||row.summary.length>8*1024*1024)return null;
      const value=JSON.parse(row.summary);
      return isAnalyticsSummary(value)?value:null;
    }catch{return null;}
  }
  putDetail(store,id,sig,value){
    if(!this.db||!store||!isAnalyticsSummary(value))return;
    try{
      const encoded=JSON.stringify(value);
      if(encoded.length<=8*1024*1024)this.detailUpsert.run(store,id,sig,encoded);
    }catch{/* cache is disposable */}
  }
  prune(store,retained){
    if(!this.db||!store)return;
    try{
      const obsolete=this.ids.all(store).filter(row=>!retained.has(row.session_id));
      const obsoleteDetails=this.detailIds.all(store).filter(row=>!retained.has(row.session_id));
      if(!obsolete.length&&!obsoleteDetails.length)return;
      this.db.exec('BEGIN');
      try{for(const row of obsolete)this.drop.run(store,row.session_id);for(const row of obsoleteDetails)this.detailDrop.run(store,row.session_id);this.db.exec('COMMIT');}
      catch{this.db.exec('ROLLBACK');}
    }catch{/* cache is disposable */}
  }
  close(){try{this.db?.close();}catch{}this.db=null;}
}

/**
 * The official registry folds only relevant numeric fields and the fork cut.
 * On the first owner read, a bounded background operation inventories the
 * corpus. Cold sessions with matching persisted revisions use a numeric cache;
 * missing/stale ones use the official read-only sessionData service, which
 * validates the log and releases its read handle without activating an Agent.
 * Live data is the authoritative source and is folded incrementally.
 */
export class UsageMonitor {
  constructor(ctx,dir,{clock=()=>Date.now(),refreshMs=REFRESH_MS,retryMs=RETRY_MS}={}){
    this.ctx=ctx;this.clock=clock;this.refreshMs=refreshMs;this.retryMs=retryMs;
    this.timezone=zone();this.cache=new UsageCache(dir);this.abort=new AbortController();
    this.entries=new Map();this.handle=null;this.initPromise=null;this.initFailedAt=-Infinity;
    this.lastScan=-Infinity;this.lastError=false;this.inventory=false;this.scanning=false;
    this.persistentIdentity=null;this.storeKey=null;this.listingMissing=false;this.closed=false;
    this.dirtyInventory=false;this.liveUnavailable=false;
    // Extra projections are registered lazily, only after the owner opens
    // the detailed panel. A compact meter read never loads analytic text
    // lengths, names or timing. Both projections share one cold read worker.
    this.detailEntries=new Map();this.sessionMeta=new Map();this.detailHandle=null;
    this.detailWantedAt=-Infinity;this.detailDirty=false;this.detailInit=null;this.detailFailedAt=-Infinity;
  }
  // The view's polling is independent from board state/CAS. It cannot start a
  // model. No work is performed until an authenticated owner opens the board.
  read(){
    const now=this.clock();
    // Day buckets are computed in the host timezone. If the OS timezone
    // changes during the process, avoid combining two different date rules.
    if(this.closed||zone()!==this.timezone)return unavailableUsage(now,this.timezone);
    this.ensureInitialized(now);
    if(this.handle){
      this.collectLive();
      const interval=this.lastError||this.dirtyInventory?this.retryMs:this.refreshMs;
      if(!this.scanning&&now-this.lastScan>=interval)this.refresh();
    }
    return this.snapshot(now);
  }
  wantsDetail(now=this.clock()){return !!this.detailHandle&&now-this.detailWantedAt<=DETAIL_IDLE_MS;}
  noteLifecycle(){this.dirtyInventory=true;}
  rememberHeader(id,h){
    if(!h||typeof id!=='string')return;
    // Only the official parent identity used for project ancestry is retained;
    // do not keep header titles, cwd, content, or other unrelated metadata.
    const previous=this.sessionMeta.get(id);
    this.sessionMeta.set(id,{origin:typeof h.origin==='string'?h.origin:previous?.origin??null,
      parentSession:typeof h.parentSession==='string'?h.parentSession:previous?.parentSession??null});
  }
  ensureDetail(now){
    if(this.closed||this.detailHandle||this.detailInit||now-this.detailFailedAt<this.refreshMs)return;
    this.detailInit=Promise.resolve(this.initPromise).then(async()=>{
      if(this.closed)return;
      if(!this.handle||!this.data)throw new Error('base usage service unavailable');
      this.detailHandle=await this.data.register(analyticsDefinition);
      if(this.closed){await this.detailHandle.dispose?.();this.detailHandle=null;return;}
      this.detailDirty=true;
      this.collectLive();
      if(!this.scanning)this.refresh();
    }).catch(()=>{this.detailFailedAt=this.clock();}).finally(()=>{this.detailInit=null;});
    this.detailInit.catch(()=>{});
  }
  baseCoverageMissing(){
    if(!this.inventory||this.listingMissing||this.liveUnavailable)return true;
    try{
      return [...this.entries.values()].some(row=>{
        if(!row.summary||row.source==='recent')return true;
        const dated=Object.values(row.summary.days).reduce((n,b)=>n+b.reportedCalls+b.missingCalls,0);
        return dated<row.summary.totals.reportedCalls+row.summary.totals.missingCalls;
      });
    }catch{return true;}
  }
  readAnalytics(day){
    const now=this.clock();
    if(day!==undefined&&!validAnalyticsDay(day,now))throw new RangeError('unsupported analytics day');
    const unavailable={status:'unavailable',periods:{today:null,total:null},days:[],
      ...(day===undefined?{}:{selectedDay:{day,usage:null,details:null,status:'unknown'}})};
    if(this.closed||zone()!==this.timezone)return {...unavailableUsage(now,this.timezone),analytics:unavailable};
    if(this.detailHandle&&!this.wantsDetail(now))this.detailDirty=true;
    this.detailWantedAt=now;
    const base=this.read();
    this.ensureDetail(now);
    if(this.detailHandle&&this.detailDirty&&!this.scanning)this.refresh();
    const incompleteBase=this.baseCoverageMissing();
    let status;
    if(!this.detailHandle)status=this.detailFailedAt!==-Infinity&&!this.detailInit?'unavailable':'loading';
    else if(this.detailDirty||this.scanning||[...this.entries.keys()].some(id=>this.detailEntries.get(id)?.pending))
      status='loading';
    else status=incompleteBase||base.status==='partial'||[...this.entries].some(([id,row])=>{
      const d=this.detailEntries.get(id);
      return !d?.summary||d.source==='recent'||row.source==='cold'&&d.signature!==row.signature;
    })?'partial':'ready';
    try{
      return {...base,analytics:analyticsView(this.ctx,this.entries,this.detailEntries,this.sessionMeta,base,now,
        {status,baseUnknown:incompleteBase,day})};
    }catch{
      try{
        unavailable.days=dailyActivity(this.entries,now,incompleteBase);
        if(day!==undefined)unavailable.selectedDay=daySelection(this.entries,day,incompleteBase);
      }catch{/* retain the explicit unknown selection if basic aggregation fails */}
      return {...base,analytics:unavailable};
    }
  }
  ensureInitialized(now){
    if(this.handle||this.initPromise||now-this.initFailedAt<this.refreshMs)return;
    this.initPromise=Promise.resolve().then(async()=>{
      try{
        // An absent optional usage service must not prevent the existing
        // board from loading. Both official tested Web/Desktop profiles supply it.
        const data=this.ctx.get?.('sessionData')??this.ctx.sessionData;
        if(!data||typeof data.register!=='function')throw new Error('usage service unavailable');
        const registration=data.register(usageDefinition);
        this.handle=await registration;
        if(this.closed){await this.handle.dispose?.();this.handle=null;return;}
        this.data=data;
        this.collectLive();this.refresh();
      }catch{this.initFailedAt=this.clock();}
    }).finally(()=>{this.initPromise=null;});
    // No caller blocks a host UI or accumulates a promise queue.
    this.initPromise.catch(()=>{});
  }
  collectLive(){
    if(!this.handle||this.closed)return;
    let live;
    try{live=this.ctx.sessions.list();this.liveUnavailable=false;}catch{this.liveUnavailable=true;this.lastError=true;return;}
    const present=new Set();
    for(const session of live){
      const id=session.id;present.add(id);
      const previous=this.entries.get(id);
      this.rememberHeader(id,session.header);
      try {
        const raw=this.handle.stateOf(session);
        if(!(previous?.source==='live'&&previous.raw===raw)){
          const summary=summaryOf(raw);
          this.entries.set(id,{source:'live',raw,summary});
        }
      }catch{this.entries.set(id,{source:'live',error:true});}
      if(this.wantsDetail()){
        const old=this.detailEntries.get(id);
        try{
          const raw=this.detailHandle.stateOf(session);
          if(!(old?.source==='live'&&old.raw===raw))
            this.detailEntries.set(id,{source:'live',raw,summary:analyticsSummary(raw)});
        }catch{this.detailEntries.set(id,{source:'live',error:true});}
      }
    }
    // Until official persistence inventory reconciles a disposed session,
    // keep its last confirmed data, avoiding transient drops between flush
    // and a subsequent cold listing. It will never be counted twice.
    for(const [id,entry] of this.entries){
      if(entry.source==='live'&&!present.has(id)){
        this.entries.set(id,{source:'recent',summary:entry.summary,error:entry.error});
        this.dirtyInventory=true;
      }
    }
    if(this.wantsDetail())for(const [id,row] of this.detailEntries){
      if(row.source==='live'&&!present.has(id)){
        this.detailEntries.set(id,{source:'recent',summary:row.summary,error:row.error});
        this.detailDirty=true;this.dirtyInventory=true;
      }
    }
  }
  refresh(){
    if(this.closed||!this.handle||this.scanning)return;
    this.scanning=true;this.lastScan=this.clock();this.dirtyInventory=false;
    const wantDetail=this.wantsDetail();if(wantDetail)this.detailDirty=false;
    const signal=this.abort.signal;
    (async()=>{
      const persist=this.ctx.get?.('sessionPersistence')??this.ctx.sessionPersistence;
      if(!persist||typeof persist.list!=='function'){
        this.listingMissing=true;this.inventory=true;this.lastError=true;
        return;
      }
      // Revisions are comparable across instances only with persistenceId.
      // A switched mounted store must never reuse another store's cache.
      const identity=persist.identity??persist;
      const key=typeof persist.persistenceId==='string'?hash(persist.persistenceId):null;
      if(this.persistentIdentity!==identity){
        for(const [id,row] of this.entries)if(row.source!=='live'){this.entries.delete(id);this.sessionMeta.delete(id);}
        for(const [id,row] of this.detailEntries)if(row.source!=='live')this.detailEntries.delete(id);
        this.persistentIdentity=identity;this.storeKey=key;
      }
      const records=await persist.list({signal});
      signal.throwIfAborted();
      this.collectLive();
      const listed=new Map();
      for(const record of records){
        if(typeof record?.header?.id!=='string'||typeof record.revision!=='string')continue;
        listed.set(record.header.id,record);this.rememberHeader(record.header.id,record.header);
      }
      // If a list changes while being read, the exact current live source
      // takes precedence; non-live rows disappear only after a fresh list.
      for(const [id,row] of this.entries){
        if(row.source!=='live'&&!listed.has(id)){this.entries.delete(id);this.sessionMeta.delete(id);this.detailEntries.delete(id);}
      }
      const queue=[];
      for(const [id,record] of listed){
        if(this.entries.get(id)?.source==='live')continue;
        const sig=signature(record,this.timezone);
        const old=this.entries.get(id),oldDetail=this.detailEntries.get(id);
        let needBase=!(old?.source==='cold'&&old.signature===sig&&old.summary),
          needDetail=wantDetail&&!(oldDetail?.source==='cold'&&oldDetail.signature===sig&&oldDetail.summary);
        if(needBase){
          const cached=this.cache.get(key,id,sig);
          if(cached){this.entries.set(id,{source:'cold',signature:sig,summary:cached});needBase=false;}
          else this.entries.set(id,{source:'cold',signature:sig,pending:true});
        }
        if(needDetail){
          const cached=this.cache.getDetail(key,id,sig);
          if(cached){this.detailEntries.set(id,{source:'cold',signature:sig,summary:cached});needDetail=false;}
          else this.detailEntries.set(id,{source:'cold',signature:sig,pending:true});
        }
        if(needBase||needDetail)queue.push({id,record,sig,needBase,needDetail});
      }
      this.inventory=true;this.listingMissing=false;this.lastError=false;
      this.cache.prune(key,new Set(listed.keys()));
      let index=0;
      const worker=async()=>{
        while(!signal.aborted){
          const item=queue[index++];if(!item)return;
          await this.readCold(persist,key,item,signal);
        }
      };
      await Promise.all(Array.from({length:Math.min(CONCURRENCY,queue.length)},worker));
    })().catch(()=>{
      if(!signal.aborted){this.lastError=true;this.listingMissing=true;}
    }).finally(()=>{this.scanning=false;this.lastScan=this.clock();});
  }
  async readCold(persist,key,{id,record,sig,needBase=true,needDetail=false},signal){
    try{
      if(this.ctx.sessions.get(id)){this.collectLive();return;}
      // The official read-open does not make the session live and does not
      // append recovery repairs. The projection sees the validated events
      // but only retains numeric token metadata, never prompt/reply contents.
      const data=await this.data.open(id,{mode:'read',signal});
      signal.throwIfAborted();
      if(this.ctx.sessions.get(id)){this.collectLive();return;}
      if(!sameHeader(data.header,record.header))throw new Error('usage source changed');
      let summary=null,detail=null;
      if(needBase)try{summary=summaryOf(this.handle.stateOf(data));}catch{}
      if(needDetail)try{detail=analyticsSummary(this.detailHandle.stateOf(data));}catch{}
      // Persistence revision is opaque. Equal revisions certify that the
      // source hasn't changed throughout this cold read, unlike file dates.
      const current=await persist.stat(id,{signal});
      signal.throwIfAborted();
      if(this.ctx.sessions.get(id)){this.collectLive();return;}
      if(!current||signature(current,this.timezone)!==sig)throw new Error('usage source changed');
      if(needBase){
        this.entries.set(id,summary?{source:'cold',signature:sig,summary}:{source:'cold',signature:sig,error:true});
        if(summary)this.cache.put(key,id,sig,summary);
      }
      if(needDetail){
        this.detailEntries.set(id,detail?{source:'cold',signature:sig,summary:detail}:{source:'cold',signature:sig,error:true});
        if(detail)this.cache.putDetail(key,id,sig,detail);
      }
    }catch{
      if(signal.aborted)return;
      if(this.ctx.sessions.get(id)){this.collectLive();return;}
      if(needBase)this.entries.set(id,{source:'cold',signature:sig,error:true});
      if(needDetail)this.detailEntries.set(id,{source:'cold',signature:sig,error:true});
    }
  }
  snapshot(now=this.clock()){
    const day=localDay(now),timezone=this.timezone;
    const sessions={total:this.entries.size,scanned:0,unavailable:0};
    let today=emptyBucket(),total=emptyBucket(),pending=0,undated=false,recent=false;
    try{
      for(const row of this.entries.values()){
        if(!row.summary){
          if(row.pending)pending++;else sessions.unavailable++;
          continue;
        }
        if(row.source==='recent')recent=true;
        total=mergeBuckets(total,row.summary.totals);
        if(row.summary.days[day])today=mergeBuckets(today,row.summary.days[day]);
        let datedCalls=0;
        for(const b of Object.values(row.summary.days))datedCalls+=b.reportedCalls+b.missingCalls;
        if(datedCalls<row.summary.totals.reportedCalls+row.summary.totals.missingCalls)undated=true;
        sessions.scanned++;
      }
    }catch{return unavailableUsage(now,timezone);}
    const incompleteCoverage=!this.inventory||this.listingMissing||this.liveUnavailable||recent||pending>0||sessions.unavailable>0;
    // A new or scanning corpus must not show a false zero. Once the complete
    // current corpus is known and genuinely empty, zero is valid.
    const noData=sessions.scanned===0&&(incompleteCoverage||this.initFailedAt!==-Infinity&&!this.handle);
    let status;
    if(noData)status=this.initFailedAt!==-Infinity&&!this.handle||this.listingMissing||sessions.unavailable>0&&!pending?'unavailable':'loading';
    else status=incompleteCoverage||undated||incomplete(today)||incomplete(total)?'partial':'ready';
    const result={scope:SCOPE,status,day,timezone,sessions,today:noData?null:countBucket(today),total:noData?null:countBucket(total)};
    // When history remains unknown, a numerical zero is merely a lower
    // bound; show unknown until at least a genuine report exists.
    if((incompleteCoverage||undated)&&today.reportedCalls===0)result.today=null;
    if(incompleteCoverage&&total.reportedCalls===0)result.total=null;
    return result;
  }
  close(){
    if(this.closed)return;
    this.closed=true;this.abort.abort();this.cache.close();
    const handle=this.handle,detailHandle=this.detailHandle;this.handle=null;this.detailHandle=null;
    Promise.resolve().then(()=>handle?.dispose?.()).catch(()=>{});
    Promise.resolve().then(()=>detailHandle?.dispose?.()).catch(()=>{});
    this.entries.clear();this.detailEntries.clear();this.sessionMeta.clear();
  }
}
