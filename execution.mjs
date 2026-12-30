import { buildExecutionPrompt } from './store.mjs';
import { nativeQuestionProof } from './native-wait.mjs';
import { TurnToolContexts } from './trusted-context.mjs';
import { sessionFlowProof } from './session-flow.mjs';
// Task execution against the real, pinned DSH Session Controller. No provider
// credentials, alternate dispatch engine, or DOM simulation are used.
const PENDING = new Set(['preparing','submitted','running','waiting','uncertain']);
const fail = (status,message)=>Object.assign(new Error(message),{status});
const msgRequest = message => message?.source?.rpcId;
const publicError = {
  interrupted:'DSH 本轮未正常结束，请打开会话核对后重试。',
  blocked:'DSH 阻止本轮继续，请检查会话中的提示。',
  limit:'本轮达到输出上限，尚需继续处理。',
  noRequest:'本轮未记录实际模型请求，不能自动进入待验收。',
  modelMismatch:'DSH 实际请求模型与已确认的任务配置不一致，请检查会话。',
  uncertain:'无法确认是否已提交。请打开会话核对，或显式恢复同一执行。',
};
function safeFailure(error,fallback){
  // No raw provider exception (may include keys or request URLs) is persisted.
  return typeof error?.boardMessage==='string'?error.boardMessage:fallback;
}
function expectedError(message){return Object.assign(new Error(message),{boardMessage:message});}
function sameSelection(a,b){
  return a&&b&&a.provider===b.provider&&a.model===b.model&&(a.reasoningEffort??null)===(b.reasoningEffort??null);
}
function routeSelection(value){
  if(!value||typeof value.provider!=='string'||typeof value.model!=='string')return null;
  return {provider:value.provider,model:value.model,...(typeof value.reasoningEffort==='string'?{reasoningEffort:value.reasoningEffort}:{})};
}
function queueOf(agent){return [...(agent?.inbox?.nextTurn??[]),...(agent?.inbox?.nextStep??[])];}
export function sessionInWorkspace(ctx,workspaceId,sessionId){
  const w=ctx.workspaceRegistry.get(workspaceId);
  if(!w||ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)||
    !w.getSessionHeaders().some(h=>h.id===sessionId&&h.origin!=='subagent'))return false;
  // A session must have one actual workspace account. Old synthetic test
  // adapters can expose just get(), but the real registry exposes list().
  if(typeof ctx.workspaceRegistry.list==='function'){
    const accounts=ctx.workspaceRegistry.list().filter(x=>x.sessionIds?.includes(sessionId)||x.getSessionHeaders().some(h=>h.id===sessionId));
    if(accounts.length!==1||accounts[0].id!==workspaceId)return false;
  }
  return true;
}
// Historical v1.0.17 unresolved deletion records remain read-only;
// this release never resumes a native session deletion. Old clients with
// deleteSession:true are refused, not silently interpreted as another action.
const deleting=card=>['pending','uncertain'].includes(card?.deletion?.phase);
function assertDeleteRequest(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||
     Object.keys(input).some(k=>!['version','deleteSession'].includes(k))||
     !Number.isSafeInteger(input.version)||input.version<1||
     Object.hasOwn(input,'deleteSession')&&typeof input.deleteSession!=='boolean')
    throw fail(400,'删除任务请求无效。');
  if(input.deleteSession===true)throw fail(400,'此版本只支持删除任务，不会删除或修改关联会话。请刷新看板后重新确认。');
}
function assertRequest(body){
  if(!body||Array.isArray(body)||typeof body!=='object'||Object.keys(body).some(k=>!['version','retry','resume'].includes(k))||
     !Number.isSafeInteger(body.version)||body.version<1||
     ['retry','resume'].some(k=>Object.hasOwn(body,k)&&body[k]!==true)||body.retry===true&&body.resume===true)
    throw fail(400,'执行请求无效。');
}
// Project exact task request/turn proof from DSH's durable log. A generic idle
// or an unrelated successful turn is never completion. Replayed fork prefixes
// are skipped by the caller. Only the first matched claimed turn is relevant.
export function executionProof(events,execution){
  const id=execution.id, pending={ 'next-turn':[], 'next-step':[] };
  let accepted=false,turn=execution.turn??null,current=null,finished=null,actual=null,canceled=false,header=null,modelMismatch=false,assistantSeen=false;
  const matching=m=>msgRequest(m)===id;
  for(const event of events){
    const d=event?.data??{};
    if(event?.type==='turn/start'){current=d.turn;continue;}
    if(event?.type==='agent/inbox/spliced'){
      const inserted=Array.isArray(d.inserted)?d.inserted:[];
      if(inserted.some(matching))accepted=true;
      const queue=pending[d.target];
      if(queue&&Number.isSafeInteger(d.start)&&d.start>=0){
        const removed=queue.splice(d.start,d.removedCount??0,...inserted);
        if(d.outcome==='canceled'&&removed.some(matching))canceled=true;
      }
    }else if(event?.type==='user/message'&&matching(d)){
      accepted=true;if(turn===null&&current!==null)turn=current;
    }else if(event?.type==='request/header'){
      // DSH writes a header only on first request/change/resume/series. An
      // unchanged route in a later turn uses the latest durable header.
      header=routeSelection(d.config??d.header?.config);
    }else if(event?.type==='assistant/message'&&turn!==null&&current===turn&&
      (d.turn===undefined||d.turn===turn)){
      assistantSeen=true;
      if(header){
        actual??=header;
        if(execution.actualModelSelection&&!sameSelection(execution.actualModelSelection,header))modelMismatch=true;
      }
    }else if(event?.type==='turn/end'){
      if(turn!==null&&d.turn===turn&&!finished)finished=d.reason?.kind??'unknown';
      if(current===d.turn)current=null;
    }
  }
  const queued=Object.values(pending).flat().some(matching);
  let terminal=null,error;
  if(finished==='completed'){
    if(!actual||!assistantSeen){terminal='failed';error=publicError.noRequest;}
    else if(modelMismatch||execution.actualModelSelection&&!sameSelection(execution.actualModelSelection,actual)){terminal='failed';error=publicError.modelMismatch;}
    else terminal='finished';
  }else if(finished==='aborted'||(!finished&&canceled&&!queued&&turn===null)){terminal='canceled';error='DSH 已取消此任务请求。';}
  else if(finished==='error'){terminal='failed';error='DSH 本轮执行失败，请在关联会话查看具体原因。';}
  else if(finished==='blocked'){terminal='failed';error=publicError.blocked;}
  else if(finished==='max-tokens'){terminal='failed';error=publicError.limit;}
  else if(finished){terminal='uncertain';error=publicError.interrupted;}
  return {accepted,turn,queued,active:turn!==null&&current===turn&&!finished,terminal,error,actual};
}
// Reconstruct the official queue and the exact owned turn from the live/cold
// own-suffix log. Session cancel is not scoped by request ID, so we must prove
// there is one currently open turn containing the card's own appended user
// message and no unrelated claimed input. A claim can precede user/message;
// inspecting only user/message would miss a batch waiting at pre-step.
export function exclusiveTaskTurn(events,execution) {
  const pending={'next-turn':[],'next-step':[]};
  let queueKnown=true,current=null,finished=null;
  const own=m=>m?.source?.kind==='user'&&msgRequest(m)===execution.id;
  const valid=turn=>turn&&turn.turn===execution.turn&&turn.ownMessages===1&&
    !turn.mixed&&!turn.ambiguous&&turn.contexts.complete();
  for(const event of events){
    const d=event?.data??{};
    current?.contexts.observe(event);
    if(event.type==='turn/start'){
      current={turn:d.turn,ownMessages:0,mixed:false,ambiguous:!queueKnown,output:null,contexts:new TurnToolContexts(d.turn)};
    }else if(event.type==='agent/inbox/spliced'){
      const queue=pending[d.target],count=d.removedCount??0;
      if(!queue||!Array.isArray(d.inserted)||!Number.isSafeInteger(d.start)||
         !Number.isSafeInteger(count)||count<0||d.start<0||
         d.start>queue.length||d.start+count>queue.length){
        queueKnown=false;
        if(current)current.ambiguous=true;
        continue;
      }
      const removed=queue.splice(d.start,count,...d.inserted);
      if(current){
        for(const m of removed){
          const contextual=current.contexts.remove(d.target,m,{canceled:d.outcome==='canceled'});
          if(d.outcome!=='canceled'&&!own(m)&&!contextual)current.mixed=true;
        }
        for(const m of d.inserted)current.contexts.insert(d.target,m);
      }
    }else if(current&&event.type==='user/message'&&event.surfaceOp==='append'){
      if(current.contexts.append(d))continue;
      if(current.contexts.isTracked(d.id)){current.ambiguous=true;continue;}
      if(own(d))current.ownMessages++;
      else if(['user','retry'].includes(d.source?.kind)||msgRequest(d)!==undefined)current.mixed=true;
    }else if(current&&event.type==='assistant/message'&&d.turn===current.turn&&event.surfaceOp==='append'){
      // Only the last genuine model-visible response of this exact turn. Never
      // persist hidden reasoning, tool arguments, injected context, compaction
      // replacements or interrupted partial streams as handoff text.
      current.output=d.interrupted===true||d.message?.role!=='assistant'||!Array.isArray(d.message.content)?
        null:d.message.content.filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>b.text).join('');
    }else if(current&&event.type==='turn/end'&&d.turn===current.turn){
      if(!finished&&valid(current)&&d.reason?.kind==='completed')finished=current;
      current=null;
    }
  }
  return {active:Boolean(valid(current)),finished};
}
function actualHandoff(events,execution,proof){
  if(proof.terminal!=='finished'||proof.turn===null||!execution.actualModelSelection)return null;
  const evidence=exclusiveTaskTurn(events,{...execution,turn:proof.turn}).finished;
  const text=evidence?.output;
  // Invalid provider-control characters cannot enter persisted annotations.
  // Do not alter visible output or infer a completion claim merely from text.
  if(typeof text!=='string'||!text.trim()||!text.isWellFormed()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))return null;
  const truncated=text.length>12000;
  let excerpt=truncated?text.slice(0,12000):text;
  if(!excerpt.isWellFormed())excerpt=excerpt.slice(0,-1); // preserve Unicode boundary
  return excerpt.trim()?{text:excerpt,truncated}:null;
}
function proofOf(events,execution,observation={}){
  const proof=executionProof(events,execution);
  const anchored=proof.turn===null?execution:{...execution,turn:proof.turn};
  const native=proof.accepted&&proof.turn!==null?nativeQuestionProof(events,anchored,observation):null;
  // Ordinary, non-native final text has no waiting semantics. But successful
  // review still requires an exclusive exact turn; a mixed user/queued turn
  // must never supply another person's task result.
  if(!native&&proof.terminal==='finished'&&
     !exclusiveTaskTurn(events,anchored).finished){
    proof.terminal='uncertain';proof.error='无法确认该执行轮次只属于此任务，请打开关联会话核对。';
  }
  return {...proof,native,handoff:actualHandoff(events,execution,proof)};
}
function reviewCandidate(c){return c?.status==='review'&&c.execution?.phase==='finished'&&!c.execution.nativeWait;}
function nativePending(c){return c?.execution?.nativeWait&&c.execution.nativeWait.kind!=='settled';}
function snapshotQuestionView(snapshot,lastSeq){
  if(!snapshot||snapshot.kind==='migration-required'||snapshot.error||snapshot.meta?.userQuestions?.error||
    (Number.isSafeInteger(lastSeq)&&Number(snapshot.asOfSeq)<lastSeq))return undefined;
  const value=snapshot.values?.userQuestions;
  return value&&Array.isArray(value.active)&&Array.isArray(value.settled)?value:undefined;
}
function assertReworkRequest(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||
     Object.keys(input).length!==2||!Object.hasOwn(input,'version')||!Object.hasOwn(input,'feedback')||
     !Number.isSafeInteger(input.version)||input.version<1||
     typeof input.feedback!=='string'||!input.feedback.trim()||input.feedback.length>12000)
    throw fail(400,'请填写非空的修改意见，最多 12000 字符。');
}
function assertCancelRequest(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||
     Object.keys(input).length!==1||!Object.hasOwn(input,'version')||
     !Number.isSafeInteger(input.version)||input.version<1)
    throw fail(400,'取消请求无效。');
}

