/**
 * Owner-only handoff content projection. The host must verify the actual
 * unique card/session/workspace binding before AND after its official raw
 * journal read. This reducer never reads filesystem paths, handles tool
 * arguments/output, persists reply bodies, or changes execution state.
 */
import { createHash } from 'node:crypto';

const count=x=>Number.isSafeInteger(x)&&x>=0;
const seq=x=>Number.isSafeInteger(x)&&x>=-1;
const object=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const identifier=x=>typeof x==='string'&&x.length>0&&x.length<=512&&x.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(x);
const time=x=>count(x)&&x<=8640000000000000;
const timestamp=x=>typeof x==='string'?Date.parse(x):x;
const iso=x=>time(x)?new Date(x).toISOString():null;
const cleanText=x=>typeof x==='string'&&x.isWellFormed()&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(x);
const route=x=>object(x)&&typeof x.provider==='string'&&typeof x.model==='string'?{provider:x.provider,model:x.model}:null;
const sameRoute=(a,b)=>!!a&&!!b&&a.provider===b.provider&&a.model===b.model;
const programs=new Set(['run_code','cua_run_code']);
const validKinds=new Set(['running','queued','live','continued','settled']);
const newAdmission=m=>['user','retry','user-question-reply'].includes(m?.source?.kind);
const MAX_PAGE_ROWS=64,MAX_PAGE_CHARS=32768,MAX_MEDIA_PATH=4096;
const fail=(status,message)=>Object.assign(new Error(message),{status});

function imageRef(ref){
  if(!object(ref)||typeof ref.attachmentId!=='string'||!/^sha256:[0-9a-f]{64}$/.test(ref.attachmentId)||
    !['image/png','image/jpeg','image/webp','image/gif'].includes(ref.mediaType)||
    !count(ref.bytes)||!ref.bytes||!count(ref.width)||!ref.width||!count(ref.height)||!ref.height)return null;
  const result={attachmentId:ref.attachmentId,mediaType:ref.mediaType,bytes:ref.bytes,width:ref.width,height:ref.height};
  // Only the provider's known reference fields. No arbitrary URLs or paths.
  if(typeof ref.name==='string'&&ref.name.length<=255&&cleanText(ref.name)&&!/[\\/]/.test(ref.name))result.name=ref.name;
  for(const k of ['coordinateSpace','originalDimensions']){
    const d=ref[k];
    if(object(d)&&count(d.width)&&d.width>0&&count(d.height)&&d.height>0)
      result[k]={width:d.width,height:d.height};
  }
  return result;
}
const safePath=path=>typeof path==='string'&&path.length>0&&path.length<=MAX_MEDIA_PATH&&
  path.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(path);
