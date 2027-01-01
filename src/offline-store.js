/**
 * Compact, zero-dependency offline snapshot loader & updater for HaidoCoach (v1.4.0).
 *
 * Loads bundled `data/offline-snapshot.json.gz` (or newer user-cached copy under
 * `<userData>/offline-cache/offline-snapshot.json.gz`) and lazily expands tuple-encoded
 * per-champion details into the exact shape returned by ARAMKit APIs.
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_BASE = 'https://data.aramkit.cn';
const SNAPSHOT_FILENAME = 'offline-snapshot.json.gz';
const round4 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10000) / 10000 : null);

function decodeAugRow(tuple) {
  if (!Array.isArray(tuple)) return tuple;
  return {
    id: tuple[0],
    winRate: tuple[1],
    pickRate: tuple[2],
    sampleCount: tuple[3],
    tier: tuple[4] || '',
    augmentWinRate: tuple[5],
    augmentTier: tuple[6] || '',
    ...(tuple[7] != null ? { rank: tuple[7] } : {}),
    ...(Array.isArray(tuple[8]) ? { availableStages: tuple[8] } : {}),
  };
}

function decodeChampionDetail(packed) {
  if (!packed || !packed.c) return null;
  const s = packed.c.s || [];
  const stages = {};
  for (const [k, rows] of Object.entries(packed.as || {})) {
    stages[k] = (rows || []).map(decodeAugRow);
  }
  return {
    champion: {
      id: packed.c.id,
      rank: packed.c.r,
      tier: packed.c.t || '',
      stats: {
        winRate: s[0],
        pickRate: s[1],
        sampleCount: s[2] || 0,
        physicalDamageToChampions: s[3] || 0,
        magicDamageToChampions: s[4] || 0,
        trueDamageToChampions: s[5] || 0,
        timeCcingOthers: s[6] || 0,
        healsOnTeammates: s[7] || 0,
        damageShieldedOnTeammates: s[8] || 0,
        gameDuration: s[9] || 0,
        kda: s[10] || 0,
      },
    },
    summoners: (packed.su || []).map((r) => ({
      spells: (r[0] || []).map((id) => ({ id })),
      winRate: r[1],
      pickRate: r[2],
      sampleCount: r[3] || 0,
    })),
    skills: (packed.sk || []).map((r) => ({
      order: r[0],
      winRate: r[1],
      pickRate: r[2],
      sampleCount: r[3] || 0,
    })),
    augments: {
      all: (packed.aa || []).map(decodeAugRow),
      stages,
    },
    augmentCombinations: (packed.ac || []).map((c) => ({
      augmentIds: c[0],
      winRate: c[1],
      pickRate: c[2],
      sampleCount: c[3] || 0,
    })),
    // Sparse conditional rows are evidence only, never complete single builds.
    itemEvidence: Object.fromEntries((packed.links ?? []).map(([id,rows]) => [id, {
      all: rows.map(([id,winRate,pickRate,sampleCount]) => ({id,winRate,pickRate,sampleCount})),
      slots: {1: rows.filter(r => r.length > 4).map(([id,,,,winRate,pickRate,sampleCount]) =>
        ({id,winRate,pickRate,sampleCount}))},
    }])),
    items: {
      filtered: {
        all: (packed.it || []).map((i) => ({
          id: i[0],
          winRate: i[1],
          pickRate: i[2],
          sampleCount: i[3] || 0,
        })),
      },
    },
    builds: {
      filtered: {
        archetypes: packed.bd || [],
      },
    },
  };
}

function decodeAugmentRankings(packed) {
  if (!packed) return null;
  const stages = {};
  for (const [k, rows] of Object.entries(packed.stages || {})) {
    stages[k] = (rows || []).map(decodeAugRow);
  }
  return {
    all: (packed.all || []).map(decodeAugRow),
    stages,
  };
}

async function fetchJson(url, retries = 2) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'ARAMMayhemCoach/1.4' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

function slimRoute(route) {
  return {
    rank: route.rank,
    sampleCount: route.sampleCount,
    pickRate: round4(route.pickRate),
    winRate: round4(route.winRate),
    purchaseOrder: (route.purchaseOrder || []).slice(0, 6).map((x) => ({ id: Number(x.id) })),
    starters: (route.starters || []).filter((s) => (s.sampleCount || 0) >= 200).slice(0, 2).map((s) => ({
      sampleCount: s.sampleCount, pickRate: round4(s.pickRate), winRate: round4(s.winRate),
      items: (s.items || []).map((x) => ({ id: Number(x.id) })),
    })),
    boots: (route.boots || []).filter((b) => (b.sampleCount || 0) >= 200).slice(0, 4).map((b) => ({
      sampleCount: b.sampleCount, pickRate: round4(b.pickRate), winRate: round4(b.winRate),
      item: { id: Number(b.item?.id ?? b.id) },
    })),
    laterItems: (route.laterItems || []).filter((l) => (l.sampleCount || 0) >= 200).slice(0, 8).map((l) => ({
      sampleCount: l.sampleCount, pickRate: round4(l.pickRate), winRate: round4(l.winRate),
      item: { id: Number(l.item?.id ?? l.id) },
    })),
  };
}

function encodeAugRow(row) {
  return [
    Number(row.id) || 0, round4(row.winRate), round4(row.pickRate), Number(row.sampleCount) || 0,
    row.tier || '', round4(row.augmentWinRate), row.augmentTier || '',
    Number.isFinite(row.rank) ? row.rank : null,
    Array.isArray(row.availableStages) ? row.availableStages : null,
  ];
}

function slimChampionDetail(detail) {
  const s = detail.champion?.stats || {};
  const stages = {};
  for (const [k, rows] of Object.entries(detail.augments?.stages || {})) {
    stages[k] = (rows || []).map(encodeAugRow);
  }
  return {
    c: {
      id: detail.champion?.id, r: detail.champion?.rank, t: detail.champion?.tier || '',
      s: [
        round4(s.winRate), round4(s.pickRate), Number(s.sampleCount) || 0,
        Math.round(Number(s.physicalDamageToChampions) || 0), Math.round(Number(s.magicDamageToChampions) || 0),
        Math.round(Number(s.trueDamageToChampions) || 0), Math.round(Number(s.timeCcingOthers) || 0),
        Math.round(Number(s.healsOnTeammates) || 0), Math.round(Number(s.damageShieldedOnTeammates) || 0),
        Math.round(Number(s.gameDuration) || 0), round4(s.kda),
      ],
    },
    su: (detail.summoners || []).slice(0, 5).map((r) => [(r.spells || []).map((x) => Number(x.id)), round4(r.winRate), round4(r.pickRate), Number(r.sampleCount) || 0]),
    sk: (detail.skills || []).slice(0, 5).map((r) => [r.order || '', round4(r.winRate), round4(r.pickRate), Number(r.sampleCount) || 0]),
    aa: (detail.augments?.all || []).map(encodeAugRow),
    as: stages,
    ac: (detail.augmentCombinations || []).filter((c) => (c.sampleCount || 0) >= 100 && Array.isArray(c.augmentIds) && c.augmentIds.length === 2).slice(0, 20).map((c) => [c.augmentIds, round4(c.winRate), round4(c.pickRate), Number(c.sampleCount) || 0]),
    it: (detail.items?.filtered?.all || []).filter((i) => (i.sampleCount || 0) >= 200).map((i) => [Number(i.id), round4(i.winRate), round4(i.pickRate), Number(i.sampleCount) || 0]),
    bd: (detail.builds?.filtered?.archetypes || []).filter((a) => (a.sampleCount || 0) >= 200).slice(0, 3).map((a) => ({
      key: a.key, rank: a.rank, sampleCount: a.sampleCount, pickRate: round4(a.pickRate), winRate: round4(a.winRate),
      profiles: (a.profiles || []).filter((p) => (p.sampleCount || 0) >= 200).slice(0, 2).map((p) => ({
        rank: p.rank, sampleCount: p.sampleCount, pickRate: round4(p.pickRate), winRate: round4(p.winRate),
        routeCoverageRate: round4(p.routeCoverageRate),
        itemSet: (p.itemSet || []).map((x) => ({ id: Number(x.id) })),
        routes: (p.routes || []).filter((rt) => (rt.sampleCount || 0) >= 200).slice(0, 2).map(slimRoute),
      })),
    })),
  };
}

export function createOfflineStore({ userDataDir = null, bundledPath = path.join(APP_ROOT, 'data', SNAPSHOT_FILENAME) } = {}) {
  let loaded = null;
  let loadedMeta = null;
  let loadAttempted = false;
  const decodedDetails = new Map();
  const decodedAugRankings = new Map();
  const userCacheFile = userDataDir ? path.join(userDataDir, 'offline-cache', SNAPSHOT_FILENAME) : null;

  async function tryParseSnapshot(filePath, sourceLabel) {
    const gz = await fs.readFile(filePath);
    const jsonText = zlib.gunzipSync(gz).toString('utf8');
    const data = JSON.parse(jsonText);
    if (!data || !data.version || !data.resources || !data.details) {
      throw new Error('Invalid offline snapshot schema');
    }
    return {
      data,
      meta: {
        available: true,
        source: sourceLabel,
        path: filePath,
        version: data.version,
        dataDate: data.dataDate,
        championCount: data.championCount || Object.keys(data.details?.high || {}).length,
        sizeBytes: gz.length,
        generatedAt: data.generatedAt || null,
        buildTimeUnixMs: data.buildTimeUnixMs || 0,
      },
    };
  }

  async function ensureLoaded(force = false) {
    if (loadAttempted && !force) return loaded;
    loadAttempted = true;
    decodedDetails.clear();
    decodedAugRankings.clear();

    const candidates = [];
    if (userCacheFile && existsSync(userCacheFile)) candidates.push({ file: userCacheFile, label: 'user-cache' });
    if (bundledPath && existsSync(bundledPath)) candidates.push({ file: bundledPath, label: 'bundled' });

    let best = null;
    for (const c of candidates) {
      try {
        const parsed = await tryParseSnapshot(c.file, c.label);
        if (!best || (parsed.meta.buildTimeUnixMs || 0) > (best.meta.buildTimeUnixMs || 0)
            || (parsed.data.dataPath === best.data.dataPath && parsed.data.itemLinks && !best.data.itemLinks)) {
          best = parsed;
        }
      } catch {
        // Ignore corrupted cache and fall back to bundled snapshot.
      }
    }
    loaded = best?.data || null;
    loadedMeta = best?.meta || {
      available: false,
      source: 'none',
      version: null,
      dataDate: null,
      championCount: 0,
      sizeBytes: 0,
      generatedAt: null,
    };
    return loaded;
  }

  async function getOfflineStatus() {
    await ensureLoaded();
    return { ...loadedMeta };
  }

  async function readOfflineVersions() {
    const snap = await ensureLoaded();
    if (!snap) return null;
    return snap.versions || {
      latest: snap.version,
      versions: [{
        version: snap.version,
        dataDate: snap.dataDate,
        dataPath: snap.dataPath,
        resourcePath: snap.resourcePath,
        buildTimeUnixMs: snap.buildTimeUnixMs,
        allMatches: snap.allMatches,
        highMatches: snap.highMatches,
      }],
    };
  }

  function chosenObj(snap) {
    return snap.versions?.versions?.[0] || {
      version: snap.version,
      dataDate: snap.dataDate,
      dataPath: snap.dataPath,
      resourcePath: snap.resourcePath,
      buildTimeUnixMs: snap.buildTimeUnixMs,
      allMatches: snap.allMatches,
      highMatches: snap.highMatches,
    };
  }

  async function readOfflineResource(kind) {
    const snap = await ensureLoaded();
    if (!snap) return null;
    const value = snap.resources?.[kind];
    if (!value) return null;
    return { chosen: chosenObj(snap), value, offline: true };
  }

  async function readOfflineDataFile(file, dataset = 'high') {
    const snap = await ensureLoaded();
    if (!snap) return null;
    const ds = dataset === 'all' ? 'all' : 'high';
    const chosen = chosenObj(snap);

    if (file === 'champion-rankings.json') {
      const value = snap.rankings?.[ds]?.champions;
      return value ? { chosen, value, offline: true } : null;
    }
    if (file === 'augment-rankings.json') {
      if (!decodedAugRankings.has(ds)) {
        decodedAugRankings.set(ds, decodeAugmentRankings(snap.rankings?.[ds]?.augments));
      }
      const value = decodedAugRankings.get(ds);
      return value ? { chosen, value, offline: true } : null;
    }
    const detailMatch = String(file).match(/^champion-details\/(\d+)\.json$/);
    if (detailMatch) {
      const id = detailMatch[1];
      const cacheKey = `${ds}:${id}`;
      if (!decodedDetails.has(cacheKey)) {
        const packed = snap.details?.[ds]?.[id];
        if (!packed) return null;
        decodedDetails.set(cacheKey, decodeChampionDetail(packed));
      }
      const value = decodedDetails.get(cacheKey);
      return value ? { chosen, value, offline: true } : null;
    }
    return null;
  }

  async function updateFromNetwork() {
    const saveTarget = userCacheFile || bundledPath;
    const versions = await fetchJson(`${DATA_BASE}/data/versions.json`);
    const chosen = versions.versions.find((v) => v.version === versions.latest) ?? versions.versions[0];
    if (!chosen) throw new Error('未获取到有效版本信息');

    const [champsRaw, augsRaw, itemsRaw, spellsRaw, champRankHigh, champRankAll, augRankHigh, augRankAll] = await Promise.all([
      fetchJson(`${DATA_BASE}/${chosen.resourcePath}/zh-CN/resources/champions.json`),
      fetchJson(`${DATA_BASE}/${chosen.resourcePath}/zh-CN/resources/augments.json`),
      fetchJson(`${DATA_BASE}/${chosen.resourcePath}/zh-CN/resources/items.json`),
      fetchJson(`${DATA_BASE}/${chosen.resourcePath}/zh-CN/resources/summoner-spells.json`),
      fetchJson(`${DATA_BASE}/${chosen.dataPath}/stats/high/champion-rankings.json`),
      fetchJson(`${DATA_BASE}/${chosen.dataPath}/stats/all/champion-rankings.json`),
      fetchJson(`${DATA_BASE}/${chosen.dataPath}/stats/high/augment-rankings.json`),
      fetchJson(`${DATA_BASE}/${chosen.dataPath}/stats/all/augment-rankings.json`),
    ]);

    const slimObj = (src, keys) => Object.fromEntries(
      Object.entries(src).map(([k, v]) => [k, Object.fromEntries(keys.filter((key) => v[key] !== undefined).map((key) => [key, v[key]]))]),
    );
    const championIds = [...new Set((champRankHigh.rows || []).map((r) => Number(r.id)).filter((n) => n > 0))];
    const detailsHigh = {};
    const detailsAll = {};
    let cursor = 0;
    async function worker() {
      while (cursor < championIds.length) {
        const idx = cursor++;
        const id = championIds[idx];
        const [hD, aD] = await Promise.all([
          fetchJson(`${DATA_BASE}/${chosen.dataPath}/stats/high/champion-details/${id}.json`),
          fetchJson(`${DATA_BASE}/${chosen.dataPath}/stats/all/champion-details/${id}.json`),
        ]);
        detailsHigh[String(id)] = slimChampionDetail(hD);
        detailsAll[String(id)] = slimChampionDetail(aD);
      }
    }
    await Promise.all(Array.from({ length: 12 }, worker));

    const slimAugRank = (data) => {
      const stages = {};
      for (const [k, rows] of Object.entries(data.stages || {})) stages[k] = (rows || []).map(encodeAugRow);
      return { all: (data.all || []).map(encodeAugRow), stages };
    };
    const slimChampRank = (data) => ({
      rows: (data.rows || []).map((r) => ({
        id: r.id, rank: r.rank, tier: r.tier,
        winRate: round4(r.winRate), pickRate: round4(r.pickRate), sampleCount: r.sampleCount,
        blueWinRate: round4(r.blueWinRate), redWinRate: round4(r.redWinRate),
      })),
    });

    const snapshot = {
      schema: 1, fullItemRows: true,
      generatedAt: new Date().toISOString(),
      version: chosen.version,
      dataDate: chosen.dataDate,
      dataPath: chosen.dataPath,
      resourcePath: chosen.resourcePath,
      buildTimeUnixMs: chosen.buildTimeUnixMs || Date.now(),
      allMatches: chosen.allMatches ?? null,
      highMatches: chosen.highMatches ?? null,
      championCount: championIds.length,
      versions: { latest: chosen.version, versions: [chosen] },
      resources: {
        champions: slimObj(champsRaw, ['name', 'title', 'slug', 'riotId', 'icon', 'roles', 'balance']),
        augments: slimObj(augsRaw, ['name', 'slug', 'icon', 'rarity']),
        items: slimObj(itemsRaw, ['name', 'slug', 'icon', 'isFinal', 'categories', 'acquisition', 'priceTotal', 'purchasable', 'from', 'to']),
        'summoner-spells': slimObj(spellsRaw, ['name', 'icon']),
      },
      rankings: {
        high: { champions: slimChampRank(champRankHigh), augments: slimAugRank(augRankHigh) },
        all: { champions: slimChampRank(champRankAll), augments: slimAugRank(augRankAll) },
      },
      details: { high: detailsHigh, all: detailsAll },
    };

    const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'), { level: 9 });
    await fs.mkdir(path.dirname(saveTarget), { recursive: true });
    await fs.writeFile(saveTarget, gzBuf);
    await ensureLoaded(true);
    return getOfflineStatus();
  }

  return {
    getOfflineStatus,
    readOfflineVersions,
    readOfflineResource,
    readOfflineDataFile,
    updateFromNetwork,
  };
}
