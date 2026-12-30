// Passive reconciliation of exactly one card's uniquely bound main Session.
// No model calls, prompt dispatch, Agent startup, text heuristics or writes.
const ASK='ask_user_question';
const PENDING=new Set(['preparing','submitted','running','waiting','uncertain']);
const PROGRAM=new Set(['run_code','cua_run_code']);
const safeId=x=>typeof x==='string'&&x.length>0&&x.length<=256&&x.trim()===x&&x.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(x);
const safeSeq=x=>Number.isSafeInteger(x)&&x>=0;
const safeTime=x=>safeSeq(x)&&x>0;
const parse=x=>{try{return typeof x==='string'?JSON.parse(x):x;}catch{return null;}};
const payload=blocks=>parse(Array.isArray(blocks)?blocks.find(x=>x?.type==='text'&&typeof x.text==='string')?.text:undefined);
const route=x=>typeof x?.provider==='string'&&typeof x?.model==='string'&&{provider:x.provider,model:x.model,reasoningEffort:x.reasoningEffort??null};
const routeEqual=(x,y)=>!!x&&!!y&&x.provider===y.provider&&x.model===y.model&&x.reasoningEffort===y.reasoningEffort;
const proofError='无法核实关联会话的当前执行或原生问答，请打开会话核对。未重新派发。';
const queryError='DSH 当前轮次未正常结束，请打开原会话核对。';
const isNativeReply=m=>m?.source?.kind==='user-question-reply';
const isNewInput=m=>['user','retry','user-question-reply'].includes(m?.source?.kind);
const matching=(m,id)=>safeId(id)&&m?.source?.kind==='user'&&m.source.rpcId===id;
function pendingQueue(value){
  if(typeof value==='boolean')return value;
  if(typeof value==='number')return value>0;
  if(Array.isArray(value))return value.length>0;
  if(value&&typeof value==='object')return pendingQueue(value.nextStep)||pendingQueue(value.nextTurn)||
    pendingQueue(value['next-step'])||pendingQueue(value['next-turn']);
  return false;
}
function visible(turn,text){
  if(typeof text!=='string'||!text.trim()||!text.isWellFormed()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))return null;
  const truncated=text.length>12000;
  let value=truncated?text.slice(0,12000):text;
  if(!value.isWellFormed())value=value.slice(0,-1);
  return {turn,text:value,...(truncated?{truncated:true}:{})};
}
function observedInput(message,event,turn,excludedRequests){
  if(message?.source?.kind!=='user'||!safeId(message.id)||excludedRequests.has(message.source.rpcId)||
     !safeTime(event.time)||event.time>8640000000000000||!Array.isArray(message.content))return null;
  // Only blocks visible as the user's own message. No native question
  // payload, system context, attachment data, tool result, or hidden text.
  const excerpt=visible(turn,message.content.filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>b.text).join(''));
  return excerpt?{...excerpt,messageId:message.id,at:new Date(event.time).toISOString(),truncated:!!excerpt.truncated}:null;
}
function items(args){
  const q=parse(args)?.questions;
  if(!Array.isArray(q)||q.length<1||q.length>20||q.some(x=>!safeId(x?.id)||
      typeof x.question!=='string'||!x.question.trim()||x.question.length>2000||
      !x.question.isWellFormed()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(x.question))||
      new Set(q.map(x=>x.id)).size!==q.length)return null;
  return q.map(x=>({id:x.id,question:x.question}));
}
function answerMatch(v,q){
  const a=v?.answers;
  return Array.isArray(a)&&a.length===q.items.length&&
    a.every(x=>safeId(x?.id)&&Array.isArray(x.selected)&&x.selected.every(s=>typeof s==='string')&&
      q.items.some(i=>i.id===x.id))&&new Set(a.map(x=>x.id)).size===a.length;
}
const unresolved=q=>q.state==='open'||q.state==='continued';
const publicQ=q=>({callId:q.callId,turn:q.turn,state:q.state,items:q.items});
function timestamp(s){
  const d=typeof s==='string'?Date.parse(s):s;
  return safeTime(d)?d:null;
}
const isoTime=t=>safeTime(t)&&t<=8640000000000000?new Date(t).toISOString():null;
function validProjection(p,questions){
  const pending=[...questions.values()].filter(q=>q.timed&&unresolved(q));
  const requiresProjection=[...questions.values()].some(q=>q.timed);
  if(!p||!Array.isArray(p.active)||!Array.isArray(p.settled))return !requiresProjection;
  if(new Set(p.active.map(q=>q?.callId)).size!==p.active.length||
     new Set(p.settled.map(q=>q?.callId)).size!==p.settled.length)return false;
  if(p.active.length!==pending.length)return false;
  for(const q of questions.values()){
    if(!q.timed)continue;
    const a=p.active.find(x=>x?.callId===q.callId), s=p.settled.find(x=>x?.callId===q.callId);
    if(unresolved(q)){
      if(!a||s||a.state!==q.state||JSON.stringify(items({questions:a.questions}))!==JSON.stringify(q.items))return false;
    }else if(q.state==='answered'||q.state==='resolved'){
      if(a||!s||!answerMatch(s,q))return false;
    }else if(a||s)return false;
  }
  // A projected settled call without raw evidence means the suffix is
  // incomplete/malformed. It cannot be used to proclaim the task finished.
  return p.settled.every(q=>questions.get(q?.callId)?.timed);
}

