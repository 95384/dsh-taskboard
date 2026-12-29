/* Original client face for DSH 0.4.0-rc.1; the Host discovers this package from its Loader mount.
   React is provided by the running DSH page. No build step, patched upstream asset or global ctx. */
window.__ModuleLoader__.load({
  id: 'dsh-taskboard-studio',
  factory(require) {
    'use strict';
    const React = require('react');
    const { createElement: h, useEffect, useRef, useState } = React;
    const PANEL_ID = 'dsh-taskboard-studio';
    const validId = (s) => typeof s === 'string' && s.trim() === s && s.length > 0
      && s.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(s);

    // The authenticated Host is authoritative for workspace membership, card links and versions.
    async function boardApi(workspace, path, patch) {
      const url = new URL('/studio-taskboard-api/' + path, window.location.href);
      url.searchParams.set('workspace', workspace);
      const init = { method: patch ? 'PATCH' : 'GET', credentials: 'same-origin', cache: 'no-store' };
      if (patch) {
        init.headers = { 'Content-Type': 'application/json', 'X-Board-Request': 'local' };
        init.body = JSON.stringify(patch);
      }
      const response = await fetch(url, init);
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error || '本地看板未响应');
      return data;
    }
    async function prepareDraft(ctx, msg, signal) {
      const workspace = msg.workspaceId, id = msg.cardId;
      const state = await boardApi(workspace, 'state');
      signal.throwIfAborted();
      const card = state.workspace === workspace && state.cards.find((c) => c.id === id);
      if (!card || card.version !== msg.version) throw new Error('任务已被修改或移除；请刷新并重新打开详情。');
      if (card.status === 'done') throw new Error('已完成的任务请先重新打开，再起草。');
      if (card.sessionId && !state.sessions.some((s) => s.id === card.sessionId)) {
        throw new Error('关联会话已归档或不再属于该工作区。请先重新关联。');
      }
      let sessionId = card.sessionId, created = false, linked = Boolean(card.sessionId);
      try {
        if (!sessionId) {
          sessionId = await ctx.sessions.create({ workspaceId: workspace });
          if (!validId(sessionId)) throw new Error('DSH 未返回有效的会话编号。');
          created = true;
        }
        signal.throwIfAborted();
        await ctx.sessions.using(sessionId, { source: 'boardDraft', facets: { conversation: true }, signal }, async (ref) => {
          signal.throwIfAborted();
          // CAS before touching a draft. A stale second browser never appends to an unintended conversation.
          await boardApi(workspace, 'cards/' + encodeURIComponent(id), {
            version: msg.version, sessionId, ...(card.status === 'todo' ? { status: 'doing' } : {}),
          });
          linked = true;
          signal.throwIfAborted();
          const result = ctx.conversation.input.requestDraftInitialization(ref.binding, {
            prompt: msg.prompt, whenDraftExists: 'append',
          });
          if (result !== 'applied') throw new Error('DSH 输入框当前不可编辑。');
          ctx.uiWorkspace.openSession(sessionId);
        });
      } catch (e) {
        if (signal.aborted) throw e;
        const reason = typeof e?.message === 'string' ? e.message.slice(0, 360) : '请稍后重试。';
        const partial = e?.rpcError?.data?.sessionId;
        const recovery = created && !linked ? 'DSH 已新建会话 ' + sessionId + '，但无法确认关联。请刷新任务；如仍未关联，可从列表选择该会话。'
          : validId(partial) ? 'DSH 已创建会话 ' + partial + '，但未能确认关联。'
          : linked ? '会话已关联。可手动打开关联会话并检查草稿。' : '';
        throw new Error([reason, recovery].filter(Boolean).join(' '));
      }
    }

    function apply(ctx) {
      // Independent sidebar icon; DSH owns the labeled navigation row (including
      // pinning, highlight, mobile rail and selection). Main panel selection
      // does not mutate the Session workspace until an explicit card action.
      function BoardIcon({ size = 18 }) {
        return h('svg', {
          viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.6, width: size, height: size, 'aria-hidden': true,
        }, h('rect', { x: 2.5, y: 4, width: 19, height: 16, rx: 3 }),
        h('path', { d: 'M8.5 4v16m7-16v16M5.5 8v4m6.5-4v7m6.5-7v2', strokeLinecap: 'round' }));
      }

      function BoardPanel() {
        const frame = useRef(null);
        const [error, setError] = useState('');
        useEffect(() => {
          const lifetime = new AbortController();
          let busy = false;
          const onMessage = async (ev) => {
            // Not even another same-origin tab or frame may dispatch a card action.
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL_ID || !frame.current
              || ev.origin !== window.location.origin || busy
              || ev.source !== frame.current.contentWindow || !ev.data || typeof ev.data !== 'object') return;
            const data = ev.data;
            try {
              if (data.type === 'board-open-session' && validId(data.id) && validId(data.workspaceId)) {
                busy = true;
                const state = await boardApi(data.workspaceId, 'state');
                lifetime.signal.throwIfAborted();
                if (state.workspace !== data.workspaceId || !state.sessions.some(s => s.id === data.id))
                  throw Error('关联会话已归档或不再属于该工作区。');
                ctx.uiWorkspace.openSession(data.id);
              } else if (data.type === 'board-start-session' && validId(data.workspaceId)
                && validId(data.cardId) && Number.isSafeInteger(data.version) && data.version >= 1
                && typeof data.prompt === 'string' && data.prompt.trim() && data.prompt.length <= 65536) {
                busy = true;
                setError('正在准备会话草稿…');
                const run = () => prepareDraft(ctx, data, lifetime.signal);
                try {
                  if (navigator.locks?.request) {
                    await navigator.locks.request('dsh-board-draft:' + data.workspaceId + ':' + data.cardId, {
                      signal: lifetime.signal,
                    }, run);
                  } else await run();
                } finally {
                  if (!lifetime.signal.aborted) ev.source.postMessage({
                    type: 'board-refresh', workspaceId: data.workspaceId, cardId: data.cardId,
                  }, ev.origin);
                }
                if (lifetime.signal.aborted) return;
                setError('');
              } else return;
              // uiWorkspace.openSession intentionally brings its target into
              // the conversation column; never choose an implicit blank here.
            } catch (e) {
              if (!lifetime.signal.aborted) setError(e?.message || '未能打开会话。请刷新后重试。');
            } finally {
              busy = false;
            }
          };
          window.addEventListener('message', onMessage);
          const withdraw = ctx.layout.panelInfo.subscribe(() => {
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL_ID) lifetime.abort();
          });
          return () => {
            lifetime.abort();
            withdraw();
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
    return { inject: ['slots', 'layout', 'uiWorkspace', 'sessions', 'conversation'], apply };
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