function presentedFiles(d){
  if(!Array.isArray(d?.files)||d.files.length===0||d.files.length>1024)return null;
  const out=[];
  for(const f of d.files){
    if(!object(f)||!safePath(f.path)||
      (f.description!==undefined&&(!cleanText(f.description)||f.description.length>8192)))return null;
    out.push({path:f.path,...(f.description===undefined?{}:{description:f.description})});
  }
  return out;
}
const rootKey=call=>JSON.stringify(['root',call]);
const nestedKey=(root,call)=>JSON.stringify(['nested',root,call]);
function journalTurns(events,cut,through){
  let current=null,lastTurn=-1,header=null,unsafe=false;
  const turns=new Map(),queue={'next-turn':[],'next-step':[]},claims=new Map();
  const completed=new Set();
  for(const ev of events){
    if(ev.seq<cut||ev.seq>through)continue;
    const d=ev.data??{},type=ev.type;
    if(type==='request/header'){
      header=route(d.header?.config??d.config);
    }else if(type==='turn/start'){
      if(current||!count(d.turn)||d.turn<=lastTurn){unsafe=true;break;}
      current={turn:d.turn,startSeq:ev.seq,startTime:ev.time,endSeq:null,end:null,messages:new Map(),
        admissions:[],calls:new Map(),presentations:new Map(),bad:false,invalidSteps:new Set()};
      turns.set(d.turn,current);lastTurn=d.turn;claims.clear();
    }else if(type==='agent/inbox/spliced'){
      const q=queue[d.target],n=d.removedCount??0;
      if(!q||!Array.isArray(d.inserted)||!count(d.start)||!count(n)||d.start+n>q.length){
        // A malformed claim cannot anchor old roots or a steer into an
        // already-open turn. Existing exact scope and final mirrors remain
        // displayable only when their own independent evidence is sound.
        claims.clear();queue['next-turn']=[];queue['next-step']=[];if(current)current.bad=true;continue;
      }
      const removed=q.splice(d.start,n,...d.inserted.map(m=>({id:m?.id,
        source:{kind:m?.source?.kind,rpcId:m?.source?.rpcId,callId:m?.source?.callId},seq:ev.seq,time:ev.time})));
      if(current&&d.outcome!=='canceled')for(const m of removed){
        if(!identifier(m.id)||claims.has(m.id)){current.bad=true;continue;}
        claims.set(m.id,m);
      }
    }else if(type==='user/message'&&ev.surfaceOp==='append'&&current){
      const claim=claims.get(d.id);
      if(claim&&newAdmission(d)&&newAdmission(claim)&&
         d.source?.kind===claim.source?.kind&&d.source?.rpcId===claim.source?.rpcId&&d.source?.callId===claim.source?.callId){
        current.admissions.push({seq:claim.seq,appendSeq:ev.seq,time:ev.time,
          rpcId:d.source?.kind==='user'&&identifier(d.source.rpcId)?d.source.rpcId:null});
      }
      claims.delete(d.id);
    }else if((type==='llm/retry'||type==='llm/retry-started')&&current&&d.turn===current.turn&&count(d.step)){
      // The native UI resets the same step on retry. An earlier partial
      // settled attempt is not another user-facing completed message.
      current.messages.delete(d.step);current.invalidSteps.delete(d.step);
      for(const [k,c] of current.calls)if(c.step===d.step)current.calls.delete(k);
    }else if(type==='assistant/message'&&current&&d.turn===current.turn&&ev.surfaceOp==='append'){
      if(!count(d.step)){current.bad=true;continue;}
      const m=d.message;
      current.messages.delete(d.step);
      if(d.interrupted===true||m?.role!=='assistant'||m.source?.kind!=='model'||
        !sameRoute(header,route(m.source))||!Array.isArray(m.content)){
        current.invalidSteps.add(d.step);continue;
      }
      current.invalidSteps.delete(d.step);
      // This retains references to already-read public content just for
      // this pure request. No hidden reasoning or tool payload is returned.
      current.messages.set(d.step,{seq:ev.seq,time:ev.time,content:m.content,route:header});
    }else if(type==='tool/call'&&current&&d.turn===current.turn&&count(d.step)&&identifier(d.callId)){
      const key=rootKey(d.callId);
      if(current.calls.has(key)){current.bad=true;continue;}
      current.calls.set(key,{id:d.callId,name:d.name,step:d.step,started:ev.seq,settled:false,ok:false});
    }else if(type==='tool/result'&&current&&d.turn===current.turn){
      const key=rootKey(d.message?.toolCallId),call=current.calls.get(key);
      if(call&&call.step===d.step){
        if(call.settled){call.ok=false;current.bad=true;continue;}
        call.settled=true;call.ok=d.message?.role==='tool'&&d.message.isError!==true&&!d.error;
        call.finished=ev.seq;
      }
    }else if((type==='tool/ptc-dispatch-start'||type==='tool/ptc-dispatch')&&current&&
      identifier(d.rootCallId)&&identifier(d.parentCallId)&&identifier(d.subCallId)){
      const root=current.calls.get(rootKey(d.rootCallId));
      const parent=d.parentCallId===d.rootCallId?root:current.calls.get(nestedKey(d.rootCallId,d.parentCallId));
      if(!root||!parent||!programs.has(root.name)||!programs.has(parent.name)||root.settled||parent.settled)continue;
      const key=nestedKey(d.rootCallId,d.subCallId);
      if(type==='tool/ptc-dispatch-start'){
        if(current.calls.has(key)){current.bad=true;continue;}
        current.calls.set(key,{id:d.subCallId,name:d.name,step:root.step,started:ev.seq,root:d.rootCallId,
          parent:d.parentCallId,settled:false,ok:false});
      }else{
        const call=current.calls.get(key);
        if(!call||call.name!==d.name||call.parent!==d.parentCallId||call.settled){
          if(call)call.ok=false;
          continue;
        }
        call.settled=true;call.ok=d.isError===false&&!d.error;call.finished=ev.seq;
      }
    }else if(type==='deliverables/presented'&&current&&d.turn===current.turn&&identifier(d.callId)){
      const files=presentedFiles(d);
      if(!files||current.presentations.has(d.callId)){current.presentations.set(d.callId,null);continue;}
      current.presentations.set(d.callId,{seq:ev.seq,time:ev.time,files});
    }else if(type==='turn/end'){
      if(!current||d.turn!==current.turn){unsafe=true;break;}
      current.endSeq=ev.seq;current.end=d.reason?.kind;
      if(current.end==='completed')completed.add(current.turn);
      current=null;claims.clear();
    }
  }
  return {turns,completed,unsafe};
}
function bindingTime(card){
  let value=timestamp(card.createdAt);
  for(const event of card.history??[]){
    if(typeof event?.text==='string'&&/(?:关联了会话|已绑定执行会话)/.test(event.text)){
      const n=timestamp(event.at);
      if(time(n))value=Math.max(time(value)?value:0,n);
    }
  }
  return time(value)?value:null;
}
function mirrorMatches(turn,h,minimum){
  if(!h||typeof h.text!=='string'||!h.text.trim()||!cleanText(h.text)||h.text.length>12000)return false;
  const last=[...turn.messages.values()].filter(m=>m.seq>=minimum).sort((a,b)=>a.seq-b.seq).at(-1);
  if(!last)return false;
  let prefix='',length=0;
  for(const block of last.content){
    if(block?.type!=='text'||typeof block.text!=='string')continue;
    length+=block.text.length;
    if(prefix.length<12000)prefix+=block.text.slice(0,12000-prefix.length);
  }
  if(length>12000&&!prefix.isWellFormed())prefix=prefix.slice(0,-1);
  return h.truncated===true?length>12000&&prefix===h.text:length===h.text.length&&prefix===h.text;
}
function floorFor(turn,start){
  if(turn.startSeq>=start)return turn.startSeq;
  // A linked existing turn may contain an unrelated earlier answer; only an
  // actual admitted input beyond the ownership cutoff starts our portion.
  const admission=turn.admissions.find(a=>a.seq>=start);
  return admission?Math.max(start,admission.appendSeq+1):null;
}
function exactRootFloor(turn,attemptId){
  if(!identifier(attemptId))return null;
  const matches=turn.admissions.filter(a=>a.rpcId===attemptId);
  return matches.length===1?matches[0].appendSeq+1:null;
}
function historicalFloor(turn,h,card){
  const accepted=exactRootFloor(turn,h?.attemptId);
  const bound=bindingTime(card);
  const sharedFloor=card.sessionTrack?.sharedCutoff===true&&seq(card.sessionTrack.baselineSeq)?card.sessionTrack.baselineSeq+1:0;
  if(accepted!==null&&accepted>=sharedFloor)return Math.max(accepted,sharedFloor);
  if(bound!==null&&time(turn.startTime)&&turn.startTime>=bound&&turn.startSeq>=sharedFloor)return turn.startSeq;
  const admission=turn.admissions.find(a=>bound!==null&&time(a.time)&&a.time>=bound&&a.seq>=sharedFloor);
  return admission?admission.appendSeq+1:null;
}
function allowedScope(card){
  const e=card.execution,p=e?.sessionProgress;
  if(e?.sessionId!==card.sessionId||p?.scope!=='session'||!validKinds.has(p.kind)||
    !count(p.startSeq)||!count(p.startTurn)||!count(p.lastTurn)||p.lastTurn<p.startTurn||
    !count(p.throughSeq)||p.throughSeq<p.startSeq)return null;
  if(card.sessionTrack?.sharedCutoff===true&&seq(card.sessionTrack.baselineSeq)&&p.startSeq<=card.sessionTrack.baselineSeq)return null;
  return p;
}
function presentationRows(turn,minimum,attemptId){
  const rows=[];let partial=false;
  for(const [callId,p] of turn.presentations){
    if(!p){partial=true;continue;}
    if(p.seq<minimum)continue;
    const matches=[...turn.calls.values()].filter(c=>c.id===callId&&c.name==='present'&&
      c.started>=minimum&&c.started<=p.seq&&c.settled&&c.ok);
    if(matches.length!==1){partial=true;continue;}
    for(const [blockIndex,file] of p.files.entries())
      rows.push({kind:'file',role:'assistant',turn:turn.turn,seq:p.seq,blockIndex,at:iso(p.time),
        ...(attemptId===undefined?{}:{attemptId}),...file});
  }
  return {rows,partial};
}
function selectedRows(turn,minimum,attemptId){
  const content=[];let partial=false,textPartial=false;
  for(const record of [...turn.messages.values()].sort((a,b)=>a.seq-b.seq)){
    if(record.seq<minimum)continue;
    for(const [blockIndex,block] of record.content.entries()){
      if(block?.type!=='text'&&block?.type!=='image')continue; // never project non-visible tool/reasoning blocks
      const common={role:'assistant',turn:turn.turn,seq:record.seq,blockIndex,at:iso(record.time),
        ...(attemptId===undefined?{}:{attemptId})};
      if(block.type==='text'){
        if(!cleanText(block.text)){partial=true;textPartial=true;continue;}
        if(block.text.length)content.push({kind:'text',...common,text:block.text});
      }else{
        const resourceRef=imageRef(block.attachment);
        if(resourceRef)content.push({kind:'image',...common,resourceRef});
        else {
          // The official image position is real, but its resource is not
          // independently admissible. Render a non-accessible placeholder
          // without exposing the rejected identifier or sacrificing text.
          content.push({kind:'image',...common});partial=true;
        }
      }
    }
  }
  const files=presentationRows(turn,minimum,attemptId);
  content.push(...files.rows);partial ||= files.partial;
  return {rows:content.sort((a,b)=>a.seq-b.seq||a.blockIndex-b.blockIndex),partial,textPartial};
}
function authorizationRows(events,card,cut,through){
  const proven=journalTurns(events,cut,through);
  if(proven.unsafe)return {rows:[],coveredTurns:[],partial:true};
  const scope=allowedScope(card),mirrors=new Map();
  for(const h of card.handoffs??[]){
    if(h?.sessionId===card.sessionId&&count(h.turn)){
      const old=mirrors.get(h.turn);
      if(old&&(old.text!==h.text||Boolean(old.truncated)!==Boolean(h.truncated)))mirrors.set(h.turn,{conflict:true});
      else if(!old)mirrors.set(h.turn,h);
    }
  }
  const rows=[],coveredTurns=[];let partial=false;
  for(const [turnNo,turn] of proven.turns){
    const h=mirrors.get(turnNo);
    if(turn.end!=='completed'||turn.endSeq===null){
      if(h)partial=true;
      continue;
    }
    let minimum=null,attemptId=h?.attemptId;
    if(scope&&turnNo>=scope.startTurn&&turnNo<=scope.lastTurn&&turn.endSeq<=scope.throughSeq){
      minimum=floorFor(turn,scope.startSeq);
      attemptId=card.execution.id;
      // A real Board request has its own exact accepted admission. When it
      // starts in an already-open session turn, earlier output from that
      // turn was not the task's newly submitted cycle.
      const e=card.execution;
      if(minimum!==null&&turnNo===scope.startTurn&&e.kind!=='observed'&&e.turn===turnNo&&
        typeof e.submittedAt==='string'){
        const root=exactRootFloor(turn,e.id);
        minimum=root===null?null:Math.max(minimum,root);
      }
    }
    if(minimum===null&&h&&!h.conflict)minimum=historicalFloor(turn,h,card);
    const e=card.execution;
    if(minimum===null&&!h&&e?.phase==='finished'&&e.sessionId===card.sessionId&&e.kind!=='observed'&&
      identifier(e.id)&&typeof e.submittedAt==='string'&&e.turn===turnNo&&!card.sessionTrack?.sharedCutoff){
      const root=exactRootFloor(turn,e.id);
      const firstModel=[...turn.messages.values()].sort((a,b)=>a.seq-b.seq).find(m=>root!==null&&m.seq>=root);
      if(root!==null&&firstModel&&(!e.actualModelSelection||sameRoute(firstModel.route,route(e.actualModelSelection)))){
        minimum=root;attemptId=e.id;
      }
    }
    if(minimum===null){if(h)partial=true;continue;}
    // Any persisted mirror must match the current actual last stable step.
    // Never silently replace a legacy reply whose original evidence is lost.
    if(h&&(h.conflict||!mirrorMatches(turn,h,minimum))){partial=true;continue;}
    if(turn.bad||turn.invalidSteps.size){partial=true;continue;}
    const projection=selectedRows(turn,minimum,identifier(attemptId)?attemptId:undefined);
    partial ||= projection.partial;
    if(projection.textPartial){
      // A malformed visible text block prevents a coherent full-text
      // replacement. Leave the old mirror/native conversation as fallback.
      continue;
    }
    if(!projection.rows.length){if(h)partial=true;continue;}
    rows.push(...projection.rows);
    // Resource availability is independent from authentic complete text.
    // A withheld image or unproved presentation cannot make a verified
    // 12K legacy excerpt the only available copy of a much longer reply.
    coveredTurns.push(turnNo);
  }
  if([...mirrors.keys()].some(t=>!coveredTurns.includes(t)))partial=true;
  return {rows,coveredTurns,partial};
}
function snapshotDigest(card,cut,through,limit,rows,coveredTurns,partial){
  const hash=createHash('sha256');
  hash.update(JSON.stringify([card.id,card.workspaceId,card.sessionId,card.version,cut,through,limit,
    card.sessionTrack?.sharedCutoff??false,card.sessionTrack?.baselineSeq??null,coveredTurns,partial]));
  // Pin the authorized visible projection, not arbitrary hidden journal
  // contents. Append-only events beyond through cannot invalidate its pages.
  for(const row of rows){
    const {text,...meta}=row;
    hash.update(JSON.stringify([meta,text?.length??0]));
    if(text!==undefined)hash.update(text);
  }
  return hash.digest('hex');
}
function chunkEnd(text,start,limit){
  let end=Math.min(text.length,start+limit);
  if(end<text.length&&end>start){
    const c=text.charCodeAt(end-1),n=text.charCodeAt(end);
    if(c>=0xd800&&c<=0xdbff&&n>=0xdc00&&n<=0xdfff)end--;
  }
  return end;
}
function pageRows(all,cursor,limit){
  let ordinal=0,chars=0,nextCursor=null;
  const rows=[];
  outer:for(const row of all){
    if(row.kind!=='text'){
      const n=JSON.stringify(row).length;
      if(ordinal>=cursor){
        if(rows.length>=MAX_PAGE_ROWS||(rows.length&&chars+n>limit)){nextCursor=ordinal;break;}
        rows.push(row);chars+=n;
      }
      ordinal++;continue;
    }
    const originalText=row.text;
    let offset=0;
    while(offset<originalText.length){
      const end=chunkEnd(originalText,offset,limit);
      if(end<=offset)throw fail(400,'回复分页大小无效。');
      if(ordinal>=cursor){
        if(rows.length>=MAX_PAGE_ROWS||(rows.length&&chars+(end-offset)>limit)){
          nextCursor=ordinal;break outer;
        }
        rows.push({...row,offset,text:originalText.slice(offset,end),done:end===originalText.length,originalText});
        chars+=end-offset;
      }
      ordinal++;offset=end;
    }
  }
  if(cursor>ordinal)throw fail(400,'回复分页游标无效。');
  return {rows,nextCursor};
}

