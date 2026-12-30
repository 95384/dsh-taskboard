/**
 * Read-only, numeric-only detail projection over official DSH session events.
 *
 * Billing is EXACTLY the existing usageDefinition's retained-session ledger.
 * Category shares are estimates of recorded prompt/response content, never a
 * second tokenizer or extra bill. Unknown/missing content is unattributed.
 * Timing is the sum of non-overlapping CLOSED step intervals in this session,
 * minus explicit human-input waits; it is NOT elapsed multi-agent wall time.
 */
import { usageDefinition, normalizeUsage, localDay } from './usage-fold.mjs';

export const ANALYTICS_KEY = 'dsh-taskboard/detail-v1';
export const compositionKeys = Object.freeze([
  'systemPrompt','toolDefinitions','userMessage','injectedContent','skillInjection',
  'toolCall','modelReasoning','modelReply','unattributed',
]);
export const timingKeys = Object.freeze([
  'modelWait','modelReasoning','modelReply','toolArguments','toolExecution','other',
]);
const countKeys = ['steps','modelCalls','timedModelCalls','toolCalls','timedToolCalls',
  'reasoningBlocks','replyBlocks','argumentBlocks'];
const number = x=>Number.isSafeInteger(x)&&x>=0;
const obj = x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const owns = (x,k)=>Object.hasOwn(x,k);
const zeros = keys=>Object.fromEntries(keys.map(k=>[k,0]));
const add = (a,b)=>{
  if(!number(a)||!number(b)||!number(a+b))throw new RangeError('Invalid or overflowing analytics count');
  return a+b;
};
const sum = xs=>xs.reduce(add,0);
const time = x=>number(x)&&localDay(x)!==null;
const same = (a,b)=>a&&b&&a.turn===b.turn&&a.step===b.step;
const safeName = x=>typeof x==='string'&&/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,95}$/.test(x)&&
  !['__proto__','constructor','prototype'].includes(x);
const id = x=>typeof x==='string'&&x.length>0&&x.length<=512&&!/[\x00-\x1f\x7f]/.test(x);
const MAX_NAMES=128,MAX_SURFACE=8192,MAX_CALLS=512,MAX_SPANS=4096,MAX_STREAM=50000,MAX_DAYS=100000;
function bump(map,name,n=1) {
  name=safeName(name)?name:'other';
  if(!owns(map,name)&&Object.keys(map).length>=MAX_NAMES)name='other';
  map[name]=add(owns(map,name)?map[name]:0,n);
}
const mergeNames=(a,b)=>{
  const out={...a};
  for(const [name,n] of Object.entries(b))bump(out,name,n);
  return out;
};
export function emptyAnalyticsBucket(){
  return {composition:zeros(compositionKeys),compositionEstimated:true,compositionPartial:false,
    timing:{...zeros(timingKeys),activeMs:0,outputTokens:0,outputMs:0,counts:zeros(countKeys),partial:false},
    skills:{},tools:{},commands:{}};
}
export function mergeAnalyticsBuckets(a,b){
  const fields=keys=>Object.fromEntries(keys.map(k=>[k,add(a.timing[k],b.timing[k])]));
  return {composition:Object.fromEntries(compositionKeys.map(k=>[k,add(a.composition[k],b.composition[k])])),
    compositionEstimated:true,compositionPartial:a.compositionPartial||b.compositionPartial,
    timing:{...fields([...timingKeys,'activeMs','outputTokens','outputMs']),
      counts:Object.fromEntries(countKeys.map(k=>[k,add(a.timing.counts[k],b.timing.counts[k])])),
      partial:a.timing.partial||b.timing.partial},
    skills:mergeNames(a.skills,b.skills),tools:mergeNames(a.tools,b.tools),commands:mergeNames(a.commands,b.commands)};
}
const keysMatch=(x,keys)=>obj(x)&&Object.keys(x).length===keys.length&&keys.every(k=>owns(x,k));
const countsValid=(x,keys)=>keysMatch(x,keys)&&keys.every(k=>number(x[k]));
const namesValid=x=>obj(x)&&Object.keys(x).length<=MAX_NAMES+1&&
  Object.entries(x).every(([k,v])=>safeName(k)&&number(v)&&v>0);
