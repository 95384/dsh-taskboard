import { TurnToolContexts } from './trusted-context.mjs';
// Pure, passive interpretation of the RC1 Session journal. No provider calls,
// subscriptions, wall clock, tool invocation, or mutation of its arguments.
const ASK='ask_user_question';
const MAX=100, MAX_TURNS=200;
const unresolved=q=>q.state==='open'||q.state==='continued';
const idOk=x=>typeof x==='string'&&x.length>0&&x.length<=256&&x.trim()===x&&x.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(x);
const turnOk=x=>Number.isSafeInteger(x)&&x>=0;
const selection=x=>typeof x?.provider==='string'&&typeof x?.model==='string'?{provider:x.provider,model:x.model,reasoningEffort:x.reasoningEffort??null}:null;
const same=(a,b)=>a&&b&&a.provider===b.provider&&a.model===b.model&&a.reasoningEffort===b.reasoningEffort;
const parse=x=>{try{return typeof x==='string'?JSON.parse(x):x;}catch{return null;}};
const textBlock=content=>Array.isArray(content)?content.find(x=>x?.type==='text'&&typeof x.text==='string')?.text:undefined;
const validText=(x,max)=>typeof x==='string'&&x.length<=max&&x.trim()&&x.isWellFormed()&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(x);
function itemsOf(args){
  const qs=parse(args)?.questions;
  if(!Array.isArray(qs)||!qs.length||qs.length>20)return null;
  if(qs.some(q=>!idOk(q?.id)||!validText(q.question,2000))||new Set(qs.map(q=>q.id)).size!==qs.length)return null;
  return qs.map(q=>({id:q.id,question:q.question}));
}
function answerMatches(value,items){
  const answers=value?.answers;
  if(!Array.isArray(answers)||!answers.length||!items?.length||answers.length!==items.length)return false;
  return answers.every(a=>idOk(a?.id)&&Array.isArray(a.selected)&&a.selected.every(s=>typeof s==='string')&&items.some(x=>x.id===a.id))&&new Set(answers.map(a=>a.id)).size===items.length;
}
function replyMatches(message,q){
  if(message?.source?.kind!=='user-question-reply'||message.source.callId!==q.callId||message.source.outcome!=='answered'||!idOk(message.id))return false;
  const payload=parse(textBlock(message.content));
  return payload?.kind==='answer_to_pending_question'&&payload.tool===ASK&&payload.callId===q.callId&&answerMatches(payload,q.items);
}
function visibleHandoff(turn,body){
  if(typeof body!=='string'||!body.trim()||!body.isWellFormed()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body))return null;
  const truncated=body.length>12000;
  let text=truncated?body.slice(0,12000):body;
  if(!text.isWellFormed())text=text.slice(0,-1);
  return text.trim()?{turn,text,...(truncated?{truncated:true}:{})}:null;
}
function cloneQs(questions){return new Map([...questions].map(([key,q])=>[key,{...q}]));}
const waitingError='无法核实此任务的原生问题、答复或后续执行归属，请打开原会话核对。未重新派发。';
const mixedError='原生问题的后续轮次混有其他消息或归属不明，不能自动转待验收。请打开原会话核对。';
function nativeResult(phase,kind,currentTurn,relatedTurns,questions,handoffs,error){
  return {phase,nativeWait:{kind,currentTurn,relatedTurns:[...relatedTurns],questions:[...questions.values()]},...(error?{error}:{}),handoffs};
}
function oldUncertain(execution,error=waitingError){
  const old=execution.nativeWait;
  if(!old)return null;
  return {phase:'uncertain',nativeWait:{...structuredClone(old),kind:'uncertain',currentTurn:null},error,handoffs:[]};
}
// Compare only official question IDs owned by this task. Other sessions/turns
// can have their own unanswered questions, and must not block this task.
function projectionConsistent(projection,questions,timed){
  if(!timed.size)return true;
  if(!Array.isArray(projection?.active)||!Array.isArray(projection?.settled))return false;
  for(const q of questions.values()){
    if(!timed.has(q.callId))continue;
    const a=projection.active.filter(x=>x?.callId===q.callId),s=projection.settled.filter(x=>x?.callId===q.callId);
    if(a.length>1||s.length>1||a.length&&s.length)return false;
    if(q.state==='continued'){if(a.length!==1||a[0].state!=='continued'||s.length)return false;}
    else if(q.state==='open'){if(a.length!==1||a[0].state!=='open')return false;}
    else if(q.state==='answered'||q.state==='resolved'){
      if(a.length||s.length!==1||!answerMatches({answers:s[0].answers},q.items))return false;
    }else if(a.length||s.length)return false;
  }
  return true;
}
function compatiblePrior(old,next){
  if(!old)return true;
  if(!Array.isArray(old.relatedTurns)||!Array.isArray(old.questions))return false;
  if(old.relatedTurns.some((turn,i)=>next.relatedTurns[i]!==turn))return false;
  const order={open:['open','continued','resolved','closed','answered'],continued:['continued','answered'],answered:['answered'],resolved:['resolved'],closed:['closed']};
  return old.questions.every(q=>{
    const a=next.questions.find(x=>x.callId===q.callId);
    return a&&a.turn===q.turn&&order[q.state]?.includes(a.state)&&
      (!q.items||JSON.stringify(q.items)===JSON.stringify(a.items))&&
      (!q.replyMessageId||q.replyMessageId===a.replyMessageId&&q.replyTurn===a.replyTurn);
  });
}