/**
 * Pure projection from a validated official raw log. The owner route is
 * responsible for session identity, current unique workspace ownership,
 * pagination lifetime, and only serving validated media capabilities.
 */
export function projectHandoffContent(events,card,{sessionId,inheritedEventCount=0,throughSeq,snapshot,cursor=0,limitChars=MAX_PAGE_CHARS}={}){
  if(!card||card.sessionId!==sessionId||!identifier(sessionId)||!identifier(card.id)||!count(card.version)||
    !Array.isArray(events)||!count(inheritedEventCount)||!count(cursor)||!count(limitChars)||limitChars<1024||limitChars>MAX_PAGE_CHARS)
    throw fail(400,'回复读取参数无效。');
  const first=events[0]?.seq??0,last=events.at(-1)?.seq??-1;
  if(!seq(last)||![0,inheritedEventCount].includes(first)||
    events.some((e,i)=>!object(e)||!count(e.seq)||(i>0&&e.seq!==events[i-1].seq+1))||
    inheritedEventCount>last+1)
    return {snapshot:null,throughSeq:last,rows:[],presented:[],coveredTurns:[],nextCursor:null,partial:true};
  if(throughSeq===undefined)throughSeq=last;
  if(!seq(throughSeq)||throughSeq>last||throughSeq<-1||
    (snapshot===undefined&&cursor!==0)||(snapshot===undefined&&throughSeq!==last))
    throw fail(400,'回复分页游标或日志快照无效。');
  const projected=authorizationRows(events,card,inheritedEventCount,throughSeq);
  const digest=snapshotDigest(card,inheritedEventCount,throughSeq,limitChars,projected.rows,projected.coveredTurns,projected.partial);
  if(snapshot!==undefined&&snapshot!==digest)throw fail(409,'回复内容已更新，请重新读取。');
  const page=pageRows(projected.rows,cursor,limitChars);
  return {snapshot:digest,throughSeq,rows:page.rows,
    // Internal only. The owner route maps exact presented references to
    // session-scoped opaque capabilities and removes this metadata from JSON.
    presented:projected.rows.filter(row=>row.kind==='file'),
    coveredTurns:projected.coveredTurns,
    nextCursor:page.nextCursor,partial:projected.partial};
}
