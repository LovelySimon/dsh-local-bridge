window.__ModuleLoader__.load({
  id: '@local/dsh-local-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useId, useLayoutEffect, useRef, useState } = React;

    const NS = 'dsh-local-bridge';
    const BASE = '/local-bridge';

    const EN = {
      title: 'Local session bridge',
      connecting: 'Connecting to local bridge',
      unavailable: 'Local bridge is not available',
      readySummary: 'Ready · this session can receive local tasks',
      busySummary: '{count} task(s) in progress in this session',
      standbySummary: 'Connected · external tasks go to the current session',
      'panel.title': 'Local session bridge',
      'panel.description': 'A local assistant such as Antigravity sends work through the HTTP API below to the currently open session. Steps appear directly in this conversation; no new session is created.',
      'panel.currentBadge': 'Current session',
      'panel.connected': 'Connected',
      'panel.offline': 'Not listening',
      'panel.apiLabel': 'API base',
      'panel.tokenLabel': 'Access token',
      'panel.tokenHidden': 'Protected · stored in the plugin data/token file',
      'panel.unavailableValue': 'Unavailable',
      'panel.showToken': 'Show',
      'panel.hideToken': 'Hide',
      'panel.copy': 'Copy',
      'panel.copied': 'Copied',
      'panel.loading': 'Loading…',
      'panel.copyFailed': 'Copy failed. Reveal the token and copy it manually.',
      'panel.tokenLoadFailed': 'Cannot read the token: {message}',
      'panel.listenFailed': 'Port {port} is not listening: {message}',
      'panel.refreshFailed': 'Cannot refresh bridge status: {message}',
      'panel.recentTitle': 'Tasks in this session',
      'panel.recentCount': 'Latest {count}, up to 12 shown',
      'panel.empty': 'No external tasks in this session yet.',
      'panel.foot': 'The external assistant only receives this local API token, not your DSH desktop sign-in. Each task is shown in this conversation as it executes.',
      'status.queued': 'Queued',
      'status.submitted': 'Submitted',
      'status.running': 'Running',
      'status.completed': 'Completed',
      'status.failed': 'Failed',
      'status.cancelled': 'Cancelled',
    };

    const ZH = {
      title: '本机会话桥接',
      connecting: '正在连接本机桥接',
      unavailable: '本机桥接暂不可用',
      readySummary: '就绪 · 当前会话可接收本机任务',
      busySummary: '本会话有 {count} 项任务处理中',
      standbySummary: '已连接 · 外部任务将发往当前打开的会话',
      'panel.title': '本机会话桥接',
      'panel.description': '本机外部助手（如 Antigravity）通过下方 HTTP API 向当前打开的会话下发任务，不会新建会话；每个执行步骤都会直接显示在本对话中。',
      'panel.currentBadge': '当前会话',
      'panel.connected': '已连接',
      'panel.offline': '未监听',
      'panel.apiLabel': 'API 地址',
      'panel.tokenLabel': '访问令牌',
      'panel.tokenHidden': '受保护 · 保存在插件 data/token 文件',
      'panel.unavailableValue': '暂不可用',
      'panel.showToken': '显示',
      'panel.hideToken': '隐藏',
      'panel.copy': '复制',
      'panel.copied': '已复制',
      'panel.loading': '读取中…',
      'panel.copyFailed': '复制失败，请显示令牌后手动选择复制。',
      'panel.tokenLoadFailed': '无法读取令牌：{message}',
      'panel.listenFailed': '端口 {port} 未监听：{message}',
      'panel.refreshFailed': '无法刷新桥接状态：{message}',
      'panel.recentTitle': '本会话任务',
      'panel.recentCount': '最近 {count} 条，最多显示 12 条',
      'panel.empty': '当前会话还没有来自本机桥接的任务。',
      'panel.foot': '外部助手只拿到这个本机 API 令牌，拿不到你的 DSH 桌面登录态。任务入队后会像你发送的消息一样，在本会话中逐步展示执行过程。',
      'status.queued': '排队中',
      'status.submitted': '已提交',
      'status.running': '执行中',
      'status.completed': '已完成',
      'status.failed': '失败',
      'status.cancelled': '已取消',
    };

    const STATUS_KEYS = {
      queued: 'status.queued',
      submitted: 'status.submitted',
      running: 'status.running',
      completed: 'status.completed',
      failed: 'status.failed',
      cancelled: 'status.cancelled',
    };

    let translate = key => key;

    function t(key, variables) {
      let text = translate(key);
      if (variables) {
        for (const [name, value] of Object.entries(variables)) {
          text = text.replaceAll(`{${name}}`, String(value));
        }
      }
      return text;
    }

    function makeId() {
      try {
        if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
      } catch { /* fall through */ }
      return `focus-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    }

    async function requestJson(path, options) {
      const init = { cache: 'no-store', credentials: 'same-origin', ...(options ?? {}) };
      if (init.body !== undefined) {
        init.headers = { 'content-type': 'application/json', ...(init.headers ?? {}) };
      }
      const response = await fetch(`${BASE}${path}`, init);
      let data = null;
      try { data = await response.json(); } catch { /* keep null for a clear status error */ }
      if (!response.ok) {
        throw new Error(data?.error?.message || data?.detail || `HTTP ${response.status}`);
      }
      return data;
    }

    function formatTime(value) {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      const pad = number => String(number).padStart(2, '0');
      const now = new Date();
      const sameDay = date.getFullYear() === now.getFullYear()
        && date.getMonth() === now.getMonth()
        && date.getDate() === now.getDate();
      const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
      return sameDay ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
    }

    const CSS = [
      '.dsh-lb{display:inline-flex;flex:0 1 auto;width:auto;max-width:100%;min-width:0;box-sizing:border-box;margin:0;vertical-align:middle;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1.45;text-align:left;}',
      '.dsh-lb *{box-sizing:border-box;}',
      '.dsh-lb__card{display:inline-flex;width:auto;max-width:100%;min-width:0;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-1);overflow:hidden;transition:border-color 140ms ease;}',
      '.dsh-lb.is-open .dsh-lb__card{border-color:var(--dsw-alias-border-l2);}',
      '.dsh-lb__card:hover{border-color:var(--dsw-alias-border-l2);}',
      '.dsh-lb__summary{display:flex;align-items:center;gap:7px;width:auto;max-width:100%;min-height:30px;padding:4px 11px;border:0;border-radius:999px;background:transparent;color:inherit;font:inherit;line-height:1.4;text-align:left;white-space:nowrap;cursor:pointer;}',
      '.dsh-lb.is-open .dsh-lb__summary{background:var(--dsw-alias-bg-layer-2);}',
      '.dsh-lb__summary:hover{background:var(--dsw-alias-bg-layer-2);}',
      '.dsh-lb__summary:focus-visible,.dsh-lb__btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dsh-lb__summary:focus-visible{outline-offset:-2px;}',
      '.dsh-lb__dot{flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);}',
      '.dsh-lb__dot.is-ready{background:var(--dsw-alias-state-success-primary);}',
      '.dsh-lb__dot.is-warn{background:var(--dsw-alias-state-warn-primary);}',
      '.dsh-lb__dot.is-error{background:var(--dsw-alias-state-error-primary);}',
      '.dsh-lb__name{flex:0 0 auto;font-weight:600;white-space:nowrap;}',
      '.dsh-lb__summary-text{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px;}',
      '.dsh-lb__chevron{display:inline-flex;flex:0 0 auto;align-items:center;color:var(--dsw-alias-label-secondary);transition:transform 140ms ease;}',
      '.dsh-lb__chevron.is-open{transform:rotate(180deg);}',
      '.dsh-lb__panel{display:flex;flex-direction:column;gap:12px;min-width:0;box-sizing:border-box;padding:12px 14px 14px;overflow-y:auto;overscroll-behavior:contain;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1.45;text-align:left;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1));border-radius:12px;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));box-shadow:var(--dsw-elevation-prominent,0 10px 30px rgba(0,0,0,.18));}',
      '.dsh-lb__panel *{box-sizing:border-box;}',
      '.dsh-lb__panel:focus{outline:none;}',
      '.dsh-lb__intro{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;min-width:0;}',
      '.dsh-lb__intro-copy{min-width:0;}',
      '.dsh-lb__intro-title{margin:0 0 2px;font-weight:600;font-size:13px;}',
      '.dsh-lb__intro-text{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.55;}',
      '.dsh-lb__badge{flex:0 0 auto;padding:2px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;font-size:11px;line-height:1.5;white-space:nowrap;color:var(--dsw-alias-label-secondary);}',
      '.dsh-lb__badge.is-ready{color:var(--dsw-alias-state-success-primary);}',
      '.dsh-lb__badge.is-error{color:var(--dsw-alias-state-error-primary);}',
      '.dsh-lb__fields{display:grid;gap:8px;min-width:0;}',
      '.dsh-lb__field{display:grid;grid-template-columns:72px minmax(0,1fr) auto;align-items:center;gap:8px;min-width:0;}',
      '.dsh-lb__label{color:var(--dsw-alias-label-secondary);font-size:12px;}',
      '.dsh-lb__value{display:block;min-width:0;margin:0;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.45;overflow-wrap:anywhere;word-break:break-word;white-space:pre-wrap;}',
      '.dsh-lb__value.is-muted{font-family:inherit;font-size:12px;color:var(--dsw-alias-label-secondary);}',
      '.dsh-lb__actions{display:flex;flex-wrap:wrap;align-items:center;gap:4px;}',
      '.dsh-lb__btn{flex:0 0 auto;padding:6px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.2;white-space:nowrap;cursor:pointer;}',
      '.dsh-lb__btn:hover{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-overlay);}',
      '.dsh-lb__btn[disabled]{opacity:.55;cursor:default;}',
      '.dsh-lb__notice{padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:1.55;overflow-wrap:anywhere;}',
      '.dsh-lb__tasks{display:flex;flex-direction:column;gap:6px;min-width:0;}',
      '.dsh-lb__tasks-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px;}',
      '.dsh-lb__tasks-title{font-weight:600;font-size:12px;}',
      '.dsh-lb__tasks-count{color:var(--dsw-alias-label-secondary);font-size:11.5px;white-space:nowrap;}',
      '.dsh-lb__task{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:start;gap:4px 8px;min-width:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-2);}',
      '.dsh-lb__task-status{font-size:11px;font-weight:600;line-height:1.5;white-space:nowrap;color:var(--dsw-alias-label-secondary);}',
      '.dsh-lb__task-status.is-submitted{color:var(--dsw-alias-state-warn-primary);}',
      '.dsh-lb__task-status.is-running{color:var(--dsw-alias-brand-primary);}',
      '.dsh-lb__task-status.is-completed{color:var(--dsw-alias-state-success-primary);}',
      '.dsh-lb__task-status.is-failed{color:var(--dsw-alias-state-error-primary);}',
      '.dsh-lb__task-status.is-cancelled{color:var(--dsw-alias-state-idle-primary);}',
      '.dsh-lb__task-source{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px;}',
      '.dsh-lb__task-time{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.5;white-space:nowrap;font-variant-numeric:tabular-nums;}',
      '.dsh-lb__task-prompt{grid-column:1 / -1;min-width:0;color:var(--dsw-alias-label-primary);font-size:12px;line-height:1.5;overflow-wrap:anywhere;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}',
      '.dsh-lb__task-error{grid-column:1 / -1;min-width:0;color:var(--dsw-alias-state-error-primary);font-size:11.5px;line-height:1.5;overflow-wrap:anywhere;word-break:break-word;}',
      '.dsh-lb__empty{padding:10px;border:1px dashed var(--dsw-alias-border-l2);border-radius:9px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;text-align:center;}',
      '.dsh-lb__foot{margin:0;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.55;}',
      '@media (max-width:640px){.dsh-lb__field{grid-template-columns:minmax(0,1fr);gap:4px;}.dsh-lb__intro{flex-direction:column;gap:6px;}.dsh-lb__tasks-head{flex-wrap:wrap;}.dsh-lb__task{grid-template-columns:auto minmax(0,1fr);}.dsh-lb__task-time{grid-column:1 / -1;}}',
      '@media (prefers-reduced-motion:reduce){.dsh-lb__card,.dsh-lb__chevron{transition:none;}}',
    ].join('\n');

    function Chevron() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': true, focusable: 'false',
      }, h('path', {
        d: 'M4 6l4 4 4-4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      }));
    }

    function BridgeDock(props) {
      const sessionId = props.sessionId;
      const [state, setState] = useState({ phase: 'loading', data: null, error: null });
      const [open, setOpen] = useState(false);
      const [anchor, setAnchor] = useState(null);
      const [token, setToken] = useState(null);
      const [tokenBusy, setTokenBusy] = useState(false);
      const [copied, setCopied] = useState('');
      const [copyError, setCopyError] = useState('');
      const copiedTimer = useRef(null);
      const rootRef = useRef(null);
      const summaryRef = useRef(null);
      const panelRef = useRef(null);
      // The host exposes a document-level portal so the expanded panel can float
      // above the dock as a popover instead of changing the dock row's layout.
      const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null;
      const fallbackId = useRef(`panel-${Math.random().toString(36).slice(2)}`).current;
      const reactId = typeof useId === 'function' ? useId() : fallbackId;
      const panelId = `dsh-lb-${String(reactId).replace(/[^a-zA-Z0-9_-]/g, '')}`;

      // Place the floating panel's bottom edge just above the dock pill and keep
      // it inside the viewport. It grows upward; the composer and dock never move.
      const placePanel = () => {
        const node = rootRef.current;
        if (!node) return;
        const rect = node.getBoundingClientRect();
        const gap = 8;
        const margin = 12;
        const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
        const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 768;
        const width = Math.min(430, Math.max(220, viewportWidth - margin * 2));
        const centered = rect.left + rect.width / 2 - width / 2;
        const left = Math.round(Math.min(Math.max(margin, centered), Math.max(margin, viewportWidth - width - margin)));
        const bottom = Math.round(Math.max(margin, viewportHeight - rect.top + gap));
        const maxHeight = Math.max(160, Math.round(viewportHeight - bottom - margin));
        setAnchor(previous => (previous && previous.left === left && previous.bottom === bottom
          && previous.width === width && previous.maxHeight === maxHeight
          ? previous : { left, bottom, width, maxHeight }));
      };

      useLayoutEffect(() => {
        if (!open) return undefined;
        placePanel();
        let frame = 0;
        const schedule = () => {
          if (frame) return;
          frame = window.requestAnimationFrame(() => { frame = 0; placePanel(); });
        };
        const timer = window.setInterval(placePanel, 400);
        window.addEventListener('resize', schedule);
        window.addEventListener('scroll', schedule, true);
        return () => {
          window.removeEventListener('resize', schedule);
          window.removeEventListener('scroll', schedule, true);
          window.clearInterval(timer);
          if (frame) window.cancelAnimationFrame(frame);
        };
      }, [open, sessionId]);

      // Dismiss the popover on Escape or a pointer press outside both the pill
      // and the floating panel. The portal renders into the document body.
      useEffect(() => {
        if (!open) return undefined;
        const close = () => {
          setOpen(false);
          setToken(null);
          setCopied('');
          setCopyError('');
        };
        const onPointerDown = event => {
          const target = event.target;
          if (!(target instanceof Node)) return;
          if (rootRef.current && rootRef.current.contains(target)) return;
          if (panelRef.current && panelRef.current.contains(target)) return;
          close();
        };
        const onKeyDown = event => {
          if (event.key !== 'Escape') return;
          close();
          if (summaryRef.current) summaryRef.current.focus();
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown);
        };
      }, [open]);

      // Only a dock that is actually laid out on screen may claim the bridge
      // target. Retained but hidden session views are skipped, and the visible
      // dock re-claims periodically so a stale hidden claim cannot win forever.
      // A release only clears the claim it owns, so an old unmount cannot
      // clear a newer mount.
      useEffect(() => {
        const focusId = makeId();
        let active = true;
        let timer = null;
        const shown = () => {
          const node = rootRef.current;
          if (!node || !node.isConnected) return false;
          if (document.visibilityState === 'hidden') return false;
          if (node.getClientRects().length === 0) return false;
          try {
            if (typeof node.checkVisibility === 'function'
              && !node.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true })) {
              return false;
            }
          } catch { /* older engines: rely on layout boxes */ }
          return true;
        };
        const claim = () => {
          if (!active || !shown()) return;
          requestJson('/focus', {
            method: 'POST', body: JSON.stringify({ sessionId, focusId }),
          }).catch(() => { /* status polling reports availability */ });
        };
        const onVisibility = () => claim();
        const onPageHide = () => {
          requestJson('/unfocus', {
            method: 'POST', body: JSON.stringify({ focusId }), keepalive: true,
          }).catch(() => {});
        };
        claim();
        timer = window.setInterval(claim, 2000);
        document.addEventListener('visibilitychange', onVisibility);
        window.addEventListener('focus', claim);
        window.addEventListener('pagehide', onPageHide);
        return () => {
          active = false;
          if (timer) window.clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisibility);
          window.removeEventListener('focus', claim);
          window.removeEventListener('pagehide', onPageHide);
          requestJson('/unfocus', {
            method: 'POST', body: JSON.stringify({ focusId }), keepalive: true,
          }).catch(() => {});
        };
      }, [sessionId]);

      useEffect(() => {
        let stopped = false;
        let timer = null;
        let controller = null;
        const load = async () => {
          controller?.abort();
          controller = new AbortController();
          try {
            const data = await requestJson(`/state?sessionId=${encodeURIComponent(sessionId)}`, {
              signal: controller.signal,
            });
            if (!stopped) setState({ phase: 'ready', data, error: null });
          } catch (error) {
            if (stopped || error?.name === 'AbortError') return;
            setState(previous => ({
              phase: 'error', data: previous.data, error: error?.message || String(error),
            }));
          } finally {
            if (!stopped) timer = window.setTimeout(load, open ? 1500 : 2500);
          }
        };
        load();
        return () => {
          stopped = true;
          if (timer) window.clearTimeout(timer);
          controller?.abort();
        };
      }, [sessionId, open]);

      useEffect(() => {
        setOpen(false);
        setAnchor(null);
        setToken(null);
        setCopied('');
        setCopyError('');
      }, [sessionId]);

      useEffect(() => () => {
        if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
      }, []);

      const data = state.data;
      const counts = data?.counts ?? {};
      const active = (counts.queued ?? 0) + (counts.submitted ?? 0) + (counts.running ?? 0);
      const listening = data?.ok === true && data.listening === true;
      let tone = 'is-idle';
      let summary = t('connecting');
      if (state.phase === 'loading' && !data) {
        tone = 'is-idle';
        summary = t('connecting');
      } else if (!data) {
        tone = 'is-error';
        summary = t('unavailable');
      } else if (!listening) {
        tone = 'is-error';
        summary = t('unavailable');
      } else if (active > 0) {
        tone = 'is-warn';
        summary = t('busySummary', { count: active });
      } else if (data.isCurrent) {
        tone = 'is-ready';
        summary = t('readySummary');
      } else {
        tone = 'is-idle';
        summary = t('standbySummary');
      }

      const badge = listening
        ? (data.isCurrent ? t('panel.currentBadge') : t('panel.connected'))
        : t('panel.offline');
      const badgeTone = listening ? (data.isCurrent ? 'is-ready' : '') : 'is-error';
      const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
      const notice = copyError || (state.phase === 'error' && state.error
        ? t('panel.refreshFailed', { message: state.error })
        : null);

      function flashCopied(key) {
        setCopied(key);
        if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => setCopied(''), 1800);
      }

      async function copyValue(value, key) {
        setCopyError('');
        try {
          if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
          await navigator.clipboard.writeText(value);
          flashCopied(key);
        } catch {
          setCopyError(t('panel.copyFailed'));
        }
      }

      async function ensureToken() {
        if (token) return token;
        const info = await requestJson('/connection');
        if (typeof info?.token !== 'string' || !info.token) throw new Error(t('panel.unavailableValue'));
        setToken(info.token);
        return info.token;
      }

      async function toggleToken() {
        setCopyError('');
        if (token) {
          setToken(null);
          return;
        }
        setTokenBusy(true);
        try { await ensureToken(); }
        catch (error) { setCopyError(t('panel.tokenLoadFailed', { message: error?.message || String(error) })); }
        finally { setTokenBusy(false); }
      }

      async function copyToken() {
        setCopyError('');
        setTokenBusy(true);
        try {
          const value = await ensureToken();
          await copyValue(value, 'token');
        } catch (error) {
          setCopyError(t('panel.tokenLoadFailed', { message: error?.message || String(error) }));
        } finally {
          setTokenBusy(false);
        }
      }

      function toggleOpen() {
        const next = !open;
        setOpen(next);
        setCopyError('');
        if (!next) {
          setToken(null);
          setCopied('');
        }
      }

      const floating = open && anchor ? h('div', {
        ref: panelRef,
        id: panelId,
        role: 'dialog',
        'aria-label': t('panel.title'),
        className: 'dsh-lb__panel',
        tabIndex: -1,
        style: {
          position: 'fixed',
          zIndex: 1100,
          left: anchor.left,
          bottom: anchor.bottom,
          width: anchor.width,
          maxHeight: anchor.maxHeight,
        },
      },
        h('div', { className: 'dsh-lb__intro' },
          h('div', { className: 'dsh-lb__intro-copy' },
            h('p', { className: 'dsh-lb__intro-title' }, t('panel.title')),
            h('p', { className: 'dsh-lb__intro-text' }, t('panel.description'))),
          h('span', { className: `dsh-lb__badge ${badgeTone}` }, badge)),
        h('div', { className: 'dsh-lb__fields' },
          h('div', { className: 'dsh-lb__field' },
            h('span', { className: 'dsh-lb__label' }, t('panel.apiLabel')),
            h('code', { className: 'dsh-lb__value' }, data?.apiBase || t('panel.unavailableValue')),
            h('div', { className: 'dsh-lb__actions' },
              h('button', {
                type: 'button', className: 'dsh-lb__btn', disabled: !data?.apiBase,
                onClick: () => copyValue(data.apiBase, 'api'),
              }, copied === 'api' ? t('panel.copied') : t('panel.copy')))),
          h('div', { className: 'dsh-lb__field' },
            h('span', { className: 'dsh-lb__label' }, t('panel.tokenLabel')),
            h('code', { className: `dsh-lb__value${token ? '' : ' is-muted'}` }, token || t('panel.tokenHidden')),
            h('div', { className: 'dsh-lb__actions' },
              h('button', {
                type: 'button', className: 'dsh-lb__btn', disabled: tokenBusy,
                'aria-pressed': Boolean(token), onClick: toggleToken,
              }, tokenBusy && !token ? t('panel.loading') : token ? t('panel.hideToken') : t('panel.showToken')),
              h('button', {
                type: 'button', className: 'dsh-lb__btn', disabled: tokenBusy, onClick: copyToken,
              }, copied === 'token' ? t('panel.copied') : t('panel.copy'))))),
        data?.listenError ? h('div', { className: 'dsh-lb__notice', role: 'alert' },
          t('panel.listenFailed', { port: data.port, message: data.listenError })) : null,
        notice ? h('div', { className: 'dsh-lb__notice', role: 'alert' }, notice) : null,
        h('div', { className: 'dsh-lb__tasks' },
          h('div', { className: 'dsh-lb__tasks-head' },
            h('span', { className: 'dsh-lb__tasks-title' }, t('panel.recentTitle')),
            h('span', { className: 'dsh-lb__tasks-count' }, t('panel.recentCount', { count: tasks.length }))),
          tasks.length === 0
            ? h('div', { className: 'dsh-lb__empty' }, t('panel.empty'))
            : tasks.map(task => h('div', { className: 'dsh-lb__task', key: task.id },
              h('span', { className: `dsh-lb__task-status is-${task.status}` }, t(STATUS_KEYS[task.status] || task.status)),
              h('span', { className: 'dsh-lb__task-source', title: task.source }, task.source),
              h('time', { className: 'dsh-lb__task-time', dateTime: task.createdAt }, formatTime(task.createdAt)),
              h('div', { className: 'dsh-lb__task-prompt' }, task.promptPreview || ''),
              task.error?.message ? h('div', { className: 'dsh-lb__task-error' }, task.error.message) : null))),
        h('p', { className: 'dsh-lb__foot' }, t('panel.foot'))
      ) : null;

      return h('div', { className: open ? 'dsh-lb is-open' : 'dsh-lb', ref: rootRef },
        h('style', null, CSS),
        h('div', { className: 'dsh-lb__card' },
          h('button', {
            type: 'button',
            ref: summaryRef,
            className: 'dsh-lb__summary',
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-controls': open ? panelId : undefined,
            onClick: toggleOpen,
          },
          h('span', { className: `dsh-lb__dot ${tone}`, 'aria-hidden': true }),
          h('span', { className: 'dsh-lb__name' }, t('title')),
          h('span', { className: 'dsh-lb__summary-text', title: summary }, summary),
          h('span', { className: `dsh-lb__chevron${open ? ' is-open' : ''}`, 'aria-hidden': true }, h(Chevron)))),
        floating ? (Portal ? h(Portal, null, floating) : floating) : null
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale;
        ctx.effect(() => locale.register(NS, 'en', EN), 'dsh-local-bridge: English locale');
        ctx.effect(() => locale.register(NS, 'zh', ZH), 'dsh-local-bridge: Chinese locale');
        translate = locale.bind(NS);

        ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'local-bridge',
          order: 12,
          label: () => translate('title'),
        }, BridgeDock)), 'dsh-local-bridge: session dock panel');
      },
    };
  },
});
