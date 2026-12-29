/* Original client face for DSH 0.4.0-rc.1. React provided by running DSH;
   no build step, patched upstream asset, or global ctx. */
window.__ModuleLoader__.load({
  id: 'dsh-taskboard-studio',
  factory(require) {
    'use strict';
    const React = require('react');
    const { createElement: h, useEffect, useRef, useState } = React;
    const PANEL_ID = 'dsh-taskboard-studio';
    const validId = (s) => typeof s === 'string' && s.trim() === s && s.length > 0
      && s.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(s);
    const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const exactIdentifier = (s, max) => validId(s) && s.length <= max;
    const displayText = (value, fallback) => typeof value === 'string' && value.trim()
      ? value.slice(0, 200) : fallback;

    // Only allowlisted official catalog fields leave the native plugin.
    // Do not forward provider exception text, settings or credentials.
    function normalizeModelCatalog(value) {
      if (!isPlainObject(value) || !Array.isArray(value.groups) || !Array.isArray(value.routableProviders))
        return { groups: [], defaultSelection: null, unavailableReason: 'DSH 模型目录暂不可用，请检查模型配置后重试。' };
      const routable = new Set(value.routableProviders);
      const groups = [], seenGroups = new Set();
      for (const group of value.groups) {
        if (!isPlainObject(group) || !exactIdentifier(group.id, 128) || !routable.has(group.id)
          || seenGroups.has(group.id) || !Array.isArray(group.models)) continue;
        const models = [], seenModels = new Set();
        for (const model of group.models) {
          if (!isPlainObject(model) || !exactIdentifier(model.id, 256) || seenModels.has(model.id)) continue;
          const out = { id: model.id, title: displayText(model.name, model.id) };
          if (isPlainObject(model.reasoning) && Array.isArray(model.reasoning.efforts)) {
            const levels = [], used = new Set();
            for (const effort of model.reasoning.efforts) {
              if (!isPlainObject(effort) || !exactIdentifier(effort.id, 64) || used.has(effort.id)) continue;
              used.add(effort.id);
              levels.push({ effort: effort.id, label: displayText(effort.name, effort.id) });
            }
            if (levels.length) out.reasoning = { levels,
              ...(used.has(model.reasoning.defaultEffort) ? { defaultEffort: model.reasoning.defaultEffort } : {}) };
          }
          seenModels.add(model.id); models.push(out);
        }
        if (models.length) {
          seenGroups.add(group.id);
          groups.push({ id: group.id, title: displayText(group.name, group.id), models });
        }
      }
      let defaultSelection = null;
      if (isPlainObject(value.default)) {
        const group = groups.find(g => g.id === value.default.provider);
        const model = group?.models.find(m => m.id === value.default.model);
        const effort = value.default.reasoningEffort;
        if (model && (effort === undefined || model.reasoning?.levels.some(l => l.effort === effort))) {
          defaultSelection = { provider: group.id, model: model.id, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
        }
      }
      return { groups, defaultSelection, unavailableReason: !groups.length
        ? '没有 DSH 当前可用的模型。请在 DSH 模型设置中登录或添加 API Key 后刷新。'
        : defaultSelection === null ? 'DSH 默认模型当前不可用，请明确选择以下可用模型。' : null };
    }
    async function readCatalog(ctx) {
      try {
        const result = await ctx.remote.models.catalog();
        return normalizeModelCatalog(result?.ok ? result.value : null);
      } catch { return normalizeModelCatalog(null); }
    }
    async function boardApi(workspace, path, method='GET', body) {
      const url = new URL('/studio-taskboard-api/' + path, window.location.href);
      url.searchParams.set('workspace', workspace);
      const init = { method, credentials: 'same-origin', cache: 'no-store' };
      if (body !== undefined) {
        init.headers = { 'Content-Type': 'application/json', 'X-Board-Request': 'local' };
        init.body = JSON.stringify(body);
      }
      let response, data;
      try { response = await fetch(url, init); data = await response.json(); }
      catch { throw new Error(method === 'POST'
        ? '无法确认启动请求是否已到达 DSH。请刷新任务状态，不要重复创建执行。'
        : '无法连接本地看板，请刷新后重试。'); }
      if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error.slice(0, 500) : '本地看板未响应。');
      return data;
    }
    // Versioned persisted card is the only authority for model, session and
    // canonical prompt. No arbitrary prompt/model accepts this client message.
    async function executeCard(msg, api=boardApi) {
      if (!validId(msg?.workspaceId) || !validId(msg?.cardId)
        || !Number.isSafeInteger(msg?.version) || msg.version < 1
        || (msg.retry !== undefined && msg.retry !== true)
        || (msg.resume !== undefined && msg.resume !== true) || (msg.retry && msg.resume))
        throw new Error('任务启动信息不完整，请刷新后重试。');
      return await api(msg.workspaceId, 'cards/' + encodeURIComponent(msg.cardId) + '/start', 'POST', {
        version: msg.version,
        ...(msg.retry === true ? { retry: true } : {}),
        ...(msg.resume === true ? { resume: true } : {}),
      });
    }

    function apply(ctx) {
      function BoardIcon({ size = 18 }) {
        return h('svg', {
          viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.6, width: size, height: size, 'aria-hidden': true,
        }, h('rect', { x: 2.5, y: 4, width: 19, height: 16, rx: 3 }),
        h('path', { d: 'M8.5 4v16m7-16v16M5.5 8v4m6.5-4v7m6.5-7v2', strokeLinecap: 'round' }));
      }
      // Native panel navigation does not cancel an explicitly authorized Host
      // start. Suppress duplicate gestures here, and rely on Host CAS/durable
      // execution state across page reloads and separate clients.
      const pending = new Map();
      const observers = new Set();
      function BoardPanel() {
        const frame = useRef(null);
        const [error, setError] = useState('');
        useEffect(() => {
          const lifetime = new AbortController();
          let navigationBusy = false, catalogBusy = false;
          const child = frame.current?.contentWindow;
          const validChild = ev => ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL_ID
            && frame.current?.contentWindow === child
            && ev.origin === window.location.origin && ev.source === child
            && isPlainObject(ev.data);
          const post = message => {
            if (!lifetime.signal.aborted && frame.current?.contentWindow === child)
              child?.postMessage(message, window.location.origin);
          };
          const catalog = async () => {
            if (catalogBusy) return;
            catalogBusy = true;
            try { post({ type: 'board-models', ...await readCatalog(ctx) }); }
            finally { catalogBusy = false; }
          };
          const observe = message => {
            if (lifetime.signal.aborted) return;
            post(message);
            if (message.type === 'board-execution') {
              if (message.phase === 'error') setError(message.error);
              if (message.phase === 'busy' || message.phase === 'done') setError('');
            }
          };
          observers.add(observe);
          const publish = message => { for (const listener of observers) listener(message); };
          const onMessage = async ev => {
            if (!validChild(ev)) return;
            const data = ev.data;
            if (data.type === 'board-models-request') {
              await catalog();
            } else if (data.type === 'board-open-session' && !navigationBusy
              && validId(data.id) && validId(data.workspaceId)) {
              navigationBusy = true;
              try {
                const state = await boardApi(data.workspaceId, 'state');
                lifetime.signal.throwIfAborted();
                if (state.workspace !== data.workspaceId || !state.sessions.some(s => s.id === data.id))
                  throw Error('关联会话已归档或不再属于该工作区。');
                ctx.uiWorkspace.openSession(data.id);
              } catch (e) {
                if (!lifetime.signal.aborted) setError(e?.message || '未能打开关联会话。');
              } finally { navigationBusy = false; }
            } else if (data.type === 'board-execute' && validId(data.workspaceId) && validId(data.cardId)) {
              const identity = { workspaceId: data.workspaceId, cardId: data.cardId };
              const key = JSON.stringify([identity.workspaceId, identity.cardId]);
              if (pending.has(key)) { post({ type: 'board-execution', ...identity, phase: 'busy' }); return; }
              pending.set(key, identity);
              publish({ type: 'board-execution', ...identity, phase: 'busy' });
              try {
                await executeCard(data);
                publish({ type: 'board-execution', ...identity, phase: 'done' });
              } catch (e) {
                publish({ type: 'board-execution', ...identity, phase: 'error',
                  error: e?.message || '未能确认任务启动，请刷新状态。' });
              } finally {
                pending.delete(key);
                publish({ type: 'board-refresh', ...identity });
              }
            }
          };
          window.addEventListener('message', onMessage);
          const announcePending = () => {
            for (const identity of pending.values())
              post({ type: 'board-execution', ...identity, phase: 'busy' });
            post({ type: 'board-visible' });
            // Requesting at load also covers a very fast child that announced
            // its catalog request before React's post-commit effect started.
            void catalog();
          };
          const cleanupFrame = frame.current;
          cleanupFrame?.addEventListener('load', announcePending);
          const withdraw = ctx.layout.panelInfo.subscribe(() => {
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL_ID) lifetime.abort();
          });
          return () => {
            lifetime.abort();
            observers.delete(observe);
            withdraw();
            cleanupFrame?.removeEventListener('load', announcePending);
            window.removeEventListener('message', onMessage);
          };
        }, []);
        return h('section', {
          className: 'dsh-studio-board-panel', 'aria-label': '任务看板页面',
          'data-taskboard-panel': PANEL_ID,
        },
          h('header', { className: 'dsh-studio-board-chrome' },
            h('button', { type: 'button', onClick: () => ctx.layout.selectPanel(null),
              'aria-label': '返回会话', title: '返回会话' },
              h('span', { 'aria-hidden': true }, '‹'), ' 返回会话'),
            error ? h('span', { role: 'status', 'aria-live': 'polite', className: 'dsh-studio-board-error' }, error) : null),
          h('iframe', { title: '任务看板内容', src: '/studio-taskboard/index.html', ref: frame }));
      }
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main', key: PANEL_ID,
      }, BoardPanel));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: PANEL_ID, order: 5, label: '任务看板',
      }, BoardIcon));
    }
    return { inject: ['slots', 'layout', 'uiWorkspace', 'remote', 'remote:models'], apply, normalizeModelCatalog, executeCard };
  },
  meta: () => ({ stylesheets: {
    'board/panel.css': { text: () => `
      .dsh-studio-board-panel {color-scheme:light dark;box-sizing:border-box;display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;width:100%;max-height:100%;overflow:hidden;padding-top:var(--dsh-frame-top-clearance, 0px);background:Canvas;color:CanvasText}
      .dsh-studio-board-chrome {display:flex;align-items:center;gap:12px;flex:none;min-height:40px;box-sizing:border-box;padding:4px 15px;border-bottom:1px solid #87958c33;font:500 13px/1.4 system-ui,sans-serif}
      .dsh-studio-board-chrome button {flex:none;display:flex;align-items:center;gap:4px;cursor:pointer;padding:4px 9px;color:var(--dsw-alias-label-secondary,CanvasText);background:transparent;border:1px solid transparent;border-radius:6px;font:inherit}
      .dsh-studio-board-chrome button:hover {background:var(--dsw-alias-fill-l2,#87958c22);color:var(--dsw-alias-label-primary,CanvasText)}
      .dsh-studio-board-chrome button:focus-visible {outline:2px solid #45816c;outline-offset:-2px}
      .dsh-studio-board-chrome button span {font-size:20px;line-height:1}
      .dsh-studio-board-error {min-width:0;color:#bb542d;font-size:12px;overflow-wrap:anywhere}
      .dsh-studio-board-panel iframe {display:block;flex:1;min-height:0;width:100%;border:0;background:Canvas}
      ` }
  } }),
});
