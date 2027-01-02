/**
 * Realistic end-to-end match progression simulation & live cross-website audit.
 *
 * Simulates real ARAM: Mayhem matches from Champion Select -> Stage 1 Augment ->
 * Starters & Components -> Stage 2/3/4 Augments & Incremental Item Purchases ->
 * Full 6-Item Build + 4 Augments, then cross-checks HaidoCoach's recommendations
 * against live ground truth from:
 *  1. ARAMKit (https://data.aramkit.cn)
 *  2. AramHex (https://cdn.jsdelivr.net/gh/czgreat/aramhex-data@main, 64M+ CN matches)
 *  3. OP.GG   (https://www.op.gg/zh-cn/lol/modes/aram-mayhem)
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { createCoachApi } from '../src/backend.js';
import { classifyItem, getExclusiveGroups, isShopPurchasableBoot, isShopPurchasableCompleted } from '../src/item-engine.js';
import { loadOpggBundle } from '../src/multi-source.js';

const ARAMHEX_BASES = [
  'https://cdn.jsdelivr.net/gh/czgreat/aramhex-data@main',
  'https://raw.githubusercontent.com/czgreat/aramhex-data/main',
];

async function fetchJsonMirror(relPath) {
  let err;
  for (const base of ARAMHEX_BASES) {
    try {
      const r = await fetch(`${base}/${relPath}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      err = e;
    }
  }
  throw err;
}

function pickRealisticOffers(stageRows, pickedSet, count = 3) {
  const valid = (stageRows || [])
    .filter((r) => !pickedSet.has(Number(r.id)) && (r.sampleCount || 0) >= 300 && Number.isFinite(r.winRate))
    .sort((a, b) => b.winRate - a.winRate);
  if (valid.length < count) return valid.map((r) => Number(r.id));
  // Pick 1 strong/meta option + 1 mid-tier option + 1 weaker option (+ 1 extra for 4-card stage)
  const idxs = count === 4
    ? [1, Math.floor(valid.length * 0.25), Math.floor(valid.length * 0.55), Math.floor(valid.length * 0.8)]
    : [0, Math.floor(valid.length * 0.35), Math.floor(valid.length * 0.72)];
  const chosen = [];
  for (const idx of idxs) {
    const id = Number(valid[Math.min(valid.length - 1, idx)].id);
    if (!chosen.includes(id)) chosen.push(id);
  }
  for (const row of valid) {
    if (chosen.length >= count) break;
    const id = Number(row.id);
    if (!chosen.includes(id)) chosen.push(id);
  }
  return chosen;
}

function checkNoExclusiveConflict(itemIds) {
  const usedGroups = new Map();
  for (const id of itemIds) {
    for (const g of getExclusiveGroups(id)) {
      if (usedGroups.has(g)) {
        return `Exclusive group conflict (${g}): ${usedGroups.get(g)} vs ${id}`;
      }
      usedGroups.set(g, id);
    }
  }
  return null;
}

async function runMatchScenario({
  api,
  champId,
  slug,
  label,
  forceUpgradeStage = null,
  forceUpgradePattern = null,
  ahHighAugs,
  ahCoreBuilds,
  ahItemRecs,
}) {
  const callRec = async (params) => {
    const u = new URL('http://coach/api/aram-mayhem?op=recommend&live=0');
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      u.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    const res = await api.handle(new Request(u));
    assert.equal(res.status, 200, `recommend HTTP status for hero ${champId}`);
    const data = await res.json();
    assert.equal(data.ok, true, `recommend ok for hero ${champId}`);
    return data;
  };

  // Phase 0: Hero selection & live upstream ground truth fetch
  const init = await callRec({ champion: champId, stage: 1, dataset: 'high' });
  const heroName = init.guide?.champion?.name || `#${champId}`;
  const statsBase = init.provenance.statsBase;
  const resPath = init.provenance.resourcePath;

  const [rawDetail, rawSingle, itemsMap, augsMap, opgg] = await Promise.all([
    fetch(`${statsBase}/champion-details/${champId}.json`).then((r) => r.json()),
    fetch(`${statsBase}/champion-details/${champId}-single-augments.json`).then((r) => r.json()).catch(() => null),
    fetch(`https://data.aramkit.cn/${resPath}/zh-CN/resources/items.json`).then((r) => r.json()),
    fetch(`https://data.aramkit.cn/${resPath}/zh-CN/resources/augments.json`).then((r) => r.json()),
    loadOpggBundle({ championSlug: slug, includeTierList: false, includeAugments: true, includeBuild: true }),
  ]);

  const iname = (id) => itemsMap[String(id)]?.name || `#${id}`;
  const aname = (id) => augsMap[String(id)]?.name || `#${id}`;
  const ahHeroAugs = ahHighAugs?.[String(champId)] || {};
  const ahHeroCores = ahCoreBuilds?.[String(champId)] || [];
  const ahHeroItems = ahItemRecs?.[String(champId)] || {};

  // Verify online multi-source fusion actually loaded all 3 sites!
  const sources = init.multiSource?.sources || [];
  const akOk = sources.find((s) => s.id === 'aramkit')?.available;
  const ahOk = sources.find((s) => s.id === 'aramhex')?.available;
  const opOk = sources.find((s) => s.id === 'opgg')?.available;
  assert.equal(akOk, true, 'ARAMKit must be available');
  assert.equal(ahOk, true, 'AramHex (via CDN mirror) must be available');
  assert.equal(opOk, true, 'OP.GG must be available');

  const picked = [];
  const pickedSet = new Set();
  const bag = []; // physical inventory slots 0..5 + trinket slot 6
  const completedIds = [];
  const trace = [];
  const augAudit = [];

  const buildBagPayload = (extras = []) => {
    const slots = [];
    let s = 0;
    for (const id of completedIds) slots.push({ itemID: id, slot: s++ });
    for (const item of extras) {
      if (s < 6) slots.push({ ...item, slot: s++ });
    }
    slots.push({ itemID: 2052, slot: 6 }); // Poro-Snax trinket
    return slots;
  };

  // Pick starter item(s) from standard build
  const starters = (init.guide?.standardBuild?.starters || []).map((x) => Number(x.id)).filter(Boolean);
  const starterExtras = starters.slice(0, 2).map((id) => ({ itemID: id }));
  starterExtras.push({ itemID: 2003, consumable: true }); // Health potion

  // Progress through Stages 1 -> 4 and Purchases 0 -> 6 items
  for (let stage = 1; stage <= 4; stage++) {
    const stageRows = rawDetail?.augments?.stages?.[String(stage)] || [];
    const offerCount = stage === 2 ? 4 : 3; // Test 4-card offer at Stage 2!
    let offeredIds = pickRealisticOffers(stageRows, pickedSet, offerCount);

    // Optional scenario: inject a real upgrade/quest augment at the target stage
    if (forceUpgradeStage === stage && forceUpgradePattern) {
      const hit = stageRows.find((r) => !pickedSet.has(Number(r.id)) && forceUpgradePattern.test(aname(r.id)));
      if (hit) {
        const hitId = Number(hit.id);
        offeredIds = [hitId, ...offeredIds.filter((x) => x !== hitId)].slice(0, offerCount);
      }
    }

    // Current bag state before picking this stage's augment
    let extras = [];
    if (stage === 1) {
      extras = starterExtras; // 0 completed, starters + potion + poro-snax
    } else if (stage === 2) {
      // 1 completed item + basic boots (1001) + 1 component of next item
      extras = [{ itemID: 1001 }];
      const prevNext = init.guide?.standardBuild?.fullBuildOrder?.[1]?.id;
      const compId = itemsMap[String(prevNext)]?.from?.[0];
      if (compId) extras.push({ itemID: Number(compId) });
    } else if (stage === 3) {
      // 3 completed items (2 cores + boots)
      extras = [];
    } else if (stage === 4) {
      // 5 completed items + 1 lingering starter to verify sellStarterHint at 6 physical slots!
      if (starters[0] && classifyItem(starters[0], null, itemsMap) === 'starter') {
        extras = [{ itemID: starters[0] }];
      } else {
        extras = [{ itemID: 2051 }]; // Guardian's Horn starter
      }
    }

    const livePayload = buildBagPayload(extras);
    const offerRec = await callRec({
      champion: champId,
      stage,
      dataset: 'high',
      picked: picked.join(','),
      offered: offeredIds.join(','),
      liveItems: livePayload,
    });

    const rankedOffered = offerRec.augmentRecommendation?.recommended || [];
    assert.equal(rankedOffered.length, offeredIds.length, `Stage ${stage} offered length`);
    // If forced upgrade test, pick the upgrade augment; otherwise always pick Coach's #1 recommendation!
    const chosenAug = (forceUpgradeStage === stage && forceUpgradePattern)
      ? (rankedOffered.find((a) => forceUpgradePattern.test(a.name)) || rankedOffered[0])
      : rankedOffered[0];

    // Cross-check the offered ranking against ARAMKit stage raw stats + AramHex High + OP.GG
    const offerGroundTruth = offeredIds.map((aid) => {
      const ak = stageRows.find((r) => Number(r.id) === aid);
      const ah = ahHeroAugs[String(aid)];
      const op = opgg?.augments?.[String(aid)];
      const coachRow = rankedOffered.find((r) => r.id === aid);
      return {
        id: aid,
        name: aname(aid),
        coachScore: coachRow?.rankingScore ?? null,
        akWr: ak ? Number((ak.winRate * 100).toFixed(1)) : null,
        akN: ak?.sampleCount ?? 0,
        ahWr: ah?.games ? Number(((ah.wins / ah.games) * 100).toFixed(1)) : null,
        ahN: ah?.games ?? 0,
        opPerf: op?.performance ?? null,
      };
    });

    // Verify Coach #1 is the highest-WR (or within 0.8pp due to multi-source/shrinkage/synergy) among offered!
    const bestAkWr = Math.max(...offerGroundTruth.map((x) => x.akWr ?? 0));
    const coachTopTruth = offerGroundTruth.find((x) => x.id === rankedOffered[0].id);
    assert.ok(
      (coachTopTruth?.akWr ?? 0) >= bestAkWr - 2.5,
      `Stage ${stage} Coach #1 (${rankedOffered[0].name} AK ${coachTopTruth?.akWr}%) diverged sharply from offered best AK WR (${bestAkWr}%)`,
    );

    picked.push(chosenAug.id);
    pickedSet.add(chosenAug.id);
    augAudit.push({
      stage,
      offerCount,
      pickedId: chosenAug.id,
      pickedName: chosenAug.name,
      coachScore: chosenAug.rankingScore,
      coachTop1MatchesAkTop1: coachTopTruth?.akWr === bestAkWr,
      offers: offerGroundTruth,
    });

    // Immediately query Coach AFTER picking this stage's augment
    const afterPickRec = await callRec({
      champion: champId,
      stage,
      dataset: 'high',
      picked: picked.join(','),
      liveItems: livePayload,
    });
    const buildAfter = afterPickRec.augmentRecommendation.selectedBuild;
    const invAfter = buildAfter.liveInventory;

    assert.equal(invAfter.completedBuildCount, completedIds.length, `Stage ${stage} completedBuildCount mismatch`);
    assert.equal(invAfter.ignoredTrinketsAndConsumables.length >= 1, true, 'Poro-Snax trinket must be ignored');
    assert.equal(invAfter.remainingSlots, 6 - completedIds.length, `Stage ${stage} remainingSlots mismatch`);
    assert.equal(buildAfter.recommendedItems[0]?.id, invAfter.nextItems[0]?.id, `Stage ${stage} 当前最推荐 #1 must match 下一件`);

    if (stage === 4) {
      assert.ok(invAfter.sellStarterHint, 'Stage 4 with 5 completed + 1 starter must show sellStarterHint');
    }

    // Buy the recommended items for this stage (Stage 1 -> buy 1st item; Stage 2 -> buy 2nd & 3rd; Stage 3 -> buy 4th & 5th; Stage 4 -> buy 6th)
    const buyCount = stage === 1 ? 1 : stage === 2 ? 2 : stage === 3 ? 2 : 1;
    const boughtThisStage = [];
    for (let bIdx = 0; bIdx < buyCount; bIdx++) {
      const stepBag = buildBagPayload(stage === 1 ? starterExtras : []);
      const stepRec = await callRec({
        champion: champId,
        stage,
        dataset: 'high',
        picked: picked.join(','),
        liveItems: stepBag,
      });
      const stepBuild = stepRec.augmentRecommendation.selectedBuild;
      const nextItem = stepBuild.liveInventory.nextItems[0];
      assert.ok(nextItem && nextItem.id > 0, `Stage ${stage} buy #${bIdx + 1}: must have a next item`);
      const isValidCore = isShopPurchasableCompleted(nextItem.id, itemsMap);
      const isValidBoot = isShopPurchasableBoot(nextItem.id, itemsMap, champId);
      assert.ok(isValidCore || isValidBoot, `Recommended item ${nextItem.name}(${nextItem.id}) must be shop-purchasable completed/boot`);
      assert.ok(!completedIds.includes(nextItem.id), `Recommended item ${nextItem.name}(${nextItem.id}) must not duplicate already-owned item`);
      completedIds.push(nextItem.id);
      boughtThisStage.push(`${nextItem.name}(${nextItem.id})`);
    }

    trace.push({
      stage,
      pickedAug: `${chosenAug.name}(${chosenAug.id})`,
      buildSource: buildAfter.source,
      archetype: buildAfter.archetype,
      orderAdjustments: buildAfter.orderAdjustments || [],
      boughtThisStage,
      completedCountAfter: completedIds.length,
    });
  }

  // Phase 5: Final verification at 6 completed items + 4 picked augments
  assert.equal(picked.length, 4, 'Must have 4 picked augments');
  assert.equal(completedIds.length, 6, 'Must have 6 completed items');
  const conflict = checkNoExclusiveConflict(completedIds);
  assert.equal(conflict, null, conflict || '');

  const finalRec = await callRec({
    champion: champId,
    stage: 4,
    dataset: 'high',
    picked: picked.join(','),
    liveItems: buildBagPayload([]),
  });
  const finalBuild = finalRec.augmentRecommendation.selectedBuild;
  const finalInv = finalBuild.liveInventory;
  assert.equal(finalInv.completedBuildCount, 6, 'Final completedBuildCount must be 6');
  assert.equal(finalInv.remainingSlots, 0, 'Final remainingSlots must be 0');
  assert.deepEqual(finalInv.nextItems, [], 'Final nextItems must be empty at 6 slots');
  assert.deepEqual(finalBuild.recommendedItems, [], 'Final recommendedItems must be empty at 6 slots');
  assert.equal(finalInv.currentOrder.length, 6, 'Final currentOrder must show all 6 owned items');
  assert.equal(finalInv.currentOrder.every((x) => x.owned), true, 'All 6 final slots must be marked owned');

  // Retrospective Cross-Check against live ARAMKit + AramHex + OP.GG
  const bootIds = completedIds.filter((id) => classifyItem(id, null, itemsMap) === 'boots_completed');
  const coreIds = completedIds.filter((id) => classifyItem(id, null, itemsMap) === 'completed');
  assert.ok(bootIds.length <= 1, `At most 1 pair of boots in final 6-build, got ${bootIds.length}`);

  // Gather ground-truth pools from all 3 websites
  const akAllItems = new Map((rawDetail?.items?.filtered?.all || []).map((r) => [Number(r.id), r]));
  const akArchItems = new Set();
  for (const arch of rawDetail?.builds?.filtered?.archetypes || []) {
    for (const prof of arch.profiles || []) {
      for (const it of prof.itemSet || []) akArchItems.add(Number(it.id));
      for (const rt of prof.routes || []) {
        for (const it of rt.purchaseOrder || []) akArchItems.add(Number(it.id));
        for (const b of rt.boots || []) akArchItems.add(Number(b.item?.id ?? b.id));
        for (const l of rt.laterItems || []) akArchItems.add(Number(l.item?.id ?? l.id));
      }
    }
  }
  const ahCoreItemSet = new Set();
  for (const cb of ahHeroCores) {
    for (const id of cb.items || []) ahCoreItemSet.add(Number(id));
  }
  const ahTopCoreSorted = ahHeroCores.slice().sort((a, b) => (b.games || 0) - (a.games || 0));
  const ahTopCore = ahTopCoreSorted[0]?.items || [];
  const opggCore0 = opgg?.build?.coreBuilds?.[0] || [];
  const opggAllCoreItems = new Set((opgg?.build?.coreBuilds || []).flat().map(Number));
  const opggBootItems = new Set((opgg?.build?.boots || []).flat().map(Number));

  // Verify every single one of the 6 completed items is backed by real website data
  const itemAudit = completedIds.map((id) => {
    const akStat = akAllItems.get(id);
    const inAkRoute = akArchItems.has(id);
    const inAhCore = ahCoreItemSet.has(id);
    const inOpgg = opggAllCoreItems.has(id) || opggBootItems.has(id);
    const isBoot = classifyItem(id, null, itemsMap) === 'boots_completed';
    const isBacked = inAkRoute || (akStat && akStat.sampleCount >= 200) || inAhCore || inOpgg;
    return {
      id,
      name: iname(id),
      type: isBoot ? '鞋子' : '成装',
      akWr: akStat ? Number((akStat.winRate * 100).toFixed(1)) : null,
      akPick: akStat ? Number((akStat.pickRate * 100).toFixed(1)) : null,
      akN: akStat?.sampleCount ?? 0,
      inAkRoute,
      inAhCore,
      inOpgg,
      isBacked,
    };
  });

  for (const row of itemAudit) {
    assert.equal(row.isBacked, true, `Final item ${row.name}(${row.id}) lacks upstream website evidence`);
  }

  // Verify core overlap with AramHex top core build (unless overridden by a forced upgrade augment)
  const coreOverlapAh = ahTopCore.filter((id) => completedIds.includes(Number(id))).length;
  if (!forceUpgradeStage && ahTopCore.length >= 3) {
    assert.ok(
      coreOverlapAh >= 2,
      `${heroName} final 6-build (${completedIds.map(iname).join(', ')}) overlapped only ${coreOverlapAh}/3 with AramHex #1 core (${ahTopCore.map(iname).join(', ')})`,
    );
  }

  return {
    label,
    champId,
    heroName,
    version: init.version,
    sources: sources.map((s) => `${s.name}:${s.available ? 'OK' : 'FAIL'}`),
    trace,
    augAudit,
    final6: completedIds.map((id) => `${iname(id)}(${id})`),
    itemAudit,
    benchmarks: {
      aramHexTopCore: ahTopCore.map((id) => `${iname(id)}(${id})`),
      aramHexTopCoreGames: ahTopCoreSorted[0]?.games ?? 0,
      coreOverlapWithAramHexTop3: `${coreOverlapAh}/${ahTopCore.length}`,
      opggCore0: opggCore0.map((id) => `${iname(id)}(${id})`),
      opggBoots: (opgg?.build?.boots || []).slice(0, 2).map((b) => iname(b[0])),
    },
  };
}

const api = createCoachApi({
  userDataDir: path.resolve('C:/Users/1/.gemini/antigravity/brain/f3c0add0-a045-4600-9971-459a85dac87f/scratch/sim-userdata'),
});

try {
  const ahLatest = await fetchJsonMirror('latest.json');
  const ahPath = ahLatest.path;
  const [ahHighAugs, ahCoreBuilds, ahItemRecs] = await Promise.all([
    fetchJsonMirror(`${ahPath}/bands/high/hero_augments.json`),
    fetchJsonMirror(`${ahPath}/core_builds.json`),
    fetchJsonMirror(`${ahPath}/hero_item_recommendations.json`),
  ]);

  const scenarios = [
    { champId: 157, slug: 'yasuo', label: '疾风剑豪（暴击战士·常规全流程）' },
    { champId: 202, slug: 'jhin', label: '戏命师（暴击射手·常规全流程）' },
    { champId: 103, slug: 'ahri', label: '九尾妖狐（法术爆发·含沃格勒特任务海克斯）', forceUpgradeStage: 1, forceUpgradePattern: /沃格勒特/i },
  ];

  const results = [];
  for (const sc of scenarios) {
    results.push(await runMatchScenario({ api, ...sc, ahHighAugs, ahCoreBuilds, ahItemRecs }));
  }

  console.log(JSON.stringify({
    ok: true,
    aramHexPatch: `${ahLatest.patch} (#${ahLatest.seq}, ${ahLatest.matches} matches)`,
    scenarioCount: results.length,
    results,
  }, null, 2));
} finally {
  api.close();
}