export function isAnalyticsBucket(b){
  if(!keysMatch(b,['composition','compositionEstimated','compositionPartial','timing','skills','tools','commands'])||
     b.compositionEstimated!==true||typeof b.compositionPartial!=='boolean'||
     !countsValid(b.composition,compositionKeys)||!keysMatch(b.timing,[...timingKeys,'activeMs','outputTokens','outputMs','counts','partial'])||
     ![...timingKeys,'activeMs','outputTokens','outputMs'].every(k=>number(b.timing[k]))||
     !countsValid(b.timing.counts,countKeys)||typeof b.timing.partial!=='boolean'||
     !['skills','tools','commands'].every(k=>namesValid(b[k])))return false;
  try{
    return b.timing.activeMs===sum(timingKeys.map(k=>b.timing[k]))&&
      b.timing.outputMs<=b.timing.activeMs&&
      (b.timing.outputMs>0||b.timing.outputTokens===0);
  }catch{return false;}
}
export function isAnalyticsSummary(value){
  if(!keysMatch(value,['totals','days'])||!isAnalyticsBucket(value.totals)||!obj(value.days)||
     Object.keys(value.days).length>MAX_DAYS)return false;
  try{
    let daily=emptyAnalyticsBucket();
    for(const [day,bucket] of Object.entries(value.days)){
      if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!isAnalyticsBucket(bucket))return false;
      daily=mergeAnalyticsBuckets(daily,bucket);
    }
    const t=value.totals;
    return t.timing.outputTokens<=sum(Object.values(t.composition))&&compositionKeys.every(k=>daily.composition[k]<=t.composition[k])&&
      [...timingKeys,'activeMs','outputTokens','outputMs'].every(k=>daily.timing[k]<=t.timing[k])&&
      countKeys.every(k=>daily.timing.counts[k]<=t.timing.counts[k])&&
      ['skills','tools','commands'].every(k=>sum(Object.values(daily[k]))<=sum(Object.values(t[k])));
  }catch{return false;}
}
// All additions record their actual local-calendar settlement/admission date.
function mutate(state,day,fn) {
  state.totals=structuredClone(state.totals);fn(state.totals);
  if(day!==null){
    if(!owns(state.days,day)&&Object.keys(state.days).length>=MAX_DAYS)throw new RangeError('too many calendar buckets');
    state.days={...state.days,[day]:structuredClone(state.days[day]??emptyAnalyticsBucket())};
    fn(state.days[day]);
  }
}
function adjustComposition(state,settlement,sign) {
  if(!settlement)return;
  mutate(state,settlement.day,b=>{
    for(const k of compositionKeys){
      const v=b.composition[k]+sign*settlement.parts[k];
      if(!number(v))throw new RangeError('Inconsistent attribution replacement');
      b.composition[k]=v;
    }
    const c=b.timing.counts.modelCalls+sign;
    if(!number(c))throw new RangeError('Invalid call replacement');
    b.timing.counts.modelCalls=c;
    // Sticky partial is conservative: a temporary sample may already have
    // demonstrated missing source data even if its final sample is fuller.
    if(settlement.partial)b.compositionPartial=true;
  });
}
// No string contents are stored in the projection. Character weights are
// merely relative evidence; providers may tokenize the same text differently.
const chars=x=>typeof x==='string'?Math.min(x.length,10_000_000):null;
const objectWeight=x=>{
  if(typeof x==='string')return chars(x);
  if(!obj(x)&&!Array.isArray(x))return null;
  try{return Math.min(JSON.stringify(x).length,10_000_000);}catch{return null;}
};
function contentWeights(content,kind) {
  const weights=zeros(compositionKeys);let valid=Array.isArray(content)&&content.length<=4096;
  if(!valid)return {weights,valid:false};
  for(const b of content){
    if(!obj(b)){valid=false;continue;}
    let key=kind,n=null;
    if(b.type==='text'||b.type==='reasoning'){
      n=chars(b.text);
      if(kind==='assistant')key=b.type==='reasoning'?'modelReasoning':'modelReply';
    }else if(b.type==='tool-call'&&kind==='assistant'){
      key='toolCall';const name=chars(b.name),args=objectWeight(b.arguments);
      if(name!==null&&args!==null)n=add(name,args);
    }else{
      // Images, unknown binary payloads, and novel block types have no
      // reliable character-weight relationship to model token counts.
      valid=false;continue;
    }
    if(n===null||!owns(weights,key)){valid=false;continue;}
    weights[key]=add(weights[key],n);
  }
  return {weights,valid};
}
function surfaceOf(event,skillResult=false){
  const d=event.data??{},m=event.type==='user/message'?d:d.message;
  if(!obj(m))return null;
  const src=m.source?.kind,type=event.type;
  let kind;
  if(type==='system/message')kind='systemPrompt';
  else if(type==='assistant/message')kind='assistant';
  else if(type==='tool/result')kind=skillResult?'skillInjection':'toolCall';
  else if(src==='skill-invocation'||src==='skill-catalog')kind='skillInjection';
  else if(type==='developer/message'|| !['user','user-question-reply','retry'].includes(src))kind='injectedContent';
  else kind='userMessage';
  return contentWeights(m.content,kind);
}
function mapSum(a,b){
  return Object.fromEntries(compositionKeys.map(k=>[k,add(a[k],b[k])]));
}
function contextSnapshot(state) {
  const w={...state.surfaceWeights};
  w.toolDefinitions=state.toolWeight??0;
  return {weights:w,valid:state.contextValid&&state.toolWeight!==null&&state.invalidNodes===0};
}
function updateSurface(s,event,skillResult){
  // Native journal uses explicit surfaceOp append/replace; events without a
  // surface mutation (e.g. failed attempts) cannot contribute prompt weight.
  const op=event.surfaceOp;
  if(op!=='append'&&!(obj(op)&&op.op==='replace')){
    // Usage-only legacy settlements are still real billing evidence. They
    // are not a proven surface append. Do not let a missing operation
    // destroy the fold or let unseen assistant content inflate later weights.
    return event.type==='assistant/message'&&obj(event.data?.message)&&
      Array.isArray(event.data.message.content)&&event.data.message.content.length
      ? {...s,contextValid:false}:s;
  }
  const row=surfaceOf(event,skillResult);
  if(!row)return {...s,contextValid:false};
  let surface=s.surface.slice(),weights={...s.surfaceWeights},invalid=s.invalidNodes,contextValid=s.contextValid;
  if(op!=='append'){
    if(!number(op.startSeq)||!number(op.endSeq)||op.endSeq<op.startSeq)contextValid=false;
    else {
      const shadow=s.shadow;
      const remove=shadow?new Set(shadow):null;
      const kept=[];
      for(const r of surface){
        if(remove?remove.has(r.seq):r.seq>=op.startSeq&&r.seq<=op.endSeq){
          for(const k of compositionKeys)weights[k]-=r.weights[k];
          if(!r.valid)invalid--;
          remove?.delete(r.seq);
        }else kept.push(r);
      }
      if(kept.length===surface.length||remove?.size)contextValid=false;
      surface=kept;
    }
  }
  if(surface.length>=MAX_SURFACE){
    // Refuse to scale incomplete prompt history into apparently accurate
    // categories. Keep only bounded numeric rows to allow future replacement.
    const oldest=surface.shift();
    for(const k of compositionKeys)weights[k]-=oldest.weights[k];
    if(!oldest.valid)invalid--;
    contextValid=false;
  }
  surface.push({seq:event.seq,...row});
  for(const k of compositionKeys)weights[k]=add(weights[k],row.weights[k]);
  if(!row.valid)invalid++;
  return {...s,surface,surfaceWeights:weights,invalidNodes:invalid,contextValid,shadow:null};
}
// Largest-remainder integer allocation. BigInt keeps exact sums even near
// the safe-integer limit and never fabricates categories from zero weights.
function allocate(total,weights,valid,keys=compositionKeys){
  const out=zeros(compositionKeys);
  const entries=valid?keys.filter(k=>k!=='unattributed'&&weights[k]>0):[];
  if(!entries.length){out.unattributed=total;return out;}
  const denominator=entries.reduce((n,k)=>n+BigInt(weights[k]),0n);
  let used=0;
  const residues=[];
  for(const k of entries){
    const product=BigInt(total)*BigInt(weights[k]);
    const v=Number(product/denominator);
    out[k]=v;used=add(used,v);residues.push({k,r:product%denominator});
  }
  residues.sort((a,b)=>a.r===b.r?0:a.r>b.r?-1:1);
  for(let i=0;i<total-used;i++)out[residues[i].k]++;
  return out;
}
const streamSample=(stream,type)=>{
  if(!Array.isArray(stream))return undefined;
  for(let i=stream.length-1;i>=0;i--)if(stream[i]?.type==='chunk'&&stream[i].chunk?.type===type)return stream[i].chunk;
  return undefined;
};
function outputWeights(event){
  const d=event.data??{},m=d.message;
  if(event.type==='assistant/message'&&obj(m)&&Array.isArray(m.content))
    return contentWeights(m.content,'assistant');
  const weights=zeros(compositionKeys),stream=d.stream;
  if(!Array.isArray(stream)||stream.length>MAX_STREAM)return {weights,valid:false};
  let valid=true;
  const put=(key,value)=>{
    const n=chars(value);if(n===null){valid=false;return;}
    weights[key]=add(weights[key],n);
  };
  for(const r of stream){
    if(r?.type==='chunk'){
      const c=r.chunk;
      if(c?.type==='text-delta')put('modelReply',c.text);
      else if(c?.type==='reasoning-delta')put('modelReasoning',c.text);
      else if(c?.type==='tool-call-delta'){
        if(c.name!==undefined)put('toolCall',c.name);
        if(c.argumentsDelta!==undefined)put('toolCall',c.argumentsDelta);
      }
    }else if(['text-chunks','reasoning-chunks','tool-call-chunks'].includes(r?.type)){
      const tool=r.type==='tool-call-chunks',key=tool?'toolCall':r.type==='text-chunks'?'modelReply':'modelReasoning';
      const values=tool?r.args:r.texts;
      if(!Array.isArray(values)||values.length>MAX_STREAM){valid=false;continue;}
      if(tool&&r.name!==undefined)put(key,r.name);
      for(const v of values)put(key,v);
    }else valid=false;
  }
  return {weights,valid};
}
const outKeys=['toolCall','modelReasoning','modelReply'];
function attribution(event,bill,prompt,prior){
  if(event.type==='compaction/summary'){
    return {parts:{...zeros(compositionKeys),unattributed:bill.totalTokens},partial:true};
  }
  const output=outputWeights(event),d=event.data??{};
  const sample=event.type==='assistant/message'&&d.usage!==undefined?d.usage:streamSample(d.stream,'usage')?.usage;
  const knownReasoning=sample===undefined?prior?.reasoning:
    normalizeUsage(sample)&&number(sample?.reasoningTokens)?sample.reasoningTokens:undefined;
  const reasoning=number(knownReasoning)&&knownReasoning<=bill.outputTokens?knownReasoning:undefined;
  let parts=allocate(bill.inputTokens,prompt.weights,prompt.valid);
  if(reasoning!==undefined){
    const remaining=allocate(bill.outputTokens-reasoning,output.weights,output.valid,['toolCall','modelReply']);
    remaining.modelReasoning=reasoning;parts=mapSum(parts,remaining);
  }else parts=mapSum(parts,allocate(bill.outputTokens,output.weights,output.valid,outKeys));
  return {parts,reasoning,partial:bill.missingCalls>0||bill.incompleteCalls>0||parts.unattributed>0};
}
// Derive the exact *one* new/replacement settlement from the official usage
// fold delta rather than maintaining an independent model billing ledger.
function settlementBill(before,after,previous){
  return Object.fromEntries(Object.keys(after.totals).map(k=>{
    const v=after.totals[k]-before.totals[k]+(previous?.bucket[k]??0);
    if(!number(v))throw new RangeError('invalid usage settlement delta '+k);
    return [k,v];
  }));
}

