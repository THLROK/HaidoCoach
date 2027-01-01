// A card refresh must never queue behind a network request or the live client.
// Each distinct set of cards gets one local result followed by online calibration.
export function buildSummary(rec) {
  const build = rec?.augmentRecommendation?.selectedBuild;
  if (!build) return null;
  const live = build.liveInventory;
  const order = build.fullBuildOrder?.length ? build.fullBuildOrder : build.coreItems ?? [];
  return {
    source: build.source, archetype: build.archetype, winRate: build.winRate,
    sampleCount: build.sampleCount, nextItem: (live?.nextItems ?? order)[0] ?? null,
    fullOrder: (live?.currentOrder ?? order).slice(0, 6),
    completedCount: live?.completedBuildCount ?? 0,
    hasLiveInventory: Boolean(live), orderAdjustments: build.orderAdjustments ?? [],
    sellStarterHint: live?.sellStarterHint ?? '',
    lastPickedName: rec.augmentRecommendation.selectedAugmentName || '',
  };
}

export function createRecommendationFeed(api, publish) {
  let current = null;
  let live = null;
  let reading = null;
  let lastRead = -Infinity;
  const keyOf = s => JSON.stringify([s.matchKey, s.autoResetSeq, s.championId, s.dataset, s.stage, s.picked, s.offered]);
  const valid = job => current === job && job.key === keyOf(api.getSession());
  function reset() {
    current = live = reading = null;
    lastRead = -Infinity;
  }
  function refreshLive(force) {
    if (reading || (!force && performance.now() - lastRead < 3500)) return;
    lastRead = performance.now();
    const task = Promise.resolve().then(() => api.readLiveState()).then(state => {
      if (task !== reading) return;
      if (!state?.currentChampionId) {
        if (live) { live = null; refresh(); }
        return;
      }
      live = state;
      if (!api.getSession().championId) api.updateSession({ championId: state.currentChampionId }, 'live-auto');
      return refresh();
    }).catch(() => {}).finally(() => { if (task === reading) reading = null; });
    reading = task;
  }
  function refresh({ forceLive = false } = {}) {
    refreshLive(forceLive);
    const s = api.getSession();
    if (!s.championId) {
      current = null;
      publish(null);
      return Promise.resolve(null);
    }
    const key = keyOf(s);
    const liveItems = Number(live?.currentChampionId) === Number(s.championId) ? live.localItems ?? [] : [];
    const enemyItems = Number(live?.currentChampionId) === Number(s.championId)
      ? (live.enemy ?? []).map(p => p.items ?? []) : [];
    const bag = JSON.stringify([liveItems, enemyItems]);
    if (current?.key === key && current.bag === bag && performance.now() < current.expires) {
      return current.result ? Promise.resolve(current.result) : current.local;
    }
    const job = { key, bag, expires: Infinity };
    current = job;
    const params = {
      dataset: s.dataset, currentChampionId: s.championId, stage: s.stage,
      pickedAugmentIds: s.picked, offeredAugmentIds: s.offered, liveItems, enemyItems, useLive: false,
    };
    const accept = rec => {
      if (!rec || !valid(job)) return null;
      job.result = rec;
      publish(rec);
      return rec;
    };
    job.local = Promise.resolve().then(() => api.recommend({ ...params, fast: true }))
      .then(accept).catch(() => null);
    job.local.then(async () => {
      if (!valid(job)) return;
      try {
        const rec = await api.recommend({ ...params, fast: false });
        if (accept(rec)) job.expires = performance.now() + 60000;
      } catch {
        job.expires = performance.now() + 10000;
      }
    });
    return job.local;
  }
  return { refresh, reset };
}
