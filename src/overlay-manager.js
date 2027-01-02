/**
 * In-game overlay manager (1.1.0).
 *
 * Architecture choices designed to permanently eliminate two recurring issues:
 *  1. "First click works, subsequent clicks fail":
 *     - Uses small independent windows (1 edgeWin + 4 cardWins[0..3]) sized strictly
 *       to their visible controls. NEVER toggles `setIgnoreMouseEvents(true/false)`
 *       over a fullscreen transparent canvas.
 *     - Uses `focusable: false`, `showInactive()`, `setAlwaysOnTop(true, 'screen-saver')`,
 *       plus a 1.5s top-most keepalive heartbeat.
 *     - Zero `-webkit-app-region: drag`. All buttons respond on `pointerdown`.
 *  2. "Overlay covers augment card art/text":
 *     - Each `cardWins[slot]` bottom edge is anchored strictly ABOVE the card's top border
 *       (`y + height <= cardTopDipY - 8`).
 *
 * Features:
 *  - Supports 2 / 3 / 4 augment cards seamlessly.
 *  - Automatic background recognition + single/multi-card Reroll refresh tracking
 *    (360ms active polling with 1-frame flip-animation hold).
 *  - Two-way confirm: click directly on the game card body (below top border, above
 *    reroll button at 0.665H) OR click the floating card header overlay itself.
 *  - Instant Undo banner and live build-order updates inside the edge mini drawer.
 */
import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import { createRecommendationFeed, buildSummary } from './overlay-recommendations.js';
import { createCursorMonitor } from './ocr.js';
import { searchTransmuteCandidates } from './transmute-engine.js';

const EDGE_COLLAPSED = { width: 62, height: 214 };
const EDGE_EXPANDED = { width: 326, height: 274 };
const EDGE_TRANSMUTE = { width: 342, height: 400 };
const SEARCH_WIN_SIZE = { width: 348, height: 390 };
const CARD_HEIGHT = 90;
const CARD_GAP_ABOVE_TOP = 8;
const IDLE_POLL_MS = 850;
const ACTIVE_POLL_MS = 360;
const HEARTBEAT_MS = 1500;
const CONFIRM_CLICK_WINDOW_MS = 2400;

// Convert pixels inside the game. Its exclusive right/bottom edge can be
// on the adjacent monitor at another scale, even for a fullscreen game.
function gameBoundsInDip(api, x, y, width, height) {
  const point = (x,y) => api?.screenToDipPoint ? api.screenToDipPoint({x,y}) : {x,y};
  const tl = point(x, y);
  const last = point(x + width - 1, y + height - 1);
  return {x:tl.x, y:tl.y, width:Math.max(100, last.x - tl.x + 1), height:Math.max(100, last.y - tl.y + 1)};
}

export function computeCardTopBounds({ card, winPhys, layoutCount = 3, screenApi = screen }) {
  const winX = Number(winPhys?.x) || 0;
  const winY = Number(winPhys?.y) || 0;
  const winW = Math.max(320, Number(winPhys?.width) || 1920);
  const winH = Math.max(240, Number(winPhys?.height) || 1080);

  // Real LOL augment card geometry (verified on 2560x1440 & 1632x918):
  // title top sits ~0.402H; card glowing top border sits ~0.175H.
  const cardTopPhysY = Math.min(
    winY + (Number(card.titleY) || Math.round(winH * 0.402)) - Math.round(winH * 0.228),
    winY + Math.round(winH * 0.172),
  );
  const centerPhysX = winX + (Number(card.centerX) || Math.round(winW * 0.5));

  const toDip = (x, y) => screenApi?.screenToDipPoint
    ? screenApi.screenToDipPoint({ x: Math.round(x), y: Math.round(y) })
    : { x: Math.round(x), y: Math.round(y) };

  const gameDipRect = gameBoundsInDip(screenApi, winX, winY, winW, winH);
  const display = screenApi?.getDisplayMatching
    ? screenApi.getDisplayMatching(gameDipRect)
    : (screenApi?.getPrimaryDisplay ? screenApi.getPrimaryDisplay() : { bounds: { x: 0, y: 0, width: 1920, height: 1080 } });

  const cardTopDip = toDip(centerPhysX, cardTopPhysY);
  const spacingRatio = layoutCount >= 4 ? 0.193 : 0.191;
  const approxSpacingDip = gameDipRect.width * spacingRatio;
  const width = Math.min(layoutCount >= 4 ? 196 : 226, Math.max(90, Math.floor(approxSpacingDip * 0.91)));
  const height = Math.min(CARD_HEIGHT, Math.max(38, cardTopDip.y - display.bounds.y - CARD_GAP_ABOVE_TOP - 4));

  const x = Math.max(
    display.bounds.x + 4,
    Math.min(display.bounds.x + display.bounds.width - width - 4, Math.round(cardTopDip.x - width / 2)),
  );
  // Guarantee bottom edge sits strictly above the card's top border.
  const y = Math.max(display.bounds.y + 4, Math.round(cardTopDip.y - height - CARD_GAP_ABOVE_TOP));

  return { x, y, width, height, cardTopDipY: cardTopDip.y, display };
}

export function isPointInCardBody(px, py, card, winPhys, layoutCount = 3) {
  if (!winPhys || !card) return false;
  const winX = Number(winPhys.x) || 0;
  const winY = Number(winPhys.y) || 0;
  const winW = Number(winPhys.width) || 0;
  const winH = Number(winPhys.height) || 0;
  if (winW <= 0 || winH <= 0) return false;

  const halfW = Math.round(winW * (layoutCount >= 4 ? 0.082 : 0.088));
  const cx = winX + (Number(card.centerX) || 0);
  // Strict vertical band: excludes the reroll button located around 0.680H..0.735H!
  const topY = winY + Math.round(winH * 0.175);
  const bottomY = winY + Math.round(winH * 0.665);

  return px >= cx - halfW && px <= cx + halfW && py >= topY && py <= bottomY;
}

