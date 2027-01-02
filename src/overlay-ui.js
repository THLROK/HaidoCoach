/**
 * Renderer for the independent compact in-game overlay windows (`edge` & `card`).
 *
 * CRITICAL RELIABILITY RULES:
 *  - ZERO `-webkit-app-region: drag` anywhere.
 *  - ALL interactive buttons trigger on `onPointerDown` (with `preventDefault()` & `stopPropagation()`)
 *    so `focusable: false` windows NEVER lose clicks during automatic 360ms rerender updates.
 *  - Every HTTP request uses an AbortController timeout and releases locks in `finally`.
 */
import React from 'react';
import CSS from './overlay.css';
import { createRoot } from 'react-dom/client';

const h = React.createElement;
const params = new URLSearchParams(window.location.search);
const ROLE = params.get('role') || 'edge';
const SLOT = Number(params.get('slot') || 0);

// Mount update receiver immediately at module load so early main-process pushes are never lost.
let latestCardPayload = null;
let latestEdgePayload = null;
let latestSearchPayload = null;
const updateListeners = new Set();
window.__HAIDO_OVERLAY_UPDATE__ = (payload) => {
  if (payload?.role === 'card') latestCardPayload = payload;
  if (payload?.role === 'edge') latestEdgePayload = payload;
  if (payload?.role === 'search') latestSearchPayload = payload;
  for (const listener of updateListeners) listener(payload);
};

async function sendAction(action, extra = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), action === 'scan' ? 17000 : 6000);
  try {
    const response = await fetch('/api/aram-mayhem?op=overlay-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ action, ...extra }),
      signal: controller.signal,
    });
    return await response.json().catch(() => ({ ok: false }));
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

// Trigger reliably across pointerdown, mousedown, and click in non-focusable
// Electron overlay windows while deduplicating paired browser events.
const tapStampByNode = new WeakMap();
function bindTap(handler) {
  const run = (event) => {
    if (event.type !== 'click' && event.button !== 0) return;
    if (event.type === 'click' && event.button !== 0 && event.detail !== 0) return;
    const node = event.currentTarget;
    const now = Date.now();
    if (node && now - (tapStampByNode.get(node) || 0) < 220) return;
    if (node) tapStampByNode.set(node, now);
    event.preventDefault();
    event.stopPropagation();
    handler(event);
  };
  return {
    onPointerDown: run,
    onMouseDown: run,
    onClick: run,
  };
}

function glyph(name) {
  const paths = {
    scan: 'M8 3H4v5m12-5h4v5M4 16v5h4m12-5v5h-4M2 12h20',
    sync: 'M20 11a8 8 0 0 0-14-4L4 9m0-5v5h5M4 13a8 8 0 0 0 14 4l2-2m0 5v-5h-5',
    build: 'M12 3 3 8l9 5 9-5-9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
    star: 'M12 2 15 9 22 12 15 15 12 22 9 15 2 12 9 9Z',
    check: 'M4 12l5 5L20 6',
    left: 'M20 12H4m6-6-6 6 6 6', right: 'M4 12h16m-6-6 6 6-6 6',
  };
  return h('svg', { viewBox:'0 0 24 24', width:18, height:18, fill: name === 'star' ? 'currentColor' : 'none',
    stroke:'currentColor', strokeWidth:1.8, strokeLinecap:'round', strokeLinejoin:'round', 'aria-hidden':true },
  h('path', { d: paths[name] }));
}

function ItemIcon({ item, large = false }) {
  const [failed, setFailed] = React.useState('');
  return h('span', { className: 'ov-icon' + (large ? ' is-large' : '') },
    item.icon && item.icon !== failed
      ? h('img', { src:item.icon, alt:'', onError: () => setFailed(item.icon) })
      : String(item.name || '?').slice(0, 2));
}

