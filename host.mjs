// Host plugin for the local owner-only DSH taskboard plugin.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile, mkdir, realpath, lstat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { BoardStore } from './store.mjs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { BoardExecution } from './execution.mjs';
import { UsageMonitor, unavailableUsage } from './usage-monitor.mjs';
import { validAnalyticsDay } from './analytics-view.mjs';
import { HandoffResources } from './handoff-resources.mjs';
export const name='dsh-taskboard';
const SUPPORTED_DSH = new Set(['0.4.0-rc.1','0.4.0-rc.2']);
const LEGACY_PACKAGE='dsh-taskboard-studio';
const RENAME_BLOCKED='检测到旧版 dsh-taskboard-studio 仍安装或在本次启动中加载。请在同一 DSH profile 卸载旧插件，保留 taskboard-studio-data，不删除任务或会话，然后完全退出并重新启动 DSH。';
const PROFILE_UNCONFIRMED='无法确认 DSH profile 的旧插件状态。为保护任务数据，本插件暂未启动。请检查插件管理、卸载旧版 dsh-taskboard-studio 并重启。';
export const inject=['profileContext','webServer','connection','connection:authentication','workspaceRegistry','tools','sessions','sessionProjections','sessionController','sessionQuery','agents','llm','attachments','workspaceFiles','fs'];
const here=path.dirname(fileURLToPath(import.meta.url));
const files=new Map([['/studio-taskboard','index.html'],['/studio-taskboard/','index.html'],['/studio-taskboard/index.html','index.html'],['/studio-taskboard/board.css','board.css'],['/studio-taskboard/board.js','board.js'],['/studio-taskboard/markdown.js','markdown.js'],['/studio-taskboard/vendor/markdown-it.min.js','vendor/markdown-it.min.js']]);
const mime={html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8'};
function error(status,msg){return Object.assign(new Error(msg),{status});}
const json=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
async function bodyOf(req){
  if(String(req.headers['content-type']??'').split(';')[0].trim()!=='application/json')throw error(415,'请求必须是 JSON');
  const chunks=[];let bytes=0;
  for await(const chunk of req){bytes+=chunk.length;if(bytes>65536)throw error(413,'单次编辑不能超过 64 KiB');chunks.push(chunk);}
  try {const b=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(b===null||typeof b!=='object'||Array.isArray(b))throw 0;return b;}
  catch {throw error(400,'请求数据无效');}
}
function owned(peer){return peer?.principal?.kind==='owner'&&!peer.signal?.aborted;}
function localOrigin(ctx,req){
  try {
    const bound = new URL(ctx.webServer.getOrigin());
    const dest = new URL(bound.protocol+'//'+req.headers.host);
    const local = host => host==='localhost'||host==='[::1]'||/^127(?:\.\d{1,3}){3}$/.test(host);
    if (!local(bound.hostname)||!local(dest.hostname)||dest.port!==bound.port||dest.username||dest.password||dest.pathname!=='/'||dest.search||dest.hash) return null;
    return dest.origin;
  } catch { return null; }
}
// DSH 0.4.0-rc.1/rc.2 Desktop serves dsh-app://app and forwards it through its private
// Electron main-process channel. The official forwarder checks the app Origin,
// strips Origin/Sec-Fetch-Site, and attaches a per-launch credential unavailable
// to browser JavaScript. Never treat a missing Origin or a cookie name alone as trust.
function isDesktopForward(ctx,req,peer){
  if(ctx.profileContext?.name!=='desktop'||!owned(peer))return false;
  const raw=req.headers.cookie;
  if(typeof raw!=='string')return false;
  let value;
  for(const part of raw.split(';')){
    const i=part.indexOf('=');
    if(i<0||part.slice(0,i).trim()!=='dsh-desktop-session')continue;
    if(value!==undefined)return false;
    value=part.slice(i+1).trim();
  }
  if(typeof value!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(value))return false;
  // Ask the official authentication registry to verify ONLY this credential.
  // This prevents an ordinary web owner with a real web cookie plus a forged
  // desktop-named cookie from passing. The Desktop provider returns the exact
  // same owner Peer that WebServer already authenticated above.
  try{
    const admitted=ctx.connection.authentication.authenticate({
      headers:{cookie:'dsh-desktop-session='+value},
      method:req.method,url:req.url,socket:req.socket,
    });
    return admitted?.peer===peer&&owned(admitted.peer);
  }catch{return false;}
}
function mutationSourceAllowed(ctx,req,origin,peer){
  if(req.headers['x-board-request']!=='local')return false;
  const site=req.headers['sec-fetch-site'];
  if(site!==undefined&&site!=='same-origin')return false;
  // An explicit mismatched/opaque Origin is never optional, even on Desktop.
  if(req.headers.origin!==undefined)return req.headers.origin===origin;
  return isDesktopForward(ctx,req,peer);
}
function titleOf(ctx,h){
  try {
    const live=ctx.sessions.get(h.id);
    const p=live?ctx.sessionProjections.getProjections(live,['title']):ctx.sessionProjections.getProjectionsFromCache(h,['title'],{acceptLowerFormatVersion:true});
    if(typeof p?.values?.title==='string' && p.values.title.trim())return p.values.title;
  }catch{}
  return '会话 '+String(h.id).slice(0,12);
}
function workspaceOf(ctx,id){const w=ctx.workspaceRegistry.get(id);if(!w)throw error(404,'此工作区不存在，请刷新。');return w;}
function sessionRows(ctx,w){
  const archived=new Set(ctx.workspaceRegistry.archivedSessionIds);
  return w.getSessionHeaders().filter(h=>h.origin!=='subagent'&&!archived.has(h.id)).map(h=>({id:h.id,title:titleOf(ctx,h)}));
}
function sessionBindings(store){
  const bySession=new Map();
  for(const card of store.linkedCards()){
    const list=bySession.get(card.sessionId)??[];
    list.push(card);bySession.set(card.sessionId,list);
  }
  return bySession;
}
function bindingDetails(bySession,id){
  const rows=bySession.get(id)??[];
  return {boundCardId:rows.length===1?rows[0].id:null,boundCardTitle:rows.length===1?rows[0].title:null,
    boundCount:rows.length,sessionShared:rows.length>1};
}
async function sessionBaseline(ctx,id){
  if(!id)return undefined;
  try{
    const state=await ctx.sessionController?.state?.({sessionId:id},AbortSignal.timeout(5000));
    if(Number.isSafeInteger(state?.cursor)&&state.cursor>=-1)
      return {sessionId:id,baselineSeq:state.cursor,baselineAt:Date.now()};
  }catch{/* the first read establishes a conservative baseline */}
  return undefined;
}
export function linkedEvent(_store,_workspaceId,_sessionId,_event){
  // Legacy cards without an exact submitted request/turn cannot identify
  // whether a native conversation completion is for this card, a pending
  // question or an unrelated manual message. Keep their existing data and
  // explicit human controls; never auto-promote them from session proximity.
  return false;
}
// The same authenticated route serves both Web and Desktop. The watch stream
// contains only a fixed invalidation word, never task or session data. Actual
// snapshots remain versioned owner reads; the client also reconciles regularly.
function stateRevision(workspace,workspaces,sessions,rows){
  return createHash('sha256').update(JSON.stringify([workspace,workspaces,sessions,rows])).digest('hex');
}
export function createBoardWatch(store){
  const peers=new Set();
  let closed=false;
  const broadcast=()=>{for(const item of [...peers])item.send('data: change\n\n');};
  const unsubscribe=store.subscribeChanges(broadcast);
  return {
    open(req,res,peer){
      if(closed||peers.size>=16)throw error(503,'实时通知暂不可用。');
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform',
        'X-Content-Type-Options':'nosniff','X-Accel-Buffering':'no'});
      let ended=false,timer;
      const detach=()=>{
        if(ended)return;
        ended=true;peers.delete(item);clearInterval(timer);
        res.off('close',detach);peer.signal?.removeEventListener('abort',detach);
        if(!res.destroyed&&!res.writableEnded)res.end();
      };
      const item={send(text){
        if(ended)return;
        try{
          // A stalled client never accumulates an unbounded event buffer.
          if(res.destroyed||res.writableEnded||!res.write(text))detach();
        }catch{detach();}
      },close:detach};
      peers.add(item);res.once('close',detach);peer.signal?.addEventListener('abort',detach,{once:true});
      if(peer.signal?.aborted){detach();return;}
      timer=setInterval(()=>item.send(': heartbeat\n\n'),12000);timer.unref?.();
      item.send('data: change\n\n');
    },
    close(){if(closed)return;closed=true;unsubscribe();for(const item of [...peers])item.close();},
  };
}
export function boardHandler(ctx,store,execution=new BoardExecution(ctx,store),watch=null,usage=null,handoffs=new HandoffResources(ctx,execution)){
  return async(req,res,peer)=>{
    try {
      const origin=localOrigin(ctx,req);
      if(!owned(peer)||!origin)throw error(403,'任务看板只允许通过本机回环地址访问');
      const u=new URL(req.url,'http://local.invalid'), p=u.pathname;
      const wid=u.searchParams.get('workspace')||'';
      if(p==='/studio-taskboard-api/watch'&&req.method==='GET'){
        // Custom header prevents simple cross-site requests from consuming
        // stream slots. The private Desktop forwarder removes Origin, but
        // same-origin browser fetches may also omit it for a GET.
        if(req.headers['x-board-watch']!=='local'||
          (req.headers.origin!==undefined&&req.headers.origin!==origin)||
          (req.headers['sec-fetch-site']!==undefined&&req.headers['sec-fetch-site']!=='same-origin'))
          throw error(403,'实时通知仅允许来自本实例页面。');
        if(!watch)throw error(503,'实时通知暂不可用。');
        return watch.open(req,res,peer);
      }
      if(p==='/studio-taskboard-api/analytics'){
        if(req.method!=='GET')throw error(405,'仅支持读取详细统计。');
        if(req.headers['x-board-analytics']!=='local'||
          (req.headers.origin!==undefined&&req.headers.origin!==origin)||
          (req.headers['sec-fetch-site']!==undefined&&req.headers['sec-fetch-site']!=='same-origin'))
          throw error(403,'详细统计仅允许来自本实例页面。');
        const days=u.searchParams.getAll('day'),day=days[0];
        const now=typeof usage?.clock==='function'?usage.clock():Date.now();
        if(days.length>1||day!==undefined&&!validAnalyticsDay(day,now))
          throw error(400,'统计日期必须是热力图范围内的有效日期。');
        // Lazily fold only for the authenticated local statistics panel.
        // A failed optional detail projection cannot affect board operations.
        const unavailable=()=>({...unavailableUsage(now),analytics:{status:'unavailable',
          periods:{today:null,total:null},days:[],...(day===undefined?{}:{selectedDay:{day,usage:null,details:null,status:'unknown'}})}});
        try{return json(res,200,usage?usage.readAnalytics(day):unavailable());}
        catch{return json(res,200,unavailable());}
      }
      if(p==='/studio-taskboard-api/usage'){
        if(req.method!=='GET')throw error(405,'仅支持读取 Token 用量。');
        if((req.headers.origin!==undefined&&req.headers.origin!==origin)||
          (req.headers['sec-fetch-site']!==undefined&&req.headers['sec-fetch-site']!=='same-origin'))
          throw error(403,'Token 用量仅允许来自本实例页面。');
        // Independent of workspace selection and card revisions. A failed
        // optional usage meter must never block ordinary task operations.
        try{return json(res,200,usage?usage.read():unavailableUsage());}
        catch{return json(res,200,unavailableUsage());}
      }
      if(p==='/studio-taskboard-api/state'&&req.method==='GET'){
        await execution.synchronize(wid);
        // The actual metadata is captured after passive proof reconciliation.
        const projects=ctx.workspaceRegistry.list(), workspaces=projects.map(w=>({id:w.id,title:w.title}));
        const byWorkspace=new Map(workspaces.map(w=>[w.id,w]));
        const scoped=wid?[workspaceOf(ctx,wid)]:projects;
        const bindings=sessionBindings(store);
        const sessions=scoped.flatMap(w=>sessionRows(ctx,w).map(session=>({...session,...bindingDetails(bindings,session.id),workspaceId:w.id})));
        const known=u.searchParams.get('known');
        if(known&&/^[0-9a-f]{64}$/.test(known)){
          const compact=stateRevision(wid,workspaces,sessions,store.revisionRows(wid||undefined));
          if(known===compact)return json(res,200,{unchanged:true,revision:compact});
        }
        const cards=(wid?store.list(wid):store.listAll()).map(card=>{
          const workspaceId=wid||card.workspaceId,w=byWorkspace.get(workspaceId);
          return {...card,workspaceId,workspaceTitle:w?.title??('已移除的工作区 · '+String(workspaceId).slice(0,12)),workspaceAvailable:Boolean(w),sessionShared:!!card.sessionId&&(bindings.get(card.sessionId)?.length??0)>1};
        });
        // Recompute from the actual returned snapshot: an external SQLite
        // writer may have committed between the compact read and list().
        const revision=stateRevision(wid,workspaces,sessions,cards.map(c=>[c.workspaceId,c.id,c.version]));
        return json(res,200,{workspace:wid,workspaces,sessions,cards,revision});
      }
      const projects=ctx.workspaceRegistry.list(), byWorkspace=new Map(projects.map(w=>[w.id,w]));
      const decorate=(card,workspaceId=card.workspaceId)=>{
        const w=byWorkspace.get(workspaceId);
        return {...card,workspaceId,workspaceTitle:w?.title??('已移除的工作区 · '+String(workspaceId).slice(0,12)),workspaceAvailable:Boolean(w),
          sessionShared:!!card.sessionId&&!store.sessionLinkUnique(workspaceId,card.id,card.sessionId)};
      };
      const handoff=/^\/studio-taskboard-api\/cards\/([\w-]+)\/(handoffs|handoff-image|handoff-open)$/.exec(p);
      if(handoff){
        if(!wid)throw error(400,'请明确选择工作区。');
        const w=workspaceOf(ctx,wid),[,id,op]=handoff;
        // Owner-only task content/media retrieval also requires explicit
        // local same-origin intent. Browser image src is never an entry;
        // the frontend fetches authenticated bounded raster bytes.
        try{
          if(op==='handoff-open'){
            if(req.method!=='POST')throw error(405,'仅支持明确打开原会话呈现文件。');
            if(!mutationSourceAllowed(ctx,req,origin,peer))throw error(403,'打开文件仅允许来自本实例的页面。');
            const b=await bodyOf(req);
            if(Object.keys(b).length!==1||typeof b.resourceId!=='string')throw error(400,'资源请求无效。');
            return json(res,200,await handoffs.open(w.id,id,b.resourceId,peer.signal));
          }
          if(req.method!=='GET')throw error(405,'仅支持读取原会话交接。');
          if(req.headers['x-board-handoff']!=='local'||
            (req.headers.origin!==undefined&&req.headers.origin!==origin)||
            (req.headers['sec-fetch-site']!==undefined&&req.headers['sec-fetch-site']!=='same-origin'))
            throw error(403,'原会话交接仅允许来自本实例页面。');
          if(op==='handoffs')return json(res,200,await handoffs.page(w.id,id,u.searchParams,peer.signal));
          const result=await handoffs.image(w.id,id,u.searchParams.get('resource'),peer.signal);
          res.writeHead(200,{'Content-Type':result.mediaType,'Content-Length':String(result.bytes.length),
            'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
            'Cross-Origin-Resource-Policy':'same-origin','Content-Security-Policy':"sandbox; default-src 'none'"});
          return res.end(result.bytes);
        }catch(e){
          // Never disclose provider path/errors or raw session log details.
          if(Number.isSafeInteger(e?.status)&&e.status>=400&&e.status<500)throw e;
          throw error(503,'原会话内容或图片暂不可用，请打开原会话查看。');
        }
      }
      const detail=/^\/studio-taskboard-api\/cards\/([\w-]+)\/detail$/.exec(p);
      if(detail&&req.method==='GET'){
        if(!wid)throw error(400,'请明确选择工作区。');
        const w=workspaceOf(ctx,wid);
        return json(res,200,decorate(await execution.detail(w.id,detail[1]),w.id));
      }
      if(!['POST','PATCH','DELETE'].includes(req.method))throw error(405,'不支持此操作');
      if(!mutationSourceAllowed(ctx,req,origin,peer))throw error(403,'写入仅允许来自本实例的页面');
      if(!wid||!u.searchParams.has('workspace'))throw error(400,'请明确选择工作区。');
      const w=workspaceOf(ctx,wid), body=await bodyOf(req);
      const start=/^\/studio-taskboard-api\/cards\/([\w-]+)\/start$/.exec(p);
      if(start&&req.method==='POST')return json(res,200,decorate(await execution.start(w.id,start[1],body),w.id));
      const operation=/^\/studio-taskboard-api\/cards\/([\w-]+)\/(rework|cancel|comments|intervention)$/.exec(p);
      if(operation&&req.method==='POST'){
        const [,id,op]=operation;
        // Old annotation rows remain readable. A stale previous client must
        // not silently save standalone comments or trigger an unapproved
        // real model call: only explicit feedback on the rework endpoint sends.
        if(op==='comments')throw error(409,'请在待验收任务的交接记录中填写修改意见并明确发送返工。');
        if(op==='intervention')throw error(409,'本版本暂停人工介入标记；原有历史仍保留。');
        const card=op==='rework'?await execution.rework(w.id,id,body):await execution.cancel(w.id,id,body);
        return json(res,200,decorate(card,w.id));
      }
      if(body.sessionId!=null&&!sessionRows(ctx,w).some(s=>s.id===body.sessionId))throw error(400,'关联的会话不属于当前工作区，或已归档。');
      if(p==='/studio-taskboard-api/cards'&&req.method==='POST'){
        const track=await sessionBaseline(ctx,body.sessionId);
        return json(res,201,decorate(store.create(w.id,body,track),w.id));
      }
      const m=/^\/studio-taskboard-api\/cards\/([\w-]+)$/.exec(p);
      if(!m)throw error(404,'未找到该接口');
      if(req.method==='PATCH'){
        // Recheck a prior-plugin review before approval. If a genuine native
        // continued question is found, its CAS changes the version, so the
        // stale owner's approval cannot skip unresolved work.
        if(body.status==='done'&&typeof execution.refreshReview==='function')await execution.refreshReview(w.id,m[1]);
        const current=store.list(w.id).find(c=>c.id===m[1]);
        if(current&&Object.hasOwn(body,'sessionId')&&body.sessionId!==current.sessionId&&typeof execution.verifySharedIdle==='function')
          await execution.verifySharedIdle({...current,workspaceId:w.id});
        const track=Object.hasOwn(body,'sessionId')&&body.sessionId!==current?.sessionId?await sessionBaseline(ctx,body.sessionId):undefined;
        return json(res,200,decorate(store.update(w.id,m[1],body,track),w.id));
      }
      if(req.method==='DELETE')return json(res,200,await execution.deleteTask(w.id,m[1],body));
      throw error(405,'不支持此操作');
    }catch(e){const s=Number(e.status)||500;json(res,s,s===500?{error:'看板服务暂不可用，请查看本机终端。'}:{error:e.message});if(s===500)ctx.logger.warn('Board request failed: '+e.message);}
  };
}
export function linkedTaskView(store,workspaceId,sessionId){
  return store.list(workspaceId).filter(c=>c.sessionId===sessionId)
    .map(({id,title,executionPrompt,status,version,checklist})=>({id,title,executionPrompt,status,version,checklist}));
}
function locate(ctx,sid){
  return sid&&ctx.workspaceRegistry.list().find(w=>w.sessionIds.includes(sid));
}
const output={schema:{type:'string'},render:(_args,s)=>[{type:'text',text:s}]};
// Package identity changes, not the data namespace. DSH's own profile
// manifest is authoritative for installed and selected bundle names. Check
// startup layers too: a runtime can still contain an earlier bundle after
// a manifest edit. Do not open the board DB while another version could own it.
export async function checkRenameProfile(profileContext){
  let profile,manifest;
  try {
    profile=await realpath(profileContext.dir);
    manifest=JSON.parse(await readFile(path.join(profile,'package.json'),'utf8'));
    if(!manifest||typeof manifest!=='object'||Array.isArray(manifest)||
      !manifest.dependencies||typeof manifest.dependencies!=='object'||Array.isArray(manifest.dependencies))
      return {ready:false,reason:PROFILE_UNCONFIRMED};
    const selected=manifest.dsh?.profile?.bundles;
    const started=profileContext.startedBundles;
    if((selected!==undefined&&(!Array.isArray(selected)||selected.some(x=>typeof x!=='string')))||
      (started!==undefined&&(!started||typeof started==='string'||typeof started[Symbol.iterator]!=='function')))
      return {ready:false,reason:PROFILE_UNCONFIRMED};
    if(Object.hasOwn(manifest.dependencies,LEGACY_PACKAGE)||
      selected?.includes(LEGACY_PACKAGE)||
      (started!==undefined&&[...started].includes(LEGACY_PACKAGE)))
      return {ready:false,reason:RENAME_BLOCKED};
    return {ready:true,profile};
  }catch{return {ready:false,reason:PROFILE_UNCONFIRMED};}
}
export async function apply(ctx){
  if(!SUPPORTED_DSH.has(ctx.profileContext.runtimeVersion))throw Error('任务看板仅支持已验证的 DSH 0.4.0-rc.1 和 0.4.0-rc.2。');
  // The new name can be present side-by-side at the package-manager level.
  // Expose only an independent, owner-local status endpoint if the old one
  // remains installed/started; old routes, tools and data are left alone.
  const admission=await checkRenameProfile(ctx.profileContext);
  const packageStatus=admission.ready?{ready:true}:{ready:false,reason:admission.reason};
  ctx.effect(()=>ctx.webServer.register({kind:'exact',path:'/dsh-taskboard-package-status',auth:'required',handler:async(req,res,peer)=>{
    if(!owned(peer)||!localOrigin(ctx,req))return json(res,403,{error:'任务看板只允许通过本机回环地址访问'});
    if(req.method!=='GET')return json(res,405,{error:'仅支持读取'});
    return json(res,200,packageStatus);
  }}),'taskboard renamed package status');
  if(!admission.ready){ctx.logger.warn(admission.reason);return;}
  // Keep the exact pre-rename directory in the same profile. Never scan
  // unrelated plugin directories, including any other dsh-taskboard plugin.
  const dir=path.join(admission.profile,'taskboard-studio-data');
  await mkdir(dir,{recursive:true,mode:0o700});
  if((await lstat(dir)).isSymbolicLink()||await realpath(dir)!==dir)throw Error('看板数据路径不能是符号链接。');
  // A package reinstall must retain the existing database.
  const store=new BoardStore(dir);
  const execution=new BoardExecution(ctx,store),watch=createBoardWatch(store),usage=new UsageMonitor(ctx,dir),handoffs=new HandoffResources(ctx,execution);
  ctx.effect(()=>()=>{handoffs.close();usage.close();watch.close();execution.close();store.close();},'studio: execution and database');
  ctx.effect(()=>ctx.webServer.register({kind:'prefix',path:'/studio-taskboard-api',auth:'required',handler:boardHandler(ctx,store,execution,watch,usage,handoffs)}),'studio: owner API');
  ctx.effect(()=>ctx.webServer.register({kind:'prefix',path:'/studio-taskboard',auth:'required',handler:async(req,res,peer)=>{
    if(!owned(peer)||!localOrigin(ctx,req))return json(res,403,{error:'任务看板只允许通过本机回环地址访问'});
    if(!['GET','HEAD'].includes(req.method))return json(res,405,{error:'仅支持读取'});
    const p=new URL(req.url,'http://local.invalid').pathname;
    if(p==='/studio-taskboard'){res.writeHead(302,{Location:'/studio-taskboard/index.html'});return res.end();}
    const file=files.get(p);if(!file)return json(res,404,{error:'资源不存在'});
    const raw=await readFile(path.join(here,'public',file));
    res.writeHead(200,{'Content-Type':mime[file.split('.').pop()],'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"});
    res.end(req.method==='HEAD'?null:raw);
  }}),'studio: board page');
  ctx.on('session/event',(session,event)=>{
    try{execution.onSessionEvent(session,event);}catch{/* a stale observer must not interrupt DSH */}
  },{global:true});
  ctx.on('session/created',()=>usage.noteLifecycle(),{global:true});
  ctx.on('session/disposed',()=>usage.noteLifecycle(),{global:true});
  ctx.on('agent/inbox/claimed',payload=>{try{execution.onClaim(payload);}catch{}},{global:true});
  ctx.on('agent/inbox/discarded',payload=>{try{execution.onDiscard(payload);}catch{}},{global:true});
  ctx.on('agent/status',payload=>{try{execution.onAgentStatus(payload);}catch{}},{global:true});
  ctx.on('agent/paused',payload=>{try{execution.onPause(payload);}catch{}},{global:true});
  ctx.on('agent/resumed',payload=>{try{execution.onResume(payload);}catch{}},{global:true});
  ctx.tools.register(defineTool({name:'studio_my_cards',host:'independent',description:'Read task cards explicitly linked to your current DSH session. Does not list other sessions or workspaces.',parameters:{},output,isConcurrencySafe:()=>true,execute:async(_args,exec)=>{
    const id=exec.agent?.session?.id,w=locate(ctx,id);
    return JSON.stringify(w?linkedTaskView(store,w.id,id):[]);
  }}));
  ctx.tools.register(defineTool({name:'studio_submit_review',host:'independent',description:'Record concise review evidence for your own linked task. Actual DSH turn completion drives review; cannot complete or change an execution status.',parameters:{id:{type:'string',required:true},version:{type:'integer',required:true},note:{type:'string',required:true}},output,isConcurrencySafe:()=>false,execute:async(args,exec)=>{
    const sid=exec.agent?.session?.id,w=locate(ctx,sid),c=w&&store.list(w.id).find(c=>c.id===args.id&&c.sessionId===sid);
    if(!c)throw Error('Card is not linked to this session.');
    const row=store.submitForReview(w.id,c.id,{version:args.version,note:args.note});return JSON.stringify({id:row.id,status:row.status,version:row.version});
  }}));
}
