/* Original client face for DSH 0.4.0-rc.1 and 0.4.0-rc.2. React provided by running DSH;
   no build step, patched upstream asset, or global ctx. */
window.__ModuleLoader__.load({
  id: 'dsh-taskboard',
  factory(require) {
    'use strict';
    const React = require('react');
    const { createElement: h, useEffect, useRef, useState } = React;
    // The package/module identity changed in v1.0.16. Keep the existing panel
    // key (including pinned selection) and yield to an old enabled client if
    // DSH advertises both modules during migration. Cordis slots project one
    // winner per key/id, with the lowest priority first; legacy uses default 0.
    const PANEL_ID = 'dsh-taskboard-studio';
    const PANEL_PRIORITY = 10;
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
    // Distinct from the stable board route, this owner-only endpoint proves
    // that the renamed Host is ready. Never mount the legacy route on an
    // unknown or blocked Host; old and new packages may briefly coexist.
    async function readPackageStatus(signal) {
      const fallback = '无法确认 dsh-taskboard 插件已就绪。请检查插件安装状态，并重启 DSH 后重新打开看板。';
      try {
        const url = new URL('/dsh-taskboard-package-status', window.location.href);
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal });
        if (!response.ok) throw new Error('Package status unavailable');
        const status = await response.json();
        if (!isPlainObject(status) || typeof status.ready !== 'boolean') throw new Error('Package status invalid');
        return status.ready === true ? { ready: true } : { ready: false,
          reason: displayText(status.reason, fallback) };
      } catch { return { ready: false, reason: fallback }; }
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

    // The iframe cannot inherit DSH's CSS variables. Only its fixed palette
    // roles cross this existing same-origin bridge, never theme definitions,
    // arbitrary CSS, settings, or user data. Resolve colors in the actual
    // host panel's inherited context (including registered theme overrides).
    const THEME_ALIASES = Object.freeze({
      bg:'bg-base',paper:'bg-layer-1',panel:'bg-module-platform',card:'card-fill',
      control:'bg-layer-1',line:'border-l2',softLine:'border-l1',
      ink:'label-primary',body:'label-primary-dimmed',muted:'label-secondary',quiet:'label-tertiary',
      accent:'state-business-primary',link:'link',accentSoft:'state-business-tertiary',
      primary:'button-primary-fill',primaryHover:'button-primary-hover',primaryInk:'label-primary-foreground',
      hover:'interactive-bg-hover-solid',mask:'bg-mask-1',code:'markdown-inline-code',
    });
    // Computed CSS colors may be rgb(a), legacy hex or CSS Color 4. Only
    // accept the browser's color serialization, not arbitrary declarations.
    const serializedColor = value => typeof value === 'string' && value.length <= 180 &&
      /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([0-9.,%+\-\s/eE]+\)|color\((?:srgb(?:-linear)?|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?)\s+[0-9.,%+\-\s/eE]+\))$/i.test(value);
    function readBoardTheme(ctx, host, env=window) {
      const scheme = ctx.theme?.getTheme?.()?.active?.colorScheme;
      if ((scheme !== 'light' && scheme !== 'dark') || !host?.isConnected ||
          typeof env.getComputedStyle !== 'function' || !env.CSS?.supports) return null;
      const doc = host.ownerDocument, style = env.getComputedStyle(host);
      const probe = doc.createElement('span'), samples = [];
      probe.hidden = true;
      try {
        for (const [key, alias] of Object.entries(THEME_ALIASES)) {
          const raw = style.getPropertyValue('--dsw-alias-' + alias).trim();
          if (!raw || raw.length > 512 || !env.CSS.supports('color', raw)) continue;
          const sample = doc.createElement('span');
          sample.style.color = raw;
          if (!sample.style.color) continue;
          probe.append(sample); samples.push([key,sample]);
        }
        host.append(probe);
        const colors = {};
        for (const [key,sample] of samples) {
          const value = env.getComputedStyle(sample).color;
          if (serializedColor(value) && env.CSS.supports('color',value)) colors[key] = value;
        }
        return {type:'board-theme',scheme,colors};
      } finally { probe.remove(); }
    }
    
    // The standard Chat view on rc.1/rc.2 owns its reader's position. Use its
    // actual winning, official slot's injected scroll-memory action, not a
    // private map, draft mutation or generic scrollTop. Native Chat restores
    // null as follow-tail. Its own semantic button handles a render that
    // already restored an old position before that synchronous reset.
    const CHAT_MODULE = '@deepseek-ai/dsh-client-ui-chat';
    const MAIN_REGION = '[data-conversation-content][data-conversation-variant="main"][data-conversation-region="chat"]';
    const CHAT_ROOT = '[data-slot="conversation.view"] > [data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-chat"]';
    function winningChat(ctx) {
      const entries = ctx.slots.entriesOfSlot?.('conversation.view');
      if (!Array.isArray(entries)) return null;
      const official = entries.filter(e => e.module === CHAT_MODULE && e.options?.id === 'chat');
      return official.length === 1 ? official[0] : null;
    }
    function targetMain(ctx, id) {
      if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null) return null;
      const info = ctx.sessions?.retainInfo?.(id), binding = ctx.sessions?.binding?.(id);
      return info?.getSnapshot()?.retainedBy?.mainView > 0 && binding?.session?.sessionId === id
        ? {info, binding} : null;
    }
    function createTailLanding(ctx, env=window) {
      let current = null;
      const cancel = () => { current?.stop(); };
      function afterOpen(id) {
        cancel();
        let entry, main;
        try {
          entry = winningChat(ctx); main = targetMain(ctx, id);
          if (!entry || !main) return;
          // The exact Session has already been retained by successful native
          // openSession. No extra retain or network work by this plugin.
          const memory = entry.inject?.(id)?.chatScroll;
          if (typeof memory?.read === 'function' && typeof memory?.save === 'function' && memory.read() !== null)
            memory.save(null);
        } catch { /* Optional native view capability; ordinary navigation succeeded. */ }
        if (!entry || !main) return;
        const doc = env.document;
        if (!doc || doc.visibilityState === 'hidden' || typeof env.MutationObserver !== 'function' ||
            typeof env.requestAnimationFrame !== 'function' || typeof ctx.layout.beginNavigation !== 'function') return;
        let root, nav;
        try {
          const mains = doc.querySelectorAll('[data-slot="main"]');
          if (mains.length !== 1) return;
          root = mains[0];
          // This is an explicitly authorized, short asynchronous navigation
          // step. The native layout aborts its signal on the next navigation.
          nav = ctx.layout.beginNavigation();
          if (nav.aborted) return;
        } catch { return; }
        let stopped = false, raf = null, timer = null, observer = null;
        const listeners = [];
        const intent = {stop};
        function stop() {
          if (stopped) return;
          stopped = true;
          if (current === intent) current = null;
          if (raf !== null) env.cancelAnimationFrame(raf);
          if (timer !== null) clearTimeout(timer);
          observer?.disconnect();
          for (const dispose of listeners.splice(0)) { try { dispose(); } catch {} }
        }
        current = intent;
        function stillTarget() {
          const fresh = targetMain(ctx, id);
          return !nav.aborted && doc.visibilityState !== 'hidden' && root.isConnected &&
            fresh?.binding === main.binding && winningChat(ctx) === entry;
        }
        function check() {
          raf = null;
          if (stopped) return;
          try {
            if (!stillTarget()) { stop(); return; }
            const snapshot = main.binding.session.getSnapshot();
            if (snapshot.openState === 'error' || (snapshot.openState === 'open' && snapshot.blank && !snapshot.running)) {
              stop(); return;
            }
            if (snapshot.openState !== 'open') return;
            // Official main-slot/Session/Chat anchors (not CSS-module hashes,
            // translated text guesses, embedded conversations, or arbitrary
            // buttons). A subsequent DOM commit may be needed after open.
            const regions = [...root.querySelectorAll(MAIN_REGION)]
              .filter(e => e.getAttribute('data-conversation-session') === id);
            if (regions.length !== 1) return;
            const region = regions[0];
            const views = [...region.querySelectorAll(CHAT_ROOT)]
              .filter(e => e.closest('[data-conversation-content]') === region);
            if (views.length !== 1) return; // leave non-Chat views untouched
            const view = views[0];
            const flows = [...view.querySelectorAll('[data-chat-flow]')]
              .filter(e => e.closest('[data-conversation-content]') === region);
            if (flows.length !== 1 || !flows[0].closest('[data-conversation-scroll]') || !flows[0].getClientRects().length) return;
            if (view.querySelector('[data-chat-following-tail]')) {
              stop(); return; // native already owns tail following, including new growth
            }
            const label = ctx.locale?.bind?.('chat')?.('chat.toBottom');
            if (typeof label !== 'string' || !label || label === 'chat.toBottom') return;
            const controls = [...view.querySelectorAll('button[aria-label]')].filter(b =>
              b.getAttribute('aria-label') === label && b.closest('[data-conversation-content]') === region &&
              !flows[0].contains(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true' &&
              !b.closest('[inert],[hidden],[aria-hidden="true"]') && b.getClientRects().length > 0);
            if (controls.length !== 1) return;
            // Run exactly the official returnToBottom handler once. Dispose
            // all observation before clicking, so it can never fight the user.
            stop(); controls[0].click();
          } catch { stop(); }
        }
        function schedule() {
          if (stopped || raf !== null) return;
          raf = env.requestAnimationFrame(check);
        }
        function listen(target, type, handler, options) {
          target.addEventListener(type, handler, options);
          listeners.push(() => target.removeEventListener(type, handler, options));
        }
        try {
          // Do not interfere with the reader's gesture, even before the
          // asynchronous Session/React content has finished opening.
          for (const type of ['pointerdown','wheel','touchstart','keydown']) listen(doc, type, stop, {capture:true,passive:true});
          listen(doc, 'visibilitychange', () => { if (doc.visibilityState === 'hidden') stop(); });
          listen(env, 'pagehide', stop);
          listen(nav, 'abort', stop, {once:true});
          listeners.push(ctx.layout.panelInfo.subscribe(schedule), main.info.subscribe(schedule), main.binding.session.subscribe(schedule));
          observer = new env.MutationObserver(schedule);
          observer.observe(root, {childList:true,subtree:true,attributes:true,
            attributeFilter:['data-conversation-session','data-chat-following-tail','data-content-phase','aria-label','disabled','hidden']});
          timer = setTimeout(stop, 6500);
          schedule();
        } catch { stop(); }
      }
      return {afterOpen, cancel};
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
      const tailLanding = createTailLanding(ctx);
      ctx.effect(() => () => tailLanding.cancel(), 'taskboard: one-shot session tail landing');
      function panelShell(content, error='') {
        return h('section', {
          className: 'dsh-studio-board-panel', 'aria-label': '任务看板页面',
          'data-taskboard-panel': PANEL_ID,
        },
          h('header', { className: 'dsh-studio-board-chrome' },
            h('button', { type: 'button', onClick: () => ctx.layout.selectPanel(null),
              'aria-label': '返回会话', title: '返回会话' },
              h('span', { 'aria-hidden': true }, '‹'), ' 返回会话'),
            error ? h('span', { role: 'status', 'aria-live': 'polite', className: 'dsh-studio-board-error' }, error) : null),
          content);
      }
      function BoardPanel({renderFactorySlot} = {}) {
        const [status, setStatus] = useState(null);
        useEffect(() => {
          const controller = new AbortController();
          let active = true;
          const deadline = setTimeout(() => controller.abort(), 6000);
          void readPackageStatus(controller.signal).then(result => {
            if (active) setStatus(result);
          }).finally(() => clearTimeout(deadline));
          return () => { active = false; clearTimeout(deadline); controller.abort(); };
        }, []);
        if (status?.ready === true) return h(ReadyBoardPanel, {renderFactorySlot});
        return panelShell(h('p', { role: 'status', 'aria-live': 'polite', className: 'dsh-studio-board-gate' },
          status?.reason || '正在确认任务看板插件状态…'));
      }
      // The official workspace.picker Component Factory owns path selection,
      // validation, directory browsing/OS chooser, and workspaces.create.
      // Its onClose also fires when switching from the menu into the directory
      // flow. Keep the occurrence mounted for the same task draft until the
      // editor explicitly closes; onPick is the only successful result.
      function PickerUnavailable({ report }) {
        useEffect(() => { report(); }, [report]);
        return null;
      }
      function projectAnchor(frame) {
        try {
          const outer = frame.getBoundingClientRect();
          const button = frame.contentDocument?.getElementById('new-project');
          const inner = button?.getBoundingClientRect();
          if (inner?.width > 0 && inner.height > 0 && inner.left >= 0 && inner.top >= 0
              && inner.right <= outer.width + 1 && inner.bottom <= outer.height + 1) {
            return { left: outer.left + frame.clientLeft + inner.left, top: outer.top + frame.clientTop + inner.top,
              width: inner.width, height: inner.height };
          }
          return { left: outer.left + outer.width / 2, top: outer.top + Math.min(100, outer.height / 2), width: 1, height: 1 };
        } catch { return { left: 20, top: 60, width: 1, height: 1 }; }
      }
      function ReadyBoardPanel({renderFactorySlot} = {}) {
        const frame = useRef(null), projectAnchorRef = useRef(null);
        const projectIntent = useRef(null), postRef = useRef(null);
        const [error, setError] = useState('');
        const [projectPicker, setProjectPicker] = useState(null);
        const finishProjectPick = (requestId, workspaceId, errorMessage) => {
          if (projectIntent.current !== requestId) return;
          if (errorMessage) postRef.current?.({type:'board-project-picker-error',requestId,error:errorMessage});
          else if (validId(workspaceId)) postRef.current?.({type:'board-project-picked',requestId,workspaceId});
          else return;
          projectIntent.current = null;
          setProjectPicker(null);
        };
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
          postRef.current = post;
          let themeFrame = null, lastTheme = null;
          const sendTheme = (force=false) => {
            if (lifetime.signal.aborted || ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL_ID) return;
            try {
              const message = readBoardTheme(ctx, frame.current?.parentElement);
              if (!message) return;
              const signature = JSON.stringify(message);
              if (force || signature !== lastTheme) { lastTheme = signature; post(message); }
            } catch { /* Neutral, scheme-aware CSS fallback when native theme is unavailable. */ }
          };
          const scheduleTheme = () => {
            if (lifetime.signal.aborted || themeFrame !== null ||
                typeof window.requestAnimationFrame !== 'function') return;
            // The official layout presents theme/change synchronously. Read
            // after all listeners have applied the resolved snapshot.
            themeFrame = window.requestAnimationFrame(() => { themeFrame = null; sendTheme(); });
          };
          const offTheme = ctx.on?.('theme/change', scheduleTheme);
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
            if (data.type === 'board-theme-request') {
              sendTheme(true);
            } else if (data.type === 'board-models-request') {
              await catalog();
            } else if (data.type === 'board-project-picker' && exactIdentifier(data.requestId, 128)) {
              if (typeof renderFactorySlot !== 'function') {
                post({type:'board-project-picker-error',requestId:data.requestId,error:'DSH 原生项目选择器暂不可用，请从 DSH 工作区创建项目后重试。'});
                return;
              }
              projectIntent.current = data.requestId;
              setProjectPicker({requestId:data.requestId,open:true,
                selectedId:validId(data.selectedId)?data.selectedId:undefined,anchor:projectAnchor(frame.current)});
            } else if (data.type === 'board-project-picker-dismiss' && exactIdentifier(data.requestId,128)) {
              if (projectIntent.current === data.requestId) { projectIntent.current = null; setProjectPicker(null); }
            } else if (data.type === 'board-open-session' && !navigationBusy
              && validId(data.id) && validId(data.workspaceId)) {
              navigationBusy = true;
              try {
                const state = await boardApi(data.workspaceId, 'state');
                lifetime.signal.throwIfAborted();
                if (state.workspace !== data.workspaceId || !state.sessions.some(s => s.id === data.id))
                  throw Error('关联会话已归档或不再属于该工作区。');
                ctx.uiWorkspace.openSession(data.id);
                // The board panel intentionally unmounts after native open;
                // its plugin-scoped, one-shot landing lives only until done,
                // a new navigation/reader gesture or the bounded timeout.
                tailLanding.afterOpen(data.id);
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
            // A replaced/reloaded iframe cannot receive an earlier draft's selection.
            projectIntent.current = null; setProjectPicker(null);
            for (const identity of pending.values())
              post({ type: 'board-execution', ...identity, phase: 'busy' });
            sendTheme(true);
            post({ type: 'board-visible' });
            // Requesting at load also covers a very fast child that announced
            // its catalog request before React's post-commit effect started.
            void catalog();
          };
          const cleanupFrame = frame.current;
          cleanupFrame?.addEventListener('load', announcePending);
          sendTheme(true);
          const withdraw = ctx.layout.panelInfo.subscribe(() => {
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL_ID) lifetime.abort();
          });
          return () => {
            lifetime.abort();
            if (themeFrame !== null) window.cancelAnimationFrame(themeFrame);
            offTheme?.();
            projectIntent.current = null; postRef.current = null;
            observers.delete(observe);
            withdraw();
            cleanupFrame?.removeEventListener('load', announcePending);
            window.removeEventListener('message', onMessage);
          };
        }, []);
        const picker = projectPicker && typeof renderFactorySlot === 'function'
          ? h(React.Fragment, {key:projectPicker.requestId},
            h('span', {ref:projectAnchorRef, 'aria-hidden':true,
              style:{position:'fixed',pointerEvents:'none',display:'block',...projectPicker.anchor}}),
            renderFactorySlot('workspace.picker',{
              open:projectPicker.open,anchorRef:projectAnchorRef,selectedId:projectPicker.selectedId,
              onPick:workspaceId=>finishProjectPick(projectPicker.requestId,workspaceId),
              onClose:()=>setProjectPicker(old=>old?.requestId===projectPicker.requestId?{...old,open:false}:old),
            },{fallback:h(PickerUnavailable,{report:()=>finishProjectPick(projectPicker.requestId,null,
              'DSH 原生项目选择器暂不可用，请从 DSH 工作区创建项目后重试。')})})) : null;
        return panelShell(h(React.Fragment,null,
          h('iframe', { title: '任务看板内容', src: '/studio-taskboard/index.html', ref: frame }),picker), error);
      }
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main', key: PANEL_ID, priority: PANEL_PRIORITY,
      }, BoardPanel));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: PANEL_ID, priority: PANEL_PRIORITY, order: 5, label: '任务看板',
      }, BoardIcon));
    }
    return { inject: ['slots', 'layout', 'uiWorkspace', 'remote', 'remote:models', 'sessions', 'locale', 'theme'], apply, normalizeModelCatalog, executeCard, createTailLanding, readBoardTheme };
  },
  meta: () => ({ stylesheets: {
    'board/panel.css': { text: () => `
      .dsh-studio-board-panel {color-scheme:inherit;box-sizing:border-box;display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;width:100%;max-height:100%;overflow:hidden;padding-top:var(--dsh-frame-top-clearance, 0px);background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText)}
      .dsh-studio-board-chrome {display:flex;align-items:center;gap:12px;flex:none;min-height:40px;box-sizing:border-box;padding:4px 15px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));font:500 13px/1.4 system-ui,sans-serif}
      .dsh-studio-board-chrome button {flex:none;display:flex;align-items:center;gap:4px;cursor:pointer;padding:4px 9px;color:var(--dsw-alias-label-secondary,CanvasText);background:transparent;border:1px solid transparent;border-radius:6px;font:inherit}
      .dsh-studio-board-chrome button:hover {background:var(--dsw-alias-interactive-bg-hover-solid,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,CanvasText)}
      .dsh-studio-board-chrome button:focus-visible {outline:2px solid var(--dsw-alias-state-business-primary,Highlight);outline-offset:-2px}
      .dsh-studio-board-chrome button span {font-size:20px;line-height:1}
      .dsh-studio-board-error {min-width:0;color:var(--dsw-alias-state-error-primary,#b33c37);font-size:12px;overflow-wrap:anywhere}
      .dsh-studio-board-gate {margin:20px 15px;font:500 13px/1.6 system-ui,sans-serif;color:var(--dsw-alias-label-secondary,CanvasText);overflow-wrap:anywhere}
      .dsh-studio-board-panel iframe {display:block;flex:1;min-height:0;width:100%;border:0;color-scheme:inherit;background:var(--dsw-alias-bg-base,Canvas)}
      ` }
  } }),
});