export class BoardExecution {
  constructor(ctx,store){
    this.ctx=ctx;this.store=store;
    this.running=new Map();this.pauses=new Map();this.lifetime=new AbortController();
    this.lastSync=new Map();this.inflightSync=new Map();this.cancelRequested=new Set();this.reviewChecked=new Map();this.sessionPauses=new Map();this.sharedChecked=new Set();
  }
  close(){this.lifetime.abort();}
  key(w,id){return JSON.stringify([w,id]);}
  card(w,id){const c=this.store.list(w).find(c=>c.id===id);if(!c)throw fail(404,'任务不存在。');return c;}
  unique(c){
    return !!c?.sessionId&&sessionInWorkspace(this.ctx,c.workspaceId,c.sessionId)&&
      this.store.sessionLinkUnique(c.workspaceId,c.id,c.sessionId);
  }
  attemptCards(sessionId){
    // One actual binding, globally. Historical shared cards are intentionally
    // not inferred as being the execution of either task.
    return this.store.linkedCards(undefined,sessionId).filter(c=>this.unique(c)&&!deleting(c));
  }
  phase(c,phase,error){
    if(!c.execution||!PENDING.has(c.execution.phase))return c;
    try{return this.store.setExecutionPhase(c.workspaceId,c.id,c.execution.id,phase,error);}
    catch(e){if(e?.status===409)return this.card(c.workspaceId,c.id);throw e;}
  }
  applyProof(c,proof){
    if(proof.sessionScoped){
      if(!this.unique(c)||!proof.sessionFlow)return c;
      const f=proof.sessionFlow,input={sessionId:c.sessionId};
      if(f.submissionUncertain)return this.phase(c,'uncertain',publicError.uncertain);
      if(f.sharedBlocked)return this.phase(c,'uncertain','该执行属于旧版共享会话时期，无法自动归到此任务，请打开原会话核对。');
      for(const k of ['baselineCursor','baselineAt','phase','progress','handoffs','userMessages','reopen','accepted','rootTurn','legacyRecovery','error']){
        if(f[k]!==undefined)input[k]=f[k];
      }
      try{
        const updated=this.store.applySessionProgress(c.workspaceId,c.id,c.version,input);
        if(!PENDING.has(updated.execution?.phase)&&updated.execution?.id)this.cancelRequested.delete(updated.execution.id);
        return {...updated,workspaceId:c.workspaceId};
      }catch(e){if(e?.status===409)return {...this.card(c.workspaceId,c.id),workspaceId:c.workspaceId};throw e;}
    }
    // A durable matching turn may restore progress after a host restart.
    if(proof.turn!==null&&proof.accepted&&c.execution.submittedAt&&c.execution.turn==null){
      this.store.recordExecutionTurn(c.workspaceId,c.id,c.execution.id,proof.turn);
      c={...this.card(c.workspaceId,c.id),workspaceId:c.workspaceId};
    }
    if(proof.native&&Number.isSafeInteger(c.execution.turn)){
      const n=proof.native;
      // Already-finished older ordinary/answered single-turn review cards
      // remain unchanged. Only actual outstanding native questions or a
      // provably related follow-up turn warrant recovering old false review.
      if(reviewCandidate(c)&&n.phase==='finished'&&n.nativeWait.relatedTurns.length===1)return c;
      if(!PENDING.has(c.execution.phase)&&!reviewCandidate(c))return c;
      const next={phase:n.phase,nativeWait:n.nativeWait,...(n.error?{error:n.error}:{}),
                  ...(n.handoffs?.length?{handoffs:n.handoffs}:{})};
      try{
        const updated=this.store.applyNativeProgress(c.workspaceId,c.id,c.execution.id,c.version,next);
        if(n.nativeWait.currentTurn===null||!PENDING.has(n.phase))this.pauses.delete(c.execution.id);
        if(!PENDING.has(n.phase))this.cancelRequested.delete(c.execution.id);
        return updated;
      }catch(e){if(e?.status===409)return this.card(c.workspaceId,c.id);throw e;}
    }
    // Once claimed native-question continuation exists, the legacy first
    // turn's success must never skip its unanswered/related later work.
    if(c.execution.nativeWait)return c;
    if(proof.terminal){
      if(proof.terminal==='finished'&&c.execution.turn==null)return c;
      if(reviewCandidate(c))return c;
      const updated=this.phase(c,proof.terminal,proof.error);
      this.pauses.delete(c.execution.id);this.cancelRequested.delete(c.execution.id);
      if(proof.terminal==='finished'&&proof.handoff&&updated.execution?.id===c.execution.id&&updated.execution.phase==='finished'){
        try{return this.store.recordExecutionSummary(c.workspaceId,c.id,c.execution.id,proof.handoff.text,proof.handoff.truncated);}
        catch{/* stale attempts/invalid text never affect proven execution state */}
      }
      return updated;
    }
    if(proof.active&&c.execution.phase!=='running'&&c.execution.phase!=='waiting')return this.phase(c,'running');
    return c;
  }
  liveEvents(session){return session.snapshotEvents().filter(e=>Number(e.seq)>=Number(session.inheritedEventCount??0));}
  sessionProof(c,events,observation,{historical=false}={}){
    // The dispatch proof only protects the *submission* UUID. The card's
    // execution/acceptance state lives at the unique bound Session level.
    const base=c.execution?.id&&c.execution.kind!=='observed'?executionProof(events,c.execution):
      {accepted:false,queued:false,active:false,turn:null,terminal:null};
    return {...base,sessionScoped:true,native:null,
      sessionFlow:sessionFlowProof(events,c,observation),
      ...(historical?{legacy:proofOf(events,c.execution,observation)}:{})};
  }
  liveProof(c,session,{pending=false,known=true,historical=false}={}){
    const events=this.liveEvents(session),last=Number(events.at(-1)?.seq??-1),agent=this.ctx.agents.get(session.id);
    let projection;
    try{projection=snapshotQuestionView(this.ctx.sessionProjections?.getProjections(session,['userQuestions']),last);}catch{}
    const exact=!!agent&&(!agent.session||agent.session===session);
    const running=Boolean(exact&&agent.status==='running');
    const paused=Boolean(running&&this.sessionPauses.get(session.id)?.size);
    return this.sessionProof(c,events,{cursor:last,projection,liveKnown:known&&(!agent||exact),
      liveRunning:running,liveQueue:exact?queueOf(agent):[],livePending:running&&(pending||paused)},{historical});
  }
  onSessionEvent(session,event){
    if(!['turn/start','user/message','request/header','agent/inbox/spliced','tool/call','tool/result',
      'tool/ptc-dispatch-start','tool/ptc-dispatch','turn/end'].includes(event?.type))return;
    if(['turn/start','turn/end','user/message','agent/inbox/spliced'].includes(event?.type)){
      const rows=this.store.linkedCards(undefined,session.id);
      if(rows.length>1){
        try{this.store.recordSharedBaseline(session.id,Number(session.seq??(event.seq+1))-1,Date.now());}catch{}
        return;
      }
    }
    for(const c of this.attemptCards(session.id)){
      // Session-level attribution observes actual native work, whether it
      // came from a card, the human's native composer, or a host continuation.
      try{this.applyProof(c,this.liveProof(c,session));}catch{/* no stale observer can override a later revision */}
    }
  }
  onAgentStatus({agent,status}){
    const session=this.ctx.sessions.get(agent.id);
    if(!session||this.ctx.agents.get(agent.id)!==agent||(agent.session&&agent.session!==session))return;
    if(status==='idle')this.sessionPauses.delete(agent.id);
    for(const c of this.attemptCards(agent.id)){
      try{this.applyProof(c,this.liveProof(c,session));}catch{}
    }
  }
  onClaim({agent,message,turn}){
    for(const c of this.attemptCards(agent.id))if(c.execution?.id===msgRequest(message)&&c.execution.submittedAt){
      try{this.store.recordExecutionTurn(c.workspaceId,c.id,c.execution.id,turn);}catch{/* attempt changed */}
    }
  }
  onDiscard({agent}){
    const session=this.ctx.sessions.get(agent.id);
    if(session)for(const c of this.attemptCards(agent.id)){
      try{this.applyProof(c,this.liveProof(c,session));}catch{}
    }
  }
  onPause({agent,id}){
    const session=this.ctx.sessions.get(agent.id);
    if(!session||this.ctx.agents.get(agent.id)!==agent||(agent.session&&agent.session!==session)||agent.status!=='running')return;
    let waits=this.sessionPauses.get(agent.id);
    if(!waits){waits=new Set();this.sessionPauses.set(agent.id,waits);}
    waits.add(id);
    for(const c of this.attemptCards(agent.id)){
      try{this.applyProof(c,this.liveProof(c,session,{pending:true}));}catch{}
    }
  }
  onResume({agent,id}){
    const session=this.ctx.sessions.get(agent.id);
    if(!session||this.ctx.agents.get(agent.id)!==agent||(agent.session&&agent.session!==session))return;
    const waits=this.sessionPauses.get(agent.id);
    if(waits){waits.delete(id);if(!waits.size)this.sessionPauses.delete(agent.id);}
    for(const c of this.attemptCards(agent.id)){
      try{this.applyProof(c,this.liveProof(c,session));}catch{}
    }
  }
  async proofFor(c,{historical=false}={}){
    if(!c.sessionId||!this.unique(c))return {accepted:false,queued:false,active:false,turn:null,terminal:null,sessionScoped:true,sessionFlow:null};
    const live=this.ctx.sessions.get(c.sessionId);
    if(live){
      let pending=false;
      try{
        const actual=await this.ctx.sessionController.state?.({sessionId:c.sessionId},this.lifetime.signal);
        pending=actual?.running===true&&actual.pendingInput?.some(kind=>kind==='question'||kind==='approval'||kind==='other');
      }catch{}
      const fresh=this.ctx.sessions.get(c.sessionId);
      if(fresh)return this.liveProof(c,fresh,{pending,historical});
    }
    // Cold only. The official query validates the current complete log;
    // no passive observation resolves or wakes a Session or Agent.
    const cold=await this.ctx.sessionQuery.readSession(c.sessionId);
    const events=cold.events.filter(e=>Number(e.seq)>=Number(cold.inheritedEventCount??0));
    const last=Number(events.at(-1)?.seq??-1);
    let projection;
    try{
      const p=await this.ctx.sessionController.projections?.({sessionId:c.sessionId},this.lifetime.signal);
      projection=snapshotQuestionView(p,last);
    }catch{}
    const fresh=this.ctx.sessions.get(c.sessionId);
    if(fresh)return this.liveProof(c,fresh,{historical});
    return this.sessionProof(c,events,{cursor:last,projection,liveKnown:true,liveRunning:false,livePending:false,liveQueue:[]},{historical});
  }
  async syncCard(c,{force=false}={}){
    const key=this.key(c.workspaceId,c.id);
    if(!c.sessionId||deleting(c)||this.running.has(key))return;
    if(!this.unique(c)){
      if(!this.sharedChecked.has(c.sessionId)&&sessionInWorkspace(this.ctx,c.workspaceId,c.sessionId)&&
          this.store.linkedCards(undefined,c.sessionId).length>1){
        this.sharedChecked.add(c.sessionId);
        try{const state=await this.ctx.sessionController.state?.({sessionId:c.sessionId},this.lifetime.signal);
          if(Number.isSafeInteger(state?.cursor))this.store.recordSharedBaseline(c.sessionId,state.cursor,Date.now());}
        catch{this.sharedChecked.delete(c.sessionId);}
      }
      return;
    }
    this.sharedChecked.delete(c.sessionId);
    const agent=this.ctx.agents.get(c.sessionId);
    const ongoing=c.status==='doing'||PENDING.has(c.execution?.phase)||agent?.status==='running'||queueOf(agent).length>0;
    // Terminal and todo cards are sampled once per confirmed version and
    // on new actual session events; ongoing work gets the regular live poll.
    if(!ongoing&&!force&&this.reviewChecked.get(key)===c.version)return;
    if(!force&&Date.now()-(this.lastSync.get(key)??0)<1800)return;
    const prior=this.inflightSync.get(key);if(prior)return prior;
    const run=(async()=>{
      try{
        const proof=await this.proofFor(c);
        const fresh={...this.card(c.workspaceId,c.id),workspaceId:c.workspaceId};
        if(this.running.has(key)||fresh.version!==c.version||fresh.sessionId!==c.sessionId)return;
        const updated=this.applyProof(fresh,proof);
        if(updated.status!=='doing'&&!PENDING.has(updated.execution?.phase))
          this.reviewChecked.set(key,updated.version);
      }catch{/* missing observation never finishes or re-dispatches a task */}
      finally{this.lastSync.set(key,Date.now());this.inflightSync.delete(key);}
    })();
    this.inflightSync.set(key,run);return run;
  }
  async synchronize(workspaceId){
    const rows=this.store.linkedCards(workspaceId||undefined);
    for(let i=0;i<rows.length;i+=4)await Promise.all(rows.slice(i,i+4).map(c=>this.syncCard(c)));
  }
  async refreshReview(workspaceId,id){
    const c={...this.card(workspaceId,id),workspaceId};
    if(!c.sessionId)return c;
    if(!this.unique(c))throw fail(409,'此会话关联多个任务或已不可用，无法安全核对任务状态。');
    let proof;
    try{proof=await this.proofFor(c);}catch{throw fail(409,'无法确认关联会话状态，请打开原会话核对。');}
    return this.applyProof(c,proof);
  }
  async detail(workspaceId,id){
    const fresh=()=>({...this.card(workspaceId,id),workspaceId});
    let before=fresh();
    if(before.sessionId&&this.unique(before))await this.syncCard(before,{force:true});
    before=fresh();
    const exec=before.execution;
    // Recall an explicitly opened legacy completed task's exact old visible
    // result, without changing its approval status or claiming old history as
    // new work. Observation does not resolve or start the native session.
    if(exec?.phase==='finished'&&exec.kind!=='observed'&&!exec.sessionProgress&&
       Number.isSafeInteger(exec.turn)&&!before.handoffs?.some(h=>h.attemptId===exec.id)&&
       before.sessionId&&this.unique(before)&&!nativePending(before)&&!before.sessionTrack?.sharedCutoff){
      try{
        const proof=(await this.proofFor(before,{historical:true})).legacy,now=fresh();
        if(now.execution?.id===exec.id&&now.execution.phase==='finished'&&
           now.sessionId===before.sessionId&&this.unique(now)&&!nativePending(now)&&
           proof?.terminal==='finished'&&proof.turn===exec.turn&&proof.handoff)
          this.store.recordExecutionSummary(workspaceId,id,exec.id,proof.handoff.text,proof.handoff.truncated);
      }catch{/* original conversation remains authoritative */}
    }
    return fresh();
  }
  async verifySharedIdle(c){
    if(!c?.sessionId||this.unique(c)||this.store.linkedCards(undefined,c.sessionId).length<2)return;
    try{
      const state=await this.ctx.sessionController.state?.({sessionId:c.sessionId},this.lifetime.signal);
      if(!state||state.running===true||state.queue?.length||state.pendingInput?.length||!Number.isSafeInteger(state.cursor))
        throw Error('busy or unknown');
      const snapshot=await this.ctx.sessionController.projections?.({sessionId:c.sessionId},this.lifetime.signal);
      const questions=snapshotQuestionView(snapshot,state.cursor);
      if(!questions||questions.active.length)throw Error('questions unknown or pending');
      const after=await this.ctx.sessionController.state?.({sessionId:c.sessionId},this.lifetime.signal);
      if(!after||after.cursor!==state.cursor||after.running===true||after.queue?.length||after.pendingInput?.length)
        throw Error('session changed');
      this.store.recordSharedBaseline(c.sessionId,after.cursor,Date.now());
    }catch{throw fail(409,'此旧会话关联多个任务，请等待原会话运行与待答问题结束后再解除关联或仅删除任务。');}
  }
  async deleteTask(workspaceId,id,input){
    assertDeleteRequest(input);
    const key=this.key(workspaceId,id);
    if(this.running.has(key))throw fail(409,'此任务正在执行或核验，请稍候。');
    // Older incorrectly-reviewed cards are passively checked for real native
    // unanswered questions before an explicit removal. Normal task-only
    // removal never calls any DSH session mutation or provider. The legacy
    // false option remains accepted for cached earlier clients; true is
    // refused above. A historical unresolved deletion may only be closed by
    // this new explicit card-only operation, recording its abandonment.
    const original=this.card(workspaceId,id);
    await this.verifySharedIdle({...original,workspaceId});
    if(original.sessionId&&this.unique({...original,workspaceId})&&original.status!=='doing')await this.refreshReview(workspaceId,id);
    this.store.remove(workspaceId,id,{version:input.version});
    return {deleted:true,sessionDeleted:false};
  }
  async cancel(workspaceId,id,input){
    assertCancelRequest(input);
    const key=this.key(workspaceId,id);
    if(this.running.has(key))throw fail(409,'此任务正在登记或核验，请稍候再取消。');
    this.running.set(key,true);
    const fresh=()=>({...this.card(workspaceId,id),workspaceId});
    try{
      const c=fresh(),exec=c.execution;
      if(c.version!==input.version)throw fail(409,'任务已更新，请刷新后再试。');
      if(!exec||!PENDING.has(exec.phase)||!this.unique(c)||exec.sessionId!==c.sessionId)
        throw fail(409,'当前没有可安全取消的关联会话执行。');
      if(this.cancelRequested.has(exec.id))return c;
      const agent=this.ctx.agents.get(c.sessionId),session=this.ctx.sessions.get(c.sessionId);
      if(!agent||!session||agent.session&&agent.session!==session)
        throw fail(409,'关联会话未处于实时状态，请打开 DSH 会话核对。');
      const proof=this.liveProof(c,session),flow=proof.sessionFlow;
      const ownQueued=queueOf(agent).filter(m=>m?.source?.kind==='user'&&msgRequest(m)===exec.id&&exec.kind!=='observed');
      let ack;
      try{
        if(agent.status==='running'&&['running','waiting'].includes(flow?.phase)&&
           Number.isSafeInteger(flow.progress?.currentTurn)){
          // The user explicitly owns all activity in this uniquely bound
          // Session. Cancel only this actual live turn, never another card.
          ack=this.ctx.sessionController.cancel({sessionId:c.sessionId});
        }else if(agent.status==='idle'&&ownQueued.length===1&&typeof ownQueued[0].id==='string'){
          ack=await this.ctx.sessionController.updateQueue({sessionId:c.sessionId,itemId:ownQueued[0].id,action:{kind:'remove'}});
        }else{
          if(flow&&['finished','failed','canceled'].includes(flow.phase))this.applyProof(c,proof);
          throw fail(409,'当前没有已核实的活跃轮次；请在原 DSH 会话处理队列或问题。');
        }
      }catch(e){if(e?.status===409)throw e;throw fail(409,'DSH 未确认取消请求；请刷新状态或在关联会话核对。');}
      if(ack?.accepted!==true)throw fail(409,'DSH 未确认取消请求。');
      const after=fresh();
      if(after.execution?.id===exec.id&&PENDING.has(after.execution.phase))this.cancelRequested.add(exec.id);
      return after;
    }finally{this.running.delete(key);}
  }
  async selectAndVerify(agent,execution){
    if(agent.status!=='idle'||queueOf(agent).length)throw expectedError('关联会话已有运行或待处理消息，请打开会话确认队列清空后再启动，避免重复派发。');
    const requested=execution.actualModelSelection??execution.modelSelection??routeSelection(agent.model.current());
    if(!requested)throw expectedError('未配置可用默认模型；请在 DSH 设置模型或编辑任务选择模型。');
    if(!await this.ctx.llm.isModelInCatalog(requested.provider,requested.model))throw expectedError('任务所选模型已不可用，请重新选择。');
    let config;
    try{config=await this.ctx.llm.resolveCallConfig(requested);}
    catch{throw expectedError('这条模型路线或思考等级当前不可用，请重新选择后重试。');}
    const effective=routeSelection(config);
    if(!effective||effective.provider!==requested.provider||effective.model!==requested.model||
       (requested.reasoningEffort!==undefined&&requested.reasoningEffort!==effective.reasoningEffort))
      throw expectedError('模型能力校验结果与任务配置不一致，已停止派发。');
    if(agent.status!=='idle'||queueOf(agent).length)throw expectedError('关联会话已开始其他工作，任务未发送。');
    // Session-local selection only. The GUI's selectModel also saves global
    // defaults; do NOT use it for a task-specific setting.
    agent.model.select(effective);
    if(!sameSelection(effective,routeSelection(agent.model.current())))throw expectedError('无法确认会话已使用所选模型，任务未发送。');
    return effective;
  }
  async start(workspaceId,id,input){
    assertRequest(input);
    return this.dispatch(workspaceId,id,input,false);
  }
  async rework(workspaceId,id,input){
    assertReworkRequest(input);
    return this.dispatch(workspaceId,id,input,true);
  }
  async dispatch(workspaceId,id,input,rework){
    const key=this.key(workspaceId,id);
    if(this.running.has(key))throw fail(409,'此任务已有启动请求，请稍候。');
    this.running.set(key,true);
    let card,claimed=false;
    const fresh=()=>({...this.card(workspaceId,id),workspaceId});
    try{
      const before=fresh();
      if(deleting(before))throw fail(409,'任务正在等待删除核验，不能开始其他执行。');
      if(before.version!==input.version)throw fail(409,'任务已更新，请刷新后再试。');
      if(nativePending(before))
        throw fail(409,'任务仍有原生问题或续答待处理，请打开原关联会话，不会重新派发。');
      if(before.status==='review'&&rework&&before.sessionId&&sessionInWorkspace(this.ctx,workspaceId,before.sessionId)){
        // A stale review from an older plugin may still have a real pending
        // native question. Inspect before accepting a new explicit rework.
        await this.refreshReview(workspaceId,id);
        if(fresh().version!==before.version)throw fail(409,'任务状态已更新，请在原会话核对原生问题后再操作。');
      }
      if(rework){
        // Review feedback is an explicit user-authorized new request in the
        // *same* previous session. Never create another session or mutate the
        // status before feedback is accepted. The store atomically persists
        // its actual text and new durable request ID.
        if(!before.sessionId||!sessionInWorkspace(this.ctx,workspaceId,before.sessionId))
          throw fail(409,'原关联会话不可用，未提交修改意见或派发返工。');
        card={...this.store.beginRework(workspaceId,id,input),workspaceId};
      }else if(input.resume){
        if(!before.execution||!['preparing','uncertain'].includes(before.execution.phase))throw fail(409,'当前执行不能恢复。');
        let proof;
        try{proof=await this.proofFor(before);}
        catch{throw fail(409,'无法读取关联会话日志，请先打开原会话核对，未重新发送。');}
        if(proof.sessionFlow?.sharedBlocked)throw fail(409,'此执行属于旧版共享会话时期，无法安全恢复，请打开原会话核对。');
        if(proof.accepted){
          card=this.applyProof(before,proof);
          if(proof.sessionFlow?.progress&&proof.sessionFlow.progress.kind!=='queued'||proof.native||proof.terminal||proof.active)return card;
          // Accepted input already lives in the official queue: only an explicit
          // recovery of that exact sole pending message may wake it, never append.
          if(proof.queued&&card.sessionId&&this.unique(card)){
            const res=await this.ctx.sessionController.resolveAgent(card.sessionId);
            const agent=res.agent;
            const queue=queueOf(agent);
            if(agent?.status==='idle'&&queue.length===1&&msgRequest(queue[0])===card.execution.id&&
               (!card.execution.actualModelSelection||sameSelection(card.execution.actualModelSelection,routeSelection(agent.model.current())))){
              await this.ctx.sessionController.resumeQueue({sessionId:card.sessionId});
              return fresh();
            }
          }
          return card; // accepted but ambiguous: keep visible for human inspection.
        }
        // A v1.0.9-or-older unresolved dispatch may freeze a description or
        // legacy template. Keep the UUID and bytes immutable for audit, but
        // NEVER newly submit that old payload now. An already accepted request
        // took the proof.accepted branch above (read/reconcile or wake exactly
        // its own pending input without appending another user message).
        const oldPayload=before.execution.kind!=='rework'&&
          before.execution.prompt!==buildExecutionPrompt(before);
        if(oldPayload){
          if(!before.execution.submittedAt){
            // Claim-before-send means this execution cannot have appended a
            // prompt. A NEW explicit retry can reserve a fresh ID with the
            // current allowed text. We do not create that retry automatically.
            this.phase(before,'failed','旧执行尚未登记提交，冻结消息含历史说明或旧格式，已阻止发送。请明确选择重试执行以发送新版标题与执行 Prompt。');
            return fresh();
          }
          // A prior submission might have reached DSH before a crash or
          // lost acknowledgement. Do not create a fresh UUID or reuse it with
          // changed content; let the user reconcile the original session.
          const warning='旧执行含历史说明或旧格式，且无法确认 DSH 是否已接收。为避免重复或发送旧说明，已阻止继续提交；请打开原关联会话核对。';
          if(before.execution.phase!=='uncertain')this.phase(before,'uncertain',warning);
          throw fail(409,warning);
        }
        card={...this.store.resumeExecution(workspaceId,id,{version:input.version}),workspaceId};
      }else{
        card={...this.store.beginExecution(workspaceId,id,{version:input.version,...(input.retry?{retry:true}:{})}),workspaceId};
      }
      const attemptId=card.execution.id;
      let sessionId=card.sessionId;
      if(!sessionId){
        if(card.execution.kind==='rework')throw expectedError('返工必须复用原关联会话，未发送任务。');
        const stable=attemptId;
        if(sessionInWorkspace(this.ctx,workspaceId,stable))sessionId=stable;
        else{
          const created=await this.ctx.sessionController.create({workspaceId,sessionId:stable});
          sessionId=created.sessionId;
          if(sessionId!==stable)throw expectedError('DSH 返回的会话编号与执行预留编号不同，未发送任务，请核对。');
        }
      }
      if(!sessionInWorkspace(this.ctx,workspaceId,sessionId))throw expectedError('关联会话已不属于该工作区或已归档，未发送任务。');
      card={...this.store.bindExecution(workspaceId,id,attemptId,sessionId),workspaceId};
      const result=await this.ctx.sessionController.resolveAgent(sessionId);
      if(!result.agent)throw expectedError('DSH 无法准备关联会话，请打开它检查。');
      const agent=result.agent;
      if(card.execution.submittedAt){
        const proof=await this.proofFor(card);
        if(proof.accepted)return this.applyProof(card,proof);
      }
      const selected=await this.selectAndVerify(agent,card.execution);
      card={...this.store.recordExecutionModel(workspaceId,id,attemptId,selected),workspaceId};
      if(agent.status!=='idle'||queueOf(agent).length||!sameSelection(selected,routeSelection(agent.model.current())))throw expectedError('会话模型或执行状态刚刚发生变化，未发送任务。');
      card={...this.store.claimSubmission(workspaceId,id,attemptId),workspaceId};
      claimed=true;
      this.lifetime.signal.throwIfAborted();
      // Official Session controller uses the durable request ID to deduplicate
      // acceptance, including across process restarts.
      const ack=await this.ctx.sessionController.prompt({
        sessionId,requestId:attemptId,content:[{type:'text',text:card.execution.prompt}],mode:'queue',
      },this.lifetime.signal);
      if(ack?.accepted!==true)throw new Error('Prompt admission not confirmed');
      return fresh();
    }catch(error){
      if(!card?.execution||!this.store.list(workspaceId).some(c=>c.id===id&&c.execution?.id===card.execution.id))throw error;
      let current=fresh();
      if(!PENDING.has(current.execution.phase))return current;
      if(claimed||current.execution.submittedAt){
        try{
          const proof=await this.proofFor(current);
          if(proof.accepted)return this.applyProof(current,proof);
          // A request may have been delivered even if the reply was lost. Unless
          // a definitive pre-admission guard caught it, keep same-ID recovery.
        }catch{/* cold log unavailable */}
        this.phase(current,'uncertain',publicError.uncertain);
      }else{
        this.phase(current,'failed',safeFailure(error,'DSH 未能准备或派发此任务，请检查模型和会话后重试。'));
      }
      return fresh();
    }finally{this.running.delete(key);}
  }
}
