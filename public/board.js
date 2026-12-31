// The iframe owns only board state. Session actions are explicit, same-origin
// messages to Harness. Only explicit start, retry, recovery or pending-to-doing starts execution.
const el = id => document.getElementById(id);
const node = (tag, cls = '', text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}
function btn(label, cls, action, mark) {
  const n = node('button', cls);
  n.type = 'button';
  if (mark) n.append(icon(mark));
  n.append(document.createTextNode(label));
  n.addEventListener('click', action);
  return n;
}
const stages = {
  todo:   {label:'待办', next:'doing', action:'开始执行', accepts:['doing'], empty:'暂无待办任务'},
  doing:  {label:'进行中', next:'review', action:'提交验收', accepts:['todo','review'], empty:'暂无进行中的任务'},
  review: {label:'待验收', next:'done', action:'人工验收', accepts:['doing','done'], empty:'暂无待验收任务'},
  done:   {label:'已完成', next:'todo', action:'重新打开', accepts:['todo'], empty:'暂无已完成任务'}
};
const insideHarness = window.parent !== window;
let data = {cards:[],sessions:[],workspaces:[]};
// A default empty object is not an authoritative empty board. Once a complete
// state snapshot has been received, keep it visible through transient failures.
// `loaded` remains the separate freshness/write guard; no stale write is allowed.
let hasSnapshot = false;
let loading = true, loaded = false, changing = false, current = null, initial = '', conflict = false;
let newProjectToken=null, editorGeneration=0, pendingProjectSelection=null;
let drag = null, refreshTicket = 0, readFlight = null, revision = '', snapshotSignature = '';
let syncError = '', syncFailures = 0, syncTimer = null, syncDue = Infinity;
let watchController = null, watchTimer = null, watchFailures = 0, pointerHeld = false, pageSuspended = false;
const laneNodes = new Map();
const visiblePage = () => !pageSuspended && document.visibilityState === 'visible';
const expandedCards = new Set();
const cardKey = c => JSON.stringify([c.workspaceId,c.id]);
let detailRef = null, detailSignature = '', suppressClickUntil = 0, suppressClickKey = '', checklistSaving = false;
const detailCard = () => detailRef && data.cards.find(c => c.id === detailRef.id && c.workspaceId === detailRef.workspaceId);
const deleting = c => ['pending','uncertain'].includes(c?.deletion?.phase);
const nativeWaitKinds=new Set(['live','continued','running','uncertain']);
const shared=c=>c?.sessionShared===true;
const sharedHint='此会话同时关联多张旧任务卡，不能判断该归到哪张卡。请解除尚未执行的重复关联，或在确认执行已结束后仅删除多余的卡片；会话不会被删除。';
const scopedProgress=c=>c?.execution?.sessionProgress?.scope==='session'?c.execution.sessionProgress:null;
const nativeOnlyCycle=c=>c?.execution?.kind==='observed'||(!!scopedProgress(c)&&scopedProgress(c).startTurn!==c.execution.turn);
const openQuestion=q=>q&&(q.state==='open'||q.state==='continued');
function nativeWait(c) {
  if(shared(c))return null;
  const p=scopedProgress(c);
  // A session-wide running/queued projection also covers ordinary conversation.
  // Do not resurrect a stale native question from a previous attempt.
  if(p)return ['live','continued','uncertain'].includes(p.kind)||
    Array.isArray(p.questions)&&p.questions.some(openQuestion)?p:null;
  const old=c?.execution?.nativeWait;
  return nativeWaitKinds.has(old?.kind)?old:null;
}
const awaitingNative=c=>!shared(c)&&(!!nativeWait(c)||c?.execution?.phase==='waiting');
const nativeQuestions=c=>Array.isArray(nativeWait(c)?.questions)?nativeWait(c).questions.filter(openQuestion):[];
const canCancel=c=> {
  if(!editable(c)||shared(c)||deleting(c))return false;
  const p=scopedProgress(c);
  if(p)return !!c.sessionId && ['live','running'].includes(p.kind) && Number.isSafeInteger(p.currentTurn) &&
    p.currentTurn>=0 && ['submitted','waiting','running'].includes(c.execution.phase);
  const wait=nativeWait(c),exec=c.execution;
  if(exec?.kind==='observed')return false;
  // The generic cancellation API targets the original bound task turn. A
  // continued question between turns or a later native reply turn is not it.
  if(wait&&(!['live','running'].includes(wait.kind)||!Number.isSafeInteger(wait.currentTurn)||wait.currentTurn!==exec.turn))return false;
  return ['submitted','running','waiting'].includes(exec?.phase)||exec?.phase==='uncertain'&&!!c.sessionId;
};
let catalog = {groups:[], defaultSelection:null, unavailableReason:''}, catalogReady = false;
let dispatching = null, bridgeError = '';
const phaseLabels = {preparing:'正在启动',submitted:'等待执行',running:'执行中',waiting:'等待用户回复',failed:'执行失败',canceled:'已取消',finished:'待验收',uncertain:'需要核验'};
function phaseLabel(c, phase) {
  if (phase==='running' && scopedProgress(c)?.kind==='queued') return '会话已排队';
  if (phase === 'finished') return c.status === 'done' ? '已验收' : c.status === 'review' ? '待验收' : '上次执行结束';
  return phaseLabels[phase];
}
const activePhases = new Set(['preparing','submitted','running','waiting','uncertain']);
const active = c => activePhases.has(c?.execution?.phase)||!!nativeWait(c);
const blockedFields = c => !!c && (!editable(c) || c.status === 'done' || active(c) || deleting(c));
const isPending = c => !!dispatching && c?.id === dispatching.cardId && c?.workspaceId === dispatching.workspaceId;
const deleteBlockedExecution = c => active(c) || c?.status==='doing'&&!c.execution;
const canDelete = c => editable(c) && !deleteBlockedExecution(c) && !isPending(c);
function canRework(c) {
  if (!editable(c) || shared(c) || deleting(c) || nativeWait(c) || !c.sessionId || !scopedSessions(c.workspaceId).some(s=>s.id===c.sessionId)) return false;
  const phase=c.execution?.phase;
  if (phase==='finished' && c.execution.sessionId!==c.sessionId) return false;
  return c.status==='review' && (!phase||phase==='finished') ||
    ['todo','doing'].includes(c.status) && phase==='finished';
}
function executionAction(c) {
  if (!editable(c) || shared(c) || deleting(c) || nativeWait(c) || c.status !== 'todo' && c.status !== 'doing') return null;
  const phase = c.execution?.phase;
  if (!phase) return {label:'开始执行'};
  if (phase === 'finished') return {label:c.status==='todo'?'开始执行':'填写修改意见',rework:true};
  if (nativeOnlyCycle(c)) return null; // A native round has no board request to replay.
  if (phase === 'failed' || phase === 'canceled') return {label:'重试执行',retry:true};
  if (phase === 'preparing' || phase === 'uncertain') return {label:'恢复核验',resume:true};
  return null;
}
function allowedTargets(c) {
  if (!editable(c) || shared(c) || active(c) || deleting(c)) return [];
  return (stages[c.status]?.accepts || []).filter(status =>
    !(c.execution && c.status === 'doing' && status === 'review') &&
    !(c.status==='todo'&&status==='doing'&&!executionAction(c)));
}
const modelValue = selection => selection ? JSON.stringify([selection.provider,selection.model]) : '';
function catalogModel(selection) {
  return catalog.groups.find(g => g.id === selection?.provider)?.models?.find(m => m.id === selection?.model);
}
function modelLabel(selection) {
  if (!selection) return 'DSH 默认模型';
  const group = catalog.groups.find(g => g.id === selection.provider), m = catalogModel(selection);
  const effort = m?.reasoning?.levels?.find(l => l.effort === selection.reasoningEffort);
  return (group?.title || selection.provider) + ' / ' + (m?.title || selection.model) +
    (selection.reasoningEffort ? ' · ' + (effort?.label || selection.reasoningEffort) : '');
}
function selectedModel() {
  const key = el('model').value;
  if (!key) return null;
  let provider, model;
  try { [provider,model] = JSON.parse(key); } catch { return null; }
  return {provider,model,...(el('reasoning').value ? {reasoningEffort:el('reasoning').value} : {})};
}
function updateEffort(selection) {
  const reason = selection && catalogModel(selection)?.reasoning;
  const levels = Array.isArray(reason?.levels) ? reason.levels : [];
  const defaultLabel = levels.find(l => l.effort === reason?.defaultEffort)?.label || reason?.defaultEffort;
  const previous = selection?.reasoningEffort;
  const opts = [selectOption('','模型默认' + (defaultLabel ? '（' + defaultLabel + '）' : ''))];
  for (const level of levels) opts.push(selectOption(level.effort,level.label || level.effort));
  if (previous && !levels.some(l => l.effort === previous)) opts.push(selectOption(previous,previous+'（当前不可用）'));
  el('reasoning').replaceChildren(...opts); el('reasoning').value = previous || '';
  el('effort-field').hidden = !levels.length && !previous;
  const configured = catalog.defaultSelection;
  let hint = !selection ? '新会话使用 DSH 默认模型'+(configured ? '（'+modelLabel(configured)+'）' : '')+'；已有会话保留其模型选择。' :
    !catalogModel(selection) && catalogReady ? '此模型当前不在 DSH 可用目录中，请重新选择后执行。' :
    previous && !levels.some(l => l.effort === previous) && catalogReady ? '此思考强度当前不受支持，请重新选择后执行。' :
    '执行时使用这里保存的模型和思考强度。';
  if (!catalogReady) hint += insideHarness ? ' 正在读取可用模型。' : ' 请在 DSH 主区打开看板以读取模型。';
  if (catalog.unavailableReason) hint += ' ' + catalog.unavailableReason;
  el('model-hint').textContent = hint + ' 创建任务本身不会调用模型。';
}
function renderModels(selection) {
  const list = [selectOption('','使用 DSH 默认模型')];
  for (const group of catalog.groups) {
    const g = node('optgroup'); g.label = group.title || group.id;
    for (const m of group.models || []) g.append(selectOption(modelValue({provider:group.id,model:m.id}),m.title || m.id));
    if (g.children.length) list.push(g);
  }
  if (selection && !catalogModel(selection)) list.push(selectOption(modelValue(selection),modelLabel(selection)+(catalogReady ? '（当前不可用）' : '')));
  el('model').replaceChildren(...list);
  el('model').value = modelValue(selection); updateEffort(selection);
  el('model').disabled = el('reasoning').disabled = blockedFields(current);
  el('refresh-models').disabled = !insideHarness;
}
function requestModels() {
  if (insideHarness) window.parent.postMessage({type:'board-models-request'},location.origin);
}
const projectExists = id => data.workspaces.some(w => w.id === id);
const editable = c => Boolean(c?.workspaceAvailable && projectExists(c.workspaceId));
const workspaceTitle = c => c.workspaceTitle || data.workspaces.find(w => w.id === c.workspaceId)?.title || c.workspaceId || '未知项目';
const editorWorkspace = () => current ? current.workspaceId : el('workspace').value;
const scopedSessions = wid => data.sessions.filter(s => s.workspaceId === wid);
const titleFocus = (id, wid, preventScroll=false) => [...document.querySelectorAll('.card-title')].find(b => {
  const d = b.closest('.card').dataset;
  return d.id === id && d.workspace === wid;
})?.focus({preventScroll});
const selectOption = (value, label) => new Option(label, value);
const notify = message => { el('announce').textContent = message; };
function notice(where, message = '') {
  const n = el(where);
  n.textContent = message;
  n.hidden = !message;
}
function controlState() {
  el('new').disabled = !loaded || (!data.workspaces.length && !insideHarness) || loading || changing;
  el('new-project').hidden = !!current || !insideHarness;
  el('new-project').disabled = !loaded || loading || changing || !!current || !insideHarness;
  el('workspace').disabled = !!current || loading || changing || data.workspaces.length <= 1;
  const blocked = changing || loading || conflict || !loaded || (current && !editable(current));
  el('save').disabled = blocked || deleting(current) || !editorWorkspace() || !!pendingProjectSelection;
  el('delete').disabled = blocked || !canDelete(current);
  el('open-session').disabled = blocked || deleting(current);
  for (const b of document.querySelectorAll('.quick')) b.disabled = loading || changing || !loaded;
  el('lanes').setAttribute('aria-busy', String(loading || changing));
  controlDetail();
}
async function api(path, method = 'GET', body, workspaceId, readOptions) {
  const url = new URL('/studio-taskboard-api/' + path, location.origin);
  if (method !== 'GET' || workspaceId) {
    if (!workspaceId || !projectExists(workspaceId)) throw new Error('所属项目不可用，请刷新后重试。');
    url.searchParams.set('workspace', workspaceId);
  }
  const opts = {method, credentials:'same-origin', cache:'no-store'};
  if(readOptions?.signal)opts.signal=readOptions.signal;
  if(readOptions?.analytics===true&&path==='analytics'&&method==='GET'){
    opts.headers={'X-Board-Analytics':'local'};
    if(readOptions.day)url.searchParams.set('day',readOptions.day);
  }
  if(readOptions?.handoff===true&&method==='GET'){opts.headers={'X-Board-Handoff':'local'};opts.redirect='error';}
  if(readOptions?.known)url.searchParams.set('known',readOptions.known);
  if (body !== undefined) {
    opts.headers = {'Content-Type':'application/json','X-Board-Request':'local'};
    opts.body = JSON.stringify(body);
  }
  let res;
  try { res = await fetch(url, opts); } catch(err) { if(readOptions?.signal?.aborted)throw err; throw new Error('无法连接看板插件，请检查 DSH 服务。'); }
  const result = await res.json().catch(() => null);
  if (!res.ok) {
    const e = new Error(typeof result?.error === 'string' ? result.error : '请求失败（HTTP ' + res.status + '）。');
    e.status = res.status;
    throw e;
  }
  if (result === null && method === 'GET') throw new Error('服务未返回看板数据，请检查连接。');
  return result;
}
// Passive owner-only usage. Maintain a separate, single-flight read so that a
// failed meter cannot disable a task, invalidate a draft or redraw a column.
// Token counts always use decimal English/SI-style abbreviations, independent
// of the Chinese locale. Round across unit boundaries rather than "1000k".
const tokenInteger=n=>Number.isSafeInteger(n)&&n>=0;
const tokenExact=new Intl.NumberFormat('en-US');
const tokenMantissa=new Intl.NumberFormat('en-US',{useGrouping:false,maximumFractionDigits:1});
function tokenCompact(n){
  if(!tokenInteger(n))return '—';
  if(n<1000)return String(n);
  const units=['k','M','B'],scales=[1e3,1e6,1e9];let i=0;
  while(i<units.length-1&&Math.round(n/scales[i]*10)>=10000)i++;
  return tokenMantissa.format(n/scales[i])+units[i];
}
const tokenWithExact=n=>tokenInteger(n)?tokenCompact(n)+' Token'+(n>=1000?'（'+tokenExact.format(n)+'）':''):'—';
let usageSnapshot=null;
const usageMeter = (() => {
  const exact = tokenExact, integer = tokenInteger;
  const format = (n,short=false) => integer(n) ? (short?tokenCompact(n):exact.format(n)) : '—';
  const line = (id,text) => { const e=el(id); if(e.textContent!==text)e.textContent=text; };
  let timer=null, controller=null, signature='', failures=0, lastRead=-Infinity;
  function display(value) {
    const u=value?.scope==='retained-profile-sessions' && ['loading','ready','partial','unavailable'].includes(value.status) ? value : null;
    usageSnapshot=u;
    const next=JSON.stringify(u);
    if(next===signature)return;
    signature=next;
    const status=u?.status||'unavailable', usable=status!=='unavailable';
    const today=usable&&integer(u?.today?.totalTokens)?u.today:null,n=today?.totalTokens;
    const limited=status==='partial'||today&&(today.missingCalls>0||today.incompleteCalls>0);
    const notes=[];
    if(!usable)notes.push('暂不可用');
    else if(status==='loading')notes.push('统计中');
    else if(limited)notes.push('部分记录');
    if(today?.missingCalls>0)notes.push('缺失 '+format(today.missingCalls)+' 次用量记录');
    if(today?.incompleteCalls>0)notes.push(format(today.incompleteCalls)+' 次用量记录不完整');
    const detail=(integer(n)?format(n)+' Token':'用量未报告')+(notes.length?'（'+notes.join('；')+'）':'');
    line('usage-today',format(n,true));
    el('usage-today').title=detail;
    const summary='Token 用量：今日 '+detail;
    const button=el('token-usage');
    button.title=summary;
    button.setAttribute('aria-label',summary+'，查看明细');
  }
  function schedule(ms) {
    if(!visiblePage()||controller)return;
    clearTimeout(timer);
    timer=setTimeout(read,ms);
  }
  async function read() {
    timer=null;
    if(!visiblePage()||controller)return;
    const own=controller=new AbortController();lastRead=performance.now();
    const timeout=setTimeout(()=>own.abort(),12000);
    try {
      const value=await api('usage','GET',undefined,undefined,{signal:own.signal});
      if(controller!==own||!visiblePage())return;
      display(value);failures=value?.status==='unavailable'?Math.min(failures+1,4):0;
    }catch{
      if(controller!==own||!visiblePage())return;
      display(null);failures=Math.min(failures+1,4);
    }finally{
      clearTimeout(timeout);
      if(controller===own){controller=null;schedule(Math.min(30000,2000*2**failures));}
    }
  }
  return { resume(){schedule(Math.max(0,250-(performance.now()-lastRead)));},
    pause(){clearTimeout(timer);timer=null;const c=controller;controller=null;c?.abort();lastRead=-Infinity;} };
})();

