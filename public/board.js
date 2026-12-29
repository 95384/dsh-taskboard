// The iframe owns only board state. Session actions are explicit, same-origin
// messages to Harness; loading, moving or saving a card never runs a model.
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
  todo:   {label:'待办', next:'doing', action:'开始', accepts:['doing'], empty:'暂无待办任务'},
  doing:  {label:'进行中', next:'review', action:'提交验收', accepts:['todo','review'], empty:'暂无进行中的任务'},
  review: {label:'待验收', next:'done', action:'人工验收', accepts:['doing','done'], empty:'暂无待验收任务'},
  done:   {label:'已完成', next:'doing', action:'重新打开', accepts:['doing'], empty:'暂无已完成任务'}
};
const priorities = {high:'高优先级', normal:'普通', low:'低优先级'};
const insideHarness = window.parent !== window;
let data = {cards:[],sessions:[],workspaces:[]};
let loading = true, loaded = false, changing = false, current = null, initial = '', conflict = false;
let drag = null, refreshTicket = 0;
const projectExists = id => data.workspaces.some(w => w.id === id);
const editable = c => Boolean(c?.workspaceAvailable && projectExists(c.workspaceId));
const workspaceTitle = c => c.workspaceTitle || data.workspaces.find(w => w.id === c.workspaceId)?.title || c.workspaceId || '未知项目';
const editorWorkspace = () => current ? current.workspaceId : el('workspace').value;
const scopedSessions = wid => data.sessions.filter(s => s.workspaceId === wid);
const titleFocus = (id, wid) => [...document.querySelectorAll('.card-title')].find(b => {
  const d = b.closest('.card').dataset;
  return d.id === id && d.workspace === wid;
})?.focus();
const selectOption = (value, label) => new Option(label, value);
const notify = message => { el('announce').textContent = message; };
function notice(where, message = '') {
  const n = el(where);
  n.textContent = message;
  n.hidden = !message;
}
function controlState() {
  el('refresh').disabled = loading || changing;
  el('new').disabled = !loaded || !data.workspaces.length || loading || changing;
  el('workspace').disabled = !!current || loading || changing || data.workspaces.length === 1;
  const blocked = changing || loading || conflict || !loaded || (current && !editable(current));
  el('save').disabled = blocked || !editorWorkspace();
  el('delete').disabled = blocked;
  el('open-session').disabled = blocked;
  el('compose').disabled = blocked;
  for (const b of document.querySelectorAll('.quick')) b.disabled = loading || changing || !loaded;
  el('lanes').setAttribute('aria-busy', String(loading || changing));
}
async function api(path, method = 'GET', body, workspaceId) {
  const url = new URL('/studio-taskboard-api/' + path, location.origin);
  if (method !== 'GET') {
    if (!workspaceId || !projectExists(workspaceId)) throw new Error('所属项目不可用，请刷新后重试。');
    url.searchParams.set('workspace', workspaceId);
  }
  const opts = {method, credentials:'same-origin', cache:'no-store'};
  if (body !== undefined) {
    opts.headers = {'Content-Type':'application/json','X-Board-Request':'local'};
    opts.body = JSON.stringify(body);
  }
  let res;
  try { res = await fetch(url, opts); } catch { throw new Error('无法连接看板插件，请检查 DSH 服务后刷新。'); }
  const result = await res.json().catch(() => null);
  if (!res.ok) {
    const e = new Error(typeof result?.error === 'string' ? result.error : '请求失败（HTTP ' + res.status + '）。');
    e.status = res.status;
    throw e;
  }
  if (result === null && method === 'GET') throw new Error('服务未返回看板数据，请检查连接。');
  return result;
}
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
function renderSessions(keep = null) {
  const wid = editorWorkspace(), sessions = scopedSessions(wid).slice();
  if (current?.sessionId && !sessions.some(s => s.id === current.sessionId) && editable(current)) {
    sessions.push({id:current.sessionId,title:'原关联会话（当前不可用）'});
  }
  el('session').replaceChildren(selectOption('','不关联会话'),...sessions.map(s => selectOption(s.id,s.title || s.id)));
  el('session').value = sessions.some(s => s.id === keep) ? keep : '';
  el('session').disabled = !wid || current?.status === 'done' || !!current && !editable(current);
  sessionAction();
}
async function refresh() {
  const ticket = ++refreshTicket;
  loading = true;
  controlState();
  el('sync-indicator').textContent = '正在读取…';
  try {
    const state = await api('state');
    if (ticket !== refreshTicket) return;
    if (!Array.isArray(state?.cards)) throw new Error('返回的看板数据格式不正确。');
    data = {cards:state.cards, sessions:Array.isArray(state.sessions) ? state.sessions : [], workspaces:Array.isArray(state.workspaces) ? state.workspaces : []};
    loaded = true;
    if (el('editor').open && current) {
      const fresh = data.cards.find(c => c.id === current.id && c.workspaceId === current.workspaceId);
      if (!fresh || fresh.version !== current.version || !editable(current)) {
        conflict = true;
        notice('form-error','任务已更新或项目不可用。请复制需要保留的修改，关闭详情后重新打开。');
      }
      sessionAction();
    } else if (el('editor').open && !current) {
      const selected = el('session').value, previous = editorWorkspace();
      renderProject(); renderSessions(previous === editorWorkspace() ? selected : null);
    }
    notice('page-error');
    el('sync-indicator').textContent = '已同步 ' + new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit'}).format(new Date());
  } catch (err) {
    if (ticket !== refreshTicket) return;
    loaded = false;
    notice('page-error', err.message + ' 可点击刷新重试。');
    el('sync-indicator').textContent = '未同步';
  } finally {
    if (ticket === refreshTicket) { loading = false; render(); controlState(); }
  }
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
  a.draggable = editable(c);
  const meta = node('div','card-meta'), pill = node('span','pill',priorities[c.priority] || '普通');
  pill.dataset.priority = c.priority;
  const date = node('time','',stateDate(c.updatedAt));
  if (c.updatedAt) date.dateTime = c.updatedAt;
  date.title = '更新于 ' + stateDate(c.updatedAt,true);
  meta.append(pill,date);
  const title = btn(c.title,'card-title',() => openEditor(c));
  const projectLabel = workspaceTitle(c) + (editable(c) ? '' : '（不可用）');
  const project = node('div','card-project');
  project.title = projectLabel;
  project.append(icon('workspace'),node('span','',projectLabel));
  a.append(meta,title,project);
  if (c.description) a.append(node('p','card-desc',c.description));
  const foot = node('div','card-foot'), indicators = node('div','indicators');
  if (c.checklist?.length) {
    const text = c.checklist.filter(i => i.done).length + '/' + c.checklist.length;
    indicators.append(indicator('list',text,'已核对 ' + text + ' 项'));
  }
  if (c.sessionId) {
    const name = scopedSessions(c.workspaceId).find(s => s.id === c.sessionId)?.title || '原关联会话（不可用）';
    indicators.append(indicator('link','','关联会话：' + name));
  }
  const stage = stages[c.status];
  const advance = btn(stage.action,'quick',() => move(c,stage.next));
  advance.append(icon(c.status === 'review' ? 'check' : 'arrow'));
  advance.setAttribute('aria-label',stage.action + '：' + c.title);
  foot.append(indicators);
  if (editable(c)) foot.append(advance);
  a.append(foot);
  a.addEventListener('dragstart', e => {
    if (!editable(c) || !loaded || changing || !e.dataTransfer) { e.preventDefault(); return; }
    drag = c;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain',c.id);
    a.classList.add('dragging');
  });
  a.addEventListener('dragend', () => { drag = null; a.classList.remove('dragging'); clearOver(); });
  return a;
}
function clearOver() { document.querySelectorAll('.lane.over').forEach(n => n.classList.remove('over')); }
function render() {
  const term = el('search').value.trim().toLowerCase(), priority = el('priority-filter').value;
  const filtered = !!(term || priority);
  const visible = data.cards.filter(c => (!priority || c.priority === priority) &&
    (!term || (c.title + '\n' + (c.description || '')).toLowerCase().includes(term)));
  const inProgress = data.cards.filter(c => c.status === 'doing').length;
  const waiting = data.cards.filter(c => c.status === 'review').length;
  el('project-count').textContent = loaded ? '全部项目 · ' + data.workspaces.length + ' 个可用' : '全部项目';
  el('summary').textContent = !loaded ? '未取得全部项目的最新任务。' : filtered
    ? '共 ' + data.cards.length + ' 项任务，当前显示 ' + visible.length + ' 项。'
    : data.cards.length ? '共 ' + data.cards.length + ' 项任务 · ' + inProgress + ' 项进行中 · ' + waiting + ' 项待验收'
    : data.workspaces.length ? '所有项目的任务都在这里。从新建待办开始。' : '请先在 DSH 中创建项目，再新建任务。';
  el('reset').hidden = !filtered;
  const lanes = Object.entries(stages).map(([id,stage]) => {
    const cards = visible.filter(c => c.status === id);
    const lane = node('section','lane');
    lane.dataset.status = id;
    lane.setAttribute('aria-labelledby','stage-' + id);
    const header = node('div','lane-head'), h = node('h2','',stage.label);
    h.id = 'stage-' + id;
    header.append(node('span','state-dot'),h,node('span','count',String(cards.length)));
    lane.append(header);
    if (cards.length) {
      const stack = node('div','cards');
      stack.append(...cards.map(renderCard)); lane.append(stack);
    } else {
      const empty = node('div','lane-empty');
      empty.append(node('span','', !loaded ? '暂未加载' : filtered ? '没有匹配的任务' : stage.empty));
      if (!filtered && id === 'todo' && loaded && data.workspaces.length) empty.append(btn('＋ 创建待办','plain',() => openEditor(null)));
      lane.append(empty);
    }
    const allowed = () => drag && editable(drag) && stages[drag.status]?.accepts.includes(id) && !changing && loaded;
    lane.addEventListener('dragover',e => {
      if (!allowed()) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move'; clearOver(); lane.classList.add('over');
    });
    lane.addEventListener('dragleave',e => { if (!lane.contains(e.relatedTarget)) lane.classList.remove('over'); });
    lane.addEventListener('drop',e => {
      if (!allowed()) return;
      e.preventDefault(); const c = drag; drag = null; clearOver(); void move(c,id);
    });
    return lane;
  });
  el('lanes').replaceChildren(...lanes);
  controlState();
}
function updateChecks() {
  const rows = [...el('checklist').children];
  el('check-empty').hidden = rows.length > 0;
  el('check-count').textContent = rows.length ? rows.filter(r => r.querySelector('input').checked).length + '/' + rows.length : '';
  el('add-check').disabled = current?.status === 'done' || !!current && !editable(current) || rows.length >= 100;
}
function addCheck(text = '', done = false, focus = false) {
  const row = node('div','check-row'), cb = node('input'), input = node('input');
  cb.type = 'checkbox'; cb.checked = done; cb.setAttribute('aria-label','已核对检查项');
  cb.addEventListener('change',updateChecks);
  input.type = 'text'; input.value = text; input.required = true; input.maxLength = 300;
  input.placeholder = '填写检查项'; input.setAttribute('aria-label','检查项内容');
  const remove = btn('','icon-btn',() => { row.remove(); updateChecks(); el('add-check').focus(); },'close');
  remove.setAttribute('aria-label','移除检查项');
  cb.disabled = input.disabled = remove.disabled = current?.status === 'done' || !!current && !editable(current);
  row.append(cb,input,remove); el('checklist').append(row); updateChecks();
  if (focus) input.focus();
}
function fields() {
  return {
    title:el('title').value.trim(), description:el('description').value, priority:el('priority').value,
    ...(current ? {status:el('status').value} : {}), sessionId:el('session').value || null,
    checklist:[...el('checklist').children].map(r => ({text:r.querySelector('[type=text]').value.trim(),done:r.querySelector('[type=checkbox]').checked}))
  };
}
function draft() { return JSON.stringify({workspaceId:editorWorkspace(), ...fields()}); }
function dirty() { return initial !== draft(); }
function sessionAction() {
  const selected = el('session').value;
  const available = id => scopedSessions(editorWorkspace()).some(s => s.id === id);
  el('open-session').hidden = !insideHarness || !editable(current) || !selected || current.sessionId !== selected || !available(selected);
  el('session-hint').hidden = !current?.sessionId || !editable(current) || available(current.sessionId);
  el('compose-section').hidden = !insideHarness || !editable(current) || current.status === 'done' ||
    (current.sessionId && !available(current.sessionId));
  if (current) {
    el('compose-label').textContent = current.sessionId ? '在关联会话起草' : '在 DSH 起草任务';
    const target = current.sessionId ? '使用已关联的会话' : '新建并关联 DSH 会话';
    el('compose-hint').textContent = target + (current.status === 'todo' ? '，并将任务移至“进行中”。' : '。') + '只生成草稿，手动发送后才调用模型。';
  }
}
function openEditor(c) {
  if (changing || loading || !loaded || (!c && !data.workspaces.length)) return;
  current = c; conflict = false;
  const unavailable = !!c && !editable(c), done = c?.status === 'done';
  el('project-unavailable').hidden = !unavailable;
  el('workspace').replaceChildren();
  renderProject();
  notice('form-error');
  el('editor-heading').textContent = c ? '任务详情' : '新建任务';
  el('title').value = c?.title || ''; el('description').value = c?.description || '';
  el('priority').value = c?.priority || 'normal'; el('status').value = c?.status || 'todo'; el('status').disabled = !c || unavailable;
  for (const opt of el('status').options) opt.disabled = !!c && opt.value !== c.status && !stages[c.status].accepts.includes(opt.value);
  for (const id of ['title','description','priority']) el(id).disabled = done || unavailable;
  renderSessions(c?.sessionId);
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
  if (!c) (data.workspaces.length > 1 ? el('workspace') : el('title')).focus(); else el('close-editor').focus();
}
let confirmResolve;
function ask(title, msg, yes) {
  if (el('confirm').open) return Promise.resolve(false);
  el('confirm-heading').textContent = title; el('confirm-text').textContent = msg;
  el('confirm-yes').textContent = yes; el('confirm').showModal();
  return new Promise(resolve => { confirmResolve = resolve; });
}
function answer(value) { if (el('confirm').open) el('confirm').close(); confirmResolve?.(value); confirmResolve = null; }
el('confirm-yes').addEventListener('click',() => answer(true)); el('confirm-no').addEventListener('click',() => answer(false));
el('confirm').addEventListener('cancel', e => { e.preventDefault(); answer(false); });
async function closeEditor() {
  if (changing || (dirty() && !(await ask('放弃未保存的修改？','返回后，本次修改不会写入看板。','放弃修改')))) return;
  el('editor').close();
}
el('editor').addEventListener('cancel',e => { e.preventDefault(); void closeEditor(); });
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
  if (insideHarness && !conflict && editable(current) && current.sessionId === id &&
      id && scopedSessions(current.workspaceId).some(s => s.id === id)) {
    const workspaceId = current.workspaceId;
    void leaveFor(() => window.parent.postMessage({type:'board-open-session',id,workspaceId},location.origin));
  }
});
el('compose').addEventListener('click',() => {
  const c = current;
  if (!insideHarness || conflict || !editable(c) || c.status === 'done') return;
  const lines = ['任务：' + c.title];
  if (c.description) lines.push('',c.description);
  if (c.checklist?.length) lines.push('','验收清单：',...c.checklist.map(i => (i.done ? '- [x] ' : '- [ ] ') + i.text));
  const prompt = lines.join('\n');
  void leaveFor(() => window.parent.postMessage({type:'board-start-session',workspaceId:c.workspaceId,cardId:c.id,version:c.version,prompt},location.origin));
});
async function mutate(workspaceId, path, method, body, message, inEditor = false, focusId = '') {
  if (changing || !loaded || !projectExists(workspaceId)) return;
  changing = true; controlState();
  const where = inEditor ? 'form-error' : 'page-error';
  notice(where);
  try {
    await api(path,method,body,workspaceId);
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
  if (focusId) titleFocus(focusId,workspaceId);
}
const cardPath = c => 'cards/' + encodeURIComponent(c.id);
async function approve(c) {
  if (c.status !== 'review' || c.checklist?.some(i => !i.done)) return false;
  return ask('确认人工验收通过？','请核对「' + c.title + '」的交付结果。通过后，任务将移入“已完成”。','验收通过');
}
async function move(c, status) {
  if (changing || loading || !loaded || !editable(c) || !stages[c.status]?.accepts.includes(status)) return;
  if (status === 'done') {
    if (c.checklist?.some(i => !i.done)) {
      openEditor(c); notice('form-error','还有未核对的检查项。请逐项核对并保存，再执行人工验收。'); return;
    }
    if (!(await approve(c))) return;
  }
  await mutate(c.workspaceId,cardPath(c),'PATCH',{version:c.version,status},'任务已移至' + stages[status].label,false,c.id);
}
el('card-form').addEventListener('submit',async e => {
  e.preventDefault();
  if (changing || loading || conflict) return;
  const value = fields(), c = current, workspaceId = editorWorkspace();
  if (!projectExists(workspaceId) || (c && !editable(c))) { notice('form-error','请选择仍然可用的所属项目。'); return; }
  if (!value.title) { notice('form-error','请填写任务标题。'); el('title').focus(); return; }
  if (value.checklist.some(i => !i.text)) { notice('form-error','检查项不能为空。'); return; }
  if (c && !dirty()) { el('editor').close(); return; }
  if (c && value.status === 'done' && c.status !== 'done') {
    if (c.checklist?.some(i => !i.done) || value.checklist.some(i => !i.done)) {
      notice('form-error','请先在“待验收”状态下核对清单并保存，再执行人工验收。'); return;
    }
    if (!(await approve(c))) return;
  }
  const changes = c ? Object.fromEntries(Object.entries(value).filter(([key,v]) => JSON.stringify(v) !== JSON.stringify(c[key]))) : value;
  if (c && !Object.keys(changes).length) { el('editor').close(); return; }
  await mutate(workspaceId,c ? cardPath(c) : 'cards',c ? 'PATCH' : 'POST',c ? {version:c.version,...changes} : value,c ? '任务已更新' : '任务已创建',true,c?.id);
});
el('delete').addEventListener('click',async () => {
  const c = current;
  if (!editable(c) || changing || conflict || !(await ask('永久删除任务？','「' + c.title + '」及变更记录将一并删除，关联的 DSH 会话不会删除。','删除任务'))) return;
  await mutate(c.workspaceId,cardPath(c),'DELETE',{version:c.version},'任务已删除',true);
});
el('new').addEventListener('click',() => openEditor(null));
el('search').addEventListener('input',render); el('priority-filter').addEventListener('change',render);
el('reset').addEventListener('click',() => { el('search').value = ''; el('priority-filter').value = ''; render(); el('search').focus(); });
el('refresh').addEventListener('click',refresh);
el('workspace').addEventListener('change',() => {
  if (!current) {
    renderSessions(); // A new destination never retains a session from another project.
    controlState();
  }
});
window.addEventListener('message', e => {
  if (!insideHarness || e.source !== window.parent || e.origin !== location.origin || changing) return;
  if (e.data?.type === 'board-refresh' ||
      (e.data?.type === 'board-visible' && !loading && !el('editor').open)) void refresh();
});
await refresh();