/**
 * Replays only the originally submitted exact task request and causally linked
 * native user-question replies. A relation is proved by both the Host's
 * durable inbox claim and the exact append-only user message. Other turns
 * remain independent even when they use this same Session. The call ids and
 * reply message ids are native identities, never guessed from question text.
 */
export function nativeQuestionProof(events,execution,{projection,livePending=false,liveRunning=false}={}){
  if(!Array.isArray(events)||!execution?.id)return oldUncertain(execution||{});
  const selected=selection(execution.actualModelSelection);
  const queues={'next-turn':[],'next-step':[]},globalCalls=new Set(),globalReplies=new Set();
  let queueKnown=true,header=null,schemaTimed=false,current=null,root=null,unsafe=false,mixedRoot=false,nativeSeen=!!execution.nativeWait;
  let questions=new Map(),timed=new Set(),lastEnd=null;
  const relatedTurns=[],handoffs=[];
  // A turn's tentative question mutations only become authoritative after
  // exclusive input attribution. A mixed turn cannot settle or add questions.
  function begin(turn){
    return {turn,roots:0,replies:0,touchedOwn:false,mixed:false,unsafe:!queueKnown,claims:new Map(),appended:new Set(),
      questions:cloneQs(questions),timed:new Set(timed),calls:new Map(),seen:false,modelMismatch:false,
      output:null,native:false,contexts:new TurnToolContexts(turn)};
  }
  function belongs(t){
    return (t.roots===1&&t.turn===root||t.replies>0)&&t.roots<=1&&!t.mixed&&!t.unsafe&&
      t.contexts.complete()&&[...t.claims.values()].every(c=>(c.own||c.context)&&c.admitted);
  }
  function ownedCandidate(message,t){
    if(message?.source?.kind==='user'&&message.source.rpcId===execution.id)
      return (root===null||root===t.turn)&&(execution.turn===undefined||execution.turn===null||execution.turn===t.turn);
    const q=t.questions.get(message?.source?.callId);
    return !!q&&q.state==='continued'&&replyMatches(message,q);
  }
  function addQuestion(t,callId,args,isTimed){
    t.native=true;
    if(!idOk(callId)||globalCalls.has(callId)||t.questions.size>=MAX){t.unsafe=true;return;}
    globalCalls.add(callId);
    const items=itemsOf(args);
    if(!items||[...t.questions.values()].flatMap(q=>q.items??[]).reduce((n,q)=>n+q.question.length,0)+items.reduce((n,q)=>n+q.question.length,0)>100000){t.unsafe=true;return;}
    t.questions.set(callId,{callId,turn:t.turn,state:'open',items});
    if(isTimed)t.timed.add(callId);
  }
  function resultFor(t,callId,content,failed,errorCode){
    const q=t.questions.get(callId);
    if(!q||q.turn!==t.turn)return;
    if(q.state!=='open'){t.unsafe=true;return;}
    const payload=parse(textBlock(content));
    if(payload?.pending===true&&payload.callId===callId&&!failed&&t.timed.has(callId))q.state='continued';
    else if(errorCode==='TOOL_OUTCOME_UNKNOWN'&&t.timed.has(callId))q.state='continued';
    else if(!failed&&answerMatches(payload,q.items))q.state='resolved';
    else if(failed)q.state='closed'; // actual native failure no longer answerable
    else {q.state='closed';t.unsafe=true;} // malformed unproven native outcome
  }
  function noteTurn(t,end){
    const candidate=t.roots>0||t.replies>0||t.touchedOwn||[...t.claims.values()].some(c=>c.own);
    if(!candidate)return; // Unrelated standalone turns do not alter task proof.
    if(t.native)nativeSeen=true;
    if(!belongs(t)){
      if(t.roots&&t.mixed)mixedRoot=true;
      if(t.mixed||t.unsafe||end!==null){unsafe=true;}
      return;
    }
    if(relatedTurns.length>=MAX_TURNS||relatedTurns.length&&t.turn<=relatedTurns.at(-1)){unsafe=true;return;}
    relatedTurns.push(t.turn);
    questions=t.questions;timed=t.timed;
    lastEnd=end;
    if(t.modelMismatch){unsafe=true;return;}
    if(end==='completed'){
      if(!selected||!t.seen){unsafe=true;return;}
      if([...questions.values()].some(q=>q.state==='open'&&q.turn===t.turn))unsafe=true;
      const handoff=visibleHandoff(t.turn,t.output);
      if(handoff)handoffs.push(handoff);
    }else if(end&&end!=='aborted'&&end!=='error'&&end!=='blocked'&&end!=='max-tokens')unsafe=true;
  }
  for(const event of events){
    const d=event?.data??{};
    current?.contexts.observe(event);
    if(event?.type==='turn/start'){
      if(current){if(current.roots||current.replies)unsafe=true;}
      current=turnOk(d.turn)?begin(d.turn):null;
      if(!current)queueKnown=false;
    }else if(event?.type==='request/header'){
      header=selection(d.header?.config??d.config);
      const tools=d.header?.tools;
      schemaTimed=Array.isArray(tools)&&tools.some(x=>x?.name===ASK&&x.parameters?.properties&&Object.hasOwn(x.parameters.properties,'timeout'));
    }else if(event?.type==='agent/inbox/spliced'){
      const q=queues[d.target],n=d.removedCount??0;
      if(!q||!Array.isArray(d.inserted)||!Number.isSafeInteger(d.start)||!Number.isSafeInteger(n)||n<0||d.start<0||d.start+n>q.length){
        queueKnown=false;if(current)current.unsafe=true;continue;
      }
      const taken=q.splice(d.start,n,...d.inserted);
      if(current){
        for(const m of taken){
          // Official next-step tool contexts with same-turn producer evidence
          // are not another user's request. Nothing unknown is exempted.
          const contextual=current.contexts.remove(d.target,m,{canceled:d.outcome==='canceled'});
          if(d.outcome==='canceled')continue;
          if(!idOk(m?.id)||current.claims.has(m.id)){current.unsafe=true;continue;}
          const own=ownedCandidate(m,current);
          if(m?.source?.kind==='user-question-reply'&&current.questions.has(m.source.callId))current.touchedOwn=true;
          current.claims.set(m.id,{own,context:contextual,admitted:false,source:m.source});
          if(!own&&!contextual)current.mixed=true;
        }
        for(const m of d.inserted)current.contexts.insert(d.target,m);
      }
    }else if(event?.type==='user/message'&&event.surfaceOp==='append'&&current){
      const src=d.source,taskRoot=src?.kind==='user'&&src.rpcId===execution.id;
      if(current.contexts.append(d)){
        const claim=current.claims.get(d.id);
        if(!claim?.context||claim.admitted)current.unsafe=true;
        else claim.admitted=true;
        continue;
      }
      if(current.contexts.isTracked(d.id)){current.unsafe=true;continue;}
      const ownQ=src?.kind==='user-question-reply'?current.questions.get(src.callId):undefined;
      if(taskRoot||ownQ){
        if(ownQ)current.touchedOwn=true;
        if(!idOk(d.id)||current.appended.has(d.id)){current.unsafe=true;continue;}
        current.appended.add(d.id);
        const claim=current.claims.get(d.id);
        if(!claim||!claim.own||claim.admitted||JSON.stringify(claim.source)!==JSON.stringify(src))current.unsafe=true;
        else claim.admitted=true;
        if(taskRoot){
          current.roots++;
          if(root!==null&&root!==current.turn||execution.turn!=null&&execution.turn!==current.turn)current.unsafe=true;
          root??=current.turn;
        }else{
          if(ownQ.state!=='continued'||!replyMatches(d,ownQ)||globalReplies.has(d.id)){current.unsafe=true;continue;}
          globalReplies.add(d.id);
          current.replies++;current.native=true;
          ownQ.state='answered';ownQ.replyMessageId=d.id;ownQ.replyTurn=current.turn;
        }
      }else if(['user','retry','user-question-reply'].includes(src?.kind)||src?.rpcId!==undefined){
        current.mixed=true;
      }
    }else if(event?.type==='tool/call'&&current&&d.turn===current.turn){
      if(idOk(d.callId)){
        if(current.calls.has(d.callId))current.unsafe=true;
        current.calls.set(d.callId,d.name);
        // Calls in unrelated turns are never imported into the task. The
        // duplicate-ID guard below spans every actual journal call.
        if(d.name===ASK)addQuestion(current,d.callId,d.arguments,schemaTimed);
        else if(globalCalls.has(d.callId))current.unsafe=true;
        else globalCalls.add(d.callId);
      }
    }else if(event?.type==='tool/ptc-dispatch-start'&&current&&current.calls.has(d.rootCallId)&&d.name===ASK){
      addQuestion(current,d.subCallId,d.arguments,false);
      current.calls.set(d.subCallId,ASK);
    }else if(event?.type==='tool/ptc-dispatch'&&current&&current.calls.has(d.rootCallId)&&d.name===ASK){
      // RC1 records the root call identity even for a pending nested subcall.
      // Some journal layouts lack the start event; the dispatch itself is proof.
      if(!current.questions.has(d.subCallId))addQuestion(current,d.subCallId,d.arguments,false);
      // The official projection only tracks *pending* PTC dispatches. An
      // in-time PTC answer never creates a projected active/settled entry.
      const payload=parse(textBlock(d.content));
      if(d.isError===false&&payload?.pending===true&&payload.callId===d.subCallId)current.timed.add(d.subCallId);
      resultFor(current,d.subCallId,d.content,d.isError===true,d.error?.code);
    }else if(event?.type==='tool/result'&&current&&d.turn===current.turn){
      resultFor(current,d.message?.toolCallId,d.message?.content,d.message?.isError===true||!!d.error,d.error?.code);
    }else if(event?.type==='assistant/message'&&current&&d.turn===current.turn&&event.surfaceOp==='append'){
      if(d.interrupted!==true&&d.message?.role==='assistant'){
        const source=d.message.source;
        current.seen=true;if(!same(selected,header)||source?.kind!=='model'||source.provider!==selected?.provider||source.model!==selected?.model)current.modelMismatch=true;
        current.output=Array.isArray(d.message.content)?d.message.content.filter(x=>x?.type==='text'&&typeof x.text==='string').map(x=>x.text).join(''):null;
      }
    }else if(event?.type==='turn/end'&&current&&d.turn===current.turn){
      noteTurn(current,d.reason?.kind??'unknown');current=null;
    }
  }
  // A live question belongs to this card only when the current native turn is
  // itself proved exclusive. Never attribute an unrelated Session pause.
  let currentTurn=null;
  if(current){
    if(current.roots||current.replies||current.touchedOwn){
      if(current.native||livePending===true)nativeSeen=true;
      if(belongs(current)){currentTurn=current.turn;noteTurn(current,null);}
      else if(current.mixed||current.unsafe){unsafe=true;if(current.roots&&current.mixed)mixedRoot=true;}
    }
  }
  // Stale/truncated logs must not silently replace durable prior identities.
  if(!nativeSeen){
    // In a plain text turn a mixed input cannot certify the requested task.
    if(root!==null&&mixedRoot)nativeSeen=true;
    else return null;
  }
  if(root===null)return oldUncertain(execution)||null;
  if(!relatedTurns.length)return oldUncertain(execution)||nativeResult('uncertain','uncertain',null,[root],new Map(),[],mixedError);
  let result;
  const pending=[...questions.values()].some(unresolved);
  if(unsafe)result=nativeResult('uncertain','uncertain',null,relatedTurns,questions,handoffs,mixedError);
  else if(currentTurn!==null){
    if(!liveRunning)result=nativeResult('uncertain','uncertain',null,relatedTurns,questions,handoffs,waitingError);
    else if(livePending===true)result=nativeResult('waiting','live',currentTurn,relatedTurns,questions,handoffs);
    else result=nativeResult('running','running',currentTurn,relatedTurns,questions,handoffs);
  }else if(pending){
    if(lastEnd==='completed'&&[...questions.values()].filter(unresolved).every(q=>q.state==='continued')){
      // The journal proves a pending question even when the projection is
      // absent, stale or momentarily behind. Keep waiting; never auto-review.
      result=nativeResult('waiting','continued',null,relatedTurns,questions,handoffs);
    }else if(lastEnd==='aborted'&&[...questions.values()].filter(unresolved).every(q=>q.state==='open')){
      // The ordinary blocking ask ended as part of a real canceled turn.
      for(const q of questions.values())if(q.state==='open')q.state='closed';
      result=nativeResult('canceled','settled',null,relatedTurns,questions,handoffs,'DSH 已取消此任务请求。');
    }else result=nativeResult('uncertain','uncertain',null,relatedTurns,questions,handoffs,waitingError);
  }else if(lastEnd==='completed'){
    if(!projectionConsistent(projection,questions,timed))
      result=nativeResult('uncertain','uncertain',null,relatedTurns,questions,handoffs,waitingError);
    else result=nativeResult('finished','settled',null,relatedTurns,questions,handoffs);
  }else if(lastEnd==='aborted'){
    result=nativeResult('canceled','settled',null,relatedTurns,questions,handoffs,'DSH 已取消此任务请求。');
  }else if(['error','blocked','max-tokens'].includes(lastEnd)){
    result=nativeResult('failed','settled',null,relatedTurns,questions,handoffs,'DSH 原生相关轮次未正常结束，请打开会话核对。');
  }else result=nativeResult('uncertain','uncertain',null,relatedTurns,questions,handoffs,waitingError);
  return compatiblePrior(execution.nativeWait,result.nativeWait)?result:oldUncertain(execution,waitingError);
}