// This independent, passive analysis panel never participates in board/card
// synchronization or model dispatch. Its expensive journal view is fetched
// only while the native modal is open and the page visible.
const analyticsPanel=(()=>{
  const dialog=el('token-usage-info'), body=dialog.querySelector('.analytics-body');
  const exact=tokenExact;
  const dec=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1});
  const count=n=>Number.isSafeInteger(n)&&n>=0, measure=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
  const fmt=(n,small=false)=>count(n)?(small?tokenCompact(n):exact.format(n)):'—';
  const duration=ms=>{
    if(!measure(ms))return '—';
    if(ms===0)return '0 秒';
    if(ms<1000)return '<1 秒';
    const sec=Math.floor(ms/1000),min=Math.floor(sec/60),hour=Math.floor(min/60);
    return [hour?hour+' 小时':'',min%60?min%60+' 分':'',sec%60||!hour&&!min?sec%60+' 秒':''].filter(Boolean).join(' ');
  };
  const shortDuration=ms=>{
    if(!measure(ms))return '—';
    if(ms===0)return '0s';
    if(ms<1000)return '<1s';
    const sec=Math.floor(ms/1000),min=Math.floor(sec/60),h=Math.floor(min/60);
    return h?h+'h'+(min%60?' '+min%60+'m':''):min?min+'m'+(sec%60?' '+sec%60+'s':''):sec+'s';
  };
  const comp=[
    ['systemPrompt','系统提示词',1],['toolDefinitions','工具定义',2],['userMessage','用户消息',3],
    ['injectedContent','注入内容',4],['skillInjection','技能注入',5],['toolCall','工具调用',6],
    ['modelReasoning','模型思考',7],['modelReply','模型回复',8],['unattributed','未归类',9]
  ];
  const times=[
    ['modelWait','模型等待',7,'timedModelCalls'],['modelReasoning','模型思考',1,'reasoningBlocks'],
    ['modelReply','模型回复',8,'replyBlocks'],['toolArguments','工具参数',2,'argumentBlocks'],
    ['toolExecution','工具执行',6,'timedToolCalls'],['other','其他开销',9,null]
  ];
  let period='today',timer=null,controller=null,failures=0,last=null,signature='',heatSignature='',heatDay='';
  let phase='loading',selectedDay='',selectionReady=false;
  const range=()=>period==='today'?'今日':period==='total'?'累计':selectedDay;
  const activeHeatDay=value=>period==='date'?selectedDay:period==='today'?(value?.day||usageSnapshot?.day||''):'';
  function markHeatSelection(value){
    const active=activeHeatDay(value);
    for(const b of el('analytics-heatmap').querySelectorAll('.heat-day')){
      const pressed=String(b.dataset.day===active);
      if(b.getAttribute('aria-pressed')!==pressed)b.setAttribute('aria-pressed',pressed);
    }
  }
  function selectDate(day){
    if(!validDay(day)||period==='date'&&selectedDay===day)return;
    // Keep the real calendar and existing today/total snapshots. Clear the
    // six historical views until the exact newly requested date arrives.
    period='date';selectedDay=day;selectionReady=false;phase='loading';failures=0;
    pause();paint(true);schedule(100);
  }
  const open=()=>dialog.open&&visiblePage();
  const text=(id,v)=>{if(el(id).textContent!==v)el(id).textContent=v;};
  const svg=(tag,attrs)=>{const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));return n;};
  function donut(id,entries,values,center,{timing=false,counts=null,estimated=false}={}){
    const card=el(id), read=key=>timing?(measure(values?.[key])?values[key]:null):(count(values?.[key])?values[key]:null);
    const denom=entries.reduce((sum,[key])=>sum+(read(key)??0),0);
    const wrap=node('div','chart-donut'), chart=svg('svg',{viewBox:'0 0 108 108','aria-hidden':'true'});
    chart.append(svg('circle',{class:'donut-track',cx:54,cy:54,r:44}));
    let offset=0;
    if(denom>0 && Number.isFinite(denom))for(const [key,,series] of entries){
      const v=read(key);
      if(!v)continue;
      const pct=v/denom*100;
      chart.append(svg('circle',{class:'donut-segment series-'+series,cx:54,cy:54,r:44,pathLength:100,
        'stroke-dasharray':pct+' '+Math.max(0,100-pct),'stroke-dashoffset':-offset}));
      offset+=pct;
    }
    const mid=node('div',timing?'chart-center timing-center':'chart-center token-center'),strong=node('strong','',center);
    mid.append(strong);
    // One centered line only. Keep full duration or compact token count
    // within the ring's inner diameter, including large values and narrow screens.
    mid.style.setProperty(timing?'--timing-font':'--token-font',Math.max(6,Math.min(18,Math.floor(110/Math.max(1,center.length))))+'px');
    wrap.append(chart,mid);const legend=node('ul','chart-legend');
    for(const [key,label,series,qty] of entries){
      const v=read(key),li=node('li',''),line=node('div','chart-label'),name=node('span','chart-name');
      const color=node('i','chart-swatch series-'+series);color.setAttribute('aria-hidden','true');name.append(color,document.createTextNode(label));
      const share=v!==null&&denom>0&&Number.isFinite(denom)?dec.format(v/denom*100)+'%':v===0&&denom===0?'0%':'—';
      line.append(name,node('span','chart-share',share));
      const value=timing?duration(v):(v===null?'—':(estimated?'≈':'')+fmt(v,true));
      const number=timing&&qty&&count(counts?.[qty])?' · '+fmt(counts[qty])+' 次':'';
      const amount=node('span','chart-amount',value+number+(timing&&qty&&!count(counts?.[qty])?' · 次数 —':''));
      amount.title=timing?duration(v)+number:v===null?'未获得数据':(estimated?'估算 ':'')+fmt(v)+' Token';
      li.append(line,amount);legend.append(li);
    }
    card.replaceChildren(wrap,legend);
  }
  function ranking(id,rows,kind,available,coveragePartial){
    const target=el(id),project=kind==='projects',scroll=target.scrollTop;
    const raw=Array.isArray(rows)?rows:[];
    // UI does not infer a count, token amount, or status from missing data.
    let items=raw.filter(r=>r&&typeof (r.name??r.title)==='string').map(r=>({
      name:!project&&(r.name??r.title)==='other'?(kind==='commands'?'其他 / 复合命令':'其他（汇总）'):(r.name??r.title),
      grouped:!project&&(r.name??r.title)==='other',sessions:count(r.sessions)?r.sessions:null,
      value:count(project?r.tokens:r.count)?(project?r.tokens:r.count):null,
      partial:r.status==='partial'||r.status==='unknown',status:r.status
    }));
    items.sort((a,b)=>(b.value??-1)-(a.value??-1)||a.name.localeCompare(b.name,'zh-CN'));
    const maximum=items.reduce((m,r)=>Math.max(m,r.value??0),0);
    const denominator=project?items.reduce((sum,r)=>sum+(r.value??0),0):maximum;
    const total=items.reduce((sum,r)=>sum+(r.value??0),0);
    const nouns={projects:'个项目',skills:'种技能',tools:'种工具',commands:'种程序'};
    const acts={skills:'次加载',tools:'次调用',commands:'次执行'};
    const incomplete=coveragePartial||items.some(r=>r.value===null||r.partial);
    const grouped=items.filter(r=>r.grouped).length;
    const names=grouped?'已列 '+fmt(items.length-grouped)+' '+nouns[kind]+' · 其他汇总':fmt(items.length)+' '+nouns[kind];
    text(id+'-summary',available?names+(project?' · 按已记录 Token 排序':' · '+(items.some(r=>r.value!==null)||!items.length&&!incomplete?fmt(total):'—')+' '+acts[kind])+(incomplete?'（部分）':''):'暂无可用统计');
    if(!items.length){target.replaceChildren(node('li','analytics-rank-empty',available&&!incomplete?'暂无记录':available?'部分记录未获得或暂未发现相关事件。':'统计尚未提供数据。'));return;}
    const lis=items.map((r,i)=>{
      const li=node('li','analytics-rank-row'),row=node('div','analytics-rank-line'),name=node('span','analytics-rank-name',r.name);
      name.title=r.name;
      const value=node('span','analytics-rank-value',r.value!==null?(project?fmt(r.value,true):'×'+fmt(r.value)):'—');
      value.title=r.value!==null?fmt(r.value)+(project?' Token':' 次'):'未获得数据';
      row.append(name,value);li.append(row);
      if(project)li.append(node('span','analytics-rank-sub',(r.sessions!==null?fmt(r.sessions)+' 个会话':'会话数 —')+(r.partial||r.value===null?' · 用量不完整':'')));
      if(r.value!==null && denominator>0&&Number.isFinite(denominator)){
        const progress=node('progress','analytics-rank-progress series-'+(i%9+1));progress.max=denominator;progress.value=r.value;
        progress.setAttribute('aria-label',project?r.name+' 占已知项目 Token 的比例':r.name+' 相对最大已记录次数');
        li.append(progress);
      }
      return li;
    });
    target.replaceChildren(...lis);
    // Independent rank list viewport; keep the owner's position through
    // passive snapshots, without moving the card header or other lists.
    target.scrollTop=scroll;
  }
  const dayMs=86400000;
  const validDay=key=>{
    if(typeof key!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(key))return null;
    const d=new Date(key+'T00:00:00Z');
    return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===key?d:null;
  };
  const keyOf=t=>new Date(t).toISOString().slice(0,10);
  function heatmap(value){
    const calendar=el('analytics-heatmap'), scroller=calendar.parentElement;
    const date=validDay(value?.day)||validDay(usageSnapshot?.day), raw=value?.analytics?.days;
    const next=JSON.stringify([date?.toISOString()||null,Array.isArray(raw)?raw:null]);
    if(next===heatSignature){markHeatSelection(value);return;}
    heatSignature=next;
    const focused=document.activeElement?.matches('#analytics-heatmap .heat-day')?document.activeElement.dataset.day:null;
    const x=scroller.scrollLeft;
    calendar.replaceChildren();
    if(!date){
      calendar.hidden=true;calendar.style.removeProperty('--heat-cols');
      text('analytics-heat-range','近 12 个月');el('analytics-heat-range').title='尚未取得统计日期。';
      calendar.setAttribute('aria-label','过去12个月每日 Token 用量；尚未取得统计日期。');
      text('analytics-heat-detail','尚未取得统计日期。');return;
    }
    calendar.hidden=false;
    const end=date.getTime(),yearBefore=new Date(end);yearBefore.setUTCFullYear(yearBefore.getUTCFullYear()-1);
    const start=yearBefore.getTime()+dayMs,lead=(new Date(start).getUTCDay()+6)%7;
    const weeks=Math.ceil(((end-start)/dayMs+1+lead)/7);
    const index=new Map();
    for(const r of Array.isArray(raw)?raw:[]){
      if(!validDay(r?.day)||!['ready','partial','unknown'].includes(r?.status)||index.has(r.day))continue;
      index.set(r.day,{status:r.status,tokens:count(r.tokens)?r.tokens:null});
    }
    const all=[];
    for(let t=start;t<=end;t+=dayMs){
      const day=keyOf(t),r=index.get(day);
      const status=r?.status==='partial'?'partial':r?.status==='ready'&&r.tokens!==null?'ready':'unknown';
      all.push({day,t,status,tokens:status==='unknown'?null:r?.tokens??null});
    }
    // A partial date's recorded amount is still a real amount. Give every
    // reported nonzero date the same scale; coverage remains in its label.
    const distribution=all.filter(r=>r.tokens!==null&&r.tokens>0).map(r=>r.tokens).sort((a,b)=>a-b);
    const quantiles=[.25,.5,.75].map(p=>distribution[Math.max(0,Math.ceil(p*distribution.length)-1)]);
    const totalReady=all.filter(r=>r.status==='ready').length;
    const totalPartial=all.filter(r=>r.status==='partial').length;
    text('analytics-heat-range',keyOf(start)+' 至 '+keyOf(end));
    const heatDescription=totalReady+' 天完整 · '+totalPartial+' 天部分 · '+(all.length-totalReady-totalPartial)+' 天未知。按已记录量（含部分日）统一四分位着色；方向键可浏览，点击或 Enter / Space 查看该日。';
    el('analytics-heat-range').title=heatDescription;
    calendar.setAttribute('aria-label','过去12个月每日 Token 用量；'+heatDescription);
    calendar.style.setProperty('--heat-cols',String(weeks));
    const place=(n,col,row)=>{n.style.gridColumn=String(col);n.style.gridRow=String(row);return n;};
    for(const [day,label] of [[0,'周一'],[2,'周三'],[4,'周五']])calendar.append(place(node('span','heat-weekday',label),1,day+2));
    const previousMonth=new Set();let labelCol=-10;
    for(let i=0;i<all.length;i++){
      const r=all[i],week=Math.floor((i+lead)/7),month=r.day.slice(0,7);
      if(!previousMonth.has(month)){
        previousMonth.add(month);
        // Prefer the next complete month over a one-or-two-week fragment
        // at the beginning of a rolling year (all date cells remain).
        if(i===0&&new Date(r.t).getUTCDate()>15)continue;
        // The first/last partial week can touch two months. Keep labels
        // legible instead of laying two month names over the same column.
        if(week-labelCol>=3){
          const label=node('span','heat-month',String(new Date(r.t).getUTCMonth()+1)+'月');label.title=month;
          calendar.append(place(label,week+2,1));labelCol=week;
        }
      }
    }
    if(!all.some(r=>r.day===heatDay))heatDay=keyOf(end);
    const labels=new Map(),buttons=[];
    const choose=(day,{focus=false}={})=>{
      if(!labels.has(day))return;
      heatDay=day;
      for(const btn of buttons)btn.tabIndex=btn.dataset.day===day?0:-1;
      text('analytics-heat-detail',labels.get(day));
      if(focus){const target=buttons.find(b=>b.dataset.day===day);target?.focus({preventScroll:true});target?.scrollIntoView({block:'nearest',inline:'nearest'});}
    };
    for(const [i,r] of all.entries()){
      const col=Math.floor((i+lead)/7)+2,row=(i+lead)%7+2;
      const level=r.tokens===null?'unknown':r.tokens===0?'0':String(1+quantiles.filter(q=>r.tokens>q).length);
      const label=r.day+'：'+(r.status==='unknown'?'未知（无完整统计）':r.status==='partial'?(r.tokens===null?'用量未报告':tokenWithExact(r.tokens))+'，部分记录':tokenWithExact(r.tokens));
      labels.set(r.day,label);
      const b=node('button','heat-day heat-'+level);b.type='button';b.dataset.day=r.day;b.dataset.status=r.status;b.dataset.level=level;
      b.title=label;b.setAttribute('aria-label',label);b.setAttribute('aria-pressed',String(r.day===activeHeatDay(value)));b.tabIndex=r.day===heatDay?0:-1;
      b.addEventListener('focus',()=>choose(r.day));
      b.addEventListener('pointerenter',()=>text('analytics-heat-detail',label));
      b.addEventListener('click',()=>{choose(r.day);selectDate(r.day);});
      b.addEventListener('keydown',e=>{
        const steps={ArrowLeft:-7,ArrowRight:7,ArrowUp:-1,ArrowDown:1,Home:-i,End:all.length-1-i};
        if(!Object.hasOwn(steps,e.key))return;
        e.preventDefault();const j=Math.max(0,Math.min(all.length-1,i+steps[e.key]));choose(all[j].day,{focus:true});
      });
      buttons.push(b);calendar.append(place(b,col,row));
    }
    choose(heatDay);scroller.scrollLeft=x;
    if(focused&&labels.has(focused)){
      choose(focused);buttons.find(b=>b.dataset.day===focused)?.focus({preventScroll:true});scroller.scrollLeft=x;
    }
  }
  function paint(force=false){
    if(!dialog.open)return;
    const value=last,analysis=value?.analytics;
    const next=JSON.stringify([period,selectedDay,selectionReady,phase,value]);
    if(!force&&next===signature)return;
    signature=next;
    const top=body.scrollTop;
    const selection=period==='date'&&selectionReady&&analysis?.selectedDay?.day===selectedDay?analysis.selectedDay:null;
    const p=period==='date'?selection?.details:analysis?.periods?.[period];
    const reported=period==='date'?selection?.usage:value?.[period];
    const partial=period==='date'?!selection||selection.status!=='ready'||analysis?.status==='loading'||analysis?.status==='unavailable':
      analysis?.status==='partial'||value?.status==='partial'||value?.status==='loading';
    el('analytics-date').hidden=period!=='date';
    text('analytics-date',period==='date'?selectedDay:'');
    el('analytics-today').setAttribute('aria-pressed',String(period==='today'));
    el('analytics-total').setAttribute('aria-pressed',String(period==='total'));
    const total=count(reported?.totalTokens)?reported.totalTokens:null;
    donut('analytics-composition',comp,p?.composition,fmt(total,true),{estimated:true});
    const compositionValue=el('analytics-composition').querySelector('.chart-center strong');
    compositionValue.title=total!==null?fmt(total)+' Token':'用量未报告';
    // Keep the precise value and selected scope accessible without rendering
    // the old visible subtitle inside the donut.
    const compositionLabel=range()+'实际 Token：'+compositionValue.title;
    compositionValue.setAttribute('aria-label',compositionLabel);
    const compositionDonut=compositionValue.closest('.chart-donut');
    compositionDonut.setAttribute('role','img');
    compositionDonut.setAttribute('aria-label',compositionLabel);
    const scope='本配置保留会话，非账号账单。';
    const compNote=p?.composition?'分类按日志估算分配，圆心为实际报告。':'分类暂无可用估算；— 表示未知。';
    const unavailable=phase==='unavailable'?'详细分析暂不可用，将自动重试。':'';
    const incomplete=p?.compositionPartial||partial?'部分统计不完整。':'';
    const missing=count(reported?.missingCalls)&&reported.missingCalls>0?'缺失 '+fmt(reported.missingCalls)+' 次用量记录。':'';
    const compositionDescription=scope+compNote+incomplete+unavailable+missing;
    el('analytics-composition-heading').title=compositionDescription;
    el('analytics-composition').setAttribute('role','group');
    el('analytics-composition').setAttribute('aria-label','Token 构成；'+compositionDescription);
    const timing=p?.timing;
    donut('analytics-timing',times,timing,shortDuration(timing?.activeMs),{timing:true,counts:timing?.counts});
    const timingValue=el('analytics-timing').querySelector('.chart-center strong');
    timingValue.title=range()+'活跃耗时：'+duration(timing?.activeMs);
    timingValue.setAttribute('aria-label',timingValue.title);
    const c=timing?.counts;
    const observed=count(c?.timedModelCalls)&&count(c?.modelCalls)?'模型计时 '+fmt(c.timedModelCalls)+'/'+fmt(c.modelCalls)+' 次。':'';
    const timingDescription=timing?'按可核实的日志区间累计，未将未知耗时计为 0。'+(timing.partial?' 计时可能不完整。':'')+(p?.countsPartial?' 次数可能不完整。':'')+observed:'暂无可用的耗时证据；不以请求数推测耗时。';
    el('analytics-timing-heading').title=timingDescription;
    el('analytics-timing').setAttribute('role','group');
    el('analytics-timing').setAttribute('aria-label','耗时统计；'+timingDescription);
    for(const kind of ['projects','skills','tools','commands'])ranking('analytics-'+kind,p?.[kind],kind,Array.isArray(p?.[kind]),partial||p?.countsPartial===true);
    heatmap(value);
    // Preserve the *outer* modal reading position across streamed data
    // changes. Heatmap focus/its horizontal position are restored separately.
    body.scrollTop=top;
  }
  function schedule(ms){
    clearTimeout(timer);timer=null;
    if(!open()||controller)return;
    timer=setTimeout(read,ms);
  }
  async function read(){
    timer=null;if(!open()||controller)return;
    const own=controller=new AbortController(),timeout=setTimeout(()=>own.abort(),15000);
    const wantedDay=period==='date'?selectedDay:'';
    try{
      const u=await api('analytics','GET',undefined,undefined,{analytics:true,day:wantedDay,signal:own.signal});
      if(controller!==own||!open())return;
      if(u?.scope!=='retained-profile-sessions'||!u.analytics||typeof u.analytics!=='object')throw Error('统计格式不可用');
      if(wantedDay&&(u.analytics.selectedDay?.day!==wantedDay||!['ready','partial','unknown'].includes(u.analytics.selectedDay.status)))throw Error('统计日期不匹配');
      selectionReady=Boolean(wantedDay);
      const status=u.analytics.status;
      phase=['ready','partial','loading','unavailable'].includes(status)?status:'unavailable';
      // Exact daily usage can remain available even if the optional detail fold fails.
      last=u;failures=phase==='unavailable'?Math.min(failures+1,4):0;paint();
    }catch{
      if(controller!==own||!open())return;
      // Historical transport errors must not replace the calendar with
      // fabricated zero dates or another date's details.
      if(wantedDay)selectionReady=false;else last=null;
      phase='unavailable';failures=Math.min(failures+1,4);paint();
    }finally{
      clearTimeout(timeout);
      if(controller===own){controller=null;schedule(Math.min(30000,2500*2**failures));}
    }
  }
  function pause(){
    clearTimeout(timer);timer=null;const c=controller;controller=null;c?.abort();
  }
  function show(){
    if(dialog.open||document.querySelector('dialog[open]'))return;
    period='today';selectedDay='';selectionReady=false;last=null;phase='loading';signature='';heatSignature='';heatDay='';failures=0;
    dialog.showModal();el('token-usage').setAttribute('aria-expanded','true');
    paint(true);body.scrollTop=0;el('analytics-close').focus({preventScroll:true});schedule(0);
  }
  el('token-usage').addEventListener('click',show);
  el('analytics-close').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('close',()=>{pause();el('token-usage').setAttribute('aria-expanded','false');el('token-usage').focus({preventScroll:true});});
  for(const id of ['today','total'])el('analytics-'+id).addEventListener('click',()=>{
    if(period===id)return;
    const leavingDate=period==='date';
    period=id;selectedDay='';selectionReady=false;
    if(leavingDate){
      pause();phase=last?.analytics?.status||'loading';failures=0;
      schedule(100);
    }
    paint(true);
  });
  return {resume(){if(open())schedule(0);},pause};
})();
function renderProject() {
  const picker = el('workspace');
  if (current) {
    picker.replaceChildren(selectOption(current.workspaceId,workspaceTitle(current) + (editable(current) ? '' : '（不可用）')));
    picker.value = current.workspaceId;
  } else {
    const previous = picker.value;
    const placeholder = selectOption('','请选择所属项目');
    placeholder.disabled = true;
    picker.replaceChildren(placeholder,...data.workspaces.map(w => selectOption(w.id,w.title || w.id)));
    picker.value = data.workspaces.length === 1 ? data.workspaces[0].id :
      projectExists(previous) ? previous : '';
  }
}
function dismissProjectPicker() {
  if (insideHarness && newProjectToken) window.parent.postMessage({type:'board-project-picker-dismiss',requestId:newProjectToken},location.origin);
  newProjectToken=null;pendingProjectSelection=null;
}
function applyPendingProject() {
  const choice=pendingProjectSelection;
  if (!choice || !el('editor').open || current || choice.requestId!==newProjectToken || !projectExists(choice.workspaceId)) return false;
  const previous=editorWorkspace(), oldSession=el('session').value;
  renderProject();el('workspace').value=choice.workspaceId;
  renderSessions(previous===choice.workspaceId?oldSession:null);
  pendingProjectSelection=null;
  if(el('form-error').textContent==='正在同步刚选择的 DSH 项目，请稍候。')notice('form-error');
  notify('已选择 DSH 项目。');
  return true;
}
function unavailableBinding(s) {
  if(!s || current?.workspaceId===s.workspaceId&&current.sessionId===s.id)return false;
  return s.boundCount>0||!!s.boundCardId||s.sessionShared===true;
}
function renderSessions(keep = null) {
  const wid = editorWorkspace(), sessions = scopedSessions(wid).slice();
  if (current?.sessionId && !sessions.some(s => s.id === current.sessionId) && editable(current)) {
    sessions.push({id:current.sessionId,title:'原关联会话（当前不可用）'});
  }
  el('session').replaceChildren(selectOption('','不关联会话'),...sessions.map(s=>{
    const occupied=unavailableBinding(s),ownShared=shared(current)&&current.sessionId===s.id;
    const label=occupied?'（已关联'+(s.boundCardTitle?'：'+s.boundCardTitle:'其他任务')+'）':ownShared?'（旧任务共享）':'';
    const option=selectOption(s.id,(s.title||s.id)+label);option.disabled=occupied;return option;
  }));
  el('session').value = sessions.some(s => s.id === keep) ? keep : '';
  el('session').disabled = !wid || current?.status === 'done' || blockedFields(current) || !!current?.execution?.sessionId;
  sessionAction();
}
// Routine reads do not put the board into a loading mode. A changed snapshot
// may update other cards while an editor is open, but never overwrites a draft.
// A write, active gesture or confirmation invalidates concurrent passive reads.
function abandonBackgroundRead() {
  if(readFlight?.background) {
    ++refreshTicket;readFlight.controller.abort();readFlight=null;
    if(loading){loading=false;controlState();}
  }
}
function interactionBusy(){return changing||!!drag||pointerHeld||el('confirm').open;}
function scheduleSync(ms=0) {
  if(!visiblePage())return;
  const due=performance.now()+ms;
  if(syncTimer!==null&&syncDue<=due)return;
  if(syncTimer!==null)clearTimeout(syncTimer);
  syncDue=due;
  syncTimer=setTimeout(async()=>{
    syncTimer=null;syncDue=Infinity;
    if(!visiblePage())return;
    if(interactionBusy()||readFlight){scheduleSync(350);return;}
    await refresh({background:true});
    scheduleSync(syncFailures?Math.min(12000,1500*2**Math.min(syncFailures-1,3)):1500);
  },ms);
}
function reportSyncError(message) {
  const previous=syncError;
  syncError=message;
  for(const id of ['page-error',...(el('detail').open?['detail-error']:[]),...(el('editor').open?['form-error']:[])]) {
    const n=el(id);
    if(n.hidden||n.textContent===previous||id==='page-error')notice(id,message);
  }
}
function clearSyncError() {
  if(!syncError)return;
  for(const id of ['page-error','detail-error','form-error']) {
    if(el(id).textContent===syncError)notice(id,id==='page-error'?bridgeError:'');
  }
  syncError='';
}
function repairOpenEditor(previous,next) {
  if(!el('editor').open)return;
  if(current) {
    const actual=data.cards.find(c=>c.id===current.id&&c.workspaceId===current.workspaceId);
    if(!actual||actual.version!==current.version||!editable(actual)) {
      conflict=true;notice('form-error','任务已更新或项目不可用。请保留未保存的内容，关闭详情后重新打开。');
    }
    const bindingChanged=actual&&shared(actual)!==shared(current);
    if(actual&&actual.version===current.version)current=actual;
    // Rebuild only the picker for ownership changes; never overwrite a draft.
    if(bindingChanged||JSON.stringify(previous.sessions)!==JSON.stringify(next.sessions))renderSessions(el('session').value);
  } else if(JSON.stringify(previous.workspaces)!==JSON.stringify(next.workspaces)||
            JSON.stringify(previous.sessions)!==JSON.stringify(next.sessions)) {
    const selected=el('session').value,project=editorWorkspace();
    if(JSON.stringify(previous.workspaces)!==JSON.stringify(next.workspaces))renderProject();
    if(!applyPendingProject())renderSessions(project===editorWorkspace()?selected:null);
  }
}
async function refresh({background=false}={}) {
  if(background&&(readFlight||interactionBusy()||!visiblePage()))return;
  if(readFlight){++refreshTicket;readFlight.controller.abort();readFlight=null;}
  const ticket=++refreshTicket,controller=new AbortController();
  const known=loaded?revision:'',wasLoaded=loaded;
  readFlight={controller,background,ticket};
  // Startup, reconnection, explicit recovery and writes may block controls;
  // a healthy periodic read never disables the current interaction.
  if(!background||!loaded){loading=true;controlState();}
  const deadline=setTimeout(()=>controller.abort(),6000);
  let redraw=false;
  try {
    const state=await api('state','GET',undefined,undefined,{known,signal:controller.signal});
    if(ticket!==refreshTicket)return;
    if(background&&(interactionBusy()||!visiblePage())){scheduleSync(250);return;}
    if(state?.unchanged===true) {
      if(!known||state.revision!==known||!wasLoaded)throw new Error('服务器未返回可确认的看板状态。');
    } else {
      if(!Array.isArray(state?.cards))throw new Error('返回的看板数据格式不正确。');
      const next={cards:state.cards,sessions:Array.isArray(state.sessions)?state.sessions:[],workspaces:Array.isArray(state.workspaces)?state.workspaces:[]};
      const candidate=typeof state.revision==='string'&&/^[0-9a-f]{64}$/.test(state.revision)?state.revision:'';
      const signature=candidate||JSON.stringify(next);
      if(signature!==snapshotSignature||!wasLoaded) {
        const previous=data;data=next;redraw=true;repairOpenEditor(previous,next);
      }
      revision=candidate;snapshotSignature=signature;
    }
    hasSnapshot=true;loaded=true;syncFailures=0;clearSyncError();
    applyPendingProject();
    if(!wasLoaded)redraw=true;
    if(bridgeError&&el('page-error').hidden)notice('page-error',bridgeError);
  } catch(err) {
    if(ticket!==refreshTicket)return;
    if(background&&(!visiblePage()||interactionBusy()))return;
    loaded=false;syncFailures++;
    reportSyncError((controller.signal.aborted?'看板同步超时。':err?.message||'看板同步失败。')+' 将自动重连，恢复前暂不可修改。');
    if(wasLoaded)redraw=true;
  } finally {
    clearTimeout(deadline);
    if(ticket===refreshTicket) {
      readFlight=null;loading=false;
      if(redraw)render();else controlState();
      if(loaded&&!changing&&awaitingDeletion){const intent=awaitingDeletion;awaitingDeletion=null;reconcileDeletion(intent);}
      scheduleSync(syncFailures?Math.min(12000,1500*2**Math.min(syncFailures-1,3)):1500);
    }
  }
}
// HTTP SSE is an authenticated, data-free invalidation channel. A failed,
// buffered or unsupported stream never prevents the small conditional GETs.
function stopWatch() {
  if(watchTimer!==null){clearTimeout(watchTimer);watchTimer=null;}
  if(watchController){const old=watchController;watchController=null;old.abort();}
}
function ensureWatch(delay=0) {
  if(!visiblePage()||watchController||watchTimer!==null)return;
  watchTimer=setTimeout(async()=>{
    watchTimer=null;if(!visiblePage())return;
    const controller=new AbortController();watchController=controller;
    let timer,reader,buffer='';
    const arm=ms=>{clearTimeout(timer);timer=setTimeout(()=>controller.abort(),ms);};
    try {
      arm(6000);
      const url=new URL('/studio-taskboard-api/watch',location.origin);
      const res=await fetch(url,{credentials:'same-origin',cache:'no-store',headers:{'X-Board-Watch':'local'},signal:controller.signal});
      if(!res.ok||!res.body||!res.headers.get('content-type')?.includes('text/event-stream'))throw new Error('Watch unavailable');
      reader=res.body.getReader();const decoder=new TextDecoder();
      while(visiblePage()&&watchController===controller) {
        arm(30000);
        const part=await reader.read();if(part.done)break;
        watchFailures=0;
        buffer+=decoder.decode(part.value,{stream:true});
        if(buffer.length>8192)throw new Error('Watch frame too large');
        let boundary;
        while((boundary=buffer.indexOf('\n\n'))>=0) {
          const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
          if(frame.split('\n').includes('data: change'))scheduleSync(60);
        }
      }
    }catch{/* periodic conditional reads remain the compatibility fallback */}
    finally{
      clearTimeout(timer);try{await reader?.cancel();}catch{}
      if(watchController===controller){
        watchController=null;watchFailures++;
        ensureWatch(Math.min(30000,2000*2**Math.min(watchFailures-1,4)));
      }
    }
  },delay);
}
function resumeLive() {
  if(!visiblePage())return;
  scheduleSync(0);ensureWatch();usageMeter.resume();analyticsPanel.resume();resumeHandoffs();
}
function pauseLive() {
  if(syncTimer!==null)clearTimeout(syncTimer);
  syncTimer=null;syncDue=Infinity;stopWatch();abandonBackgroundRead();usageMeter.pause();analyticsPanel.pause();pauseHandoffs();
}
function stateDate(value, full = false) {
  if (!value) return '';
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', full
    ? {year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}
    : {month:'numeric',day:'numeric'}).format(d);
}
function indicator(mark, content, title) {
  const n = node('span','indicator');
  n.title = title;
  n.setAttribute('aria-label',title);
  n.append(icon(mark),document.createTextNode(content));
  return n;
}
function renderCard(c) {
  const a = node('article','card');
  a.dataset.id = c.id;
  a.dataset.workspace = c.workspaceId;
  a.dataset.unavailable = String(!editable(c));
  a.draggable = editable(c) && allowedTargets(c).length > 0;
  const meta = node('div','card-meta');
  const date = node('time','',stateDate(c.updatedAt));
  if (c.updatedAt) date.dateTime = c.updatedAt;
  date.title = '更新于 ' + stateDate(c.updatedAt,true);
  meta.append(date);
  const key=cardKey(c), body=node('div','card-body');
  body.id='card-body-'+encodeURIComponent(key);
  const title = btn('','card-title',e => {
    if(e.detail===0||suppressClickKey!==key||performance.now()>=suppressClickUntil)toggle();
  });
  const titleText=node('span','card-title-text',c.title);
  titleText.title=c.title;title.title=c.title;title.append(titleText);
  title.setAttribute('aria-label',c.title); title.setAttribute('aria-controls',body.id);
  function setExpanded(expanded) {
    if(expanded)expandedCards.add(key);else expandedCards.delete(key);
    a.dataset.expanded=String(expanded);body.hidden=!expanded;
    title.setAttribute('aria-expanded',String(expanded));
  }
  function toggle() { setExpanded(!expandedCards.has(key)); }
  setExpanded(expandedCards.has(key));
  const projectLabel = workspaceTitle(c) + (editable(c) ? '' : '（不可用）');
  const project = node('div','card-project');
  project.id='card-project-'+encodeURIComponent(key); project.title=projectLabel;
  const projectText=node('span','',projectLabel);projectText.title=projectLabel;project.append(projectText);
  title.setAttribute('aria-describedby',project.id);
  const header=node('div','card-header'), chevron=node('span','card-chevron');
  chevron.setAttribute('aria-hidden','true');header.append(title,project,chevron);
  a.append(header,body);body.append(meta);
  if(shared(c))body.append(node('p','execution-error',sharedHint));
  if (typeof c.executionPrompt==='string' && c.executionPrompt.trim()) {
    const prompt=node('p','card-prompt',c.executionPrompt);prompt.title=c.executionPrompt;
    body.append(prompt);
  }
  const model = node('div','model-label'), label = modelLabel(c.modelSelection);
  model.title = label; model.append(node('span','',label)); body.append(model);
  const phase = isPending(c) && !c.execution?.phase ? 'preparing' : c.execution?.phase;
  if (phase && phaseLabels[phase]) {
    const row = node('div','execution-row');
    if (phase && phaseLabels[phase]) {
      const badge = node('span','execution-badge',phaseLabel(c,phase));
      badge.dataset.phase = phase; row.append(badge);
      const unanswered=nativeQuestions(c).length;
      if(unanswered)row.append(node('span','native-wait-count',unanswered+' 组待回复问题'));
    }
    body.append(row);
    if (c.execution?.error) body.append(node('p','execution-error',String(c.execution.error)));
  }
  const foot = node('div','card-foot'), indicators = node('div','indicators');
  if (c.checklist?.length) {
    const text = c.checklist.filter(i => i.done).length + '/' + c.checklist.length;
    indicators.append(indicator('list',text,'已核对 ' + text + ' 项'));
  }
  if (c.sessionId) {
    const name = scopedSessions(c.workspaceId).find(s => s.id === c.sessionId)?.title || '原关联会话（不可用）';
    indicators.append(indicator('link','','关联会话：' + name));
  }
  const stage = stages[c.status], act = executionAction(c), actions = node('div','card-actions');
  if (insideHarness && editable(c) && !deleting(c) && c.sessionId && scopedSessions(c.workspaceId).some(s => s.id === c.sessionId)) {
    const wait=awaitingNative(c), openLabel=wait?'打开会话处理':'打开会话';
    const open = btn(wait?openLabel:'','quick session-link',() => sendOpen(c),'open');
    open.title = openLabel; open.setAttribute('aria-label',openLabel+'：'+c.title); actions.append(open);
  }
  if (!act && c.status!=='review' && allowedTargets(c).includes(stage.next)) {
    const advance = btn(stage.action,'quick',() => move(c,stage.next));
    advance.append(icon(c.status === 'review' ? 'check' : 'arrow'));
    advance.setAttribute('aria-label',stage.action+'：'+c.title); actions.append(advance);
  }
  if (canCancel(c)) {
    const cancel=btn('取消执行','quick danger cancel-action',()=>void cancelCard(c));
    cancel.setAttribute('aria-label','取消执行：'+c.title);actions.append(cancel);
  }
  const detail=btn('查看详情','quick card-detail',()=>openDetail(c));
  detail.setAttribute('aria-label','查看详情：'+c.title); actions.append(detail);
  foot.append(indicators,actions); body.append(foot);
  // Dragging starts on the card/title only, never on an action button or link.
  let actionOrigin=null, actionDrag=false;
  a.addEventListener('pointerdown',e=>{
    actionOrigin=e.target.closest('button:not(.card-title),a,input,textarea,select,label')
      ? {x:e.clientX,y:e.clientY} : null;
    actionDrag=false;
  });
  a.addEventListener('pointermove',e=>{
    if(actionOrigin&&e.buttons&&Math.hypot(e.clientX-actionOrigin.x,e.clientY-actionOrigin.y)>5)actionDrag=true;
  });
  a.addEventListener('click',e=>{
    if(e.detail!==0&&actionDrag&&e.target.closest('button:not(.card-title),a,input,textarea,select,label')) {
      e.preventDefault();e.stopImmediatePropagation();
    }
  },true);
  a.addEventListener('dragstart', e => {
    if(actionOrigin){ actionDrag=true;e.preventDefault();return; }
    if (!editable(c) || !allowedTargets(c).length || !loaded || changing || !e.dataTransfer) { e.preventDefault(); return; }
    abandonBackgroundRead();drag = c;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain',c.id);
    a.classList.add('dragging');
  });
  a.addEventListener('dragend', () => { suppressClickUntil = performance.now()+200; suppressClickKey=key; drag = null; pointerHeld=false;a.classList.remove('dragging'); clearOver(); scheduleSync(0); });
  a.addEventListener('click', e => {
    if (e.defaultPrevented || suppressClickKey===key&&performance.now()<suppressClickUntil || e.target.closest('button,a,input,textarea,select,label') ||
        window.getSelection()?.toString()) return;
    toggle();
  });
  return a;
}
function clearOver() { document.querySelectorAll('.lane.over').forEach(n => n.classList.remove('over')); }
function getLane(id,stage) {
  let entry=laneNodes.get(id);
  if(entry)return entry;
  const lane=node('section','lane');lane.dataset.status=id;lane.setAttribute('aria-labelledby','stage-'+id);
  const header=node('div','lane-head'),heading=node('h2','',stage.label),count=node('span','count');
  heading.id='stage-'+id;header.append(node('span','state-dot'),heading,count);
  const stack=node('div','cards'),empty=node('div','lane-empty'),emptyText=node('span');
  const create=btn('＋ 创建待办','plain',()=>openEditor(null));
  empty.append(emptyText,create);lane.append(header,stack,empty);
  const allowed=()=>drag&&allowedTargets(drag).includes(id)&&!changing&&loaded&&!(drag.status==='todo'&&dispatching);
  lane.addEventListener('dragover',e=>{
    if(!allowed())return;e.preventDefault();e.dataTransfer.dropEffect='move';clearOver();lane.classList.add('over');
  });
  lane.addEventListener('dragleave',e=>{if(!lane.contains(e.relatedTarget))lane.classList.remove('over');});
  lane.addEventListener('drop',e=>{
    if(!allowed())return;e.preventDefault();const c=drag;drag=null;pointerHeld=false;clearOver();void move(c,id);scheduleSync(0);
  });
  entry={lane,count,stack,empty,emptyText,create,cards:new Map()};laneNodes.set(id,entry);el('lanes').append(lane);
  return entry;
}
function cardRenderSignature(c) {
  const session=c.sessionId&&scopedSessions(c.workspaceId).find(s=>s.id===c.sessionId);
  return JSON.stringify([c,editable(c),workspaceTitle(c),session?.title||'',!!session,modelLabel(c.modelSelection)]);
}
function render() {
  if(loaded) {
    const present=new Set(data.cards.map(cardKey));
    for(const key of expandedCards)if(!present.has(key))expandedCards.delete(key);
  }
  const focused=document.activeElement?.closest('.card-title');
  const focusCard=focused?.closest('.card')?.dataset;
  const horizontal=el('lanes').scrollLeft;
  const term=el('search').value.trim().toLowerCase(),filtered=!!term;
  const visible=data.cards.filter(c=>!term||(c.title+'\n'+(c.executionPrompt||'')).toLowerCase().includes(term));
  el('project-count').textContent=hasSnapshot?'全部项目 · '+data.workspaces.length+' 个可用':'全部项目';
  el('reset').hidden=!filtered;
  for(const [id,stage] of Object.entries(stages)) {
    const entry=getLane(id,stage),cards=visible.filter(c=>c.status===id),scroll=entry.stack.scrollTop;
    // Before the first authoritative snapshot, only the column structure is
    // meaningful. In particular an early model-catalog message can render now.
    entry.count.hidden=!hasSnapshot;
    entry.count.textContent=hasSnapshot?String(cards.length):'';
    entry.stack.hidden=!hasSnapshot||!cards.length;
    entry.empty.hidden=!hasSnapshot||!!cards.length;
    entry.emptyText.textContent=hasSnapshot?(filtered?'没有匹配的任务':stage.empty):'';
    entry.create.hidden=filtered||id!=='todo'||!loaded||(!data.workspaces.length&&!insideHarness);
    const nextCards=new Map(),nextNodes=[];
    for(const c of cards) {
      const key=cardKey(c),signature=cardRenderSignature(c),old=entry.cards.get(key);
      const row=old?.signature===signature?old:{signature,node:renderCard(c)};
      nextCards.set(key,row);nextNodes.push(row.node);
    }
    // Reuse already mounted nodes and do not detach unaffected cards. Insert
    // only genuinely changed/moved rows, retaining scroll and selection.
    for(let i=0;i<nextNodes.length;i++)if(entry.stack.children[i]!==nextNodes[i])
      entry.stack.insertBefore(nextNodes[i],entry.stack.children[i]||null);
    while(entry.stack.children.length>nextNodes.length)entry.stack.lastElementChild.remove();
    entry.cards=nextCards;entry.stack.scrollTop=scroll;
  }
  el('lanes').scrollLeft=horizontal;
  renderDetail();controlState();
  if(focusCard&&!focused?.isConnected&&!el('detail').open&&!el('editor').open&&!el('confirm').open)
    titleFocus(focusCard.id,focusCard.workspace,true);
}
function updateChecks() {
  const rows=[...el('checklist').children];
  el('check-empty').hidden=rows.length>0;
  el('check-count').textContent=rows.length+' 项';
  el('add-check').disabled=blockedFields(current)||rows.length>=100;
}
function addCheck(text='',done=false,focus=false) {
  const row=node('div','check-row'), input=node('input');
  // A text row keeps its own persisted completion flag. Removing or editing a
  // neighboring row cannot transfer that flag; newly created rows start false.
  row.dataset.done=String(done===true);
  input.type='text';input.value=text;input.required=true;input.maxLength=300;
  input.placeholder='填写检查项';input.setAttribute('aria-label','检查项内容');
  const remove=btn('','icon-btn',()=>{row.remove();updateChecks();el('add-check').focus();},'close');
  remove.setAttribute('aria-label','移除检查项');
  input.disabled=remove.disabled=blockedFields(current);
  row.append(input,remove);el('checklist').append(row);updateChecks();
  if(focus)input.focus();
}
function fields() {
  return {
    title:el('title').value.trim(), executionPrompt:el('execution-prompt').value,
    sessionId:el('session').value || null, modelSelection:selectedModel(),
    checklist:[...el('checklist').children].map(r => ({text:r.querySelector('[type=text]').value.trim(),done:r.dataset.done==='true'}))
  };
}
function draft() { return JSON.stringify({workspaceId:editorWorkspace(), ...fields()}); }
function dirty() { return initial !== draft(); }
function sessionAction() {
  const selected = el('session').value;
  const available = id => scopedSessions(editorWorkspace()).some(s => s.id === id);
  el('open-session').hidden = !insideHarness || !editable(current) || deleting(current) || !selected || current.sessionId !== selected || !available(selected);
  const occupied=unavailableBinding(scopedSessions(editorWorkspace()).find(s=>s.id===selected));
  const hint=occupied?'该会话已关联其他任务，请选择未关联的会话或取消关联。':shared(current)?sharedHint:
    current?.sessionId&&editable(current)&&!available(current.sessionId)?'原关联会话已归档或不可用。请打开原会话核对。':'';
  notice('session-hint',hint);
  const phase = current?.execution?.phase;
  el('execution-section').hidden = !phase || !phaseLabels[phase];
  if (phase && phaseLabels[phase]) {
    el('execution-status').textContent = phaseLabel(current,phase); el('execution-status').dataset.phase = phase;
    notice('execution-error',current.execution.error ? String(current.execution.error) : '');
    el('execution-hint').textContent = active(current) ? '执行尚未结束，任务内容、模型及验收清单暂不能修改。请在关联会话中处理后续操作。' :
      phase === 'finished' ? '模型执行已结束，请人工核对成果再完成任务。' :
      phase === 'failed' || phase === 'canceled' ? (nativeOnlyCycle(current)?'请打开原会话核对；看板不会重发会话中的消息。':'可查看关联会话确认原因，或明确选择重试。') : '';
  }
}
function openEditor(c) {
  if (changing || loading || !loaded || deleting(c) || nativeWait(c) || (!c && !data.workspaces.length && !insideHarness)) return;
  dismissProjectPicker();
  current = c; conflict = false;
  if(!c&&insideHarness)newProjectToken='draft-'+Date.now()+'-'+(++editorGeneration)+'-'+Math.random().toString(36).slice(2);
  const unavailable = !!c && !editable(c), done = c?.status === 'done';
  el('project-unavailable').hidden = !unavailable;
  el('workspace').replaceChildren();
  renderProject();
  notice('form-error');
  el('editor-heading').textContent = c ? '任务详情' : '新建任务';
  el('title').value = c?.title || '';
  el('execution-prompt').value = c?.executionPrompt || '';
  el('status').value = c?.status || 'todo'; el('status').disabled = true;
  for (const opt of el('status').options) opt.disabled = opt.value !== el('status').value;
  for (const id of ['title','execution-prompt']) el(id).disabled = blockedFields(c);
  renderModels(c?.modelSelection || null); renderSessions(c?.sessionId);
  el('checklist').replaceChildren(); (c?.checklist || []).forEach(item => addCheck(item.text,item.done)); updateChecks();
  const history = (c?.history || []).slice().reverse();
  el('history-section').hidden = !c; el('history-section').open = false;
  el('history-count').textContent = history.length ? String(history.length) : '';
  const historyRows = history.map(entry => {
    const li = node('li'), time = node('time','',stateDate(entry.at,true));
    if (entry.at) time.dateTime = entry.at;
    li.append(time,document.createTextNode(entry.text)); return li;
  });
  el('history').replaceChildren(...(historyRows.length ? historyRows : [node('li','','暂无记录')]));
  el('save').textContent = c ? '保存' : '创建任务';
  el('save').hidden = unavailable; el('delete').hidden = !c || unavailable;
  el('cancel').textContent = unavailable ? '关闭' : '取消';
  initial = draft(); controlState(); el('editor').showModal();
  requestModels();
  if (!c) (data.workspaces.length === 0 && insideHarness ? el('new-project') : data.workspaces.length > 1 ? el('workspace') : el('title')).focus(); else el('close-editor').focus();
}
let confirmResolve;
function ask(title, msg, yes, danger = false) {
  if (el('confirm').open) return Promise.resolve(false);
  el('confirm-heading').textContent = title; el('confirm-text').textContent = msg;
  el('confirm-yes').textContent = yes;el('confirm-yes').classList.toggle('confirm-danger',danger);
  el('confirm').showModal();
  return new Promise(resolve => { confirmResolve = resolve; });
}
function answer(value) {
  if (el('confirm').open) el('confirm').close();confirmResolve?.(value);confirmResolve=null;
}
el('confirm-yes').addEventListener('click',() => answer(true)); el('confirm-no').addEventListener('click',() => answer(false));
el('confirm').addEventListener('cancel', e => { e.preventDefault(); answer(false); });
async function closeEditor() {
  if (changing || (dirty() && !(await ask('放弃未保存的修改？','返回后，本次修改不会写入看板。','放弃修改')))) return;
  el('editor').close();
}
el('editor').addEventListener('cancel',e => { e.preventDefault(); void closeEditor(); });
el('editor').addEventListener('close',()=>{if(!el('editor').open)dismissProjectPicker();});
el('new-project').addEventListener('click',()=>{
  if(!insideHarness||!newProjectToken||current||!el('editor').open||!loaded||loading||changing)return;
  window.parent.postMessage({type:'board-project-picker',requestId:newProjectToken,selectedId:editorWorkspace()||undefined},location.origin);
});
for (const id of ['cancel','close-editor']) el(id).addEventListener('click',closeEditor);
el('add-check').addEventListener('click',() => addCheck('' ,false,true));
el('session').addEventListener('change',sessionAction);
async function leaveFor(action) {
  if (changing) return;
  if (dirty() && !(await ask('离开前放弃修改？','尚未保存的字段不会带入 DSH。要保留修改，请返回并先保存。','放弃并继续'))) return;
  el('editor').close();
  action();
}
el('open-session').addEventListener('click',() => {
  const id = el('session').value;
  if (insideHarness && !conflict && editable(current) && !deleting(current) && current.sessionId === id &&
      id && scopedSessions(current.workspaceId).some(s => s.id === id)) {
    const workspaceId = current.workspaceId;
    void leaveFor(() => window.parent.postMessage({type:'board-open-session',id,workspaceId},location.origin));
  }
});
function sendOpen(c) {
  if (insideHarness && editable(c) && !deleting(c) && c.sessionId && scopedSessions(c.workspaceId).some(s => s.id === c.sessionId))
    window.parent.postMessage({type:'board-open-session',id:c.sessionId,workspaceId:c.workspaceId},location.origin);
}
function execute(c) {
  const act = executionAction(c);
  if (!act || dispatching || changing || loading || !loaded) return;
  if (act.rework) { openFeedback(c); return; }
  if (!insideHarness) { notice('page-error','请在 DSH 主界面打开看板以执行任务。'); return; }
  if (catalogReady && c.modelSelection && !act.resume) {
    const model = catalogModel(c.modelSelection), effort = c.modelSelection.reasoningEffort;
    if (!model || effort && !model.reasoning?.levels?.some(l => l.effort === effort)) {
      notice(el('detail').open ? 'detail-error' : 'page-error','该任务保存的模型或思考强度当前不可用，请重新选择并保存。'); return;
    }
  }
  bridgeError = ''; notice('page-error'); notice('detail-error');
  dispatching = {cardId:c.id,workspaceId:c.workspaceId};
  window.parent.postMessage({type:'board-execute',...dispatching,version:c.version,
    ...(act.retry ? {retry:true} : {}),...(act.resume ? {resume:true} : {})},location.origin);
  render();
}
el('model').addEventListener('change',() => {
  const sel = selectedModel(); if (sel) delete sel.reasoningEffort; updateEffort(sel);
});
el('reasoning').addEventListener('change',() => updateEffort(selectedModel()));
el('refresh-models').addEventListener('click',requestModels);
async function mutate(workspaceId, path, method, body, message, inEditor = false, focusId = '') {
  if (changing || !loaded || !projectExists(workspaceId)) return;
  abandonBackgroundRead(); changing = true; controlState();
  const where = inEditor ? 'form-error' : el('detail').open ? 'detail-error' : 'page-error';
  bridgeError = ''; notice(where);
  let result;
  try {
    result = await api(path,method,body,workspaceId);
  } catch (err) {
    if ([404,409].includes(err.status)) {
      await refresh();
      if (inEditor && current) {
        const latest = data.cards.find(c => c.id === current.id && c.workspaceId === current.workspaceId);
        conflict = !latest || latest.version !== current.version || !editable(current);
      }
    }
    notice(where,err.message + (conflict && inEditor ? ' 请复制需要保留的修改，关闭详情后重新打开。' : ''));
    changing = false; controlState(); return;
  }
  if (inEditor) el('editor').close();
  await refresh(); changing = false; controlState(); notify(message);
  if (focusId && !el('detail').open) titleFocus(focusId,workspaceId);
  return {ok:true,result};
}
const cardPath = c => 'cards/' + encodeURIComponent(c.id);
async function approve(c) {
  if (c.status !== 'review' || c.checklist?.some(i => !i.done)) return false;
  return ask('确认人工验收通过？','请核对「' + c.title + '」的交付结果。通过后，任务将移入“已完成”。','验收通过');
}
async function cancelCard(c) {
  if (!canCancel(c)||changing||loading||!loaded) return;
  const body=scopedProgress(c)?'将请求 DSH 取消关联会话当前正在执行的轮次，包括在会话中手动发起的轮次。以 DSH 返回的结果为准。':'仅请求 DSH 取消此任务的实际执行。取消结果以 DSH 确认的状态为准。';
  if (!(await ask('请求取消该任务的执行？',body,'请求取消'))) return;
  const fresh=data.cards.find(row=>row.id===c.id&&row.workspaceId===c.workspaceId);
  if (!fresh||fresh.version!==c.version||!canCancel(fresh)) {
    notice('page-error','执行状态已变化，请刷新并重新核对。');return;
  }
  await mutate(fresh.workspaceId,cardPath(fresh)+'/cancel','POST',{version:fresh.version},'已请求取消，等待 DSH 确认',false,fresh.id);
}
async function move(c, status) {
  if (changing || loading || !loaded || !editable(c) || !allowedTargets(c).includes(status)) return;
  if (c.status === 'review' && status === 'doing') { openFeedback(c); return; }
  if (c.status === 'todo' && status === 'doing') { execute(c); return; }
  if (c.status==='review' && status==='done') { openApproval(c); return; }
  await mutate(c.workspaceId,cardPath(c),'PATCH',{version:c.version,status},'任务已移至' + stages[status].label,false,c.id);
}
el('card-form').addEventListener('submit',async e => {
  e.preventDefault();
  if (changing || loading || conflict || deleting(current) || pendingProjectSelection) return;
  const value = fields(), c = current, workspaceId = editorWorkspace();
  if (!projectExists(workspaceId) || (c && !editable(c))) { notice('form-error','请选择仍然可用的所属项目。'); return; }
  if(unavailableBinding(scopedSessions(workspaceId).find(s=>s.id===value.sessionId))) {
    notice('form-error','所选会话已关联其他任务，请重新选择。');el('session').focus();return;
  }
  if (!value.title) { notice('form-error','请填写任务标题。'); el('title').focus(); return; }
  if (value.checklist.some(i => !i.text)) { notice('form-error','检查项不能为空。'); return; }
  if (c && !dirty()) { el('editor').close(); return; }
  const changes = c ? Object.fromEntries(Object.entries(value).filter(([key,v]) =>
    JSON.stringify(v) !== JSON.stringify(key === 'modelSelection' ? c[key] || null : key === 'executionPrompt' ? c[key] || '' : c[key]))) : value;
  if (c && !Object.keys(changes).length) { el('editor').close(); return; }
  await mutate(workspaceId,c ? cardPath(c) : 'cards',c ? 'PATCH' : 'POST',c ? {version:c.version,...changes} : value,c ? '任务已更新' : '任务已创建',true,c?.id);
});
let awaitingDeletion = null;
const sameCard = (a,b) => !!a && !!b && a.id===b.id && a.workspaceId===b.workspaceId;
const findCurrentCard = c => data.cards.find(row=>sameCard(row,c));
function deletionNotice(intent, text) {
  if (el('editor').open && sameCard(current,intent.card)) notice('form-error',text);
  else if (el('detail').open && sameCard(detailRef,intent.card)) notice('detail-error',text);
  else notice('page-error',text);
}
function completeDeletion(intent) {
  if(el('editor').open&&sameCard(current,intent.card))el('editor').close();
  if(el('detail').open&&sameCard(detailRef,intent.card)) {
    closeHandoffView();el('detail').close();detailRef=null;detailSignature='';el('detail-feedback').value='';
  }
  notify('已确认任务删除。本次未删除会话。');
  if(!el('editor').open&&!el('detail').open&&!el('confirm').open)el('new').focus();
}
function reconcileDeletion(intent) {
  if(!loaded)return;
  if(!findCurrentCard(intent.card))completeDeletion(intent);
  else deletionNotice(intent,(intent.error||'暂未确认删除完成。')+' 已同步服务器实际状态，请核对后再决定是否继续。'+
    (el('editor').open&&sameCard(current,intent.card)&&conflict?' 编辑内容已保留，请关闭编辑后重新打开任务。':''));
}
async function deleteCard(c,inEditor=false) {
  if(!canDelete(c)||changing||loading||!loaded||(inEditor&&conflict))return;
  let message='将永久删除任务「'+c.title+'」及其任务记录，无法撤销。此次只删除任务，不会删除关联 DSH 会话或聊天记录。';
  if(deleting(c))message+=' 此前版本的会话删除结果尚未确认；本次不会继续原删除请求或重建会话。';
  if((inEditor&&dirty())||detailDraft())message+=' 尚未保存或发送的内容也将随任务一并丢弃。';
  if(!(await ask('永久删除任务？',message,'删除任务',true)))return;
  const fresh=findCurrentCard(c);
  const where=inEditor?'form-error':'detail-error';
  if(!canDelete(fresh)||fresh.version!==c.version||changing||loading||!loaded) {
    notice(where,'任务状态已变化，请重新核对后再确认删除。');return;
  }
  const intent={card:fresh,error:''};
  abandonBackgroundRead();changing=true;controlState();notice(where);
  try {
    await api(cardPath(fresh),'DELETE',{version:fresh.version},fresh.workspaceId);
  } catch(err) {intent.error=err?.message||'删除请求结果暂未确认。';}
  // A response or a visual row removal alone is not proof. Reconcile the
  // authoritative card snapshot even after a network failure; never replay.
  await refresh();
  changing=false;controlState();
  if(loaded)reconcileDeletion(intent);
  else {
    awaitingDeletion=intent;
    deletionNotice(intent,(intent.error||'删除请求已返回。')+' 尚未取得最新看板状态；恢复连接后自动核对，不会自动重试删除。');
  }
}
el('delete').addEventListener('click',()=>void deleteCard(current,true));
function readText(id,value,empty='未填写') {
  const target=el(id), has=typeof value==='string' && value.trim()!=='';
  target.textContent=has ? value : empty; target.classList.toggle('empty',!has);
}
function addRecord(list,at,text,tag='') {
  const li=node('li','record-entry'), t=node('time','',stateDate(at,true));
  if (at) t.dateTime=at;
  li.append(t);
  if (tag) li.append(node('strong','',tag+' · '));
  li.append(document.createTextNode(text));
  list.append(li);
}
function fillRecords(id,items,empty) {
  const list=el(id); list.replaceChildren();
  for (const item of [...items].reverse()) addRecord(list,item.at,item.text);
  if (!list.children.length) list.append(node('li','record-empty',empty));
}
const detailScroller=()=>el('detail').querySelector('.detail-body');
const nativeFeedbackSizing=CSS.supports('field-sizing','content');
function fitFeedback() {
  // Current DSH Chromium sizes the textarea intrinsically. Keep a small
  // fallback for older browser engines so a large draft never needs its own
  // scrollbar. No text or selection is changed.
  const input=el('detail-feedback');
  if(nativeFeedbackSizing||!input.getClientRects().length)return;
  input.style.height='auto';
  input.style.height=(input.scrollHeight+input.offsetHeight-input.clientHeight)+'px';
}
if(!nativeFeedbackSizing)window.addEventListener('resize',fitFeedback);
function controlDetail() {
  const dialog=el('detail');
  if (!dialog.open || !detailRef) return;
  const c=detailCard(), permitted=editable(c), blocked=loading||changing||!loaded||!permitted;
  el('detail-close').disabled=changing;
  el('detail-edit').disabled=blocked||deleting(c)||!!nativeWait(c);
  el('detail-delete').disabled=blocked||!canDelete(c);
  el('detail-delete').title=deleteBlockedExecution(c)?'尚未确认结束的执行不能删除':isPending(c)?'等待启动请求确认后再删除':'';
  el('detail-open-session').disabled=blocked||deleting(c);
  el('detail-execute').disabled=blocked||!!dispatching;
  el('detail-feedback').disabled=!permitted||changing||!canRework(c);
  el('feedback-send').disabled=blocked||!!dispatching||!canRework(c)||!el('detail-feedback').value.trim();
  el('feedback-approve').hidden=!canApprove(c);
  el('feedback-approve').disabled=blocked||!!dispatching||!checklistComplete(c);
  const checkEditable=canApprove(c)&&!blocked&&!dispatching&&!checklistSaving;
  for(const input of el('detail-checklist').querySelectorAll('input[type=checkbox]'))input.disabled=!checkEditable;
  el('detail-check-wrap').setAttribute('aria-busy',String(checklistSaving));
  el('detail-check-refresh').hidden=loaded;
  el('detail-check-refresh').disabled=loading||changing;
  el('detail-check-hint').textContent=checklistSaving
    ? '正在保存验收项，请等待确认…'
    : !loaded ? '状态尚未同步，恢复连接或刷新后再继续。'
    : canApprove(c) ? checklistComplete(c) ? '验收项已全部核对，可确认人工验收。' : '请勾选全部验收项后再确认人工验收。每次勾选立即保存。'
    : '仅在待验收时可以在这里勾选；当前显示已保存的验收清单。';
  el('feedback-form').hidden=!canRework(c)&&!el('detail-feedback').value.trim();
  fitFeedback();
}
function renderNativeWait(c,sessionAvailable) {
  const wait=nativeWait(c),show=awaitingNative(c),questions=nativeQuestions(c);
  const panel=el('detail-native-wait'),count=el('detail-native-wait-count'),list=el('detail-native-questions');
  panel.hidden=!show;
  if(!show){list.replaceChildren();list.hidden=true;count.hidden=true;return;}
  const kind=wait?.kind,sessionScope=!!scopedProgress(c);
  el('detail-native-wait-title').textContent=kind==='running'?'关联原生问题的执行中':kind==='uncertain'?(sessionScope?'会话状态需要核验':'原生问题状态需要核验'):'等待用户回复';
  let hint=kind==='continued'
    ? 'DSH 上一轮已结束，但仍有原生问题等待续答。请打开原会话，在 DSH 的原生问题面板回复；无需重新开始任务。'
    :kind==='running'?'DSH 正在执行与原生问题相关的轮次。可在原会话查看进度、处理仍待回复的问题。'
    :kind==='uncertain'?(sessionScope?'尚未确认关联会话的执行状态。请打开原会话核对，不要重新派发任务。':'原生问题或关联轮次状态尚未确认。请打开原会话核对，不要重新派发任务。')
    :kind==='live'?'DSH 本轮尚未结束，正在等待原生提问回复或审批。请打开原会话，在 DSH 的原生问题或审批面板处理。'
    :'DSH 报告本轮等待用户回复或处理。请打开原会话核对并处理实际提问或审批。';
  if(!sessionAvailable)hint+=' 当前关联会话不可用，请在 DSH 核对。';
  el('detail-native-wait-hint').textContent=hint;
  count.textContent=questions.length+' 组待回复问题';count.hidden=!questions.length;
  // Native tool calls can contain multiple question items. Show only the
  // public question text from unresolved calls, never call/answer IDs, raw tool
  // JSON, options/authorization controls, or the assistant's ordinary prose.
  const texts=[];
  for(const q of questions)for(const item of Array.isArray(q.items)?q.items:[])
    if(typeof item?.question==='string'&&item.question.trim())texts.push(item.question);
  list.replaceChildren(...texts.map(text=>node('li','',text)));list.hidden=!texts.length;
}
function renderDetail() {
  if (!el('detail').open || !detailRef) return;
  // Keep the modal's *one* reading position across passive reconciliation.
  // Never jump to a new reply (or to the page bottom). Explicit feedback and
  // approval actions below still move focus into view when requested.
  const scroller=detailScroller(),top=scroller.scrollTop;
  try { renderDetailContent(); }
  finally { scroller.scrollTop=top; }
}
function renderDetailContent() {
  const c=detailCard();
  if (!c) {
    el('detail-title').textContent='任务不可用'; el('detail-missing').hidden=false;
    el('detail-sections').hidden=true; el('detail-edit').hidden=true;
    el('detail-open-session').hidden=true; el('detail-execute').hidden=true;el('detail-delete').hidden=true;
    notice('detail-deletion-status');renderNativeWait(null,false);
    closeHandoffView();detailSignature=''; controlDetail(); return;
  }
  el('detail-missing').hidden=true; el('detail-sections').hidden=false;
  const permitted=editable(c), phase=c.execution?.phase, eligible=canRework(c), act=executionAction(c);
  el('detail-edit').hidden=!permitted||deleting(c);
  el('detail-delete').hidden=!permitted;
  el('detail-delete').textContent='删除任务';
  notice('detail-deletion-status',deleting(c)?'此前版本的关联会话删除结果尚未确认；本版本不会继续删除会话或重建会话。可以仅删除任务，不会对会话进行操作。':'');
  const sessionAvailable=!!c.sessionId&&scopedSessions(c.workspaceId).some(s=>s.id===c.sessionId);
  el('detail-open-session').hidden=!insideHarness||!permitted||deleting(c)||!sessionAvailable;
  el('detail-open-session-label').textContent=awaitingNative(c)?'打开会话处理':'打开会话';
  const executeButton=el('detail-execute');
  executeButton.hidden=!insideHarness||!act;
  executeButton.textContent=isPending(c)?'正在处理…':act?.label||'';
  executeButton.title=act?.rework?'先填写新的修改意见，不会直接开始执行':act?.resume?'核验原有执行，不自动重发':act?.retry?'明确重试此任务':'发送任务并开始执行';
  const signature=JSON.stringify([c.id,c.version,c.workspaceTitle,c.workspaceAvailable,modelLabel(c.modelSelection),isPending(c),permitted,eligible,sessionAvailable,shared(c)]);
  if (signature===detailSignature) { controlDetail(); return; }
  detailSignature=signature;
  el('detail-title').textContent=c.title;
  const statusBadge=node('span','pill detail-status',stages[c.status]?.label||'状态待确认');
  const badges=[statusBadge];
  if (phase&&phaseLabels[phase]) {
    const executionBadge=node('span','execution-badge detail-phase',phaseLabel(c,phase));
    executionBadge.dataset.phase=phase;
    if(c.execution?.error)executionBadge.title=String(c.execution.error);
    badges.push(executionBadge);
  }
  el('detail-meta').replaceChildren(...badges,node('span','',workspaceTitle(c)+(permitted?'':'（不可用）')),
    node('span','',modelLabel(c.modelSelection)),node('span','','版本 '+c.version),
    node('span','','更新 '+stateDate(c.updatedAt,true)));
  readText('detail-prompt',c.executionPrompt);
  renderNativeWait(c,sessionAvailable);
  renderDetailChecklist(c);
  renderMessages(c);
  el('feedback-status').textContent=shared(c)?sharedHint:deleting(c)?'此前版本的会话状态待确认；请先核对 DSH 实际会话。':scopedProgress(c)?.kind==='uncertain'?'请打开关联会话核对实际状态；状态确认前不能返工或验收。':awaitingNative(c)?'请在原 DSH 会话中处理原生问题。任务尚未结束，不可在看板发送返工意见或确认验收。':eligible
    ? (canApprove(c)?(checklistComplete(c)?'可以确认验收，或填写修改意见退回返工。':'请先勾选全部验收项，或填写修改意见退回返工。'):'') + '发送修改意见只会在原关联会话发送本次文字；不会重发标题或执行 Prompt。'
    : canApprove(c) ? (checklistComplete(c)?'如果已核对交付成果，可在这里人工验收通过。':'请先勾选全部验收项，再确认人工验收。')
    : scopedProgress(c)?.kind==='queued'?'关联会话中有输入在排队。请在原会话查看队列；看板不会重复发送。'
    : active(c) ? '任务仍在执行或等待用户；本轮结束前不能发送新的返工意见。'
    : c.status==='done' ? '任务已验收。可重新打开至待办后填写修改意见；在关联会话直接开始新一轮，也会重新进入进行中。'
    : !c.sessionId || !scopedSessions(c.workspaceId).some(s=>s.id===c.sessionId) ? '返工需要可用的关联会话。'
    : ['failed','canceled'].includes(phase) ? (nativeOnlyCycle(c)?'会话中的本轮执行未成功结束。请打开原会话核对；看板不会重发历史输入。':'本次执行未成功结束。可明确重试现有任务。')
    : '待进入验收状态后，可继续发送修改意见。';
  fillRecords('detail-history',c.history||[],'暂无变更记录');
  controlDetail();
}
function openDetail(c) {
  if (changing||loading||!loaded||el('detail').open||el('editor').open) return;
  closeHandoffView();detailRef={id:c.id,workspaceId:c.workspaceId};detailSignature='';
  el('detail-feedback').value=''; el('execution-records').open=false;
  notice('detail-error'); notice('detail-action-status');
  el('detail').showModal();renderDetail();el('detail-close').focus({preventScroll:true});detailScroller().scrollTop=0;
  if(editable(c)&&!shared(c)&&!deleting(c)&&c.execution?.phase==='finished') {
    const p=scopedProgress(c),turn=p?(p.lastTurn??c.execution.turn??-1):Math.max(c.execution.turn??-1,...(c.execution.nativeWait?.relatedTurns||[]));
    if(!c.handoffs?.some(h=>h.attemptId===c.execution.id&&(turn<0||h.turn===turn)))void recoverDetail(c);
  }
}
async function recoverDetail(c) {
  // Passive owner-only retrieval can supplement previously completed tasks;
  // the Host validates official persisted turn evidence. No execute bridge.
  try {
    const result=await api(cardPath(c)+'/detail','GET',undefined,c.workspaceId);
    const latest=data.cards.find(row=>row.id===c.id&&row.workspaceId===c.workspaceId);
    if (result?.id===c.id && result.workspaceId===c.workspaceId && latest && result.version>latest.version) {
      data.cards=data.cards.map(row=>row===latest?result:row); render();
    }
  }catch { /* Existing audit/history and open-session remain available. */ }
}
function detailDraft() {
  return el('detail-feedback').value.trim()!=='';
}
async function closeDetail(action) {
  if(changing)return;
  if(detailDraft()&&!(await ask('放弃未保存的记录？','修改意见尚未发送。','放弃并继续')))return;
  const ref=detailRef;
  closeHandoffView();el('detail').close();detailRef=null;detailSignature='';
  if(typeof action==='function')action();
  else if(ref)titleFocus(ref.id,ref.workspaceId);
}
el('detail-close').addEventListener('click',()=>void closeDetail());
el('detail').addEventListener('cancel',e=>{e.preventDefault();void closeDetail();});
el('detail-edit').addEventListener('click',()=>{const c=detailCard();if(editable(c)&&!deleting(c)&&!nativeWait(c))openEditor(c);});
el('detail-delete').addEventListener('click',()=>void deleteCard(detailCard()));
el('detail-execute').addEventListener('click',()=>{const c=detailCard();if(c)execute(c);});
el('detail-open-session').addEventListener('click',()=>{const c=detailCard();if(c)void closeDetail(()=>sendOpen(c));});
// Owner-local, read-only full handoffs. The global state remains the small,
// durable audit mirror; only the currently open task asks for official content.
// Do not replace a legacy excerpt until every page in one snapshot is received.
let handoffView=null,detailMessagesSignature='',previewFocus=null,previewAsset=null;
const resourceId=id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id);
const handoffInt=n=>Number.isSafeInteger(n)&&n>=0;
const mediaTypes=new Set(['image/png','image/jpeg','image/webp','image/gif']);
const handoffEligible=c=>!!c&&!!c.sessionId&&editable(c)&&!shared(c)&&!deleting(c)&&scopedSessions(c.workspaceId).some(s=>s.id===c.sessionId);
const handoffHasEvidence=c=>!!c?.handoffs?.length||c?.execution?.phase==='finished'||handoffInt(scopedProgress(c)?.lastTurn);
const viewLive=v=>!!v&&handoffView===v&&el('detail').open&&handoffEligible(detailCard())&&cardKey(detailCard())===v.key&&detailCard().sessionId===v.sessionId;
function setHandoffStatus(text='',retry=false){
  notice('detail-handoff-note',text);el('detail-handoff-status').hidden=!text;
  el('detail-handoff-retry').hidden=!retry;
}
function dropAsset(view,id,entry){
  if(view.assets.get(id)===entry)view.assets.delete(id);
  view.assetBytes-=entry.size;entry.size=0;
  entry.controller.abort();
  if(entry.url){URL.revokeObjectURL(entry.url);entry.url=null;}
}
function discardAssets(view,keep=new Set()){
  for(const [id,entry] of view.assets)if(!keep.has(id))dropAsset(view,id,entry);
}
function assetLimit(){const error=new Error('图片预览资源已达到上限');error.name='HandoffAssetLimit';return error;}
function acquireImageSlot(view,signal){
  if(signal.aborted)return Promise.reject(new DOMException('Aborted','AbortError'));
  if(view.reading<4){view.reading++;return Promise.resolve();}
  return new Promise((resolve,reject)=>{
    const ready=()=>{signal.removeEventListener('abort',abort);view.reading++;resolve();};
    const abort=()=>{const index=view.waiters.indexOf(ready);if(index>=0)view.waiters.splice(index,1);reject(new DOMException('Aborted','AbortError'));};
    view.waiters.push(ready);signal.addEventListener('abort',abort,{once:true});
  });
}
function releaseImageSlot(view){view.reading--;if(view.waiters.length&&view.reading<4)view.waiters.shift()();}
const resourceGap=value=>value===true||Number.isSafeInteger(value)&&value>0||Array.isArray(value)&&value.length>0;
function closeHandoffView(){
  const view=handoffView;handoffView=null;detailMessagesSignature='';
  if(el('handoff-preview').open)el('handoff-preview').close();
  clearImagePreview();
  if(view){view.controller?.abort();clearTimeout(view.retry);discardAssets(view);}
  setHandoffStatus();
}
function pauseHandoffs(){
  const view=handoffView;
  if(view?.controller){view.controller.abort();view.controller=null;view.requestKey=null;}
  if(view){clearTimeout(view.retry);view.retry=null;}
  // No in-flight image read is required while an iframe is hidden; leave
  // already-decoded object URLs alive until the detail actually closes.
  for(const [id,entry] of view?.assets||[])if(!entry.url){entry.paused=true;dropAsset(view,id,entry);}
}
function resumeHandoffs(){
  if(!visiblePage()||!el('detail').open)return;
  const c=detailCard();if(c){syncHandoffs(c);for(const image of el('detail-messages').querySelectorAll('.handoff-image-button[data-pending=true]'))image.dispatchEvent(new Event('handoff-retry-image'));}
}
function handoffRequestKey(c){
  return JSON.stringify([c.version,c.sessionId,c.handoffs?.map(h=>[h.turn,h.attemptId,h.truncated]),c.execution?.phase,scopedProgress(c)?.lastTurn]);
}
function cleanResource(raw){
  if(!raw||!resourceId(raw.id)||!['file','image'].includes(raw.kind))return null;
  return {id:raw.id,kind:raw.kind,name:typeof raw.name==='string'?raw.name:'',description:typeof raw.description==='string'?raw.description:'',
    preview:raw.preview===true,openable:raw.openable!==false,...(typeof raw.target==='string'?{target:raw.target}:{})};
}
function appendProjectionRow(blocks,raw){
  if(!raw||raw.role!=='assistant'||!['text','image','file'].includes(raw.kind)||!handoffInt(raw.turn)||!handoffInt(raw.seq)||!handoffInt(raw.blockIndex))
    throw new Error('无效的原会话交接记录');
  const key=raw.seq+':'+raw.blockIndex,prior=blocks.get(key);
  const next=prior||{kind:raw.kind,turn:raw.turn,seq:raw.seq,blockIndex:raw.blockIndex,at:raw.at,attemptId:raw.attemptId,
    interrupted:raw.interrupted===true,resources:[],text:'',done:false};
  next.resourcesUnavailable=next.resourcesUnavailable||resourceGap(raw.resourcesUnavailable);
  if(next.kind!==raw.kind||next.turn!==raw.turn||next.done)throw new Error('交接记录分页重复或不一致');
  if(raw.kind==='text'){
    if(typeof raw.text!=='string'||!handoffInt(raw.offset)||raw.offset!==next.text.length||typeof raw.done!=='boolean')
      throw new Error('交接记录文字分页不连续');
    next.text+=raw.text;next.done=raw.done;
    for(const item of Array.isArray(raw.resources)?raw.resources:[]){
      const clean=cleanResource(item);
      if(clean&&typeof clean.target==='string'&&!next.resources.some(x=>x.target===clean.target&&x.id===clean.id&&x.kind===clean.kind))next.resources.push(clean);
    }
  }else{
    next.resource=cleanResource(raw);
    next.name=typeof raw.name==='string'?raw.name:'';
    next.description=typeof raw.description==='string'?raw.description:'';
    next.done=true;
  }
  blocks.set(key,next);
}
async function readHandoffProjection(view,c,controller){
  let cursor=0,snapshot=null,throughSeq=null,partial=false,blocks=new Map(),coveredTurns=new Set();
  do{
    const params=new URLSearchParams({cursor:String(cursor)});
    if(snapshot!==null){params.set('snapshot',snapshot);params.set('throughSeq',String(throughSeq));}
    const page=await api(cardPath(c)+'/handoffs?'+params,'GET',undefined,c.workspaceId,{handoff:true,signal:controller.signal});
    if(!viewLive(view)||controller.signal.aborted)throw new Error('交接读取已取消');
    if(!page||typeof page.snapshot!=='string'||!page.snapshot||page.snapshot.length>512||!Number.isSafeInteger(page.throughSeq)||
      !Array.isArray(page.rows)||!Array.isArray(page.coveredTurns)||page.coveredTurns.some(n=>!handoffInt(n))||typeof page.partial!=='boolean'||
      page.nextCursor!==null&&(!handoffInt(page.nextCursor)||page.nextCursor<=cursor)||
      snapshot!==null&&(snapshot!==page.snapshot||throughSeq!==page.throughSeq))throw new Error('原会话交接分页已变更');
    snapshot=page.snapshot;throughSeq=page.throughSeq;partial||=page.partial||resourceGap(page.resourcesUnavailable);
    for(const row of page.rows)appendProjectionRow(blocks,row);
    for(const turn of page.coveredTurns)coveredTurns.add(turn);
    cursor=page.nextCursor;
  }while(cursor!==null);
  const rows=[...blocks.values()].sort((a,b)=>a.turn-b.turn||a.seq-b.seq||a.blockIndex-b.blockIndex);
  if(rows.some(row=>!row.done||row.seq>throughSeq||!coveredTurns.has(row.turn)))throw new Error('原会话交接记录尚不完整');
  return {snapshot,throughSeq,rows,coveredTurns,partial:partial||rows.some(row=>row.resourcesUnavailable)};
}
function syncHandoffs(c,force=false){
  if(!el('detail').open||!handoffEligible(c)){
    if(handoffView)closeHandoffView();
    return;
  }
  if(!handoffHasEvidence(c))return;
  const key=cardKey(c);
  if(handoffView&&(handoffView.key!==key||handoffView.sessionId!==c.sessionId))closeHandoffView();
  const view=(handoffView||={key,sessionId:c.sessionId,requestKey:null,controller:null,retry:null,projection:null,revision:0,assets:new Map(),assetBytes:0,reading:0,waiters:[]});
  if(!visiblePage())return;
  const requestKey=handoffRequestKey(c);
  if(!force&&view.requestKey===requestKey)return;
  clearTimeout(view.retry);view.controller?.abort();view.requestKey=requestKey;
  const controller=view.controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),45000);
  void readHandoffProjection(view,c,controller).then(projection=>{
    if(!viewLive(view)||view.controller!==controller||controller.signal.aborted)return;
    view.projection=projection;view.revision++;
    const ids=new Set();
    for(const row of projection.rows){
      if(row.resource)ids.add(row.resource.id);
      for(const resource of row.resources)ids.add(resource.id);
    }
    if(previewAsset?.view===view)ids.add(previewAsset.id);
    discardAssets(view,ids);
    const fresh=detailCard(),older=(fresh.handoffs||[]).some(h=>h.truncated&&(!projection.coveredTurns.has(h.turn)||h.sessionId!==view.sessionId));
    setHandoffStatus(projection.partial||older?'部分原会话交接内容暂不可用，仍显示已核实记录；可打开关联会话核对。':'',projection.partial||older);
    redrawHandoffMessages(fresh);
  }).catch(()=>{
    if(!viewLive(view)||view.controller!==controller)return;
    setHandoffStatus('暂时无法读取完整原会话交接内容，已保留现有记录。可重新读取或打开关联会话。',true);
    // A single retry on user request or a later semantic update, never poll
    // all stored sessions or repeatedly fetch a failing historical journal.
  }).finally(()=>{
    clearTimeout(timeout);
    if(view.controller===controller)view.controller=null;
  });
}
function redrawHandoffMessages(c){
  if(!el('detail').open||!c)return;
  const scroller=detailScroller(),top=scroller.scrollTop;
  try{renderMessages(c);}finally{scroller.scrollTop=top;}
}
el('detail-handoff-retry').addEventListener('click',()=>{const c=detailCard();if(c)syncHandoffs(c,true);});
el('detail').addEventListener('close',()=>{if(!el('detail').open)closeHandoffView();});
function originalHandoffButton(c){
  if(!insideHarness||!handoffEligible(c))return node('span','','请在原会话查看');
  return btn('打开原会话','plain',()=>{const fresh=detailCard();if(fresh&&cardKey(fresh)===cardKey(c)&&handoffEligible(fresh))void closeDetail(()=>sendOpen(fresh));});
}
function unavailableHandoff(c,label){
  const span=node('span','handoff-resource-fallback');span.append(node('span','',label+'；'),originalHandoffButton(c));return span;
}
function clearImagePreview(){
  el('handoff-preview-image').removeAttribute('src');
  el('handoff-preview-image').alt='';
  const previous=previewAsset;previewAsset=null;
  if(previous&&handoffView===previous.view){
    const used=previous.view.projection?.rows.some(row=>row.resource?.id===previous.id||row.resources.some(r=>r.id===previous.id));
    if(!used){const entry=previous.view.assets.get(previous.id);if(entry)dropAsset(previous.view,previous.id,entry);}
  }
}
function closeImagePreview(){if(el('handoff-preview').open)el('handoff-preview').close();}
el('handoff-preview-close').addEventListener('click',closeImagePreview);
el('handoff-preview').addEventListener('cancel',event=>{event.preventDefault();closeImagePreview();});
el('handoff-preview').addEventListener('close',()=>{
  clearImagePreview();const focus=previewFocus;previewFocus=null;
  if(el('detail').open)(focus?.isConnected?focus:el('detail-close')).focus({preventScroll:true});
});
function showImagePreview(view,resource,url,trigger,label){
  if(!viewLive(view)||!trigger.isConnected||!url||el('handoff-preview').open)return;
  previewFocus=trigger;previewAsset={view,id:resource.id};
  el('handoff-preview-title').textContent=label||resource.name||'图片预览';
  const image=el('handoff-preview-image');image.alt=label||resource.name||'交接图片';image.src=url;
  el('handoff-preview').showModal();el('handoff-preview-close').focus({preventScroll:true});
}
function rasterMatches(bytes,type){
  const ascii=(at,n)=>String.fromCharCode(...bytes.subarray(at,at+n));
  if(type==='image/png')return bytes.length>=8&&[137,80,78,71,13,10,26,10].every((n,i)=>bytes[i]===n);
  if(type==='image/jpeg')return bytes.length>=3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
  if(type==='image/gif')return ['GIF87a','GIF89a'].includes(ascii(0,6));
  return type==='image/webp'&&ascii(0,4)==='RIFF'&&ascii(8,4)==='WEBP';
}
async function getHandoffImage(view,c,resource){
  if(!viewLive(view)||!visiblePage()||!resourceId(resource.id)||resource.preview!==true)throw new Error('未授权预览');
  const existing=view.assets.get(resource.id);
  if(existing)return existing.promise;
  if(view.assets.size>=32||view.assetBytes>=64*1024*1024)throw assetLimit();
  const controller=new AbortController(),entry={controller,promise:null,url:null,size:0,paused:false};view.assets.set(resource.id,entry);
  const cap=8*1024*1024,totalCap=64*1024*1024;let timeout,acquired=false;
  entry.promise=(async()=>{
    await acquireImageSlot(view,controller.signal);acquired=true;
    if(controller.signal.aborted||!viewLive(view)||view.assets.get(resource.id)!==entry)throw new DOMException('Aborted','AbortError');
    timeout=setTimeout(()=>controller.abort(),15000);
    const url=new URL('/studio-taskboard-api/'+cardPath(c)+'/handoff-image',location.origin);
    url.searchParams.set('workspace',c.workspaceId);url.searchParams.set('resource',resource.id);
    const r=await fetch(url,{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal:controller.signal,headers:{'X-Board-Handoff':'local'}});
    const type=(r.headers.get('content-type')||'').split(';')[0].trim().toLowerCase(),declared=r.headers.get('content-length');
    if(!r.ok||r.redirected||r.url!==url.href||!mediaTypes.has(type)||declared!==null&&(!/^\d+$/.test(declared)||Number(declared)>cap)||!r.body)
      throw new Error('图片类型或大小不可用');
    const reader=r.body.getReader(),chunks=[];let size=0,first=new Uint8Array(12),head=0;
    try{
      while(true){
        const part=await reader.read();if(part.done)break;
        if(controller.signal.aborted||!viewLive(view)||view.assets.get(resource.id)!==entry)throw new DOMException('Aborted','AbortError');
        size+=part.value.byteLength;
        if(size>cap||view.assetBytes+part.value.byteLength>totalCap){await reader.cancel();throw assetLimit();}
        entry.size+=part.value.byteLength;view.assetBytes+=part.value.byteLength;
        if(head<first.length){const count=Math.min(first.length-head,part.value.byteLength);first.set(part.value.subarray(0,count),head);head+=count;}
        chunks.push(part.value);
      }
    }finally{reader.releaseLock();}
    if(!viewLive(view)||controller.signal.aborted||view.assets.get(resource.id)!==entry||size===0||!rasterMatches(first.subarray(0,head),type))throw new Error('图片未通过校验');
    entry.url=URL.createObjectURL(new Blob(chunks,{type}));return entry.url;
  })().catch(error=>{
    if(view.assets.get(resource.id)===entry)dropAsset(view,resource.id,entry);
    if(entry.paused){const paused=new Error('图片读取已暂停');paused.name='HandoffAssetPaused';throw paused;}
    throw error;
  }).finally(()=>{clearTimeout(timeout);if(acquired)releaseImageSlot(view);});
  return entry.promise;
}
function renderHandoffImage(view,c,resource,label){
  if(!resource?.preview)return unavailableHandoff(c,'图片暂不可用');
  const title=label||resource.name||'交接图片';
  const wrap=node('span','handoff-image');
  const trigger=btn('图片','handoff-image-button',()=>{const image=trigger.querySelector('img');if(image?.src)showImagePreview(view,resource,image.src,trigger,title);});
  trigger.disabled=true;trigger.dataset.pending='true';trigger.setAttribute('aria-label','放大图片：'+title);
  wrap.append(trigger);
  let pending=false;
  const load=()=>{
    if(pending||!viewLive(view)||!visiblePage()||trigger.dataset.pending!=='true')return;
    pending=true;
    void getHandoffImage(view,c,resource).then(url=>{
      if(!trigger.isConnected||!viewLive(view))return;
      const image=node('img');image.alt=title;image.src=url;
      image.addEventListener('error',()=>{if(trigger.isConnected)wrap.replaceChildren(unavailableHandoff(c,'图片无法显示'));});
      trigger.replaceChildren(image);trigger.disabled=false;trigger.dataset.pending='false';
    }).catch(error=>{
      if(!trigger.isConnected||!viewLive(view)||error?.name==='HandoffAssetPaused'||!visiblePage())return;
      wrap.replaceChildren(unavailableHandoff(c,error?.name==='HandoffAssetLimit'?'图片较多或过大，预览已达上限':'图片暂不可用'));
    }).finally(()=>{
      pending=false;
      // If visibility resumed during the aborted request, re-arm this one
      // still-mounted node rather than waiting for an unrelated board update.
      if(trigger.isConnected&&viewLive(view)&&visiblePage()&&trigger.dataset.pending==='true'&&!view.assets.has(resource.id))queueMicrotask(load);
    });
  };
  trigger.addEventListener('handoff-retry-image',load);
  // Lazy-load only images that intersect the current detail's scroll viewport.
  // This avoids allocating an arbitrary number of 8 MiB resources at once.
  if(typeof IntersectionObserver==='function'){
    const observer=new IntersectionObserver(entries=>{
      if(!trigger.isConnected||!viewLive(view)){observer.disconnect();return;}
      if(entries.some(entry=>entry.isIntersecting)){observer.disconnect();load();}
    },{root:detailScroller(),rootMargin:'240px'});
    observer.observe(trigger);
  }else queueMicrotask(load);
  return wrap;
}
async function openHandoffResource(view,c,resource,button){
  if(!viewLive(view)||!resourceId(resource.id)||!resource.openable||button.disabled)return;
  button.disabled=true;
  try{
    const result=await api(cardPath(c)+'/handoff-open','POST',{resourceId:resource.id},c.workspaceId);
    if(!viewLive(view)||!button.isConnected)return;
    if(result?.kind==='original'){void closeDetail(()=>sendOpen(detailCard()||c));return;}
    if(result?.kind!=='presented'||result.sessionId!==view.sessionId||!handoffInt(result.seq)||!handoffInt(result.index))throw new Error('交接文件无法打开');
    const url=new URL('/api/present.open',location.origin);
    url.search=new URLSearchParams({sessionId:result.sessionId,seq:String(result.seq),index:String(result.index),action:'open'});
    const res=await fetch(url,{method:'POST',credentials:'same-origin',redirect:'error',cache:'no-store'});
    if(!res.ok||res.status!==204)throw new Error('文件打开失败');
    if(viewLive(view))notify('已打开交付文件。');
  }catch{
    if(viewLive(view)&&button.isConnected){
      // Do not fall back to guessing a local path or another file action.
      const hint=unavailableHandoff(c,'文件暂时无法打开');
      button.after(hint);
    }
  }finally{if(button.isConnected)button.disabled=false;}
}
function previewHandoffResource(view,c,resource,button){
  if(button.disabled||!viewLive(view)||!resource.preview)return;
  button.disabled=true;
  void getHandoffImage(view,c,resource).then(url=>showImagePreview(view,resource,url,button,resource.name)).catch(error=>{
    if(viewLive(view)&&button.isConnected)button.after(unavailableHandoff(c,error?.name==='HandoffAssetLimit'?'图片较多或过大，预览已达上限':'图片预览暂不可用'));
  }).finally(()=>{if(button.isConnected)button.disabled=false;});
}
function renderHandoffFile(view,c,row){
  const file=node('div','handoff-file'),info=node('div','handoff-file-info'),actions=node('div','handoff-file-actions');
  info.append(node('strong','',row.name||row.resource?.name||'交付文件'));
  if(row.description||row.resource?.description)info.append(node('span','',row.description||row.resource.description));
  const resource=row.resource;
  if(resource?.preview){const b=btn('预览','secondary',()=>previewHandoffResource(view,c,resource,b));actions.append(b);}
  if(resource?.openable){const b=btn('打开','secondary',()=>void openHandoffResource(view,c,resource,b));actions.append(b);}
  if(!actions.children.length)actions.append(unavailableHandoff(c,'文件暂不可用'));
  file.append(info,actions);return file;
}
function markdownHandoffOptions(view,c,resources=[]){
  const mapped=(target,kind)=>{
    const matches=resources.filter(r=>r.target===target&&(!kind||r.kind===kind)&&resourceId(r.id));
    return matches.length&&matches.every(r=>r.id===matches[0].id)?matches[0]:null;
  };
  return {
    image(target,alt){const resource=mapped(target,'image');return resource?.preview&&viewLive(view)?renderHandoffImage(view,c,resource,alt):null;},
    link(target){
      const resource=mapped(target,'file')||mapped(target,'image');
      if(!resource||!viewLive(view)||!resource.openable&&!resource.preview)return null;
      const b=node('button','handoff-resource-link');b.type='button';
      b.addEventListener('click',()=>resource.kind==='image'&&resource.preview?previewHandoffResource(view,c,resource,b):void openHandoffResource(view,c,resource,b));
      return b;
    },
    missingImage(){return unavailableHandoff(c,'图片未能验证');}
  };
}
function renderHandoffMarkdown(target,text,options){
  target.classList.add('agent-markdown');
  if(typeof window.renderAgentMarkdown==='function'){
    try { window.renderAgentMarkdown(target,text,options);return; }catch{}
  }
  target.classList.add('markdown-plaintext');target.textContent=text;
}
// Actual exchange only; the old audit history remains separate and unchanged.
function renderMessages(c) {
  syncHandoffs(c);
  const list=el('detail-messages'),view=handoffView,projection=viewLive(view)?view.projection:null;
  const signature=JSON.stringify([cardKey(c),c.handoffs,c.comments,c.execution?.id,c.execution?.phase,awaitingNative(c),view?.revision||0]);
  if(signature===detailMessagesSignature)return;
  detailMessagesSignature=signature;
  const legacy=[],official=[],latestTurn=new Map(),handoffs=c.handoffs||[];
  for(const h of handoffs)if(Number.isSafeInteger(h.turn))latestTurn.set(h.attemptId,Math.max(latestTurn.get(h.attemptId)??-1,h.turn));
  for(const handoff of handoffs) if(typeof handoff.text==='string'&&!(projection?.coveredTurns.has(handoff.turn)&&handoff.sessionId===view.sessionId)) {
    const intermediate=handoff.attemptId===c.execution?.id&&(!!nativeWait(c)||scopedProgress(c)&&active(c))||handoff.turn<latestTurn.get(handoff.attemptId);
    const label=intermediate?'DSH 本轮回复':'DSH 最终回复';
    legacy.push({role:'assistant',at:handoff.at,text:handoff.text,label:label+(handoff.truncated?'（节选）':'')});
  }
  for(const comment of c.comments||[]) if(typeof comment.text==='string')legacy.push({
    role:'user',at:comment.at,text:comment.text,label:comment.kind==='rework'?'修改意见':comment.kind==='session-user'?'会话输入':'评论'
  });
  if(projection){
    const groups=new Map(),lastResponse=new Map();
    for(const block of projection.rows){
      const key=block.turn+':'+block.seq;
      if(!groups.has(key))groups.set(key,{role:'assistant',at:block.at,turn:block.turn,seq:block.seq,blocks:[]});
      groups.get(key).blocks.push(block);
      if(block.kind==='text'||block.kind==='image')lastResponse.set(block.turn,block.seq);
    }
    for(const group of groups.values()){
      group.label=group.blocks.every(b=>b.kind==='file')?'交付文件':group.blocks.some(b=>b.interrupted)?'DSH 回复（已中断）':lastResponse.get(group.turn)===group.seq?'DSH 最终回复':'DSH 本轮回复';
      official.push(group);
    }
  }
  // Never reorder the official journal's seq/block order, even if the
  // clock moved. Merge historical human/audit mirrors by their timestamps.
  const stamp=row=>Date.parse(row.at)||0;
  legacy.sort((a,b)=>stamp(a)-stamp(b));
  const rows=[];let i=0,j=0;
  while(i<official.length||j<legacy.length){
    if(i>=official.length||j<legacy.length&&stamp(legacy[j])<stamp(official[i]))rows.push(legacy[j++]);
    else rows.push(official[i++]);
  }
  list.replaceChildren(...rows.map(row=>{
    const li=node('li','chat-message');li.dataset.role=row.role;
    const meta=node('div','chat-meta',row.label+(row.at?' · '+stateDate(row.at,true):''));
    const bubble=node('div','chat-bubble');
    if(row.blocks){
      for(const block of row.blocks){
        if(block.kind==='text'){
          const segment=node('div','handoff-text-block');
          renderHandoffMarkdown(segment,block.text,markdownHandoffOptions(view,c,block.resources));
          if(block.resourcesUnavailable&&!segment.querySelector('.handoff-resource-fallback'))segment.append(unavailableHandoff(c,'部分附件暂不可用'));
          bubble.append(segment);
        }else if(block.kind==='image')bubble.append(renderHandoffImage(view,c,block.resource,block.name));
        else bubble.append(renderHandoffFile(view,c,block));
      }
    } else if(row.role==='assistant')renderHandoffMarkdown(bubble,row.text,markdownHandoffOptions(view,c));
    else bubble.textContent=row.text;
    li.append(meta,bubble);return li;
  }));
  if(!rows.length)list.append(node('li','chat-empty','暂无评论或已记录的回复。可打开关联会话查看实际内容。'));
}
function openFeedback(c) {
  if(!el('detail').open)openDetail(c);
  const fresh=detailCard();
  if(!fresh||fresh.id!==c.id||fresh.workspaceId!==c.workspaceId)return;
  if(canRework(fresh)) {
    el('feedback-form').hidden=false;el('detail-feedback').focus();
    el('detail-feedback').scrollIntoView({block:'nearest'});
  } else {
    notice('detail-error','当前任务尚不能返工：需要可用的关联会话及可返工状态。');
  }
}
function checklistComplete(c) {
  return !!c&&(c.checklist||[]).every(item=>item.done===true);
}
function renderDetailChecklist(c) {
  const items=c.checklist||[];
  el('detail-check-wrap').hidden=!items.length;
  el('detail-check-count').textContent='已核对 '+items.filter(i=>i.done===true).length+'/'+items.length+' 项';
  el('detail-checklist').replaceChildren(...items.map((item,index)=>{
    const li=node('li'), label=node('label','detail-check-item'), input=node('input');
    input.type='checkbox'; input.checked=item.done===true;
    input.disabled=!canApprove(c)||loading||changing||!loaded||!!dispatching;
    input.addEventListener('change',()=>void saveDetailChecklist(c,index,input));
    label.append(input,node('span','',item.text));li.append(label);return li;
  }));
}
async function saveDetailChecklist(rendered,index,input) {
  const desired=input.checked, old=rendered.checklist[index].done===true;
  // Keep the last confirmed check state until the owner PATCH succeeds. No
  // optimistic second check, auto-retry, status transition or model invocation.
  input.checked=old;
  const c=detailCard();
  if(changing||loading||checklistSaving||!loaded||dispatching||!canApprove(c))return;
  if(!c||c.id!==rendered.id||c.workspaceId!==rendered.workspaceId||
      c.version!==rendered.version||c.checklist[index]?.text!==rendered.checklist[index]?.text) {
    detailSignature='';renderDetail();notice('detail-error','验收清单已更新，请核对当前状态后重新勾选。');
    await refresh();return;
  }
  if(desired===old)return;
  const checklist=c.checklist.map((item,i)=>({text:item.text,done:i===index?desired:item.done===true}));
  const shouldFocus=document.activeElement===input;
  abandonBackgroundRead();checklistSaving=true;changing=true;notice('detail-error');notice('detail-action-status');controlState();
  try {
    const result=await api(cardPath(c),'PATCH',{version:c.version,checklist},c.workspaceId);
    if(result?.id!==c.id||result.workspaceId!==c.workspaceId||!Number.isSafeInteger(result.version)||
        result.version<=c.version||!Array.isArray(result.checklist)||result.checklist.length!==checklist.length||
        result.checklist.some((item,i)=>item.text!==checklist[i].text||item.done!==checklist[i].done)) {
      throw new Error('服务器尚未返回可确认的验收清单。');
    }
    const latest=data.cards.find(row=>row.id===c.id&&row.workspaceId===c.workspaceId);
    if(latest&&result.version>=latest.version) {
      data.cards=data.cards.map(row=>row===latest?result:row);detailSignature='';render();
    }
    await refresh();
    if(loaded) { notice('detail-action-status','验收清单已保存。'); notify('验收清单已保存'); }
    else notice('detail-error','本次勾选已确认保存，但后续同步失败。恢复连接并刷新后再验收。');
  }catch(err) {
    await refresh();
    notice('detail-error',(err?.message||'暂未确认验收项保存结果。')+
      (loaded?' 已刷新为服务器的实际勾选状态，请重新核对。':' 尚未取得最新状态；暂不可验收，请先刷新。'));
  }finally {
    checklistSaving=false;changing=false;controlState();
    if(shouldFocus&&el('detail').open&&detailCard()?.id===c.id&&detailCard()?.workspaceId===c.workspaceId&&
      (document.activeElement===document.body||document.activeElement===input)) {
      const next=el('detail-checklist').querySelectorAll('input[type=checkbox]')[index];
      if(next&&!next.disabled)next.focus();
    }
  }
}
el('detail-check-refresh').addEventListener('click',async()=>{
  if(loading||changing)return;
  await refresh();
  if(loaded) {notice('detail-error');notice('detail-action-status','已刷新验收状态。');}
});
function canApprove(c) {
  return editable(c)&&c.status==='review'&&allowedTargets(c).includes('done');
}
function openApproval(c) {
  if(!el('detail').open)openDetail(c);
  const fresh=detailCard();
  if(fresh&&fresh.id===c.id&&fresh.workspaceId===c.workspaceId&&canApprove(fresh)) {
    if(checklistComplete(fresh)) {
      el('feedback-approve').hidden=false;el('feedback-approve').focus();
      el('feedback-approve').scrollIntoView({block:'nearest'});
    } else {
      const first=el('detail-checklist').querySelector('input:not(:checked):not(:disabled)');
      if(first){first.focus();first.scrollIntoView({block:'nearest'});}
      notice('detail-error','请先勾选全部验收项，再确认人工验收。');
    }
  }
}
el('feedback-approve').addEventListener('click',async()=>{
  const c=detailCard();
  if(!canApprove(c)||changing||loading||!loaded||dispatching)return;
  if(el('detail-feedback').value.trim()) {
    notice('detail-error','还有未发送的修改意见。请先发送返工意见，或清空输入框后再确认验收。');return;
  }
  if(!checklistComplete(c)) {
    notice('detail-error','请先勾选全部验收项，再确认人工验收。');return;
  }
  if(!(await approve(c)))return;
  const fresh=detailCard();
  if(!fresh||fresh.id!==c.id||fresh.workspaceId!==c.workspaceId||fresh.version!==c.version||
      !canApprove(fresh)||!checklistComplete(fresh)||el('detail-feedback').value.trim()) {
    notice('detail-error','任务或检查项已变化，请重新核对后再确认验收。');return;
  }
  await mutate(fresh.workspaceId,cardPath(fresh),'PATCH',{version:fresh.version,status:'done'},'人工验收通过',false,fresh.id);
});
function newReworkRecorded(row,before,text) {
  if(!row||row.id!==before.id||row.workspaceId!==before.workspaceId||row.version<=before.version)return false;
  const oldIds=new Set((before.comments||[]).map(comment=>comment.id));
  return (row.comments||[]).some(comment=>!oldIds.has(comment.id)&&comment.kind==='rework'&&comment.text===text&&
    typeof comment.attemptId==='string'&&comment.attemptId!==before.execution?.id);
}
el('detail-feedback').addEventListener('input',controlDetail);
el('feedback-form').addEventListener('submit',async e=>{
  e.preventDefault();const c=detailCard(), text=el('detail-feedback').value;
  if(!canRework(c)||!text.trim()||changing||loading||!loaded||dispatching)return;
  abandonBackgroundRead();changing=true;controlState();notice('detail-error');notice('detail-action-status');
  let confirmed=false, err=null;
  try {
    const row=await api(cardPath(c)+'/rework','POST',{version:c.version,feedback:text},c.workspaceId);
    confirmed=newReworkRecorded(row,c,text);
  }catch(error) { err=error; }
  // Always inspect authoritative state after the explicit request. A lost reply
  // never authorizes replay, and a stale/version conflict preserves the draft.
  await refresh();
  confirmed=confirmed||newReworkRecorded(detailCard(),c,text);
  if(confirmed) {
    el('detail-feedback').value='';detailSignature=''; renderDetail();
    notice('detail-action-status','本次修改意见已记录，请关注 DSH 实际执行结果。');
    notify('修改意见已记录');
  } else {
    notice('detail-error',(err?.message||'暂未确认本次修改意见已提交。')+' 输入内容仍保留；请核对聊天记录和执行状态后再决定是否发送。');
  }
  changing=false;controlState();
});
el('new').addEventListener('click',() => openEditor(null));
el('search').addEventListener('input',render);
el('reset').addEventListener('click',() => { el('search').value = ''; render(); el('search').focus(); });
el('workspace').addEventListener('change',() => {
  if (!current) {
    pendingProjectSelection=null;
    if(el('form-error').textContent==='正在同步刚选择的 DSH 项目，请稍候。')notice('form-error');
    renderSessions(); // A new destination never retains a session from another project.
    controlState();
  }
});
// A validated native theme message changes CSS values only. Reset absent
// roles to the neutral official-palette fallbacks, not a stale prior theme.
// Never apply arbitrary keys, selectors, settings or non-color CSS.
const THEME_ROLES = Object.freeze({
  bg:'bg',paper:'paper',panel:'panel',card:'card',control:'control',line:'line',softLine:'soft-line',
  ink:'ink',body:'body',muted:'muted',quiet:'quiet',accent:'accent',link:'link',accentSoft:'accent-soft',
  primary:'primary',primaryHover:'primary-hover',primaryInk:'primary-ink',hover:'hover',mask:'mask',code:'code',
});
function applyNativeTheme(message) {
  if (!['light','dark'].includes(message?.scheme) || !message.colors ||
      typeof message.colors !== 'object' || Array.isArray(message.colors)) return;
  const root = document.documentElement;
  root.style.colorScheme = message.scheme;
  for (const [key,css] of Object.entries(THEME_ROLES)) {
    const value = Object.hasOwn(message.colors,key) ? message.colors[key] : null;
    if (typeof value === 'string' && value.length <= 180 &&
        /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([0-9.,%+\-\s/eE]+\)|color\((?:srgb(?:-linear)?|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?)\s+[0-9.,%+\-\s/eE]+\))$/i.test(value) && CSS.supports('color',value)) {
      root.style.setProperty('--'+css,value);
    } else root.style.removeProperty('--'+css);
  }
}
window.addEventListener('message', e => {
  if (!insideHarness || e.source !== window.parent || e.origin !== location.origin) return;
  if (e.data?.type === 'board-theme') { applyNativeTheme(e.data); return; }
  if (e.data?.type==='board-project-picked'||e.data?.type==='board-project-picker-error') {
    if(!newProjectToken||e.data.requestId!==newProjectToken||current||!el('editor').open)return;
    if(e.data.type==='board-project-picker-error'){
      notice('form-error',typeof e.data.error==='string'?e.data.error.slice(0,500):'DSH 项目选择器暂不可用。');return;
    }
    if(typeof e.data.workspaceId!=='string'||!e.data.workspaceId||e.data.workspaceId.length>512)return;
    pendingProjectSelection={requestId:newProjectToken,workspaceId:e.data.workspaceId};
    if(!applyPendingProject())notice('form-error','正在同步刚选择的 DSH 项目，请稍候。');
    controlState();void refresh();return;
  }
  if (e.data?.type === 'board-models') {
    const chosen = el('editor').open ? selectedModel() : null;
    catalogReady = true;
    catalog = {groups:Array.isArray(e.data.groups) ? e.data.groups : [],
      defaultSelection:e.data.defaultSelection || null, unavailableReason:e.data.unavailableReason || e.data.error || ''};
    if (el('editor').open) renderModels(chosen);
    render(); return;
  }
  if (e.data?.type === 'board-execution') {
    if (e.data.phase === 'busy') {
      // The native panel can recreate its frame while a request still exists.
      // Adopt that explicit in-flight request; never replay or create one here.
      if (!dispatching && typeof e.data.cardId === 'string' && typeof e.data.workspaceId === 'string') {
        dispatching = {cardId:e.data.cardId,workspaceId:e.data.workspaceId}; render();
      }
      return;
    }
    if (!dispatching || dispatching.cardId !== e.data.cardId || dispatching.workspaceId !== e.data.workspaceId) return;
    if (['done','error'].includes(e.data.phase)) {
      dispatching = null;
      bridgeError = e.data.phase === 'error' ? String(e.data.error || '任务执行请求未确认，请查看任务状态。') : '';
      if (el('detail').open && detailRef?.id === e.data.cardId && detailRef?.workspaceId === e.data.workspaceId) notice('detail-error',bridgeError);
      if(!changing) { render();scheduleSync(0); } else { render(); notice('page-error',bridgeError); }
    }
    return;
  }
  if (e.data?.type === 'board-visible') {
    requestModels();resumeLive();
  } else if(e.data?.type==='board-refresh')scheduleSync(0);
});
// Suspend reads and notifications while hidden; an already authorized write
// is never canceled by visibility. Focus/network recovery checks immediately.
document.addEventListener('visibilitychange',()=>visiblePage()?resumeLive():pauseLive());
window.addEventListener('focus',resumeLive);window.addEventListener('online',resumeLive);
window.addEventListener('pagehide',()=>{pageSuspended=true;pauseLive();});
window.addEventListener('pageshow',()=>{pageSuspended=false;resumeLive();});
document.addEventListener('pointerdown',()=>{pointerHeld=true;abandonBackgroundRead();},true);
const releasePointer=()=>{pointerHeld=false;};
document.addEventListener('pointerup',releasePointer,true);
document.addEventListener('pointercancel',releasePointer,true);
window.addEventListener('blur',releasePointer);
// Create the neutral four-column frame before either host reply arrives.
render();
if (insideHarness) window.parent.postMessage({type:'board-theme-request'},location.origin);
requestModels();
await refresh();
resumeLive();
