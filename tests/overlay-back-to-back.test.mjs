import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createCoachApi } from '../src/backend.js';

const hook = registerHooks({
  resolve(spec, ctx, next) {
    return spec === 'electron'
      ? { shortCircuit: true, url: 'data:text/javascript,export const BrowserWindow=null,screen=null' }
      : next(spec, ctx);
  },
});
const { createOverlayManager } = await import('../src/overlay-manager.js');
hook.deregister();

class FakeWin {
  webContents = { on() {}, setWindowOpenHandler() {}, isLoading: () => false, executeJavaScript: async () => {} };
  on() {}
  async loadURL() {}
  setAlwaysOnTop() {}
  setIgnoreMouseEvents() {}
  moveTop() {}
  setBounds(b) { this.bounds = b; }
  getBounds() { return this.bounds; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  isVisible() { return this.visible; }
  destroy() { this.dead = true; }
  isDestroyed() { return this.dead; }
}

const win = { x: 0, y: 0, width: 2560, height: 1440, foreground: true };
const makeSet = (ids, names, startedAt = undefined) => ({
  window: win,
  layoutCount: ids.length,
  ...(startedAt !== undefined ? { startedAt } : {}),
  matches: ids.map((id, i) => ({
    id,
    name: names[i],
    slotIndex: i,
    centerX: Math.round(win.width * [0.309, 0.5, 0.691][i]),
    titleY: Math.round(win.height * 0.4),
  })),
});

function setup(t) {
  let overlay;
  let deliver;
  const cursor = {
    warmup: async () => {},
    sample() { return new Promise((resolve) => { deliver = resolve; }); },
    stop() { deliver?.(null); },
  };
  const api = createCoachApi({
    onSessionUpdate: (s, source) => overlay?.onSessionUpdated(s, source),
  });
  api.recommend = async () => ({});
  api.readLiveState = async () => ({});
  overlay = createOverlayManager({
    api,
    cursorMonitorFactory: () => cursor,
    BrowserWindowImpl: FakeWin,
    screenImpl: {},
  });
  api.updateSession({ championId: 163, overlayEnabled: true, livePhase: 'in-game', autoRefreshEnabled: false }, 'ui');
  t.after(() => { overlay.destroy(); api.close(); });
  async function clickSlot(slot, matches) {
    for (let i = 0; i < 40 && !deliver; i++) await new Promise((r) => setTimeout(r, 5));
    const send = deliver;
    deliver = null;
    send({
      edge: true,
      x: win.x + matches[slot].centerX,
      y: win.y + Math.round(win.height * 0.4),
      window: win,
    });
    await new Promise((r) => setImmediate(r));
  }
  return { api, overlay, clickSlot };
}

test('back-to-back augment sets (Set 1 -> Set 2) auto-confirm Set 1 click without losing Set 2', async (t) => {
  const { api, overlay, clickSlot } = setup(t);
  const set1 = makeSet([1048, 1084, 3078], ['巨人杀手', '穿针引线', '鼓声暴起 低音轰鸣']);
  const set2 = makeSet([1058, 2009, 3131], ['秘术冲拳', '狂热者', '屹立不倒']);

  await overlay.applyScanResult(set1);
  await clickSlot(0, set1.matches);
  // Set 2 pops up immediately with zero absent frames between Set 1 and Set 2!
  const res = await overlay.applyScanResult(set2);
  assert.equal(res.autoConfirmed, 1048);
  assert.deepEqual(api.getSession().picked, [1048]);
  assert.equal(api.getSession().stage, 2);
  assert.deepEqual(api.getSession().offered, [1058, 2009, 3131]);
  assert.equal(overlay.getDebugSnapshot().cardBounds.length, 3);
  assert.equal(overlay.getDebugSnapshot().manualChoiceGroups.length, 0);
});

test('back-to-back augment sets without click queue Set 1 AND Set 2 instead of overwriting Set 1', async (t) => {
  const { api, overlay } = setup(t);
  const set1 = makeSet([1048, 1084, 3078], ['巨人杀手', '穿针引线', '鼓声暴起 低音轰鸣']);
  const set2 = makeSet([1058, 2009, 3131], ['秘术冲拳', '狂热者', '屹立不倒']);

  // Set 1 appears then immediately switches to Set 2 without a captured click
  await overlay.applyScanResult(set1);
  await overlay.applyScanResult(set2);
  let snap = overlay.getDebugSnapshot();
  assert.equal(snap.manualChoiceGroups.length, 1);
  assert.deepEqual(snap.manualChoiceGroups[0].cards.map((c) => c.id), [1048, 1084, 3078]);
  assert.equal(snap.cardBounds.length, 3); // Set 2 cards remain visible on screen

  // Set 2 also closes after 2 absent frames before user clicks Set 1 in the right drawer
  await overlay.applyScanResult({ window: win, matches: [] });
  await overlay.applyScanResult({ window: win, matches: [] });
  snap = overlay.getDebugSnapshot();
  assert.equal(snap.manualChoiceGroups.length, 2);
  assert.deepEqual(snap.manualChoiceGroups[0].cards.map((c) => c.id), [1048, 1084, 3078]);
  assert.deepEqual(snap.manualChoiceGroups[1].cards.map((c) => c.id), [1058, 2009, 3131]);

  // Confirm Set 1 from drawer -> Set 2 remains queued for the next click!
  const g1 = snap.manualChoiceGroups[0].groupId;
  const g2 = snap.manualChoiceGroups[1].groupId;
  await overlay.handleAction({ action: 'confirm-pick', augmentId: 1048, name: '巨人杀手', groupId: g1 });
  assert.deepEqual(api.getSession().picked, [1048]);
  assert.equal(overlay.getDebugSnapshot().manualChoiceGroups.length, 1);
  assert.equal(overlay.getDebugSnapshot().manualChoiceGroups[0].groupId, g2);

  // Confirm Set 2 from drawer -> both recorded, queue cleared
  await overlay.handleAction({ action: 'confirm-pick', augmentId: 1058, name: '秘术冲拳', groupId: g2 });
  assert.deepEqual(api.getSession().picked, [1048, 1058]);
  assert.equal(overlay.getDebugSnapshot().manualChoiceGroups.length, 0);
});

test('confirming queued Set 1 in right drawer while Set 2 is still on screen keeps Set 2 cards visible', async (t) => {
  const { api, overlay } = setup(t);
  const set1 = makeSet([1048, 1084, 3078], ['巨人杀手', '穿针引线', '鼓声暴起 低音轰鸣']);
  const set2 = makeSet([1058, 2009, 3131], ['秘术冲拳', '狂热者', '屹立不倒']);

  // Set 1 closes for 2 frames (goes into drawer), then Set 2 appears on screen
  await overlay.applyScanResult(set1);
  await overlay.applyScanResult({ window: win, matches: [] });
  await overlay.applyScanResult({ window: win, matches: [] });
  await overlay.applyScanResult(set2);

  const snapBefore = overlay.getDebugSnapshot();
  assert.equal(snapBefore.manualChoiceGroups.length, 1);
  assert.equal(snapBefore.cardBounds.length, 3);

  // User clicks Set 1's augment in right drawer while Set 2 is still live
  const g1 = snapBefore.manualChoiceGroups[0].groupId;
  const pick1 = await overlay.handleAction({ action: 'confirm-pick', augmentId: 1084, name: '穿针引线', groupId: g1 });
  assert.equal(pick1.ok, true);
  assert.deepEqual(api.getSession().picked, [1084]);
  assert.equal(overlay.getDebugSnapshot().manualChoiceGroups.length, 0);
  // Set 2's 3 card overlays must remain active on screen!
  assert.equal(overlay.getDebugSnapshot().cardBounds.length, 3);
  assert.deepEqual(api.getSession().offered, [1058, 2009, 3131]);
});

test('card-overlay confirm-pick succeeds within 3s right after game cards disappear', async (t) => {
  const { api, overlay } = setup(t);
  const set1 = makeSet([1048, 1084, 3078], ['巨人杀手', '穿针引线', '鼓声暴起 低音轰鸣']);
  await overlay.applyScanResult(set1);
  await overlay.applyScanResult({ window: win, matches: [] });
  await overlay.applyScanResult({ window: win, matches: [] });
  // Card overlay click arrives just after cards closed -> still confirms!
  const res = await overlay.handleAction({ action: 'confirm-pick', slotIndex: 0, augmentId: 1048, name: '巨人杀手' });
  assert.equal(res.ok, true);
  assert.deepEqual(api.getSession().picked, [1048]);
  assert.equal(overlay.getDebugSnapshot().manualChoiceGroups.length, 0);
});

test('lifecycle auto-tab switching follows champ-select -> champions, in-game -> build, match end -> champions', () => {
  // Mirrors the exact state-machine transition rules in src/renderer.js
  function runPhaseStep(state, { phase, autoReset = false }) {
    let { tab, lastAutoTabPhase } = state;
    if (autoReset) {
      if (phase === 'in-game') {
        lastAutoTabPhase = 'in-game';
        tab = 'build';
      } else {
        lastAutoTabPhase = phase || 'lobby';
        tab = 'champions';
      }
    }
    if (phase === 'champ-select' && lastAutoTabPhase !== 'champ-select') {
      lastAutoTabPhase = 'champ-select';
      tab = 'champions';
    } else if (phase === 'in-game' && lastAutoTabPhase !== 'in-game') {
      lastAutoTabPhase = 'in-game';
      tab = 'build';
    } else if (phase === 'lobby') {
      if (lastAutoTabPhase === 'in-game') tab = 'champions';
      lastAutoTabPhase = 'lobby';
    }
    return { tab, lastAutoTabPhase };
  }

  let s = { tab: 'augments', lastAutoTabPhase: 'offline' };
  // Enter champ-select -> stays/switches to champions
  s = runPhaseStep(s, { phase: 'champ-select', autoReset: true });
  assert.equal(s.tab, 'champions');
  // Enter game -> auto switches to build!
  s = runPhaseStep(s, { phase: 'in-game' });
  assert.equal(s.tab, 'build');
  // Manual click to augments tab mid-game -> subsequent in-game polls must NOT override user!
  s.tab = 'augments';
  s = runPhaseStep(s, { phase: 'in-game' });
  assert.equal(s.tab, 'augments');
  // Game ends & clears data while sitting on augments -> auto returns to champions!
  s = runPhaseStep(s, { phase: 'lobby', autoReset: true });
  assert.equal(s.tab, 'champions');
  // Also test game ends while sitting on build without autoReset flag -> returns to champions!
  s = runPhaseStep(s, { phase: 'in-game' });
  assert.equal(s.tab, 'build');
  s = runPhaseStep(s, { phase: 'lobby', autoReset: false });
  assert.equal(s.tab, 'champions');
});
