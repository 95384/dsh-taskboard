import { buildExecutionPrompt } from './store.mjs';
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
  return Boolean(w&&!ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)&&w.getSessionHeaders().some(h=>h.id===sessionId&&h.origin!=='subagent'));
}
const deleting=card=>['pending','uncertain'].includes(card?.deletion?.phase);
const COLD_SESSION_REQUIRED='此闲置会话仍由当前 DSH 宿主持有，官方版本暂不能安全释放它。请完全退出并重新启动 DSH，不要打开或继续原会话，回到任务看板勾选后重试；也可取消勾选，仅删除任务。';
function assertDeleteRequest(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||
     Object.keys(input).some(k=>!['version','deleteSession'].includes(k))||
     !Number.isSafeInteger(input.version)||input.version<1||
     Object.hasOwn(input,'deleteSession')&&typeof input.deleteSession!=='boolean')
    throw fail(400,'删除请求无效。');
}
// Cold sessions may still carry durable queued inputs. Replay the queue
// splices without resolving an Agent (which could start work). Unknown or
// malformed replay is not permission to delete.
export function hasUnsettledSessionEvents(events){
  if(!Array.isArray(events))return true;
  const queues={'next-turn':[],'next-step':[]};
  let open=null;
  for(const event of events){
    const d=event?.data??{};
    if(event?.type==='turn/start'){
      if(open!==null||!Number.isSafeInteger(d.turn))return true;
      open=d.turn;
    }else if(event?.type==='turn/end'){
      if(open!==d.turn)return true;
      open=null;
    }else if(event?.type==='agent/inbox/spliced'){
      const q=queues[d.target], n=d.removedCount??0;
      if(!q||!Array.isArray(d.inserted)||!Number.isSafeInteger(d.start)||
        !Number.isSafeInteger(n)||n<0||d.start<0||d.start+n>q.length)return true;
      q.splice(d.start,n,...d.inserted);
    }
  }
  return open!==null||Object.values(queues).some(q=>q.length>0);
}
function accountedBy(ctx,sessionId){
  return ctx.workspaceRegistry.list().filter(w=>
    w.sessionIds?.includes(sessionId)||w.getSessionHeaders().some(h=>h.id===sessionId));
}
function ensureLiveIdle(ctx,sessionId){
  const agent=ctx.agents.get(sessionId);
  if(agent&&(agent.status!=='idle'||queueOf(agent).length))
    throw fail(409,'关联会话正在运行、等待操作或还有排队消息，请先在 DSH 中核实并结束后再删除。');
  const live=ctx.sessions.get(sessionId);
  if(!agent&&live&&hasUnsettledSessionEvents(live.snapshotEvents()))
    throw fail(409,'关联会话仍有未确认的执行或排队消息，请先打开 DSH 会话核实。');
}
// Official RC1 workspaceRegistry.deleteSession cascades side/subagent children
// and stops live holders. It has no atomic require-idle option. Probe the same
// official persistence and activity services used by DSH, refuse any tree,
// shared account or activity, and repeat admission before the destructive call.
// Never archive as a lock (archive triggers additional effects).
async function inspectDeletionSession(ctx,workspaceId,sessionId,identity){
  let stored,stat,liveHeaders;
  try{
    [stored,stat]=await Promise.all([ctx.sessionPersistence.list(),ctx.sessionPersistence.stat(sessionId)]);
    liveHeaders=ctx.sessions.list().map(s=>s.header);
  }catch{throw fail(409,'无法读取 DSH 会话元数据，任务与会话未删除，请稍后重试。');}
  const headers=[...stored.map(s=>s.header),...liveHeaders,...(stat?[stat.header]:[])];
  const root=headers.filter(h=>h?.id===sessionId);
  const accounts=accountedBy(ctx,sessionId);
  if(headers.some(h=>h?.parentSession===sessionId&&['subagent','side'].includes(h.origin)))
    throw fail(409,'此会话有子代理或侧边会话，DSH 会连同它们永久删除。为避免误删，请取消勾选，仅删除任务；如需删除整棵会话，请先在 DSH 核对处理。');
  if(!root.length){
    if(accounts.length||ctx.sessions.get(sessionId)||ctx.agents.get(sessionId)||
       ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)||
       ctx.workspaceRegistry.pinnedSessionIds?.includes(sessionId))
      throw fail(409,'DSH 会话记录与工作区状态不一致，无法确认已删除。请刷新或重启 DSH 后核对。');
    return {absent:true,sessionCreatedAt:identity??null};
  }
  if(accounts.length!==1||accounts[0].id!==workspaceId||
     !accounts[0].getSessionHeaders().some(h=>h.id===sessionId&&h.origin!=='subagent'))
    throw fail(409,'无法确认关联会话只属于当前工作区，未删除会话。请核对关联或仅删除任务。');
  const createdAt=root[0].createdAt;
  if(!Number.isSafeInteger(createdAt)||createdAt<0||
     root.some(h=>h.createdAt!==createdAt||h.origin==='subagent')||
     identity!==undefined&&(identity===null||identity!==createdAt))
    throw fail(409,'关联会话身份发生变化或无法核实，未删除其他会话。');
  if(!ctx.sessionPersistence.capabilities().delete)
    throw fail(409,'当前 DSH 会话存储不支持永久删除。请取消勾选，仅删除任务。');
  let events,activity;
  try{
    // An active Agent is checked both before and after the async checks.
    ensureLiveIdle(ctx,sessionId);
    const live=ctx.sessions.get(sessionId);
    events=live?live.snapshotEvents():(await ctx.sessionQuery.readSession(sessionId)).events;
    activity=await ctx.waterfall('workspace/session-activity',{sessionId},()=>Promise.resolve([]));
  }catch(e){
    if(e?.status===409)throw e;
    throw fail(409,'无法确认 DSH 会话没有正在运行的工作，请在原会话核对后重试。');
  }
  if(!Array.isArray(activity)||activity.length||hasUnsettledSessionEvents(events))
    throw fail(409,'关联会话仍有运行、排队或待核验工作，请先在 DSH 中结束后再删除。');
  ensureLiveIdle(ctx,sessionId);
  const finalAccounts=accountedBy(ctx,sessionId);
  if(finalAccounts.length!==1||finalAccounts[0].id!==workspaceId||
     ctx.sessions.list().some(s=>s.header?.parentSession===sessionId&&['subagent','side'].includes(s.header.origin)))
    throw fail(409,'关联会话或其工作区刚刚发生变化，未删除会话。请重新核对。');
  // In RC1 the API SessionController discards its ordinary AgentHandle
  // disposer; workspace/session-stop only cancels running normal Agents.
  // The official persistence writer therefore remains owned while this
  // ordinary Session is live, even idle. Do not forcibly dispose a scope we
  // do not own or remove files. A full host exit releases that native handle.
  if(ctx.agents.get(sessionId)||ctx.sessions.get(sessionId))
    throw fail(409,COLD_SESSION_REQUIRED);
  return {absent:false,sessionCreatedAt:createdAt};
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
    !turn.mixed&&!turn.ambiguous;
  for(const event of events){
    const d=event?.data??{};
    if(event.type==='turn/start'){
      current={turn:d.turn,ownMessages:0,mixed:false,ambiguous:!queueKnown,output:null};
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
      if(current&&d.outcome!=='canceled'&&removed.some(m=>!own(m)))current.mixed=true;
    }else if(current&&event.type==='user/message'&&event.surfaceOp==='append'){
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
function proofOf(events,execution){
  const proof=executionProof(events,execution);
  return {...proof,handoff:actualHandoff(events,execution,proof)};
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
    this.lastSync=new Map();this.inflightSync=new Map();this.cancelRequested=new Set();
  }
  close(){this.lifetime.abort();}
  key(w,id){return JSON.stringify([w,id]);}
  card(w,id){const c=this.store.list(w).find(c=>c.id===id);if(!c)throw fail(404,'任务不存在。');return c;}
  attemptCards(sessionId){return this.store.pendingExecutions().filter(c=>c.sessionId===sessionId);}
  phase(c,phase,error){
    if(!c.execution||!PENDING.has(c.execution.phase))return c;
    try{return this.store.setExecutionPhase(c.workspaceId,c.id,c.execution.id,phase,error);}
    catch(e){if(e?.status===409)return this.card(c.workspaceId,c.id);throw e;}
  }
  applyProof(c,proof){
    // A durable matching turn may restore progress after a host restart.
    if(proof.turn!==null&&proof.accepted&&c.execution.submittedAt&&c.execution.turn==null){
      this.store.recordExecutionTurn(c.workspaceId,c.id,c.execution.id,proof.turn);
      c={...this.card(c.workspaceId,c.id),workspaceId:c.workspaceId};
    }
    if(proof.terminal){
      if(proof.terminal==='finished'&&c.execution.turn==null)return c;
      const updated=this.phase(c,proof.terminal,proof.error);
      this.cancelRequested.delete(c.execution.id);
      if(proof.terminal==='finished'&&proof.handoff&&updated.execution?.id===c.execution.id&&updated.execution.phase==='finished'){
        try{return this.store.recordExecutionSummary(c.workspaceId,c.id,c.execution.id,proof.handoff.text,proof.handoff.truncated);}
        catch{/* stale attempts/invalid text never affect proven execution state */}
      }
      return updated;
    }
    if(proof.active&&c.execution.phase!=='running'&&c.execution.phase!=='waiting')return this.phase(c,'running');
    return c;
  }
  liveEvents(session){
    return session.snapshotEvents().filter(e=>Number(e.seq)>=Number(session.inheritedEventCount??0));
  }
  liveProof(c,session){
    return proofOf(this.liveEvents(session),c.execution);
  }
  onSessionEvent(session,event){
    if(!['user/message','request/header','agent/inbox/spliced','turn/end'].includes(event?.type))return;
    for(const c of this.attemptCards(session.id)){
      if(!c.execution.submittedAt)continue;
      // Avoid scanning historical logs for unrelated per-token or tool events.
      if(event.type==='user/message'&&msgRequest(event.data)!==c.execution.id)continue;
      if(event.type==='agent/inbox/spliced'&&!event.data?.inserted?.some(m=>msgRequest(m)===c.execution.id)&&event.data?.outcome!=='canceled')continue;
      if(event.type==='turn/end'&&c.execution.turn!=null&&event.data.turn!==c.execution.turn)continue;
      try{this.applyProof(c,this.liveProof(c,session));}catch{/* stale events never override a later user action */}
    }
  }
  onClaim({agent,message,turn}){
    for(const c of this.attemptCards(agent.id))if(c.execution.id===msgRequest(message)&&c.execution.submittedAt){
      try{this.store.recordExecutionTurn(c.workspaceId,c.id,c.execution.id,turn);}catch{/* attempt changed */}
    }
  }
  onDiscard({agent,message}){
    for(const c of this.attemptCards(agent.id))if(c.execution.id===msgRequest(message)&&c.execution.submittedAt){
      this.phase(c,'canceled','DSH 已取消任务队列中的输入。');
    }
  }
  onPause({agent,id}){
    for(const c of this.attemptCards(agent.id)){
      if(!['running','waiting'].includes(c.execution.phase)||c.execution.turn==null)continue;
      let waits=this.pauses.get(c.execution.id);if(!waits){waits=new Set();this.pauses.set(c.execution.id,waits);}
      waits.add(id);
      this.phase(c,'waiting');
    }
  }
  onResume({agent,id}){
    for(const c of this.attemptCards(agent.id)){
      const waits=this.pauses.get(c.execution.id);if(!waits)continue;
      waits.delete(id);if(waits.size===0){this.pauses.delete(c.execution.id);if(c.execution.phase==='waiting')this.phase(c,'running');}
    }
  }
  async proofFor(c){
    if(!c.sessionId)return {accepted:false,queued:false,active:false,turn:null,terminal:null};
    const live=this.ctx.sessions.get(c.sessionId);
    if(live)return this.liveProof(c,live);
    // Cold log query is read-only; unlike resolveAgent, it does not wake a model.
    const cold=await this.ctx.sessionQuery.readSession(c.sessionId);
    return proofOf(cold.events.filter(e=>Number(e.seq)>=Number(cold.inheritedEventCount??0)),c.execution);
  }
  async syncCard(c){
    const key=this.key(c.workspaceId,c.id);
    if(!c.execution||!PENDING.has(c.execution.phase)||this.running.has(key))return;
    if(Date.now()-(this.lastSync.get(key)??0)<1800)return;
    const prior=this.inflightSync.get(key);if(prior)return prior;
    const run=(async()=>{
      try{
        // Pure passive observation. Never invoke create, resumeQueue or prompt.
        const proof=await this.proofFor(c);
        const fresh={...this.card(c.workspaceId,c.id),workspaceId:c.workspaceId};
        if(this.running.has(key)||fresh.execution?.id!==c.execution.id||!PENDING.has(fresh.execution.phase))return;
        const updated=this.applyProof(fresh,proof);
        const agent=updated.sessionId?this.ctx.agents.get(updated.sessionId):undefined;
        if(PENDING.has(updated.execution.phase)&&!proof.terminal&&
          (!agent||agent.status==='idle')&&updated.execution.phase!=='uncertain'){
          this.phase({...updated,workspaceId:c.workspaceId},'uncertain',proof.accepted?
            'DSH 已记录提交，但当前未确认结束，请打开会话核对或恢复同一执行。':publicError.uncertain);
        }
      }catch{/* unavailable logs are not evidence of completion or safe resubmission */}
      finally{this.lastSync.set(key,Date.now());this.inflightSync.delete(key);}
    })();
    this.inflightSync.set(key,run);
    return run;
  }
  async synchronize(workspaceId){
    const rows=this.store.pendingExecutions(workspaceId||undefined);
    // Keep the aggregate read bounded and avoid unbounded concurrent cold log reads.
    for(let i=0;i<rows.length;i+=4)await Promise.all(rows.slice(i,i+4).map(c=>this.syncCard(c)));
  }
  async detail(workspaceId,id){
    const fresh=()=>({...this.card(workspaceId,id),workspaceId});
    const before=fresh(),exec=before.execution;
    // Legacy finished cards may not have saved a handoff. Read only this
    // explicitly opened, still-authorized session; never activate it.
    if(exec?.phase==='finished'&&exec.turn!=null&&before.sessionId&&
       !before.handoffs?.some(item=>item.attemptId===exec.id)&&
       sessionInWorkspace(this.ctx,workspaceId,before.sessionId)){
      try{
        const proof=await this.proofFor(before);
        const now=fresh();
        if(now.execution?.id===exec.id&&now.execution.phase==='finished'&&
           proof.terminal==='finished'&&proof.turn===exec.turn&&proof.handoff&&
           sessionInWorkspace(this.ctx,workspaceId,now.sessionId)){
          this.store.recordExecutionSummary(workspaceId,id,exec.id,proof.handoff.text,proof.handoff.truncated);
        }
      }catch{/* no safe source or stale attempt: leave the official session as the source */}
    }
    return fresh();
  }
  async deleteTask(workspaceId,id,input){
    assertDeleteRequest(input);
    const key=this.key(workspaceId,id);
    if(this.running.has(key))throw fail(409,'此任务正在执行、核验或删除，请稍候。');
    this.running.set(key,true);
    let reservation,enteredNative=false,recovering=false,stage='reservation';
    try{
      const card=this.card(workspaceId,id),wantSession=input.deleteSession===true;
      if(card.version!==input.version)throw fail(409,'任务已更新，请刷新后重新确认删除。');
      if(PENDING.has(card.execution?.phase)||card.status==='doing'&&!card.execution)
        throw fail(409,'任务正在执行或尚未核实结束，请先取消或核对执行结果。');
      recovering=deleting(card);
      if(recovering&&!wantSession)
        throw fail(409,'此前已明确请求删除关联会话，结果待核实；请勾选同时删除关联会话并重新确认。');
      const sessionId=card.sessionId??null;
      // Old clients without the checkbox and all task-only requests never call
      // any official deletion or read unrelated session state.
      if(!wantSession||!sessionId)return this.store.reserveDeletion(workspaceId,id,{
        version:input.version,deleteSession:wantSession,sessionId,sessionCreatedAt:null,
      });
      if(recovering&&card.deletion.sessionId!==sessionId)
        throw fail(409,'待删除会话的关联已变化，已停止操作。');
      const identity=recovering?card.deletion.sessionCreatedAt:undefined;
      const observed=await inspectDeletionSession(this.ctx,workspaceId,sessionId,identity);
      // SQLite IMMEDIATE reservation rechecks version and all board references,
      // and locks new associations across workspaces until final retirement.
      const reserved=this.store.reserveDeletion(workspaceId,id,{
        version:input.version,deleteSession:true,sessionId,sessionCreatedAt:observed.sessionCreatedAt,
      });
      reservation=reserved.card?.deletion;
      if(!reservation||reserved.deleted)throw fail(409,'未能确认安全删除预约，任务未删除。');
      const pre=await inspectDeletionSession(this.ctx,workspaceId,sessionId,reservation.sessionCreatedAt);
      if(!pre.absent){
        this.lifetime.signal.throwIfAborted();
        ensureLiveIdle(this.ctx,sessionId);
        this.store.assertDeletionWorker(workspaceId,id,reservation.id,reservation.workerId);
        enteredNative=true;stage='native';
        // Actual supported DSH API. Never delete or rename raw session files.
        const ids=await this.ctx.workspaceRegistry.deleteSession(sessionId);
        if(!Array.isArray(ids)||ids.length!==1||ids[0]!==sessionId)
          throw fail(409,'DSH 返回的删除范围与已确认会话不一致，请在 DSH 核对。');
        stage='post-verify';
        const post=await inspectDeletionSession(this.ctx,workspaceId,sessionId,reservation.sessionCreatedAt);
        if(!post.absent)throw fail(409,'DSH 尚未确认关联会话已删除，请核对并重试。');
      }
      // If native succeeded but task commit or response was lost, only a later
      // explicit checked request reconciles confirmed absence; never re-dispatch.
      stage='commit';
      return this.store.finishDeletion(workspaceId,id,reservation.id,reservation.workerId);
    }catch(e){
      if(!reservation)throw e;
      // Log only a bounded native error class, not provider details, paths or
      // session data. Owner-visible errors remain safe and actionable.
      const kind=typeof e?.name==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(e.name)?e.name:'Error';
      this.ctx.logger?.warn('Taskboard deletion '+stage+': '+kind+(e?.status===409?' (pre/postcondition not confirmed)':''));
      const uncertainty=enteredNative||recovering;
      const message=uncertainty?
        (kind==='SessionAlreadyOwnedError'||kind==='WorkspaceSessionReleaseTimeoutError'?
          'DSH 尚未释放关联会话写锁，任务已保留待核验。请完全退出并重新启动 DSH，不要打开或继续原会话，再回到任务看板明确勾选同时删除关联会话重试。':
          '未能确认关联会话与任务均已删除。任务已保留待核验；请检查原会话，再明确勾选同时删除关联会话重试。'):
        (e?.status===409?e.message:'删除前核验失败，未调用 DSH 删除会话。请重新确认。');
      try{this.store.failDeletion(workspaceId,id,reservation.id,reservation.workerId,{uncertain:uncertainty,error:message});}catch{/* durable reservation still protects a lost commit */}
      throw fail(409,message);
    }finally{this.running.delete(key);}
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
      if(!exec||!PENDING.has(exec.phase)||!exec.submittedAt||!c.sessionId||exec.sessionId!==c.sessionId||
         !sessionInWorkspace(this.ctx,workspaceId,c.sessionId))
        throw fail(409,'当前没有可安全取消的已提交任务执行。');
      if(this.cancelRequested.has(exec.id))return c;
      const agent=this.ctx.agents.get(c.sessionId),session=this.ctx.sessions.get(c.sessionId);
      // Never resolve a cold agent to cancel: that can wake a different pending
      // request. Before native cancellation, all checks are synchronous, and
      // no other turn can begin in the interval between check and call.
      if(!agent||!session)throw fail(409,'关联会话未处于实时状态，请打开 DSH 会话核对。');
      const events=this.liveEvents(session),proof=proofOf(events,exec);
      if(proof.terminal){
        this.applyProof(c,proof);
        throw fail(409,'该次执行已结束，未取消其他会话工作。');
      }
      const ownQueued=queueOf(agent).filter(m=>m?.source?.kind==='user'&&msgRequest(m)===exec.id);
      let ack;
      try{
        if(!proof.active&&proof.queued&&ownQueued.length===1&&typeof ownQueued[0].id==='string'){
          // Stable exact pending message ID is revalidated by official API.
          // If it has since been claimed, fail instead of cancelling a turn.
          ack=await this.ctx.sessionController.updateQueue({sessionId:c.sessionId,itemId:ownQueued[0].id,action:{kind:'remove'}});
        }else if(proof.active&&proof.turn===exec.turn&&ownQueued.length===0&&agent.status==='running'&&
                 exclusiveTaskTurn(events,exec).active){
          ack=this.ctx.sessionController.cancel({sessionId:c.sessionId});
        }else throw fail(409,'无法证明当前执行只属于这张任务卡。为避免误停其他消息，请打开 DSH 会话操作。');
      }catch(e){
        if(e?.status===409)throw e;
        throw fail(409,'DSH 未确认取消请求；请刷新状态或在关联会话核对。');
      }
      if(ack?.accepted!==true)throw fail(409,'DSH 未确认取消请求。');
      const after=fresh();
      // An official aborted turn or exact inbox-discard event alone changes
      // the phase to canceled. Admission acknowledgement is NOT completion.
      if(after.execution?.id===exec.id&&PENDING.has(after.execution.phase))
        this.cancelRequested.add(exec.id);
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
        if(proof.accepted){
          card=this.applyProof(before,proof);
          if(proof.terminal||proof.active)return card;
          // Accepted input already lives in the official queue: only an explicit
          // recovery of that exact sole pending message may wake it, never append.
          if(proof.queued&&card.sessionId&&sessionInWorkspace(this.ctx,workspaceId,card.sessionId)){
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