export function sessionFlowProof(events,card,{cursor,liveRunning=false,liveKnown=false,livePending=false,liveQueue=false,projection}={}){
  if(!card?.sessionId||!Array.isArray(events))return null;
  const execution=card.execution??{}, prior=execution.sessionProgress?.scope==='session'?execution.sessionProgress:null;
  const track=card.sessionTrack?.sessionId===card.sessionId?card.sessionTrack:null;
  const highest=events.at(-1)?.seq??-1;
  const through=safeSeq(cursor)?cursor:highest;
  const excludedRequests=new Set([execution.id,...(Array.isArray(card.reworkAttemptIds)?card.reworkAttemptIds:[]),
    ...(Array.isArray(card.comments)?card.comments.map(c=>c?.attemptId):[])].filter(safeId));
  const sharedFloor=track?.sharedCutoff===true&&Number.isSafeInteger(track.baselineSeq)?track.baselineSeq:null;
  const priorActive=prior&&card.status==='doing'&&PENDING.has(execution.phase)&&prior.kind!=='settled';
  const pendingBoard=typeof execution.id==='string'&&execution.kind!=='observed'&&
    (execution.sessionId==null||execution.sessionId===card.sessionId)&&
    PENDING.has(execution.phase)&&card.status==='doing';
  const boardAttempt=pendingBoard&&execution.sessionId===card.sessionId&&!!execution.submittedAt;
  const uncertainPrior=()=>prior?{phase:'uncertain',progress:{...prior,kind:'uncertain',currentTurn:null},
    handoffs:[],userMessages:[],reopen:false,accepted:!!execution.submittedAt||prior.kind!==undefined,error:proofError}:null;
  if(!Number.isSafeInteger(through)||through<-1||highest!==through||
     events.some((e,i)=>!safeSeq(e?.seq)||i>0&&e.seq!==events[i-1].seq+1)||
     priorActive&&prior.throughSeq>through)return uncertainPrior();

  const queue={'next-turn':[],'next-step':[]}, turns=[], questions=new Map(), claims=new Map(), seenReplies=new Set();
  let current=null,lastTurn=null,header=null,timed=false,queueKnown=true,questionUnsafe=false,turnUnsafe=false;
  let rootAdmission=null,rootClaim=null,rootAccepted=false,rootCanceled=false;
  function openQuestion(callId,args,isTimed,turn,step,seq){
    if(!safeId(callId)||questions.has(callId)){questionUnsafe=true;return;}
    const q=items(args);
    if(!q){questionUnsafe=true;return;}
    questions.set(callId,{callId,turn,step,seq,items:q,timed:isTimed,state:'open'});
  }
  function questionResult(callId,blocks,failed,code){
    const q=questions.get(callId);
    if(!q||q.state!=='open'){questionUnsafe=true;return;}
    const value=payload(blocks);
    if(!failed&&value?.pending===true&&value.callId===callId){
      q.timed=true;q.state='continued';
    }else if(code==='TOOL_OUTCOME_UNKNOWN'&&q.timed)q.state='continued';
    else if(!failed&&answerMatch(value,q))q.state='resolved';
    else if(failed)q.state='closed';
    else {q.state='closed';questionUnsafe=true;}
  }
  for(const event of events){
    const d=event.data??{};
    if(event.type==='turn/start'){
      if(current||!safeSeq(d.turn)||lastTurn!==null&&d.turn<=lastTurn)turnUnsafe=true;
      current={turn:d.turn,seq:event.seq,time:event.time,end:null,endSeq:null,seen:false,output:null,
        firstRoute:null,lastModelSeq:null,lastModelTime:null,admissions:[],calls:new Map(),nested:new Map(),root:false};
      lastTurn=d.turn;turns.push(current);claims.clear();
    }else if(event.type==='request/header'){
      header=route(d.header?.config??d.config);
      timed=Array.isArray(d.header?.tools)&&d.header.tools.some(x=>x?.name===ASK&&x.parameters?.properties&&Object.hasOwn(x.parameters.properties,'timeout'));
    }else if(event.type==='agent/inbox/spliced'){
      const q=queue[d.target],n=d.removedCount??0;
      if(!q||!Array.isArray(d.inserted)||!safeSeq(d.start)||!safeSeq(n)||d.start+n>q.length){
        queueKnown=false;continue;
      }
      const taken=q.splice(d.start,n,...d.inserted.map(m=>({message:m,seq:event.seq,time:event.time,target:d.target})));
      for(const {message:m,seq,time} of taken){
        const root=matching(m,execution.id);
        if(root&&d.outcome==='canceled'){rootCanceled=true;continue;}
        if(d.outcome==='canceled'||!current||!safeId(m?.id))continue;
        if(claims.has(m.id)){queueKnown=false;continue;}
        claims.set(m.id,{message:m,seq,time});
        if(root){
          if(rootClaim!==null&&rootClaim!==current.turn)turnUnsafe=true;
          rootClaim=current.turn;current.root=true;
        }
      }
      for(const m of d.inserted)if(matching(m,execution.id)){
        rootAccepted=true;rootAdmission??=event.seq;
      }
    }else if(event.type==='user/message'&&event.surfaceOp==='append'&&current){
      const src=d.source, claim=claims.get(d.id);
      if(matching(d,execution.id)){
        if(!claim||!matching(claim.message,execution.id))turnUnsafe=true;
        else {rootAccepted=true;rootAdmission??=claim.seq;rootClaim=current.turn;current.root=true;}
      }
      if(isNativeReply(d)){
        const q=questions.get(src.callId),value=payload(d.content);
        if(!q||q.state!=='continued'||!claim||!isNativeReply(claim.message)||
           claim.message.source.callId!==src.callId||claim.message.source.outcome!=='answered'||
           src.outcome!=='answered'||!safeId(d.id)||seenReplies.has(d.id)||
           value?.kind!=='answer_to_pending_question'||value.tool!==ASK||value.callId!==q.callId||!answerMatch(value,q)){
          questionUnsafe=true;
        }else{q.state='answered';seenReplies.add(d.id);}
      }
      if(isNewInput(d)&&claim&&isNewInput(claim.message)&&
         d.source?.kind===claim.message.source?.kind&&
         d.source?.rpcId===claim.message.source?.rpcId&&d.source?.callId===claim.message.source?.callId){
        // A newly issued and actually admitted steer can extend an already
        // open turn after the card's baseline. Its source, not its message
        // content, authorizes the new observation cycle; older responses
        // cannot supply that cycle's completion.
        current.admissions.push({seq:claim.seq,time:claim.time,appendSeq:event.seq,
          observed:observedInput(d,event,current.turn,excludedRequests)});
      }
      claims.delete(d.id);
    }else if(event.type==='tool/call'&&current&&d.turn===current.turn&&safeSeq(d.step)){
      const key=JSON.stringify([d.step,d.callId]);current.calls.set(key,{id:d.callId,name:d.name,step:d.step,done:false});
      if(d.name===ASK)openQuestion(d.callId,d.arguments,timed,current.turn,d.step,event.seq);
    }else if(event.type==='tool/result'&&current&&d.turn===current.turn){
      const call=current.calls.get(JSON.stringify([d.step,d.message?.toolCallId]));
      if(call){
        if(call.name===ASK){
          if(call.done)questionUnsafe=true;
          else questionResult(call.id,d.message?.content,d.message?.isError===true||!!d.error,d.error?.code);
        }
        call.done=true;
      }else if(questions.get(d.message?.toolCallId)?.turn===current.turn)questionUnsafe=true;
    }else if(current&&(event.type==='tool/ptc-dispatch-start'||event.type==='tool/ptc-dispatch')){
      const roots=[...current.calls.values()].filter(c=>c.id===d.rootCallId&&PROGRAM.has(c.name)&&!c.done);
      const root=roots.length===1?roots[0]:null;
      const parent=d.parentCallId===d.rootCallId?root:current.nested.get(d.parentCallId);
      if(!root||!parent||!PROGRAM.has(parent.name)||parent.done||
         d.parentCallId!==d.rootCallId&&parent.rootCallId!==d.rootCallId){
        if(d.name===ASK)questionUnsafe=true;
        continue;
      }
      if(event.type==='tool/ptc-dispatch-start'){
        if(!safeId(d.subCallId)||current.nested.has(d.subCallId)){
          if(d.name===ASK)questionUnsafe=true;
          continue;
        }
        current.nested.set(d.subCallId,{name:d.name,rootCallId:d.rootCallId,parentCallId:d.parentCallId,done:false});
        if(d.name===ASK)openQuestion(d.subCallId,d.arguments,false,current.turn,root.step,event.seq);
      }else{
        const sub=current.nested.get(d.subCallId);
        if(!sub||sub.done||sub.name!==d.name||sub.parentCallId!==d.parentCallId||sub.rootCallId!==d.rootCallId){
          if(d.name===ASK)questionUnsafe=true;
          continue;
        }
        sub.done=true;
        if(d.name===ASK)questionResult(d.subCallId,d.content,d.isError===true,d.error?.code);
      }
    }else if(event.type==='assistant/message'&&current&&d.turn===current.turn&&event.surfaceOp==='append'){
      const m=d.message;
      if(d.interrupted!==true&&m?.role==='assistant'&&m.source?.kind==='model'&&header&&
         m.source.model===header.model&&m.source.provider===header.provider){
        current.seen=true;
        current.lastModelSeq=event.seq;
        current.lastModelTime=event.time;
        current.firstRoute??=header;
        current.output=Array.isArray(m.content)?m.content.filter(x=>x?.type==='text'&&typeof x.text==='string').map(x=>x.text).join(''):null;
      }else current.output=null;
    }else if(event.type==='turn/end'){
      if(!current||current.turn!==d.turn){turnUnsafe=true;continue;}
      current.end=d.reason?.kind??'unknown';current.endSeq=event.seq;
      if(current.end!=='completed')for(const q of questions.values()){
        if(q.state==='open'&&q.turn===current.turn&&!q.timed)q.state='closed';
      }
      current=null;claims.clear();
    }
  }
  const queued=Object.values(queue).flat();
  const oldQueued=priorActive&&prior.kind==='queued';
  const noReceiptIdle=()=>liveKnown&&!liveRunning&&!current&&!queued.length&&
    !pendingQueue(liveQueue)&&queueKnown&&!turnUnsafe?{submissionUncertain:true}:null;
  let startSeq=null,startTurn=null,reopen=false;
  const allRoot=turns.find(t=>t.turn===rootClaim&&t.root);
  const explicit=boardAttempt&&(!prior||priorActive&&rootAdmission!==null&&
    (rootAdmission>=prior.startSeq||allRoot?.turn===prior.startTurn&&allRoot.seq>=prior.startSeq));
  const postSharedRequest=timestamp(execution.createdAt??execution.submittedAt)!==null&&
    timestamp(track?.baselineAt)!==null&&timestamp(execution.createdAt??execution.submittedAt)>timestamp(track.baselineAt);
  if(sharedFloor!==null&&(priorActive&&prior.startSeq<=sharedFloor||
     explicit&&rootAdmission!==null&&rootAdmission<=sharedFloor||
     pendingBoard&&!prior&&rootAdmission===null&&!postSharedRequest)){
    return {sharedBlocked:true};
  }
  // Repair the pre-session-flow migration where an exact previously
  // submitted task was put into review despite a still-pending native
  // question (v1.0.18 legacy state). Never revoke a human's acceptance here.
  const legacyReview=sharedFloor===null&&card.status==='review'&&!prior&&!!execution.submittedAt&&
    execution.kind!=='observed'&&execution.sessionId===card.sessionId&&rootAccepted&&
    rootAdmission!==null&&allRoot&&(execution.turn==null||execution.turn===allRoot.turn)&&
    (current===allRoot&&liveRunning||[...questions.values()].some(q=>q.turn>=allRoot.turn&&unresolved(q)));
  // Explicit Board submit must be recognized by its durable exact request,
  // not attributed to an unrelated session round just because it is busy.
  if(pendingBoard&&!prior&&!boardAttempt&&!rootAccepted)return noReceiptIdle();
  if(priorActive){
    startSeq=prior.startSeq;startTurn=prior.startTurn;
    if(explicit&&execution.turn!=null&&rootClaim!==null&&execution.turn!==rootClaim)turnUnsafe=true;
    if(explicit&&startTurn===null&&allRoot)startTurn=allRoot.turn;
  }else if(explicit){
    if(!rootAccepted||rootAdmission===null){
      return noReceiptIdle();
    }
    if(execution.turn!=null&&rootClaim!==null&&execution.turn!==rootClaim)turnUnsafe=true;
    startSeq=sharedFloor!==null&&allRoot?.seq<=sharedFloor?rootAdmission:
      Math.min(rootAdmission,allRoot?.seq??rootAdmission);
    startTurn=allRoot?.turn??null;
  }else if(legacyReview){
    startSeq=Math.min(rootAdmission,allRoot.seq);
    startTurn=allRoot.turn;reopen=true;
  }else{
    const floor=Math.max(track?.baselineSeq??-1,prior?.throughSeq??-1);
    // Old terminal rows have no durable baseline. Their persisted timestamp
    // is only used as an inclusive historical cutoff; no timestamp -> no
    // adoption of pre-existing events. New integrations supply baselineSeq.
    const hasBaseline=Number.isSafeInteger(track?.baselineSeq)||Number.isSafeInteger(prior?.throughSeq);
    const legacyAt=timestamp(card.status==='review'?(execution.updatedAt??card.updatedAt):card.updatedAt);
    const newer=x=>x.seq>floor&&(hasBaseline||legacyAt!==null&&safeTime(x.time)&&x.time>legacyAt);
    const t=turns.find(newer);
    const q=queued.filter(x=>newer(x)&&(!current||newer(current)||x.target!=='next-step'||isNewInput(x.message)))
      .toSorted((a,b)=>a.seq-b.seq)[0];
    const steer=turns.flatMap(t=>t.admissions.filter(newer).map(a=>({turn:t,admission:a})))
      .toSorted((a,b)=>a.admission.seq-b.admission.seq)[0];
    if(t||q||steer){
      startSeq=Math.min(t?.seq??Infinity,q?.seq??Infinity,steer?.admission.seq??Infinity);
      startTurn=steer&&steer.turn.seq<startSeq&&steer.admission.seq===startSeq?steer.turn.turn:t?.turn??null;
      reopen=card.status!=='doing';
    }else return {baselineCursor:through};
  }
  if(!safeSeq(startSeq)||!events.some(e=>e.seq===startSeq)||priorActive&&prior.throughSeq>through)return uncertainPrior();
  // A queued new input may be admitted into a pre-baseline open turn via
  // steer, rather than starting a new turn. Do not include the old turn
  // until its newly admitted input is actually proven.
  if(startTurn===null){
    const receiving=turns.find(t=>t.seq<startSeq&&t.admissions.some(a=>a.seq>=startSeq));
    if(receiving)startTurn=receiving.turn;
  }
  const cycle=turns.filter(t=>t.seq>=startSeq||startTurn!==null&&t.turn>=startTurn);
  if(startTurn===null&&cycle.length)startTurn=cycle[0].turn;
  const latest=cycle.at(-1)??null;
  const cycleCurrent=current&&cycle.includes(current)?current:null;
  const modelAfterInput=t=>t.seen&&t.lastModelSeq>=startSeq&&
    t.admissions.filter(a=>a.seq>=startSeq).every(a=>t.lastModelSeq>a.appendSeq);
  const handoffs=cycle.filter(t=>t.end==='completed'&&modelAfterInput(t)).flatMap(t=>{
    const h=visible(t.turn,t.output),at=isoTime(t.lastModelTime);
    return h?[{...h,...(at?{at}:{})}]:[];
  });
  const userMessages=[];
  const seenUserMessages=new Set();
  for(const t of cycle)for(const a of t.admissions){
    if(a.seq<startSeq||!a.observed||seenUserMessages.has(a.observed.messageId))continue;
    seenUserMessages.add(a.observed.messageId);userMessages.push(a.observed);
  }
  const outstanding=[...questions.values()].filter(unresolved);
  // If any outstanding identity cannot safely fit the persisted format, do
  // not silently discard it and certify completion.
  const oversized=outstanding.length>100||outstanding.flatMap(q=>q.items).reduce((n,i)=>n+i.question.length,0)>100000;
  const pending=oversized?[]:outstanding.filter(q=>sharedFloor===null||q.seq>sharedFloor).map(publicQ);
  const progress={scope:'session',startSeq,startTurn,currentTurn:cycleCurrent?.turn??null,throughSeq:through,lastTurn:latest?.turn??null,kind:'uncertain',questions:pending};
  // Retain the original board dispatch identity; a manually launched cycle
  // never changes that original RPC's turn or claims an artificial one.
  // The board mirrors a bounded portion of the official conversation; the
  // journal itself is never truncated. A very long waiting cycle must not
  // exceed the store's per-write arrays and permanently block status sync.
  const result={phase:'uncertain',progress,handoffs:handoffs.slice(-200),userMessages:userMessages.slice(-200),reopen,accepted:explicit?rootAccepted:true,
    ...((explicit||legacyReview)&&rootClaim!==null?{rootTurn:rootClaim}:{}),
    ...(legacyReview?{legacyRecovery:true}:{})};
  const finish=(phase,kind,error)=>({...result,phase,progress:{...progress,kind},...(error?{error}:{})});
  if(priorActive&&(prior.startTurn!==null&&prior.startTurn!==startTurn||
     prior.lastTurn!==null&&(!latest||latest.turn<prior.lastTurn)))return finish('uncertain','uncertain',proofError);
  if(!queueKnown||turnUnsafe||oversized)return finish('uncertain','uncertain',proofError);
  if(explicit&&allRoot?.firstRoute&&execution.actualModelSelection&&
     !routeEqual(allRoot.firstRoute,route(execution.actualModelSelection)))return finish('uncertain','uncertain','DSH 实际首次请求模型与已确认的任务配置不一致，请打开会话核对。');
  if(cycleCurrent&&liveRunning){
    if(livePending)return finish('waiting','live');
    return finish('running','running');
  }
  if(cycleCurrent)return finish('uncertain','uncertain',proofError);
  if(queued.length||pendingQueue(liveQueue)||liveRunning)
    return finish('running','queued');
  if(questionUnsafe)return finish('uncertain','uncertain',proofError);
  if(outstanding.length){
    if(sharedFloor!==null&&outstanding.some(q=>q.seq<=sharedFloor))
      return finish('uncertain','uncertain','该会话在共享期间存在未结清的原生问题，请在原会话处理后继续。');
    if(outstanding.every(q=>q.state==='continued'))return finish('waiting','continued');
    return finish('uncertain','uncertain',proofError);
  }
  if(!liveKnown)return finish('uncertain','uncertain',proofError);
  if(!latest){
    if(rootCanceled||oldQueued)return finish('canceled','settled','DSH 已取消此任务队列中的输入。');
    return finish('uncertain','uncertain',proofError);
  }
  if(latest.end==='aborted')return finish('canceled','settled','DSH 已取消此任务请求。');
  if(['error','blocked','max-tokens'].includes(latest.end))return finish('failed','settled',queryError);
  if(latest.end!=='completed'||!modelAfterInput(latest)||!validProjection(projection,questions))
    return finish('uncertain','uncertain',proofError);
  return finish('finished','settled');
}
