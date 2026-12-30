// Read-only token statistics for the exact session corpus mounted by DSH.
// The only durable plugin data here is a disposable numeric cache keyed by
// the official persistence revision. Do not read user settings or raw files.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { usageDefinition, emptyBucket, mergeBuckets, isUsageBucket, localDay } from './usage-fold.mjs';

const SCOPE='retained-profile-sessions';
const REFRESH_MS=20000, RETRY_MS=4000, CONCURRENCY=2;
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
      db.exec('PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS usage_cache_v1 (store_key TEXT NOT NULL, session_id TEXT NOT NULL, signature TEXT NOT NULL, summary TEXT NOT NULL, PRIMARY KEY(store_key,session_id))');
      this.select=db.prepare('SELECT signature,summary FROM usage_cache_v1 WHERE store_key=? AND session_id=?');
      this.upsert=db.prepare('INSERT INTO usage_cache_v1(store_key,session_id,signature,summary) VALUES(?,?,?,?) ON CONFLICT(store_key,session_id) DO UPDATE SET signature=excluded.signature,summary=excluded.summary');
      this.ids=db.prepare('SELECT session_id FROM usage_cache_v1 WHERE store_key=?');
      this.drop=db.prepare('DELETE FROM usage_cache_v1 WHERE store_key=? AND session_id=?');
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
  prune(store,retained){
    if(!this.db||!store)return;
    try{
      const obsolete=this.ids.all(store).filter(row=>!retained.has(row.session_id));
      if(!obsolete.length)return;
      this.db.exec('BEGIN');
      try{for(const row of obsolete)this.drop.run(store,row.session_id);this.db.exec('COMMIT');}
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
  noteLifecycle(){this.dirtyInventory=true;}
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
      try {
        const raw=this.handle.stateOf(session);
        if(previous?.source==='live'&&previous.raw===raw)continue;
        const summary=summaryOf(raw);
        this.entries.set(id,{source:'live',raw,summary});
      }catch{this.entries.set(id,{source:'live',error:true});}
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
  }
  refresh(){
    if(this.closed||!this.handle||this.scanning)return;
    this.scanning=true;this.lastScan=this.clock();this.dirtyInventory=false;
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
        for(const [id,row] of this.entries)if(row.source!=='live')this.entries.delete(id);
        this.persistentIdentity=identity;this.storeKey=key;
      }
      const records=await persist.list({signal});
      signal.throwIfAborted();
      this.collectLive();
      const listed=new Map();
      for(const record of records){
        if(typeof record?.header?.id!=='string'||typeof record.revision!=='string')continue;
        listed.set(record.header.id,record);
      }
      // If a list changes while being read, the exact current live source
      // takes precedence; non-live rows disappear only after a fresh list.
      for(const [id,row] of this.entries){
        if(row.source!=='live'&&!listed.has(id))this.entries.delete(id);
      }
      const queue=[];
      for(const [id,record] of listed){
        if(this.entries.get(id)?.source==='live')continue;
        const sig=signature(record,this.timezone);
        const old=this.entries.get(id);
        if(old?.source==='cold'&&old.signature===sig&&old.summary)continue;
        const cached=this.cache.get(key,id,sig);
        if(cached){this.entries.set(id,{source:'cold',signature:sig,summary:cached});continue;}
        this.entries.set(id,{source:'cold',signature:sig,pending:true});
        queue.push({id,record,sig});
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
  async readCold(persist,key,{id,record,sig},signal){
    try{
      if(this.ctx.sessions.get(id)){this.collectLive();return;}
      // The official read-open does not make the session live and does not
      // append recovery repairs. The projection sees the validated events
      // but only retains numeric token metadata, never prompt/reply contents.
      const data=await this.data.open(id,{mode:'read',signal});
      signal.throwIfAborted();
      if(this.ctx.sessions.get(id)){this.collectLive();return;}
      if(!sameHeader(data.header,record.header))throw new Error('usage source changed');
      const summary=summaryOf(this.handle.stateOf(data));
      // Persistence revision is opaque. Equal revisions certify that the
      // source hasn't changed throughout this cold read, unlike file dates.
      const current=await persist.stat(id,{signal});
      signal.throwIfAborted();
      if(this.ctx.sessions.get(id)){this.collectLive();return;}
      if(!current||signature(current,this.timezone)!==sig)throw new Error('usage source changed');
      this.entries.set(id,{source:'cold',signature:sig,summary});
      this.cache.put(key,id,sig,summary);
    }catch{
      if(signal.aborted)return;
      if(this.ctx.sessions.get(id)){this.collectLive();return;}
      this.entries.set(id,{source:'cold',signature:sig,error:true});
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
    const handle=this.handle;this.handle=null;
    Promise.resolve().then(()=>handle?.dispose?.()).catch(()=>{});
    this.entries.clear();
  }
}