export function createOverlayManager({
  api,
  root,
  baseUrl = 'coach://app',
  BrowserWindowImpl = BrowserWindow,
  screenImpl = screen,
  cursorMonitorFactory = createCursorMonitor,
  enableNativeCursor = true,
  requireInGame = true,
  onStateChange = null,
}) {
  function shouldShowOverlay(session = api.getSession()) {
    return Boolean(session.overlayEnabled && (!requireInGame || session.livePhase === 'in-game'));
  }
  let edgeWin = null;
  let searchWin = null;
  const cardWins = [null, null, null, null];
  let disposed = false;
  let drawerOpen = false;
  let scanInFlight = false;
  let scanQueued = false;
  let scanEpoch = 0;
  let contextKey = null;
  let transmuteFilter = { letterGroup: 'recommended', rarity: 'target', query: '', selectedIds: [] };
  let pollTimer = null;
  let heartbeatTimer = null;
  let cursorTimer = null;
  let cursorEpoch = 0;
  let cursorRunning = false;
  let rerollTimer = null;
  let verifyTimer = null;
  let watchTimer = null;
  let cardsVisibleSince = 0;
  let lastVisibleAt = 0;
  let firstMissingAt = 0;
  let silentWatch = false;
  let pickedAtScan = '';
  let lastAppliedScan = null;
  let previewTimer = null;
  let statusBannerTimer = null;
  let cursorMonitor = null;

  let activeSlots = new Map(); // slotIndex -> { id, name, centerX, titleY, width, height, missCount, refreshing }
  let activeWindow = null;
  let activeLayoutCount = 3;
  let absentFrames = 0;
  let lastCardClick = null; // { augmentId, name, slotIndex, at }
  let undoState = null; // { previousPicked, previousStage, confirmedName, confirmedId, at }
  let manualChoiceGroups = []; // [{ groupId, sig, cards: [{ id, name }], at }]
  let manualGroupSeq = 0;
  let awaitingManualChoice = null; // Alias to manualChoiceGroups[0]?.cards ?? null for backwards compatibility
  let recentClosedSlots = null; // { at, slots: Map<slotIndex, { id, name }> }
  let statusBanner = '';
  let lastRecommendation = null;
  let lastBuildSummary = null;
  let lastScanMs = 0;
  let lastClickDebug = [];
  let actionCounter = 0;
  let dragAnchor = null;

  function syncManualChoiceAlias() {
    awaitingManualChoice = manualChoiceGroups[0]?.cards ?? null;
  }

  function enqueueManualChoiceGroup(cards = []) {
    const clean = [];
    const seen = new Set();
    for (const c of cards || []) {
      const id = Number(c?.id);
      if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
      seen.add(id);
      clean.push({ id, name: c?.name || `#${id}` });
    }
    if (clean.length < 2) return false;
    const sig = [...seen].sort((a, b) => a - b).join(',');
    if (manualChoiceGroups.some((g) => g.sig === sig)) return false;
    manualChoiceGroups.push({ groupId: ++manualGroupSeq, sig, cards: clean, at: Date.now() });
    if (manualChoiceGroups.length > 4) manualChoiceGroups.shift();
    syncManualChoiceAlias();
    return true;
  }

  function removeManualChoiceGroup({ groupId = null, augmentId = null } = {}) {
    if (!manualChoiceGroups.length) return false;
    const prevLen = manualChoiceGroups.length;
    if (groupId != null) {
      manualChoiceGroups = manualChoiceGroups.filter((g) => g.groupId !== Number(groupId));
    } else if (augmentId != null) {
      const aid = Number(augmentId);
      const idx = manualChoiceGroups.findIndex((g) => g.cards.some((c) => Number(c.id) === aid));
      if (idx >= 0) manualChoiceGroups.splice(idx, 1);
    }
    syncManualChoiceAlias();
    return manualChoiceGroups.length !== prevLen;
  }

  function makeWindowOptions(width, height) {
    return {
      width,
      height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        backgroundThrottling: false,
      },
    };
  }

  function keepOnTop(win, { resetMouse = false, raise = false } = {}) {
    if (!win || win.isDestroyed()) return;
    try {
      win.setIgnoreMouseEvents(false);
      win.setAlwaysOnTop(true, 'screen-saver');
      if ((raise || resetMouse) && typeof win.moveTop === 'function') win.moveTop();
    } catch { /* ignore */ }
  }

  function setBoundsIfChanged(win, rect) {
    if (!win || win.isDestroyed() || !rect) return;
    const prev = win.__lastBounds;
    if (prev
      && Math.abs(prev.x - rect.x) < 2
      && Math.abs(prev.y - rect.y) < 2
      && Math.abs(prev.width - rect.width) < 2
      && Math.abs(prev.height - rect.height) < 2) {
      return;
    }
    win.__lastBounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    try {
      win.setBounds(win.__lastBounds);
    } catch { /* ignore */ }
  }

  function loadOverlayWindow(win, role, slot = null) {
    const query = slot !== null ? `?role=${role}&slot=${slot}` : `?role=${role}`;
    const url = `${baseUrl}/overlay.html${query}`;
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, target) => {
      if (!target.startsWith(`${baseUrl}/overlay.html`)) event.preventDefault();
    });
    win.webContents.on('did-finish-load', () => {
      if (win.__latestPayload) pushToWindow(win, win.__latestPayload);
    });
    win.loadURL(url).catch(() => {});
  }

  function isEdgeExpanded() {
    const s = api.getSession();
    return Boolean(drawerOpen || statusBanner || manualChoiceGroups.length > 0 || s.pendingTransmute);
  }

  function currentEdgeSize() {
    const s = api.getSession();
    if (s.pendingTransmute) return EDGE_TRANSMUTE;
    if (!isEdgeExpanded()) return EDGE_COLLAPSED;
    if (manualChoiceGroups.length >= 2) return { ...EDGE_EXPANDED, height: 382 };
    if (manualChoiceGroups.length === 1) return { ...EDGE_EXPANDED, height: 332 };
    return statusBanner ? EDGE_EXPANDED : { ...EDGE_EXPANDED, height: 226 };
  }

  function ensureEdgeWindow() {
    if (edgeWin && !edgeWin.isDestroyed()) return edgeWin;
    const size = currentEdgeSize();
    edgeWin = new BrowserWindowImpl(makeWindowOptions(size.width, size.height));
    loadOverlayWindow(edgeWin, 'edge');
    edgeWin.on('closed', () => { edgeWin = null; });
    keepOnTop(edgeWin, { resetMouse: true });
    positionEdgeWindow();
    return edgeWin;
  }

  function ensureSearchWindow() {
    if (searchWin && !searchWin.isDestroyed()) return searchWin;
    const opts = makeWindowOptions(SEARCH_WIN_SIZE.width, SEARCH_WIN_SIZE.height);
    opts.focusable = true;
    searchWin = new BrowserWindowImpl(opts);
    loadOverlayWindow(searchWin, 'search');
    searchWin.on('closed', () => { searchWin = null; });
    return searchWin;
  }

  function hideSearchWindow() {
    if (searchWin && !searchWin.isDestroyed() && searchWin.isVisible()) {
      searchWin.blur();
      searchWin.hide();
    }
  }

  function ensureCardWindow(slotIndex) {
    if (slotIndex < 0 || slotIndex > 3) return null;
    if (cardWins[slotIndex] && !cardWins[slotIndex].isDestroyed()) return cardWins[slotIndex];
    const win = new BrowserWindowImpl(makeWindowOptions(200, CARD_HEIGHT));
    loadOverlayWindow(win, 'card', slotIndex);
    win.on('closed', () => { cardWins[slotIndex] = null; });
    keepOnTop(win, { resetMouse: true });
    cardWins[slotIndex] = win;
    return win;
  }

  function currentDisplay() {
    if (activeWindow && screenImpl?.screenToDipPoint && screenImpl?.getDisplayMatching) {
      const {x,y,width,height} = activeWindow;
      return screenImpl.getDisplayMatching(gameBoundsInDip(screenImpl, x, y, width, height));
    }
    return screenImpl?.getPrimaryDisplay ? screenImpl.getPrimaryDisplay() : { bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
  }

  function positionEdgeWindow() {
    if (!edgeWin || edgeWin.isDestroyed()) return;
    const session = api.getSession();
    const display = currentDisplay();
    const size = currentEdgeSize();
    const x = session.edgeSide === 'left'
      ? display.bounds.x + 2
      : display.bounds.x + display.bounds.width - size.width - 2;
    const maxY = Math.max(display.bounds.y + 8, display.bounds.y + display.bounds.height - size.height - 48);
    const y = Math.max(
      display.bounds.y + 8,
      Math.min(maxY, Math.round(display.bounds.y + display.bounds.height * session.edgeYRatio - size.height / 2)),
    );
    setBoundsIfChanged(edgeWin, { x, y, width: size.width, height: size.height });
    keepOnTop(edgeWin);
  }

  function setStatusBanner(text, ttlMs = 6000) {
    statusBanner = text || '';
    clearTimeout(statusBannerTimer);
    positionEdgeWindow();
    pushEdgeState();
    if (statusBanner && ttlMs > 0) {
      statusBannerTimer = setTimeout(() => {
        statusBanner = '';
        if (!undoState || Date.now() - undoState.at >= ttlMs) undoState = null;
        positionEdgeWindow();
        pushEdgeState();
      }, ttlMs);
    }
  }

  function buildRankLabel(index) {
    return ['首选', '次选', '备选', '慎选'][index] || '#' + (index + 1);
  }

  async function getTransmutePanelState() {
    const s = api.getSession();
    if (!s.pendingTransmute) return null;
    const cachedCatalogList = (await api.ensureAugmentCatalogLoaded?.())?.list ?? [];
    const tierMap = lastRecommendation?.guide?.augmentStatsMap || null;
    const rarities = transmuteFilter.rarity === 'all'
      ? ['silver', 'gold', 'prismatic']
      : (s.pendingTransmute.targetRarities || ['silver', 'gold', 'prismatic']);
    const candidates = searchTransmuteCandidates(cachedCatalogList, transmuteFilter.query, {
      targetRarities: rarities,
      pickedIds: s.pendingTransmute.mode === 'replace-all' ? [] : s.picked,
      excludeMeta: true,
      mode: s.pendingTransmute.mode,
      letterGroup: transmuteFilter.letterGroup,
      tierMap,
      limit: 36,
    });
    return {
      ...s.pendingTransmute,
      filter: { ...transmuteFilter, selectedIds: [...transmuteFilter.selectedIds] },
      candidates,
    };
  }

  function buildEdgePayload(transmuteState = null) {
    const session = api.getSession();
    return {
      role: 'edge',
      session,
      drawerOpen,
      expanded: isEdgeExpanded(),
      scanning: scanInFlight,
      activeCardCount: activeSlots.size,
      layoutCount: activeLayoutCount,
      lastScanMs,
      statusBanner,
      canUndo: Boolean(undoState),
      undoLabel: undoState?.confirmedName || '',
      awaitingManualChoice,
      manualChoiceGroups: manualChoiceGroups.map((g) => ({
        groupId: g.groupId,
        cards: g.cards.map((c) => ({ ...c })),
      })),
      build: lastBuildSummary,
      transmute: transmuteState,
      actionCounter,
    };
  }

  function pushToWindow(win, payload) {
    if (!win || win.isDestroyed()) return;
    win.__latestPayload = payload;
    if (win.webContents.isLoading()) return;
    const json = JSON.stringify(payload);
    win.webContents.executeJavaScript(`window.__HAIDO_OVERLAY_UPDATE__ && window.__HAIDO_OVERLAY_UPDATE__(${json})`).catch(() => {});
  }

  function pushEdgeState() {
    const s = api.getSession();
    if (s.pendingTransmute) {
      getTransmutePanelState().then((tState) => {
        if (edgeWin && !edgeWin.isDestroyed()) pushToWindow(edgeWin, buildEdgePayload(tState));
        if (searchWin && !searchWin.isDestroyed() && searchWin.isVisible()) {
          pushToWindow(searchWin, { role: 'search', session: s, transmute: tState });
        }
      }).catch(() => {});
    } else if (edgeWin && !edgeWin.isDestroyed()) {
      pushToWindow(edgeWin, buildEdgePayload(null));
    }
    onStateChange?.(getDebugSnapshot());
  }

  function hideAllCards() {
    for (let i = 0; i < 4; i++) {
      const win = cardWins[i];
      if (win && !win.isDestroyed() && win.isVisible()) {
        win.hide();
      }
    }
  }

  function clearActiveCards({ keepManualChoice = false, saveRecentClosed = false } = {}) {
    if (saveRecentClosed && activeSlots.size > 0) {
      recentClosedSlots = {
        at: Date.now(),
        slots: new Map([...activeSlots.entries()].map(([slot, card]) => [slot, { id: card.id, name: card.name }])),
      };
    }
    activeSlots = new Map();
    silentWatch = false;
    absentFrames = 0;
    if (!keepManualChoice) {
      manualChoiceGroups = [];
      syncManualChoiceAlias();
    }
    hideAllCards();
    stopCursorPolling();
    pushEdgeState();
  }

  const feed = createRecommendationFeed(api, rec => {
    if (disposed) return;
    lastRecommendation = rec;
    lastBuildSummary = buildSummary(rec);
    if (!silentWatch && activeSlots.size && activeWindow) paintCards(activeWindow, activeLayoutCount);
    else pushEdgeState();
  });
  const refreshRecommendationForCurrent = feed.refresh;

  function renderCardOverlays(winPhys, layoutCount) {
    paintCards(winPhys, layoutCount);
    return refreshRecommendationForCurrent();
  }

  function paintCards(winPhys, layoutCount) {
    if (disposed) return;
    const slotsList = [...activeSlots.entries()].sort((a, b) => a[0] - b[0]);

    const applyPayload = (rec) => {
      const recRows = rec?.augmentRecommendation?.recommended ?? [];
      const byId = new Map(recRows.map((row) => [Number(row.id), row]));
      const ranked = slotsList
        .map(([slotIndex, card]) => ({
          slotIndex,
          card,
          row: byId.get(Number(card.id)) ?? null,
          score: Number.isFinite(byId.get(Number(card.id))?.rankingScore) ? byId.get(Number(card.id)).rankingScore : -999,
        }))
        .sort((a, b) => b.score - a.score || a.slotIndex - b.slotIndex);
      const rankBySlot = new Map();
      ranked.forEach((entry, rankIdx) => {
        rankBySlot.set(entry.slotIndex, {
          rank: rankIdx + 1,
          rankLabel: entry.score > -900 ? buildRankLabel(rankIdx) : '待定',
          isBest: rankIdx === 0 && entry.score > -900,
          row: entry.row,
        });
      });

      const visibleSlots = new Set();
      for (const [slotIndex, card] of slotsList) {
        if (slotIndex < 0 || slotIndex > 3) continue;
        visibleSlots.add(slotIndex);
        const win = ensureCardWindow(slotIndex);
        const bounds = computeCardTopBounds({ card, winPhys, layoutCount, screenApi: screenImpl });
        setBoundsIfChanged(win, { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height });
        const info = rankBySlot.get(slotIndex) ?? { rank: 1, rankLabel: '计算中', isBest: false, row: null };
        const row = info.row;
        const synergy = row?.synergyBonus ? Math.round(row.synergyBonus * 10000) / 100 : 0;
        const driverHint = row?.itemBuild?.augmentSpecific
          ? `构筑：${row.itemBuild.archetype || '专属'}`
          : (synergy !== 0 ? `联动 ${synergy > 0 ? '+' : ''}${synergy.toFixed(1)}%` : '');
        const sourcesTag = Array.isArray(row?.sources) && row.sources.length ? row.sources.join('+') : '';
        const payload = {
          role: 'card',
          slotIndex,
          augmentId: card.id,
          name: row?.name || card.name || `海克斯 ${card.id}`,
          tier: row?.tier || '',
          rank: info.rank,
          rankLabel: info.rankLabel,
          isBest: info.isBest,
          score: Number.isFinite(row?.rankingScore) ? row.rankingScore : null,
          winRate: Number.isFinite(row?.winRate) ? row.winRate : null,
          sampleCount: row?.sampleCount ?? 0,
          sourcesTag,
          driverHint,
          refreshing: Boolean(card.refreshing),
          layoutCount,
          dataset: api.getSession().dataset,
          transmuteSummary: row?.transmuteAnalysis ? {
            verdict: row.transmuteAnalysis.verdict,
            verdictLabel: row.transmuteAnalysis.verdictLabel,
            beatProbPct: row.transmuteAnalysis.beatProbPct,
            expectedRankingScore: row.transmuteAnalysis.expectedRankingScore,
          } : null,
        };
        if (!win.isVisible()) {
          keepOnTop(win, { resetMouse: true, raise: true });
          win.showInactive();
          if (typeof win.moveTop === 'function') win.moveTop();
        } else {
          keepOnTop(win, { raise: true });
        }
        pushToWindow(win, payload);
      }
      for (let i = 0; i < 4; i++) {
        if (!visibleSlots.has(i) && cardWins[i] && !cardWins[i].isDestroyed() && cardWins[i].isVisible()) {
          cardWins[i].hide();
        }
      }
      pushEdgeState();
    };

    applyPayload(lastRecommendation);
  }

  async function confirmPick(augmentId, name = '', origin = 'overlay', { groupId = null, keepActiveScan = false, fromCardOverlay = false } = {}) {
    const id = Number(augmentId);
    if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: '无效的海克斯编号' };
    const prev = api.getSession();
    if (origin === 'auto-card-click' && (prev.picked.includes(id) || prev.picked.length >= 6)) {
      if (!keepActiveScan) clearActiveCards();
      return {ok:false, error:'已选记录重复或已满'};
    }
    const quiet = silentWatch;
    const isQueuedGroupPick = Boolean(
      !fromCardOverlay
      && !keepActiveScan
      && activeSlots.size >= 2
      && (groupId != null || (![...activeSlots.values()].some((c) => Number(c.id) === id)
        && manualChoiceGroups.some((g) => g.cards.some((c) => Number(c.id) === id)))),
    );
    const pickedName = name
      || [...activeSlots.values()].find((c) => c.id === id)?.name
      || manualChoiceGroups.flatMap((g) => g.cards).find((c) => Number(c.id) === id)?.name
      || `#${id}`;
    undoState = {
      previousPicked: [...prev.picked],
      previousStage: prev.stage,
      confirmedId: id,
      confirmedName: pickedName,
      at: Date.now(),
    };
    const nextPicked = prev.picked.includes(id)
      ? prev.picked
      : (prev.picked.length < 6 ? [...prev.picked, id] : prev.picked);
    const nextStage = Math.min(4, Math.max(prev.stage, nextPicked.length + 1));
    removeManualChoiceGroup({ groupId, augmentId: id });
    const preserveLiveSet = keepActiveScan || isQueuedGroupPick;
    api.updateSession({
      picked: nextPicked,
      ...(preserveLiveSet ? {} : { offered: [] }),
      stage: nextStage,
      lastAction: { type: 'confirm-pick', id, name: pickedName, origin, at: Date.now() },
    }, origin);

    if (preserveLiveSet) {
      pickedAtScan = JSON.stringify(nextPicked);
    } else {
      scanEpoch++;
      lastCardClick = null;
      recentClosedSlots = null;
      clearActiveCards({ keepManualChoice: manualChoiceGroups.length > 0 });
    }
    if (quiet) return {ok:true, confirmedId:id, picked:nextPicked, stage:nextStage};
    await refreshRecommendationForCurrent();
    const prefix = origin === 'auto-card-click' ? '已自动确认' : '已确认选择';
    const nextSession = api.getSession();
    if (nextSession.pendingTransmute) {
      transmuteFilter = { letterGroup: 'recommended', rarity: 'target', query: '', selectedIds: [] };
      setStatusBanner(`⚡ 已选「${pickedName}」，请在下方快选质变结果`, 0);
    } else if (manualChoiceGroups.length > 0) {
      setStatusBanner(`✓ ${prefix}：${pickedName}（还有 ${manualChoiceGroups.length} 组待确认）`, 0);
    } else if (keepActiveScan) {
      setStatusBanner(`✓ ${prefix}：${pickedName} · 已切入下一组海克斯`, 6000);
    } else {
      setStatusBanner(`✓ ${prefix}：${pickedName} · 出装已更新`, 7000);
    }
    positionEdgeWindow();
    pushEdgeState();
    return { ok: true, confirmedId: id, confirmedName: pickedName, picked: nextPicked, stage: nextStage };
  }

  async function undoLastConfirm() {
    if (!undoState) return { ok: false, error: '没有可撤销的确认记录' };
    const restore = undoState;
    undoState = null;
    api.updateSession({
      picked: restore.previousPicked,
      stage: restore.previousStage,
      lastAction: { type: 'undo-pick', id: restore.confirmedId, at: Date.now() },
    }, 'overlay-undo');
    await refreshRecommendationForCurrent();
    setStatusBanner(`已撤销「${restore.confirmedName}」`, 4000);
    pushEdgeState();
    return { ok: true, undone: restore.confirmedId };
  }

  function prepareCursor() {
    if (!enableNativeCursor || disposed) return;
    if (!cursorMonitor) cursorMonitor = cursorMonitorFactory();
    cursorMonitor.warmup?.().catch(() => {});
  }

  function sameWindow(a, b) {
    return Boolean(a && b && ['x','y','width','height'].every(k => a[k] === b[k]));
  }

  function cancelClick() {
    clearTimeout(verifyTimer);
    verifyTimer = null;
    lastCardClick = null;
  }

  // Check for card dismissal quickly even if regular OCR polling is off.
  // A click alone is never enough: focus clicks can leave all cards in place.
  function verifyChoice(candidate) {
    clearTimeout(verifyTimer);
    verifyTimer = setTimeout(async () => {
      if (disposed || lastCardClick !== candidate) return;
      if (Date.now() - candidate.at > CONFIRM_CLICK_WINDOW_MS) { cancelClick(); return; }
      await runScan();
      if (lastCardClick === candidate) verifyChoice(candidate);
    }, 145);
  }

  function acceptClick(sample) {
    if (!sample?.edge || !sample.window?.foreground || !sameWindow(sample.window, activeWindow)) return;
    const at = sample.at ?? Date.now();
    if (at < cardsVisibleSince || Date.now() - at > CONFIRM_CLICK_WINDOW_MS) return;
    // Never overwrite the accepted click with a movement/attack click as the
    // chooser closes. A later card selection needs a new visible frame.
    if (absentFrames && (lastCardClick || at > firstMissingAt)) return;
    for (const [slotIndex, card] of activeSlots) {
      if (card.refreshing || at < card.visibleSince ||
          !isPointInCardBody(sample.x, sample.y, card, sample.window, activeLayoutCount)) continue;
      if (lastCardClick && lastVisibleAt < lastCardClick.at + 150) return;
      cancelClick();
      lastCardClick = { augmentId:card.id, name:card.name, slotIndex, at };
      verifyChoice(lastCardClick);
      return;
    }
    // A click in the reroll row invalidates that slot immediately. This is
    // important for a quick second click before the next periodic OCR frame.
    const ry = (sample.y - activeWindow.y) / activeWindow.height;
    if (ry >= .675 && ry <= .75) {
      cancelClick();
      for (const card of activeSlots.values()) {
        if (Math.abs(sample.x - activeWindow.x - card.centerX) < activeWindow.width * .075) {
          card.refreshing = true;
          card.rerolledAt = at;
          card.missCount = 1;
        }
      }
      const epoch = cursorEpoch;
      clearTimeout(rerollTimer);
      rerollTimer = setTimeout(() => {
        if (!disposed && epoch === cursorEpoch && activeSlots.size) runScan();
      }, 280);
    }
  }

  function startCursorPolling() {
    if (!enableNativeCursor || cursorRunning || disposed) return;
    prepareCursor();
    const epoch = ++cursorEpoch;
    cursorRunning = true;
    let begin = true;
    async function pump() {
      let delay = 1;
      try {
        const sample = await cursorMonitor.sample({begin});
        if (disposed || epoch !== cursorEpoch) return;
        begin = false;
        acceptClick(sample);
      } catch {
        // An unavailable worker must not block a manual pick or keep restarting.
        begin = true;
        delay = 350;
      }
      if (!disposed && epoch === cursorEpoch && activeSlots.size) cursorTimer = setTimeout(pump, delay);
    }
    pump();
  }

  function stopCursorPolling() {
    cursorEpoch++;
    cursorRunning = false;
    clearTimeout(cursorTimer);
    clearTimeout(rerollTimer);
    clearTimeout(watchTimer);
    cancelClick();
    cursorTimer = rerollTimer = watchTimer = null;
  }

  // A manual OCR request from the main window can be the only source of
  // slot geometry. Arm it even if the floating controls are turned off.
  function watchManualScan(scan) {
    const session = api.getSession();
    if (disposed || session.livePhase !== 'in-game' || !scan?.window || scan.matches.length < 2) return;
    return applyScanResult(scan, { silent:!shouldShowOverlay(session) });
  }

  function armTimeout() {
    clearTimeout(watchTimer);
    if (!silentWatch && api.getSession().autoRefreshEnabled) return;
    watchTimer = setTimeout(() => {
      if (silentWatch || !api.getSession().autoRefreshEnabled) clearActiveCards();
    }, 45000);
  }

  async function applyScanResult(scan, {silent = silentWatch} = {}) {
    // Both the right-hand button and the overlay can receive the same scan.
    if (disposed || (scan && scan === lastAppliedScan && scan.ms !== undefined)) return {ok:true, shared:true};
    lastAppliedScan = scan;
    const matches = Array.isArray(scan?.matches) ? scan.matches : [];
    lastScanMs = Number(scan?.ms) || 0;
    const winPhys = scan?.window ?? activeWindow;

    if (matches.length >= 2) {
      const now = Date.now();
      const frameTime = Number.isFinite(scan?.startedAt) ? Math.min(now, scan.startedAt) : now;
      const incomingIds = new Set(matches.map((m) => Number(m.id)));
      let autoConfirmedPrev = null;

      // Only drop a queued manual group if those exact same cards reappeared (transient OCR blip).
      // Never wipe an earlier unconfirmed set when a brand-new set of augments pops up!
      if (manualChoiceGroups.length > 0) {
        const beforeLen = manualChoiceGroups.length;
        manualChoiceGroups = manualChoiceGroups.filter((g) => {
          const sameCardCount = g.cards.filter((c) => incomingIds.has(Number(c.id))).length;
          return sameCardCount < 2;
        });
        syncManualChoiceAlias();
        if (manualChoiceGroups.length === 0 && beforeLen > 0) setStatusBanner('');
      }

      // Detect direct back-to-back augment set transition (Set 1 -> Set 2 without 2 absent frames):
      // when >= 2 previous cards are completely replaced (0 overlapping IDs) without all-slot rerolls.
      const prevCards = [...activeSlots.values()];
      const isDirectNextSet = prevCards.length >= 2
        && sameWindow(activeWindow, winPhys)
        && prevCards.filter((c) => incomingIds.has(Number(c.id))).length === 0
        && !prevCards.every((c) => c.rerolledAt && frameTime - c.rerolledAt < 2500);

      if (isDirectNextSet) {
        if (lastCardClick && now - lastCardClick.at <= CONFIRM_CLICK_WINDOW_MS
            && pickedAtScan === JSON.stringify(api.getSession().picked)
            && activeSlots.get(lastCardClick.slotIndex)?.id === lastCardClick.augmentId) {
          const pickedPrev = lastCardClick;
          cancelClick();
          const res = await confirmPick(pickedPrev.augmentId, pickedPrev.name, 'auto-card-click', { keepActiveScan: true });
          if (res.ok) autoConfirmedPrev = res.confirmedId;
        } else {
          cancelClick();
          if (!silent) {
            enqueueManualChoiceGroup(prevCards.map((c) => ({ id: c.id, name: c.name })));
            setStatusBanner(
              manualChoiceGroups.length > 1
                ? `连续弹出海克斯，右侧已保留 ${manualChoiceGroups.length} 组待确认：`
                : '检测到连续海克斯，请先在右侧确认上一组选择：',
              0,
            );
          }
        }
        activeSlots = new Map();
        cardsVisibleSince = frameTime;
      }

      if (!activeSlots.size || !sameWindow(activeWindow, winPhys)) {
        stopCursorPolling();
        cardsVisibleSince = frameTime;
      }
      silentWatch = silent;
      pickedAtScan = JSON.stringify(api.getSession().picked);
      lastVisibleAt = scan.startedAt ?? now;
      absentFrames = 0;
      activeWindow = winPhys;
      const layoutCount = scan.layoutCount || matches[0]?.layoutCount || (matches.length >= 4 ? 4 : 3);
      const priorLayout = activeLayoutCount;
      activeLayoutCount = layoutCount;
      const nextSlots = new Map();
      const matchedSlotIndices = new Set();

      for (const m of matches) {
        const slot = Number.isInteger(m.slotIndex) ? m.slotIndex : nextSlots.size;
        matchedSlotIndices.add(slot);
        const prior = activeSlots.get(slot);
        const same = priorLayout === layoutCount && prior?.id === m.id;
        // OCR may have started before the reroll and returned afterwards.
        // Do not unlock the previous title while the flip is still in flight.
        const flipping = same && prior.rerolledAt && lastVisibleAt < prior.rerolledAt + 500;
        nextSlots.set(slot, {
          visibleSince: same && !prior.refreshing ? prior.visibleSince : frameTime,
          rerolledAt: flipping ? prior.rerolledAt : 0,
          id: m.id,
          name: m.name,
          centerX: m.centerX ?? Math.round((m.x || 0) + (m.width || 0) / 2),
          titleY: m.titleY ?? m.y ?? 0,
          width: m.width || 0,
          height: m.height || 0,
          missCount: flipping ? 1 : 0,
          refreshing: Boolean(flipping),
        });
      }

      // Reroll anti-flicker hold: keep a transiently missing slot for 1 frame while neighbors remain.
      if (activeSlots.size >= 2 && layoutCount === priorLayout) {
        const freshIds = new Set(matches.map(m => m.id));
        for (const [oldSlot, oldCard] of activeSlots.entries()) {
          if (!freshIds.has(oldCard.id) && !matchedSlotIndices.has(oldSlot) && (oldCard.missCount || 0) < 1) {
            nextSlots.set(oldSlot, { ...oldCard, missCount: (oldCard.missCount || 0) + 1, refreshing: true });
          }
        }
      }

      if (lastCardClick && (layoutCount !== priorLayout || now - lastCardClick.at > 1000
          || nextSlots.get(lastCardClick.slotIndex)?.id !== lastCardClick.augmentId)) cancelClick();
      activeSlots = nextSlots;
      const offeredIds = [...nextSlots.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c.id);
      startCursorPolling();
      armTimeout();
      api.updateSession({ offered: offeredIds }, 'ocr-auto');
      if (!silentWatch) await renderCardOverlays(winPhys, layoutCount);
      return { ok: true, count: matches.length, layoutCount, offered: offeredIds, ...(autoConfirmedPrev ? { autoConfirmed: autoConfirmedPrev } : {}) };
    }

    // Fewer than 2 cards detected: handle auto-confirmation after 2 consecutive absent frames.
    if (activeSlots.size > 0) {
      if (winPhys && !sameWindow(activeWindow, winPhys)) cancelClick();
      if (lastCardClick && matches.some(m => activeSlots.get(m.slotIndex)?.id === m.id)) {
        // One original title is still visible during a partial OCR failure.
        absentFrames = 0;
        return {ok:true, count:matches.length};
      }
      if (!absentFrames) firstMissingAt = scan.startedAt ?? Date.now();
      absentFrames += 1;
      if (absentFrames >= 2) {
        absentFrames = 0;
        const previousCards = [...activeSlots.values()].map((c) => ({ id: c.id, name: c.name }));
        if (lastCardClick && Date.now() - lastCardClick.at <= CONFIRM_CLICK_WINDOW_MS
            && pickedAtScan === JSON.stringify(api.getSession().picked)
            && activeSlots.get(lastCardClick.slotIndex)?.id === lastCardClick.augmentId) {
          const picked = lastCardClick;
          lastCardClick = null;
          const result = await confirmPick(picked.augmentId, picked.name, 'auto-card-click');
          return { ok:result.ok, count:0, autoConfirmed:result.confirmedId };
        }
        lastCardClick = null;
        if (silentWatch) {
          clearActiveCards();
          return {ok:true, count:0};
        }
        enqueueManualChoiceGroup(previousCards);
        api.updateSession({ offered: [] }, 'ocr-auto');
        clearActiveCards({ keepManualChoice: true, saveRecentClosed: true });
        setStatusBanner(
          manualChoiceGroups.length > 1
            ? `有 ${manualChoiceGroups.length} 组海克斯待确认，请依次点选：`
            : '卡牌已关闭，请选择刚才拿到的海克斯：',
          0,
        );
        pushEdgeState();
      }
    }
    return { ok: true, count: matches.length, note: matches.length ? '仅识别到单张卡牌' : '当前画面未检测到海克斯卡牌' };
  }

  async function runScan({ manual = false } = {}) {
    if (disposed) return { ok: false, error: '已关闭' };
    if (scanInFlight) {
      if (manual) scanQueued = true;
      return { ok: true, busy: true, queued: manual };
    }
    const epoch = scanEpoch;
    scanInFlight = true;
    pushEdgeState();
    let scanTimer;
    try {
      const scanPromise = api.scanAugmentsNow();
      const timeoutPromise = new Promise((_, reject) => {
        scanTimer = setTimeout(() => reject(new Error('识别超时，建议点击重启 OCR')), 16000);
      });
      const scan = await Promise.race([scanPromise, timeoutPromise]);
      if (disposed || epoch !== scanEpoch) return { ok: false, stale: true };
      return await applyScanResult(scan);
    } catch (error) {
      if (manual) setStatusBanner(`识别失败：${error.message || error}`, 5000);
      return { ok: false, error: error?.message ?? String(error) };
    } finally {
      clearTimeout(scanTimer);
      scanInFlight = false;
      pushEdgeState();
      if (scanQueued && !disposed) {
        scanQueued = false;
        setTimeout(() => { runScan({ manual: true }); }, 40);
      }
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (disposed) return;
    const session = api.getSession();
    if (!shouldShowOverlay(session) || !session.autoRefreshEnabled) return;
    const delay = activeSlots.size > 0 ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    pollTimer = setTimeout(async () => {
      if (disposed) return;
      await runScan({ manual: false });
      schedulePoll();
    }, delay);
  }

  function startHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      if (disposed) return;
      if (isEdgeExpanded()) refreshRecommendationForCurrent();
      if (edgeWin && !edgeWin.isDestroyed() && edgeWin.isVisible()) keepOnTop(edgeWin);
      for (const win of cardWins) {
        if (win && !win.isDestroyed() && win.isVisible()) keepOnTop(win, { raise: true });
      }
    }, HEARTBEAT_MS);
  }

  function stopHeartbeat() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function showEdge() {
    const win = ensureEdgeWindow();
    positionEdgeWindow();
    if (!win.isVisible()) {
      win.showInactive();
      prepareCursor();
      if (api.getSession().autoRefreshEnabled) api.warmupOcr?.().catch(() => {});
    }
    keepOnTop(win);
    refreshRecommendationForCurrent().then(() => pushEdgeState());
    startHeartbeat();
    schedulePoll();
  }

  function hideAll() {
    scanEpoch++;
    scanQueued = false;
    silentWatch = false;
    feed.reset();
    lastBuildSummary = lastRecommendation = activeWindow = lastCardClick = null;
    absentFrames = 0;
    clearTimeout(pollTimer);
    clearTimeout(previewTimer);
    stopCursorPolling();
    stopHeartbeat();
    hideSearchWindow();
    hideAllCards();
    if (edgeWin && !edgeWin.isDestroyed()) edgeWin.hide();
    activeSlots = new Map();
  }

  async function showPreview(durationMs = 3500) {
    stopCursorPolling();
    clearTimeout(previewTimer);
    const display = currentDisplay();
    const rect = screenImpl?.dipToScreenRect
      ? screenImpl.dipToScreenRect(null, display.bounds) : display.bounds;
    const fakeWin = {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      foreground: true,
    };
    activeWindow = fakeWin;
    activeLayoutCount = 4;
    const demoCards = [
      { id: 1058, name: '秘术冲拳', centerX: Math.round(fakeWin.width * 0.21), titleY: Math.round(fakeWin.height * 0.40), width: 120, height: 28 },
      { id: 3078, name: '鼓声暴起 低音轰鸣', centerX: Math.round(fakeWin.width * 0.403), titleY: Math.round(fakeWin.height * 0.40), width: 160, height: 28 },
      { id: 1077, name: '灵魂虹吸', centerX: Math.round(fakeWin.width * 0.597), titleY: Math.round(fakeWin.height * 0.40), width: 120, height: 28 },
      { id: 3131, name: '屹立不倒', centerX: Math.round(fakeWin.width * 0.79), titleY: Math.round(fakeWin.height * 0.40), width: 120, height: 28 },
    ];
    activeSlots = new Map(demoCards.map((c, idx) => [idx, { ...c, missCount: 0, refreshing: false }]));
    if (!shouldShowOverlay()) {
      ensureEdgeWindow();
      positionEdgeWindow();
      edgeWin.showInactive();
      keepOnTop(edgeWin);
    }
    setStatusBanner('4 海克斯卡顶悬浮框预览中（不遮挡牌面）', durationMs);
    await renderCardOverlays(fakeWin, 4);
    previewTimer = setTimeout(() => {
      previewTimer = null;
      activeSlots = new Map();
      hideAllCards();
      if (!shouldShowOverlay(api.getSession()) && edgeWin && !edgeWin.isDestroyed()) edgeWin.hide();
      pushEdgeState();
    }, durationMs);
    return { ok: true, previewCards: 4 };
  }

  async function handleAction(body = {}) {
    actionCounter += 1;
    const action = String(body?.action || '');
    lastClickDebug.push({ action, at: Date.now(), n: actionCounter });
    if (lastClickDebug.length > 40) lastClickDebug.shift();

    if (action === 'scan') {
      const res = await runScan({ manual: true });
      schedulePoll();
      return res;
    }
    if (action === 'toggle-drawer') {
      drawerOpen = !drawerOpen;
      positionEdgeWindow();
      if (drawerOpen) await refreshRecommendationForCurrent({ forceLive: true });
      pushEdgeState();
      return { ok: true, drawerOpen };
    }
    if (action === 'close-drawer') {
      drawerOpen = false;
      statusBanner = '';
      clearTimeout(statusBannerTimer);
      manualChoiceGroups = [];
      syncManualChoiceAlias();
      if (api.getSession().pendingTransmute) {
        hideSearchWindow();
        transmuteFilter.selectedIds = [];
        await api.resolveTransmuteAction({ dismiss: true });
      }
      positionEdgeWindow();
      pushEdgeState();
      return { ok: true, drawerOpen: false, expanded: isEdgeExpanded() };
    }
    if (action === 'dismiss-manual-group') {
      removeManualChoiceGroup({ groupId: body?.groupId ?? null });
      if (!manualChoiceGroups.length) {
        statusBanner = '';
        clearTimeout(statusBannerTimer);
      } else {
        setStatusBanner(`还有 ${manualChoiceGroups.length} 组海克斯待确认：`, 0);
      }
      positionEdgeWindow();
      pushEdgeState();
      return { ok: true, remainingGroups: manualChoiceGroups.length };
    }
    if (action === 'toggle-auto') {
      const next = !api.getSession().autoRefreshEnabled;
      api.updateSession({ autoRefreshEnabled: next }, 'overlay');
      setStatusBanner(next ? '已开启自动识别与刷新' : '已暂停自动识别', 3500);
      schedulePoll();
      pushEdgeState();
      return { ok: true, autoRefreshEnabled: next };
    }
    if (action === 'toggle-side') {
      const next = api.getSession().edgeSide === 'left' ? 'right' : 'left';
      api.updateSession({ edgeSide: next }, 'overlay');
      positionEdgeWindow();
      pushEdgeState();
      return { ok: true, edgeSide: next };
    }
    if (action === 'drag-start') {
      const session = api.getSession();
      dragAnchor = { startRatio: session.edgeYRatio, startScreenY: Number(body?.screenY) || 0 };
      return { ok: true };
    }
    if (action === 'drag-move' && dragAnchor) {
      const display = currentDisplay();
      const dy = (Number(body?.screenY) || 0) - dragAnchor.startScreenY;
      const nextRatio = dragAnchor.startRatio + dy / Math.max(400, display.bounds.height);
      api.updateSession({ edgeYRatio: nextRatio }, 'overlay');
      positionEdgeWindow();
      return { ok: true, edgeYRatio: api.getSession().edgeYRatio };
    }
    if (action === 'drag-end') {
      dragAnchor = null;
      return { ok: true };
    }
    if (action === 'confirm-pick') {
      const fromCardOverlay = Number.isInteger(body.slotIndex);
      if (fromCardOverlay) {
        const card = activeSlots.get(body.slotIndex);
        if (card) {
          if (card.refreshing || Number(card.id) !== Number(body.augmentId)) {
            return { ok: false, error: '卡牌已刷新' };
          }
        } else {
          // Allow confirming a card-overlay click within 3s after cards just closed.
          const recentCard = recentClosedSlots && Date.now() - recentClosedSlots.at <= 3000
            ? recentClosedSlots.slots.get(body.slotIndex)
            : null;
          const inQueue = manualChoiceGroups.some((g) => g.cards.some((c) => Number(c.id) === Number(body.augmentId)));
          if ((!recentCard || Number(recentCard.id) !== Number(body.augmentId)) && !inQueue) {
            return { ok: false, error: '卡牌已刷新' };
          }
        }
      }
      return confirmPick(body?.augmentId, body?.name || '', 'overlay-click', {
        groupId: body?.groupId ?? null,
        fromCardOverlay,
      });
    }
    if (action === 'undo-pick') {
      return undoLastConfirm();
    }
    if (action === 'dismiss-cards') {
      clearActiveCards({ keepManualChoice: false });
      return { ok: true };
    }
    if (action === 'transmute-filter') {
      if (typeof body?.letterGroup === 'string') transmuteFilter.letterGroup = body.letterGroup;
      if (typeof body?.rarity === 'string') transmuteFilter.rarity = body.rarity;
      if (typeof body?.query === 'string') transmuteFilter.query = body.query;
      pushEdgeState();
      return { ok: true };
    }
    if (action === 'transmute-select') {
      const targetId = Number(body?.targetId);
      const s = api.getSession();
      if (!s.pendingTransmute || !Number.isSafeInteger(targetId) || targetId <= 0) {
        return { ok: false, error: '当前没有待替换的质变海克斯' };
      }
      const needCount = Math.max(1, Number(s.pendingTransmute.drawCount) || 1);
      if (needCount === 1) {
        const res = await api.resolveTransmuteAction({ sourceId: s.pendingTransmute.sourceId, targetIds: [targetId], mode: s.pendingTransmute.mode });
        transmuteFilter.selectedIds = [];
        hideSearchWindow();
        if (res.ok) {
          await refreshRecommendationForCurrent();
          setStatusBanner(`✓ 质变已更新为：${res.names} · 出装已重排`, 6500);
        }
        return res;
      }
      const nextSel = transmuteFilter.selectedIds.includes(targetId)
        ? transmuteFilter.selectedIds.filter((id) => id !== targetId)
        : [...transmuteFilter.selectedIds, targetId].slice(0, needCount);
      transmuteFilter.selectedIds = nextSel;
      if (nextSel.length >= needCount) {
        const res = await api.resolveTransmuteAction({ sourceId: s.pendingTransmute.sourceId, targetIds: nextSel, mode: s.pendingTransmute.mode });
        transmuteFilter.selectedIds = [];
        hideSearchWindow();
        if (res.ok) {
          await refreshRecommendationForCurrent();
          setStatusBanner(`✓ 质变已更新为：${res.names} · 出装已重排`, 6500);
        }
        return res;
      }
      pushEdgeState();
      return { ok: true, selectedIds: nextSel };
    }
    if (action === 'transmute-dismiss') {
      hideSearchWindow();
      transmuteFilter.selectedIds = [];
      const res = await api.resolveTransmuteAction({ dismiss: true });
      setStatusBanner('', 0);
      positionEdgeWindow();
      pushEdgeState();
      return res;
    }
    if (action === 'transmute-open-search') {
      const win = ensureSearchWindow();
      const display = currentDisplay();
      win.setBounds({
        x: Math.round(display.bounds.x + (display.bounds.width - SEARCH_WIN_SIZE.width) / 2),
        y: Math.round(display.bounds.y + Math.max(40, display.bounds.height * 0.18)),
        width: SEARCH_WIN_SIZE.width,
        height: SEARCH_WIN_SIZE.height,
      });
      win.show();
      win.focus();
      win.setAlwaysOnTop(true, 'screen-saver');
      const tState = await getTransmutePanelState();
      pushToWindow(win, { role: 'search', session: api.getSession(), transmute: tState });
      return { ok: true };
    }
    if (action === 'transmute-close-search') {
      hideSearchWindow();
      return { ok: true };
    }
    if (action === 'restart-cursor') {
      cursorMonitor?.restart?.();
      return { ok: true };
    }
    if (action === 'preview') {
      return showPreview(Number(body?.durationMs) || 3500);
    }
    if (action === 'set-enabled') {
      const enabled = Boolean(body?.enabled);
      api.updateSession({ overlayEnabled: enabled }, 'ui');
      if (shouldShowOverlay()) showEdge();
      else if (!previewTimer) hideAll();
      return { ok: true, overlayEnabled: enabled, visible: shouldShowOverlay() };
    }
    return { ok: false, error: `未知悬浮窗指令: ${action}` };
  }

  function onSessionUpdated(session, source) {
    if (disposed) return;
    const key = JSON.stringify([session.championId, session.dataset, session.matchKey, session.autoResetSeq]);
    if (contextKey !== key || source === 'auto-match-reset') {
      if (contextKey !== null) {
        scanEpoch++;
        undoState = null;
        feed.reset();
        lastBuildSummary = lastRecommendation = lastCardClick = null;
        absentFrames = 0;
        clearActiveCards();
      }
      contextKey = key;
    }
    if (source === 'auto-match-reset') {
      lastCardClick = null;
      undoState = null;
      manualChoiceGroups = [];
      syncManualChoiceAlias();
      recentClosedSlots = null;
      transmuteFilter = { letterGroup: 'recommended', rarity: 'target', query: '', selectedIds: [] };
      hideSearchWindow();
      clearActiveCards({ keepManualChoice: false });
      if (shouldShowOverlay(session)) {
        setStatusBanner(`✓ ${session.lastAutoReset?.reason || '检测到新对局，已清空旧数据'}`, 5000);
        showEdge();
      } else if (!previewTimer) {
        hideAll();
      }
      return;
    }
    if (activeSlots.size && source === 'ui' && JSON.stringify(session.picked) !== pickedAtScan) {
      scanEpoch++;
      clearActiveCards();
    }
    if (silentWatch && !session.overlayEnabled && session.livePhase === 'in-game') return;
    if (silentWatch) clearActiveCards();
    if (cursorRunning && !session.autoRefreshEnabled && !watchTimer) armTimeout();
    if (source === 'transmute-resolve' || source === 'transmute-dismiss') {
      hideSearchWindow();
    }
    if (shouldShowOverlay(session)) {
      showEdge();
    } else if (!previewTimer) {
      hideAll();
    }
    pushEdgeState();
  }

  function getDebugSnapshot() {
    return {
      overlayEnabled: api.getSession().overlayEnabled,
      drawerOpen,
      activeSlots: [...activeSlots.entries()].map(([slot, card]) => ({ slot, ...card })),
      activeLayoutCount,
      actionCounter,
      lastClicks: [...lastClickDebug],
      edgeBounds: edgeWin && !edgeWin.isDestroyed() ? edgeWin.getBounds() : null,
      cardBounds: cardWins.map((w, i) => (w && !w.isDestroyed() && w.isVisible() ? { slot: i, ...w.getBounds() } : null)).filter(Boolean),
      statusBanner,
      canUndo: Boolean(undoState),
      awaitingManualChoice,
      manualChoiceGroups: manualChoiceGroups.map((g) => ({
        groupId: g.groupId,
        cards: g.cards.map((c) => ({ ...c })),
      })),
      build: lastBuildSummary,
    };
  }

  function destroy() {
    disposed = true;
    feed.reset();
    clearTimeout(pollTimer);
    clearTimeout(previewTimer);
    clearTimeout(statusBannerTimer);
    stopCursorPolling();
    stopHeartbeat();
    cursorMonitor?.stop();
    if (edgeWin && !edgeWin.isDestroyed()) edgeWin.destroy();
    edgeWin = null;
    if (searchWin && !searchWin.isDestroyed()) searchWin.destroy();
    searchWin = null;
    for (let i = 0; i < 4; i++) {
      if (cardWins[i] && !cardWins[i].isDestroyed()) cardWins[i].destroy();
      cardWins[i] = null;
    }
  }

  return {
    handleAction,
    onSessionUpdated,
    applyScanResult,
    watchManualScan,
    runScan,
    showPreview,
    showEdge,
    hideAll,
    destroy,
    getDebugSnapshot,
    getWindows: () => ({ edgeWin, cardWins }),
  };
}