function CardOverlay() {
  const [data, setData] = React.useState(latestCardPayload);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    const listener = (payload) => {
      if (payload && payload.role === 'card') setData(payload);
    };
    updateListeners.add(listener);
    if (latestCardPayload) setData(latestCardPayload);
    return () => { updateListeners.delete(listener); };
  }, []);

  if (!data) return h('div', { className: 'ov-card-shell' }, '等待识卡…');

  const confirm = async () => {
    if (busy || data.refreshing || !data.augmentId) return;
    setBusy(true);
    try {
      await sendAction('confirm-pick', { augmentId: data.augmentId, name: data.name, slotIndex: SLOT });
    } finally {
      setBusy(false);
    }
  };

  const cls = [
    'ov-card',
    data.isBest ? 'is-best' : '',
    data.refreshing ? 'is-refreshing' : '',
    busy ? 'is-busy' : '',
  ].filter(Boolean).join(' ');

  return h('button', {
    type: 'button',
    className: cls,
    'data-testid': `overlay-card-${SLOT}`,
    'data-augment-id': data.augmentId,
    title: data.name + ' · 点击确认并更新出装' + (data.sourcesTag ? ' · ' + data.sourcesTag : ''),
    ...bindTap(confirm),
  },
  h('div', { className: 'ov-card-top' },
    h('span', { className: `ov-rank${data.isBest ? ' is-best' : ''}` }, data.isBest ? glyph('star') : null, data.rankLabel || `#${data.rank}`),
    data.tier ? h('span', { className: `ov-tier ov-tier-${String(data.tier).toLowerCase()}` }, data.tier) : null,
    h('span', { className: 'ov-card-name' }, data.name)),
  h('div', { className: 'ov-card-metrics' },
    h('span', { className:'ov-score' }, Number.isFinite(data.score) ? data.score.toFixed(1) : '—', h('small', null, ' 分')),
    h('span', { className:'ov-wr' }, '胜率 ', h('b', null, Number.isFinite(data.winRate) ? data.winRate.toFixed(1) + '%' : '—'))),
  h('div', { className: 'ov-card-foot' },
    h('span', { className: data.transmuteSummary ? `ov-driver ov-tm-${data.transmuteSummary.verdict}` : 'ov-driver' },
      data.refreshing
        ? '↻ 刷新识别中…'
        : data.transmuteSummary
          ? `🎲${data.transmuteSummary.verdictLabel}·胜${Math.round(data.transmuteSummary.beatProbPct)}%`
          : (data.driverHint || `样本 ${data.sampleCount >= 1000 ? `${(data.sampleCount / 1000).toFixed(1)}k` : data.sampleCount || 0}`)),
    h('span', { className: 'ov-cta' }, busy ? '确认中' : data.refreshing ? '' : '确认  ›')));
}

