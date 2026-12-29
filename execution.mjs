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
export class BoardExecution {
  constructor(ctx,store){
    this.ctx=ctx;this.store=store;
    this.running=new Map();this.pauses=new Map();this.lifetime=new AbortController();
    this.lastSync=new Map();this.inflightSync=new Map();
  }
  close(){this.lifetime.abort();}
  key(w,id){return JSON.stringify([w,id]);}
  card(w,id){const c=this.store.list(w).find(c=>c.id===id);if(!c)throw fail(404,'任务不存在。');return c;}
  attemptCards(sessionId){return this.store.listAll().filter(c=>c.sessionId===sessionId&&c.execution&&PENDING.has(c.execution.phase));}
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
      return this.phase(c,proof.terminal,proof.error);
    }
    if(proof.active&&c.execution.phase!=='running'&&c.execution.phase!=='waiting')return this.phase(c,'running');
    return c;
  }
  liveProof(c,session){
    const events=session.snapshotEvents().filter(e=>Number(e.seq)>=Number(session.inheritedEventCount??0));
    return executionProof(events,c.execution);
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
    return executionProof(cold.events.filter(e=>Number(e.seq)>=Number(cold.inheritedEventCount??0)),c.execution);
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
    const rows=this.store.listAll().filter(c=>(!workspaceId||c.workspaceId===workspaceId)&&PENDING.has(c.execution?.phase));
    // Keep the aggregate read bounded and avoid unbounded concurrent cold log reads.
    for(let i=0;i<rows.length;i+=4)await Promise.all(rows.slice(i,i+4).map(c=>this.syncCard(c)));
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
    const key=this.key(workspaceId,id);
    if(this.running.has(key))throw fail(409,'此任务已有启动请求，请稍候。');
    this.running.set(key,true);
    let card,claimed=false;
    const fresh=()=>({...this.card(workspaceId,id),workspaceId});
    try{
      const before=fresh();
      if(before.version!==input.version)throw fail(409,'任务已更新，请刷新后再试。');
      if(input.resume){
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
        card={...this.store.resumeExecution(workspaceId,id,{version:input.version}),workspaceId};
      }else{
        card={...this.store.beginExecution(workspaceId,id,{version:input.version,...(input.retry?{retry:true}:{})}),workspaceId};
      }
      const attemptId=card.execution.id;
      let sessionId=card.sessionId;
      if(!sessionId){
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
