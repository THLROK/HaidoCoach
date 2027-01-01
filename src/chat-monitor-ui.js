import React from 'react';
const h = React.createElement;

const statusText = {
  'waiting-game': '等待对局', 'waiting-player': '等待玩家信息',
  'champion-mismatch': '英雄不一致，暂停', 'waiting-transmute': '等待记录质变海克斯',
  watching: '正在监听左下角', busy: '识别处理中', 'capture-unavailable': '截图不可用，稍后重试',
};

function PendingChange({ hint, picked, catalog, onReplace, onDismiss }) {
  const [source, setSource] = React.useState(hint.sourceId && picked.includes(hint.sourceId) ? String(hint.sourceId) : '');
  const [error, setError] = React.useState('');
  const byId = new Map(catalog.map(row => [row.id, row]));
  const alreadyRecorded = picked.includes(hint.targetId);
  const sourceExists = picked.includes(Number(source));
  return h('div', { className: 'chat-hint', 'data-chat-target': hint.targetId },
    h('strong', null, `疑似质变 → ${hint.targetName}`),
    h('p', { className: 'chat-muted' }, '实验识别，可能包含队友的系统提示。请核对确实是你的质变，再确认替换。'),
    h('blockquote', null, hint.rawText),
    hint.sourceInferred ? h('p', { className: 'chat-muted' }, '原海克斯按你的已选记录推测，请核对。') : null,
    h('label', null, '替换哪一个已选海克斯',
      h('select', { 'aria-label': `质变替换原项 ${hint.targetId}`, value: sourceExists ? source : '', onChange: event => { setSource(event.target.value); setError(''); } },
        h('option', { value: '' }, '请选择原海克斯'),
        picked.map(id => h('option', { key: id, value: String(id) }, byId.get(id)?.name || `#${id}`)))),
    alreadyRecorded ? h('p', { className: 'chat-muted' }, '新海克斯已经在已选列表中，请忽略这条提示或手动核对记录。') : null,
    h('div', { className: 'chat-actions' },
      h('button', {
        type: 'button', disabled: !sourceExists || alreadyRecorded,
        onClick: () => {
          const row = byId.get(hint.targetId);
          if (!row) { setError('新名称已不在当前词库中，请使用手动搜索核对。'); return; }
          const result = onReplace(row, Number(source));
          if (!result.ok) { setError(result.error || '替换失败，请手动核对。'); return; }
          onDismiss(hint.key, `已确认替换为「${row.name}」，推荐将重新计算。`);
        },
      }, '确认是我的，替换已选'),
      h('button', { type: 'button', onClick: () => onDismiss(hint.key, '已忽略这条提示，同一条不会反复提醒。') }, '忽略')),
    error ? h('p', { className: 'chat-error', role: 'status' }, error) : null);
}