function EdgeOverlay() {
  const [state, setState] = React.useState(latestEdgePayload);
  const lastTapAt = React.useRef(new Map());
  const dragging = React.useRef(false);

  React.useEffect(() => {
    const listener = (payload) => {
      if (payload && payload.role === 'edge') setState(payload);
    };
    updateListeners.add(listener);
    if (latestEdgePayload) setState(latestEdgePayload);
    return () => { updateListeners.delete(listener); };
  }, []);

  React.useEffect(() => {
    const onMove = (e) => {
      if (!dragging.current) return;
      sendAction('drag-move', { screenY: e.screenY });
    };
    const onUp = () => {
      if (!dragging.current) return;
      dragging.current = false;
      sendAction('drag-end');
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, []);

  const trigger = async (action, extra = {}) => {
    const now = Date.now();
    const prev = lastTapAt.current.get(action) || 0;
    // Tiny 60ms micro-bounce guard only; backend serializes/queues concurrent scans safely.
    if (now - prev < 60) return;
    lastTapAt.current.set(action, now);
    await sendAction(action, extra);
  };

  const session = state?.session ?? {};
  const autoOn = session.autoRefreshEnabled !== false;
  const side = session.edgeSide || 'right';
  const drawerOpen = Boolean(state?.drawerOpen);
  const expanded = Boolean(state?.expanded || drawerOpen);
  const build = state?.build ?? null;

  const rail = h('div', { className: 'ov-rail' },
    h('div', {
      className: 'ov-drag-handle',
      title: '按住上下拖动位置',
      onPointerDown: (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        dragging.current = true;
        sendAction('drag-start', { screenY: e.screenY });
      },
    }, '⋮⋮'),
    h('button', {
      type: 'button',
      className: `ov-btn ov-btn-primary${state?.scanning ? ' is-busy' : ''}`,
      'data-testid': 'overlay-btn-scan',
      title: '立即识别屏幕海克斯（支持 3/4 卡）',
      ...bindTap(() => trigger('scan')),
    }, glyph('scan'), h('small', null, '识卡')),
    h('button', {
      type: 'button',
      className: `ov-btn${autoOn ? ' is-on' : ''}`,
      'data-testid': 'overlay-btn-auto',
      title: '自动识别海克斯及 Reroll 刷新',
      ...bindTap(() => trigger('toggle-auto')),
    }, glyph('sync'), h('small', null, autoOn ? '自动' : '手动')),
    h('button', {
      type: 'button',
      className: `ov-btn${drawerOpen ? ' is-on' : ''}`,
      'data-testid': 'overlay-btn-drawer',
      title: '展开/收起实时出装建议',
      ...bindTap(() => trigger('toggle-drawer')),
    }, glyph('build'), h('small', null, '出装')),
    h('button', {
      type: 'button',
      className: 'ov-btn ov-btn-compact',
      'data-testid': 'overlay-btn-side',
      title: `切换贴边（当前：${side === 'left' ? '左侧' : '右侧'}）`,
      ...bindTap(() => trigger('toggle-side')),
    }, glyph(side === 'left' ? 'right' : 'left')));

  const tm = state?.transmute ?? null;
  const drawer = expanded ? h('div', { className: 'ov-drawer', 'data-testid': 'overlay-drawer' },
    h('div', { className: 'ov-drawer-head' },
      h('strong', null, tm ? `⚡ ${tm.sourceName}` : (drawerOpen ? '实时出装' : '海克斯确认')),
      h('div', { className: 'ov-drawer-head-right' },
        h('span', { className: 'ov-pill' }, `${session.dataset === 'all' ? '全分' : '高分'} · S${session.stage || 1}`),
        h('button', {
          type: 'button',
          className: 'ov-close-btn',
          'data-testid': 'overlay-btn-close-drawer',
          title: '立即关闭弹窗',
          ...bindTap(() => trigger('close-drawer')),
        }, '✕'))),
    tm ? h('div', { className: 'ov-tm-box', 'data-testid': 'overlay-transmute-box' },
      h('div', { className: 'ov-tm-actions' },
        h('button', { type: 'button', className: 'ov-choice-chip ov-tm-search-btn', ...bindTap(() => trigger('transmute-open-search')) }, '⌨ 键入搜索'),
        h('button', { type: 'button', className: 'ov-undo-btn', ...bindTap(() => trigger('transmute-dismiss')) }, '稍后')),
      h('div', { className: 'ov-tm-tabs' },
        ['recommended', 'A-G', 'H-N', 'O-T', 'U-Z'].map((g) => h('button', {
          key: g,
          type: 'button',
          className: `ov-tm-tab${tm.filter?.letterGroup === g ? ' is-on' : ''}`,
          ...bindTap(() => trigger('transmute-filter', { letterGroup: g })),
        }, g === 'recommended' ? '强卡' : g))),
      (tm.targetRarities?.length > 1) ? h('div', { className: 'ov-tm-tabs' },
        [['target', '全部'], ['prismatic', '棱彩'], ['gold', '黄金'], ['silver', '白银']].map(([val, lbl]) => h('button', {
          key: val,
          type: 'button',
          className: `ov-tm-tab${tm.filter?.rarity === val ? ' is-on' : ''}`,
          ...bindTap(() => trigger('transmute-filter', { rarity: val })),
        }, lbl))) : null,
      h('div', { className: 'ov-tm-list' },
        (tm.candidates || []).slice(0, 18).map((c) => h('button', {
          key: c.id,
          type: 'button',
          className: `ov-tm-item${(tm.filter?.selectedIds || []).includes(c.id) ? ' is-sel' : ''}`,
          ...bindTap(() => trigger('transmute-select', { targetId: c.id })),
        },
        h('span', { className: 'ov-tm-name' }, c.name),
        h('small', null, c.tier || ''))))) : null,
    state?.statusBanner ? h('div', { className: 'ov-banner' },
      h('span', null, state.statusBanner),
      state.canUndo ? h('button', {
        type: 'button',
        className: 'ov-undo-btn',
        'data-testid': 'overlay-btn-undo',
        ...bindTap(() => trigger('undo-pick')),
      }, '撤销') : null) : null,
    state?.manualChoiceGroups?.length ? h('div', { className: 'ov-manual-groups', 'data-testid': 'overlay-manual-groups' },
      state.manualChoiceGroups.map((group, idx) => h('div', { key: group.groupId, className: 'ov-manual-group' },
        state.manualChoiceGroups.length > 1
          ? h('div', { className: 'ov-manual-group-head' },
            h('span', null, `第 ${idx + 1} 组待确认`),
            h('button', {
              type: 'button',
              className: 'ov-skip-btn',
              title: '跳过这组不再提示',
              ...bindTap(() => trigger('dismiss-manual-group', { groupId: group.groupId })),
            }, '跳过'))
          : null,
        h('div', { className: 'ov-manual-choice' },
          (group.cards || []).map((c) => h('button', {
            key: `${group.groupId}-${c.id}`,
            type: 'button',
            className: 'ov-choice-chip',
            ...bindTap(() => trigger('confirm-pick', { augmentId: c.id, name: c.name, groupId: group.groupId })),
          }, c.name))))))
      : (state?.awaitingManualChoice?.length ? h('div', { className: 'ov-manual-choice' },
        state.awaitingManualChoice.map((c) => h('button', {
          key: c.id,
          type: 'button',
          className: 'ov-choice-chip',
          ...bindTap(() => trigger('confirm-pick', { augmentId: c.id, name: c.name })),
        }, c.name))) : null),
    tm ? null : build ? h('div', { className: 'ov-build-box' },
      h('div', { className: 'ov-build-meta' },
        h('span', null, build.source || '英雄通用'),
        build.hasLiveInventory ? h('span', { className: 'ov-pill' }, `成型 ${build.completedCount}/6`) : null),
      build.nextItem ? h('div', { className: 'ov-next-item' },
        h(ItemIcon, { item: build.nextItem, large:true }),
        h('div', { className: 'ov-next-copy' },
          h('small', null, '下一件', build.nextItem.progressRatio > 0 ? ' · 已有约 ' + Math.round(build.nextItem.progressRatio * 100) + '%' : ''),
          h('strong', null, build.nextItem.name),
          (build.nextItem.reason || build.nextItem.driverReason) ? h('span',
            { className: 'ov-reason', title: build.nextItem.driverReason || build.nextItem.reason },
            build.nextItem.reason || build.nextItem.driverReason) : null)) : h('div', { className:'ov-next-item' }, build.completedCount >= 6 ? '六格已满 · 已成型' : '暂无可购装备'),
      build.fullOrder?.length ? h('div', { className: 'ov-order-strip' },
        build.fullOrder.map((it, idx) => h('div', { key: `${it.id}-${idx}`, className: 'ov-order-slot' + (it.owned ? ' is-owned' : it.id === build.nextItem?.id ? ' is-next' : ''), title: (it.owned ? '已持有 · ' : '') + it.name },
          h(ItemIcon, { item:it }), it.owned ? glyph('check') : null))) : null,
      !build.hasLiveInventory && build.orderAdjustments?.[0] ? h('p', { className: 'ov-adjust' }, build.orderAdjustments[0]) : null,
      build.sellStarterHint ? h('p', { className: 'ov-warn' }, build.sellStarterHint) : null)
      : h('div', { className: 'ov-empty' }, '请先在主窗口选择英雄；识别并确认海克斯后将实时更新出装。')) : null;

  return h('div', { className: `ov-edge-wrap is-${side}` },
    side === 'left' ? rail : drawer,
    side === 'left' ? drawer : rail);
}

function SearchOverlay() {
  const [state, setState] = React.useState(latestSearchPayload);
  const [query, setQuery] = React.useState('');
  const inputRef = React.useRef(null);

  React.useEffect(() => {
    const listener = (payload) => {
      if (payload && payload.role === 'search') setState(payload);
    };
    updateListeners.add(listener);
    if (latestSearchPayload) setState(latestSearchPayload);
    setTimeout(() => inputRef.current?.focus(), 60);
    return () => { updateListeners.delete(listener); };
  }, []);

  React.useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') sendAction('transmute-close-search');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const tm = state?.transmute ?? null;
  const onType = (val) => {
    setQuery(val);
    sendAction('transmute-filter', { query: val, letterGroup: val.trim() ? 'all' : 'recommended' });
  };

  return h('div', { className: 'ov-search-shell' },
    h('div', { className: 'ov-drawer-head' },
      h('strong', null, tm ? `⌨ 快搜质变结果 · ${tm.sourceName}` : '⌨ 快搜海克斯'),
      h('button', { type: 'button', className: 'ov-undo-btn', ...bindTap(() => sendAction('transmute-close-search')) }, '关闭')),
    h('input', {
      ref: inputRef,
      type: 'search',
      className: 'ov-search-input',
      placeholder: '输入汉字或拼音首字母，如 ghnx / mscq',
      value: query,
      onChange: (e) => onType(e.target.value),
      onKeyDown: (e) => {
        if (e.key === 'Enter' && tm?.candidates?.length) {
          sendAction('transmute-select', { targetId: tm.candidates[0].id });
        }
      },
    }),
    h('div', { className: 'ov-tm-list ov-search-list' },
      (tm?.candidates || []).slice(0, 24).map((c) => h('button', {
        key: c.id,
        type: 'button',
        className: 'ov-tm-item',
        ...bindTap(() => sendAction('transmute-select', { targetId: c.id })),
      },
      h('span', { className: 'ov-tm-name' }, c.name),
      h('small', null, `${c.tier || ''}${Number.isFinite(c.winRate) ? ` ${c.winRate.toFixed(1)}%` : ''}`)))));
}

const style = document.createElement('style');
style.textContent = CSS;
document.head.appendChild(style);
createRoot(document.getElementById('root')).render(
  h(ROLE === 'card' ? CardOverlay : ROLE === 'search' ? SearchOverlay : EdgeOverlay),
);