// Durations only use explicit, monotonically ordered journal timestamps.
// Sparse/unknown recordings stay partial; no throughput-derived duration.
const decodeKind=t=>t==='reasoning'?'modelReasoning':t==='text'?'modelReply':t==='tool-call'?'toolArguments':null;
const chunkKind=t=>t==='reasoning-delta'?'modelReasoning':t==='text-delta'?'modelReply':t==='tool-call-delta'?'toolArguments':null;
function modelTiming(stream,start,settledAt){
  const spans=[];let first=null,last=null,order=start,block=null,partial=false,finish=null;
  if(!Array.isArray(stream)||stream.length>MAX_STREAM||!time(start)||!time(settledAt)||settledAt<start)
    return {spans,partial:true,first:null,tail:null};
  const push=(kind,a,b)=>{
    if(kind&&b>a&&spans.length<MAX_SPANS)spans.push({kind,start:a,end:b});
    else if(kind&&b>a)partial=true;
  };
  const validStamp=t=>{
    if(!time(t)||t<order||t>settledAt){partial=true;return false;}
    order=t;return true;
  };
  const closeBlock=end=>{
    if(block?.first!==null&&block?.first!==undefined&&block.kind)push(block.kind,block.first,end);
    block=null;
  };
  const delta=(kind,t,hasPayload)=>{
    if(!validStamp(t))return;
    if(!hasPayload)return;
    first??=t;last=t;
    if(block&&block.kind!==kind){closeBlock(t);partial=true;}
    if(!block)block={kind,first:t,explicit:false};
    else block.first??=t;
  };
  let members=0;
  for(const r of stream){
    if(r?.type==='chunk'){
      const c=r.chunk,t=r.time;
      if(c?.type==='block-start'){
        if(!validStamp(t))continue;
        // The recorded marker is an observed boundary; it is not a token.
        closeBlock(t);block={kind:decodeKind(c.blockType),first:null,explicit:true};
        if(!block.kind)partial=true;
      }else if(c?.type==='block-end'){
        if(validStamp(t))closeBlock(t);
      }else if(c?.type==='finish'){
        if(validStamp(t)){closeBlock(t);finish=t;}
      }else{
        const k=chunkKind(c?.type);
        if(k)delta(k,t,Boolean(c.type==='tool-call-delta'?c.name||c.argumentsDelta:c.text));
      }
      continue;
    }
    const tool=r?.type==='tool-call-chunks',kind=tool?'toolArguments':r?.type==='text-chunks'?'modelReply':
      r?.type==='reasoning-chunks'?'modelReasoning':null;
    if(!kind){partial=true;continue;}
    const values=tool?r.args:r.texts;
    if(!Array.isArray(values)||(members+=values.length)>MAX_STREAM){partial=true;break;}
    let t=r.time0;
    if(tool&&typeof r.name==='string'&&r.name&&time(t))delta(kind,t,true);
    for(let i=0;i<values.length;i++){
      if(i>0){
        const dt=r.dt?.[i-1];
        if(!number(dt)||!number(t+dt)){partial=true;break;}
        t+=dt;
      }
      delta(kind,t,typeof values[i]==='string'&&values[i].length>0);
    }
  }
  if(block){closeBlock(last??start);partial=true;}
  if(first===null)return {spans:[],partial:true,first:null,tail:null};
  if(first>start)spans.push({kind:'modelWait',start,end:first});
  const tail=finish??last;
  if(finish===null||!spans.some(r=>r.kind!=='modelWait'))partial=true;
  return {spans,first,tail,partial};
}
const programNames=new Set(('bash sh zsh fish pwsh powershell cmd git gh svn npm npx pnpm yarn node nodejs bun deno python python2 python3 pip pip3 uv ruby gem perl php composer go cargo rustc rustup gcc g++ clang clang++ cc c++ cmake ctest make ninja meson dotnet msbuild gradle mvn java javac adb docker podman docker-compose kubectl helm terraform ansible ssh scp sftp rsync curl wget tar zip unzip 7z gzip gunzip sed awk grep rg find fd xargs cat bat head tail less more mkdir rmdir rm mv cp touch chmod chown ln ls ll dir cd pwd echo printf date time env export set source which where whoami hostname uname df du sort uniq wc cut tr diff patch tee file stat ps top kill sleep timeout test jq yq sqlite3 psql mysql redis-cli pytest pytest-3 jest vitest ts-node tsc eslint prettier code xxd hexdump od gcc-arm-none-eabi arm-none-eabi-gcc openocd st-flash dfu-util Get-ChildItem Get-Content Set-Content Remove-Item Copy-Item Move-Item Test-Path Resolve-Path Select-String Write-Output Set-Location Get-Location New-Item Invoke-WebRequest Invoke-RestMethod Start-Process').split(' ').map(x=>x.toLowerCase()));
function argumentObject(raw){
  if(obj(raw))return raw;
  if(typeof raw!=='string'||raw.length>65536)return null;
  try{const x=JSON.parse(raw);return obj(x)?x:null;}catch{return null;}
}
function commandProgram(name,args){
  if(name==='run_code'||name==='cua_run_code')return name;
  if(!['bash','pwsh','powershell','shell','terminal','exec_command'].includes(name))return null;
  const command=argumentObject(args)?.command;
  if(typeof command!=='string')return 'other';
  // One native shell dispatch counts one known head program, not each word
  // or pipeline. Unknown/path/quoted/complex heads are a generic bucket.
  const head=/^\s*([A-Za-z][A-Za-z0-9+_.-]{0,63})(?:\s|$)/.exec(command)?.[1]?.toLowerCase();
  return head&&programNames.has(head)?head:'other';
}
function noteName(s,field,name,at){
  mutate(s,localDay(at),b=>bump(b[field],name));
}
const rootKey=call=>JSON.stringify(['root',call]);
const subKey=(root,call)=>JSON.stringify(['sub',root,call]);
function markTimingPartial(s,at) {
  mutate(s,localDay(at),b=>{b.timing.partial=true;});
}
function addStepSpan(s,span){
  const step=s.step;
  if(!step)return;
  if(step.spans.length>=MAX_SPANS){step.partial=true;return;}
  step.spans.push(span);
}
function countTool(s,rec) {
  if(rec.counted||rec.inherited)return;
  rec.counted=true;
  mutate(s,localDay(rec.start),b=>{
    bump(b.tools,rec.name);b.timing.counts.toolCalls=add(b.timing.counts.toolCalls,1);
  });
}
function openTool(s,key,name,args,at,inherited,nested=false){
  if(!id(key)||!safeName(name)){
    if(!inherited)markTimingPartial(s,at);
    return null;
  }
  if(owns(s.calls,key)||owns(s.closedCalls,key))return null;
  if(Object.keys(s.calls).length+Object.keys(s.closedCalls).length>=MAX_CALLS){
    if(!inherited)markTimingPartial(s,at);
    return null;
  }
  const wrapper=!nested&&['run_code','cua_run_code'].includes(name);
  const rawSkill=name==='skill'?argumentObject(args)?.name:null;
  const rec={name,start:time(at)?at:null,skill:safeName(rawSkill)?rawSkill:null,
    inherited,wrapper,hasNested:false,counted:false};
  s.calls[key]=rec;
  if(!inherited){
    if(!wrapper)countTool(s,rec);
    const program=commandProgram(name,args);
    if(program!==null)noteName(s,'commands',program,at);
    if(!s.step||rec.start===null)markTimingPartial(s,at);
  }
  return rec;
}
function closeTool(s,key,at,success,inherited){
  const rec=s.calls[key];
  if(!rec)return null;
  delete s.calls[key];
  if(Object.keys(s.closedCalls).length<MAX_CALLS)s.closedCalls[key]=true;
  if(!inherited&&!rec.inherited){
    if(!rec.wrapper||!rec.hasNested)countTool(s,rec);
    if(rec.name==='skill'&&success)noteName(s,'skills',rec.skill??'other',at);
    if(!time(rec.start)||!time(at)||at<rec.start||!s.step)markTimingPartial(s,at);
    else {
      addStepSpan(s,{kind:rec.name==='ask_user_question'?'wait':'toolExecution',start:rec.start,end:at});
      if(rec.counted)s.step.timedTools=add(s.step.timedTools,1);
    }
  }
  return rec;
}
const resultOk=d=>d?.message?.isError!==true&&d?.isError!==true&&!d?.error;
const priorities=['wait','modelWait','modelReasoning','modelReply','toolArguments','toolExecution'];
// Sweep logged boundaries. The most specific model span wins, except explicit
// user waits. Parallel tools and nested wrappers consume time only once.
function partition(start,end,spans){
  const boundaries=[];
  for(const r of spans){
    if(!priorities.includes(r.kind)||!time(r.start)||!time(r.end))continue;
    const a=Math.max(start,r.start),b=Math.min(end,r.end);
    if(b<=a)continue;
    boundaries.push({t:a,k:r.kind,d:1},{t:b,k:r.kind,d:-1});
  }
  boundaries.push({t:start,k:null,d:0},{t:end,k:null,d:0});
  boundaries.sort((a,b)=>a.t-b.t);
  const active=zeros(priorities),durations=zeros(timingKeys);
  let cursor=start,wait=0;
  for(let i=0;i<boundaries.length;){
    const t=boundaries[i].t;
    if(t>cursor){
      const k=priorities.find(k=>active[k]>0)??'other';
      if(k==='wait')wait=add(wait,t-cursor);
      else durations[k]=add(durations[k],t-cursor);
      cursor=t;
    }
    while(i<boundaries.length&&boundaries[i].t===t){
      const {k,d}=boundaries[i++];
      if(k!==null)active[k]+=d;
    }
  }
  return {durations,wait};
}
function newStep(event){
  return {turn:event.data?.turn,step:event.data?.step,start:time(event.time)?event.time:null,
    modelStart:time(event.time)?event.time:null,spans:[],models:[],approvals:{},timedTools:0,partial:!time(event.time)};
}
function expireStep(s,at){
  if(s.step)markTimingPartial(s,at);
  for(const r of Object.values(s.calls??{}))if(!r.inherited)countTool(s,r);
  s.step=null;s.calls={};s.closedCalls={};
}
function finishStep(s,event){
  const st=s.step;
  if(!st||!time(st.start)||!time(event.time)||event.time<st.start||
    (st.turn!==undefined&&event.data?.turn!==undefined&&st.turn!==event.data.turn)||
    (st.step!==undefined&&event.data?.step!==undefined&&st.step!==event.data.step)){
    expireStep(s,event.time);markTimingPartial(s,event.time);return;
  }
  const start=Math.max(st.start,s.lastStepEnd??st.start),end=event.time;
  if(end<start){expireStep(s,end);markTimingPartial(s,end);return;}
  let partial=st.partial||start>st.start;
  const spans=[...st.spans];
  for(const a of Object.values(st.approvals)){
    if(time(a)&&a<=end)spans.push({kind:'wait',start:a,end});
    partial=true;
  }
  for(const r of Object.values(s.calls)){
    if(r.inherited)continue;
    if(!r.wrapper||!r.hasNested)countTool(s,r);
    if(r.name==='ask_user_question'&&time(r.start)&&r.start<=end)
      spans.push({kind:'wait',start:r.start,end});
    partial=true; // no actual result endpoint, never fabricate another span
  }
  let timedModels=0,reasoningBlocks=0,replyBlocks=0,argumentBlocks=0,outputTokens=0,outputMs=0,speedEnd=start;
  const waits=spans.filter(x=>x.kind==='wait');
  for(const model of st.models){
    const m=model.measure;
    partial ||= m.partial;
    if(m.first!==null&&m.spans.length){
      timedModels++;
      for(const p of m.spans){
        spans.push(p);
        if(p.kind==='modelReasoning')reasoningBlocks++;
        if(p.kind==='modelReply')replyBlocks++;
        if(p.kind==='toolArguments')argumentBlocks++;
      }
    }
    const first=m.first,tail=m.tail;
    // Throughput uses only samples with explicit nonoverlapping endpoints,
    // reported output, and no human wait slicing that generation interval.
    if(time(first)&&time(tail)&&tail>first&&first>=speedEnd&&first>=start&&tail<=end&&
       model.reported&&model.tokens>0&&!waits.some(w=>w.start<tail&&w.end>first)){
      outputMs=add(outputMs,tail-first);outputTokens=add(outputTokens,model.tokens);speedEnd=tail;
    }
  }
  const {durations}=partition(start,end,spans);
  const activeMs=sum(Object.values(durations));
  if(outputMs>activeMs){outputMs=0;outputTokens=0;partial=true;}
  mutate(s,localDay(end),b=>{
    for(const k of timingKeys)b.timing[k]=add(b.timing[k],durations[k]);
    b.timing.activeMs=add(b.timing.activeMs,activeMs);
    b.timing.outputTokens=add(b.timing.outputTokens,outputTokens);
    b.timing.outputMs=add(b.timing.outputMs,outputMs);
    for(const [k,v] of Object.entries({steps:1,timedModelCalls:timedModels,timedToolCalls:st.timedTools,
      reasoningBlocks,replyBlocks,argumentBlocks}))b.timing.counts[k]=add(b.timing.counts[k],v);
    b.timing.partial ||= partial;
  });
  s.lastStepEnd=end;s.step=null;s.calls={};s.closedCalls={};
}
function safeShadow(value){
  if(!Array.isArray(value)||value.length>MAX_SURFACE||value.some(x=>!number(x)))return null;
  return [...value];
}
function applyAnalytics(state,event){
  if(!number(event?.seq))throw new RangeError('invalid durable event sequence');
  const type=event.type,d=event.data??{},inherited=event.seq<state.cut;
  let s={...state};
  if(!inherited&&!state.ownStarted){
    // The copied prefix is context evidence only; never bill or time copied
    // assistant/tool/skill events or synthetic seed closers a second time.
    s.ownStarted=true;s.calls={};s.closedCalls={};s.step=null;
  }
  const relevantTool=type==='tool/call'||type==='tool/result'||type==='tool/ptc-dispatch-start'||type==='tool/ptc-dispatch';
  const settlement=['assistant/message','assistant/attempt','compaction/summary'].includes(type);
  if((relevantTool||settlement||['step/start','step/end','llm/retry-started','turn/start','turn/end','approval/asked','approval/decided'].includes(type))){
    s.calls=structuredClone(s.calls);s.closedCalls={...s.closedCalls};
    if(s.step)s.step=structuredClone(s.step);
  }
  let skillResult=false;
  const at=event.time;
  if(type==='request/header'){
    const tools=d.header?.tools;
    // Official EpochHeader.tools is optional only for a tool-less request.
    s.toolWeight=Array.isArray(tools)?(tools.length?objectWeight(tools):0):
      obj(d.header)&&tools===undefined?0:null;
  }else if(type==='tool/call'&&id(d.callId))openTool(s,rootKey(d.callId),d.name,d.arguments,at,inherited);
  else if(type==='tool/result'){
    const call=d.message?.toolCallId??d.message?.source?.callId??d.callId;
    if(id(call))skillResult=closeTool(s,rootKey(call),at,resultOk(d),inherited)?.name==='skill'&&resultOk(d);
  }else if(type==='tool/ptc-dispatch-start'||type==='tool/ptc-dispatch'){
    if(id(d.rootCallId)&&id(d.parentCallId)&&id(d.subCallId)){
      const root=s.calls[rootKey(d.rootCallId)];
      const parent=d.parentCallId===d.rootCallId?root:s.calls[subKey(d.rootCallId,d.parentCallId)];
      // A nested call counts only under an actual, still-live program tool.
      // Orphan/fabricated subcalls cannot introduce another tool/skill count.
      if(root?.wrapper&&parent&&['run_code','cua_run_code'].includes(parent.name)){
        const key=subKey(d.rootCallId,d.subCallId);
        if(type==='tool/ptc-dispatch-start'){
          const rec=openTool(s,key,d.name,d.arguments,at,inherited,true);
          if(rec)root.hasNested=true;
        }else{
          // Some old journals have a result without a start boundary.
          // Count the actual verified invocation once, but no invented time.
          if(!owns(s.calls,key)&&!owns(s.closedCalls,key)){
            const rec=openTool(s,key,d.name,d.arguments,at,inherited,true);
            if(rec)rec.start=null;
            if(!inherited)markTimingPartial(s,at);
          }
          const existing=s.calls[key];
          if(existing&&existing.name!==d.name){
            if(!inherited)markTimingPartial(s,at);
          }else{
            const rec=closeTool(s,key,at,resultOk(d),inherited);
            if(rec)root.hasNested=true;
          }
        }
      }else if(!inherited)markTimingPartial(s,at);
    }else if(!inherited)markTimingPartial(s,at);
  }
  if(type==='user/message'&&event.surfaceOp==='append'&&!inherited&&d.source?.kind==='skill-invocation')
    noteName(s,'skills',d.source.name,at);
  if(type==='compaction/summary'||type==='compaction/prune')s.shadow=safeShadow(d.shadowedSeqs);
  // First settle using the PRE-output context. Replacement samples use the
  // original attempt's weights, including across midnight.
  const usage=usageDefinition.apply(s.usage,event);
  if(settlement&&!inherited){
    const prevUsage=type==='compaction/summary'?null:same(s.usage.last,d)?s.usage.last:null;
    const prevDetail=prevUsage&&s.lastDetail?s.lastDetail:null;
    if(prevUsage&&!prevDetail)throw new RangeError('missing attribution replacement slot');
    const bill=settlementBill(s.usage,usage,prevUsage);
    const prompt=prevDetail?.prompt??contextSnapshot(s);
    const a=attribution(event,bill,prompt,prevDetail);
    adjustComposition(s,prevDetail,-1);
    const detail={...a,day:localDay(at),prompt,index:null};
    adjustComposition(s,detail,1);
    if(type==='compaction/summary')markTimingPartial(s,at);
    else if(s.step&&time(s.step.modelStart)&&
      (s.step.turn===undefined||d.turn===s.step.turn)&&(s.step.step===undefined||d.step===s.step.step)){
      const model={measure:modelTiming(d.stream,s.step.modelStart,at),tokens:bill.outputTokens,reported:bill.reportedCalls>0};
      const i=prevDetail?.index;
      if(number(i)&&i<s.step.models.length){
        // An assembled message can lack a redundant raw stream. Keep a
        // previously observed timing record only when it is actual evidence.
        if(model.measure.first===null&&s.step.models[i].measure.first!==null)model.measure=s.step.models[i].measure;
        s.step.models[i]=model;detail.index=i;
      }else if(s.step.models.length<MAX_CALLS){
        detail.index=s.step.models.length;s.step.models.push(model);
      }else s.step.partial=true;
    }else markTimingPartial(s,at);
    if(type!=='compaction/summary')s.lastDetail=usage.last===null?null:detail;
  }else if(usage.last===null)s.lastDetail=null;
  s.usage=usage;
  if(!inherited){
    if(type==='step/start'){
      if(s.step)expireStep(s,at);
      s.step=newStep(event);s.calls={};s.closedCalls={};
    }else if(type==='step/end')finishStep(s,event);
    else if(type==='llm/retry-started'&&s.step&&time(at))s.step.modelStart=at;
    else if(type==='turn/end'&&s.step)expireStep(s,at);
    else if(type==='approval/asked'&&s.step&&id(d.id)&&time(at)){
      const k=JSON.stringify(d.id);
      if(!owns(s.step.approvals,k)&&Object.keys(s.step.approvals).length<MAX_CALLS)s.step.approvals[k]=at;
      else s.step.partial=true;
    }else if(type==='approval/decided'&&s.step&&id(d.id)){
      const k=JSON.stringify(d.id),start=s.step.approvals[k];
      if(time(start)&&time(at)&&at>=start){addStepSpan(s,{kind:'wait',start,end:at});delete s.step.approvals[k];}
      else s.step.partial=true;
    }
  }
  if(['system/message','user/message','developer/message','tool/result','assistant/message'].includes(type)){
    try{s=updateSurface(s,event,skillResult);}
    catch{/* malformed, copied or incomplete prompt rows cannot erase exact billing */s={...s,contextValid:false};}
  }
  return s;
}
export const analyticsDefinition=Object.freeze({
  key:ANALYTICS_KEY,
  init(header,inheritedEventCount=0){
    const usage=usageDefinition.init(header,inheritedEventCount);
    return {cut:inheritedEventCount,usage,totals:emptyAnalyticsBucket(),days:{},lastDetail:null,
      surface:[],surfaceWeights:zeros(compositionKeys),invalidNodes:0,contextValid:true,toolWeight:null,
      shadow:null,calls:{},closedCalls:{},step:null,lastStepEnd:null,ownStarted:false};
  },
  apply:applyAnalytics,
});
function finalizeBucket(detail,bill,open){
  const b=structuredClone(detail);
  if(bill && sum(Object.values(b.composition))!==bill.totalTokens)throw new RangeError('analytics/usage token mismatch');
  b.compositionPartial ||= b.composition.unattributed>0||!!bill&&(bill.missingCalls>0||bill.incompleteCalls>0);
  b.timing.partial ||= open||
    b.timing.counts.timedModelCalls!==b.timing.counts.modelCalls||
    b.timing.counts.timedToolCalls!==b.timing.counts.toolCalls;
  return b;
}
export function analyticsSummary(s){
  if(!s?.usage)throw new TypeError('invalid analytics state');
  const totals=finalizeBucket(s.totals,s.usage.totals,!!s.step);
  const days=Object.fromEntries([...new Set([...Object.keys(s.days),...Object.keys(s.usage.days)])].map(day=>[day,
    finalizeBucket(s.days[day]??emptyAnalyticsBucket(),s.usage.days[day],!!s.step&&localDay(s.step.start)===day)]));
  const value={totals,days};
  if(!isAnalyticsSummary(value))throw new Error('invalid analytics projection');
  return value;
}