export function ChatTransmuteMonitor({ championId, picked, catalog, onReplace, request, ready }) {
  const [enabled, setEnabled] = React.useState(false);
  const [status, setStatus] = React.useState('');
  const [message, setMessage] = React.useState('');
  const [pending, setPending] = React.useState([]);
  const latest = React.useRef({});
  const scopeRef = React.useRef('');
  latest.current = { championId, picked, ready };

  React.useEffect(() => {
    setPending([]); scopeRef.current = '';
    if (!enabled) { setStatus(''); return; }
    let alive = true;
    let timer;
    async function tick() {
      const snapshot = latest.current;
      if (!snapshot.championId || !snapshot.ready) {
        setStatus('waiting-player');
        if (alive) timer = setTimeout(tick, 4000);
        return;
      }
      try {
        const payload = await request('chat-scan', { champion: snapshot.championId, picked: snapshot.picked.join(',') });
        if (!alive || latest.current.championId !== snapshot.championId) return;
        setStatus(payload.status || '');
        const scope = payload.scope ? `${payload.scope.matchKey}:${payload.scope.championId}` : null;
        if (['waiting-game','waiting-player','champion-mismatch'].includes(payload.status)) {
          setPending([]); scopeRef.current = '';
        } else if (scope && scope !== scopeRef.current) {
          setPending([]); scopeRef.current = scope;
        }
        // Transient capture errors/busy replies do not discard an undismissed hint.
        if (payload.hints?.length) {
          setPending(current => [...current, ...payload.hints.filter(hint => !current.some(row => row.key === hint.key))].slice(-3));
        }
        // Only a short status from the backend; never retain the raw chat feed.
        setMessage(payload.note || '');
      } catch (error) {
        if (alive) { setStatus('capture-unavailable'); setMessage(error.message || String(error)); }
      } finally {
        if (alive) timer = setTimeout(tick, 4000);
      }
    }
    // A new opt-in starts a fresh observation session: the monitor might have
    // been off across an entire match, including when no game ID is available.
    request('chat-reset').then(() => { if (alive) tick(); }).catch(error => {
      if (alive) { setStatus('capture-unavailable'); setMessage(`监听初始化失败：${error.message || error}`); }
    });
    return () => {
      alive = false; clearTimeout(timer);
      // Also invalidate a backend scan that is still awaiting game/network data.
      request('chat-reset').catch(() => {});
    };
  }, [enabled, championId, request]);

  const dismiss = (key, note) => { setPending(current => current.filter(hint => hint.key !== key)); setMessage(note); };
  return h('section', { className: 'chat-monitor', 'aria-label': '质变聊天提示监听' },
    h('style', null, CSS),
    h('div', { className: 'chat-heading' },
      h('label', { className: 'chat-toggle' },
        h('input', { type: 'checkbox', role: 'switch', 'aria-label': '监听质变聊天提示', checked: enabled, onChange: event => { setEnabled(event.target.checked); setMessage(''); } }),
        h('strong', null, '监听质变聊天提示'), h('span', { className: 'chat-muted' }, '实验功能 · 默认关闭')),
      enabled ? h('span', { className: 'chat-status' }, statusText[status] || '准备监听…') : null),
    h('p', { className: 'chat-muted' }, '开启后仅在对局中、已选包含质变时，每约 4 秒识别游戏左下角。只给待确认提示，不自动改已选，不上传聊天或截图。'),
    enabled && message ? h('p', { className: 'chat-feedback', role: 'status' }, message) : null,
    enabled ? pending.map(hint => h(PendingChange, { key: hint.key, hint, picked, catalog, onReplace, onDismiss: dismiss })) : null);
}

const CSS = `
.chat-monitor{border:1px solid var(--coach-border-l1);border-radius:12px;padding:8px 13px;margin-bottom:8px;background:var(--coach-bg-layer-1);color:var(--coach-label-primary);box-shadow:var(--coach-shadow-soft)}
.chat-heading,.chat-toggle,.chat-actions{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.chat-heading{justify-content:space-between}.chat-toggle{font-size:12.5px;cursor:pointer}.chat-toggle input{accent-color:var(--coach-brand-primary);width:16px;height:16px;margin:0}
.chat-muted{font-size:11.5px;color:var(--coach-label-secondary);margin:5px 0}.chat-status{font-size:11px;color:var(--coach-brand-primary)}
.chat-feedback{font-size:12px;margin:6px 0;color:var(--coach-label-secondary)}.chat-hint{border:1px solid var(--coach-border-l2);border-radius:9px;padding:11px;margin-top:9px;background:var(--coach-bg-base);font-size:12px}
.chat-hint blockquote{margin:8px 0;padding:6px 8px;border-left:3px solid var(--coach-brand-primary);font-size:12px;overflow-wrap:anywhere}.chat-hint label{display:flex;flex-direction:column;gap:5px;font-size:11.5px}
.chat-hint select{max-width:100%;padding:7px;border:1px solid var(--coach-border-l1);border-radius:7px;background:var(--coach-bg-layer-1);color:var(--coach-label-primary);font:inherit}
.chat-actions{margin-top:8px}.chat-actions button{padding:6px 9px;border-radius:7px;border:1px solid var(--coach-border-l2);background:var(--coach-bg-layer-1);color:var(--coach-label-primary);font:inherit;cursor:pointer}.chat-actions button:disabled{opacity:.5;cursor:default}.chat-error{color:var(--coach-state-error-primary);font-size:12px}
`;
