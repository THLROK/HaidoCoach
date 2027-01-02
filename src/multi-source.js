/**
 * Multi-source ARAM: Mayhem statistics fetcher & tier-aware fusion engine.
 *
 * Sources:
 *  - ARAMKit (primary, handled in backend.js): stage-level stats, single-augment builds & slots.
 *  - AramHex (https://github.com/czgreat/aramhex-data, CC BY-NC 4.0):
 *      CN 64M+ matches. Supports strict `bands/high` (displayed MMR >= 2400, top ~5%)
 *      and `all` (full CN pool), plus core_builds and hero_augment_items.
 *  - OP.GG (https://www.op.gg/zh-cn/lol/modes/aram-mayhem):
 *      Global all-rank mixed mode stats (tier 0..5 + performance index + SSR build tables).
 *      In `high` dataset mode, OP.GG is automatically downweighted and capped so global
 *      popularity cannot override high-MMR signals from ARAMKit high + AramHex Top 5%.
 *
 * Every external fetch is non-fatal: timeouts, HTTP errors, or offline mocks resolve to
 * `{ available: false, error }` without ever blocking or failing the primary recommendation.
 */

const ARAMHEX_BASES = [
  'https://cdn.jsdelivr.net/gh/czgreat/aramhex-data@main',
  'https://raw.githubusercontent.com/czgreat/aramhex-data/main',
];
const OPGG_BASE = 'https://www.op.gg/zh-cn/lol/modes/aram-mayhem';
const INDEX_CACHE_MS = 30 * 60 * 1000;
const STATS_CACHE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5500;

const cache = new Map();
const inflight = new Map();

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function getCache(key, ttl) {
  const entry = cache.get(key);
  if (entry && Date.now() - entry.at < ttl) return entry.value;
  return undefined;
}

function setCache(key, value) {
  cache.set(key, { value, at: Date.now() });
  if (cache.size > 300) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) cache.delete(oldest[0]);
  }
}

async function fetchWithTimeout(url, { ttl = STATS_CACHE_MS, timeoutMs = DEFAULT_TIMEOUT_MS, kind = 'json' } = {}) {
  const cached = getCache(url, ttl);
  if (cached !== undefined) return cached;

  const running = inflight.get(url);
  if (running) return running;

  const task = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          accept: kind === 'json' ? 'application/json' : 'text/html,application/xhtml+xml,*/*',
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 HaidoCoach/1.1.0',
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value = kind === 'json' ? await response.json() : await response.text();
      setCache(url, value);
      return value;
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => inflight.delete(url));

  inflight.set(url, task);
  return task;
}

/** Smooth rate with prior k=300 (matches AramHex AGENTS.md guidance). */
export function smoothRate(wins, games, prior = 0.5, k = 300) {
  const n = Math.max(0, Number(games) || 0);
  const w = Math.max(0, Number(wins) || 0);
  const p = Number.isFinite(prior) ? prior : 0.5;
  return (w + k * p) / (n + k);
}

/** Decode Next.js RSC stream chunks from OP.GG HTML. */
export function extractNextRscStream(html) {
  if (typeof html !== 'string' || !html) return '';
  const pattern = /self\.__next_f\.push\(\[1,"((?:\\.|[^"\\])*)"\]\)/g;
  const parts = [];
  let match;
  while ((match = pattern.exec(html)) !== null) {
    try {
      parts.push(JSON.parse(`"${match[1]}"`));
    } catch {
      // Skip malformed chunk; other chunks remain usable.
    }
  }
  return parts.join('');
}

/** Parse OP.GG mode tierlist HTML into championId -> { id, key, name, tier, rank }. */
export function parseOpggChampionTiers(html) {
  const stream = extractNextRscStream(html);
  const byId = {};
  if (!stream) return byId;
  const pattern = /\{"key":"([a-z0-9_-]+)","name":"([^"]+)","image_url":"[^"]*","champion_id":(\d+),"id":\d+,"tier":(\d+),"rank":(\d+)\}/gi;
  let match;
  while ((match = pattern.exec(stream)) !== null) {
    const id = Number(match[3]);
    const tier = Number(match[4]);
    const rank = Number(match[5]);
    if (Number.isFinite(id) && id > 0 && !byId[String(id)]) {
      byId[String(id)] = {
        id,
        key: match[1].toLowerCase(),
        name: match[2],
        tier: Number.isFinite(tier) ? tier : null,
        rank: Number.isFinite(rank) ? rank : null,
      };
    }
  }
  return byId;
}

/** Parse OP.GG champion augments HTML into augmentId -> { id, tier, performance, popular, name }. */
export function parseOpggAugments(html) {
  const stream = extractNextRscStream(html);
  const byId = {};
  if (!stream) return byId;
  const pattern = /\{"id":(\d+),"tier":(\d+),"performance":(-?[\d.]+),"popular":(-?[\d.]+)(?:,"name":"([^"]*)")?[^}]*\}/g;
  let match;
  while ((match = pattern.exec(stream)) !== null) {
    const id = Number(match[1]);
    const tier = Number(match[2]);
    const performance = Number(match[3]);
    const popular = Number(match[4]);
    if (Number.isFinite(id) && id > 0 && Number.isFinite(performance) && !byId[String(id)]) {
      byId[String(id)] = {
        id,
        tier: Number.isFinite(tier) ? tier : null,
        performance,
        popular: Number.isFinite(popular) ? popular : null,
        name: match[5] || '',
      };
    }
  }
  return byId;
}

/** Parse OP.GG SSR build tables (`出门装` / `鞋子` / `核心装备`) into arrays of item ID arrays. */
export function parseOpggBuildTables(html) {
  const result = { starters: [], boots: [], coreBuilds: [] };
  if (typeof html !== 'string' || !html) return result;
  const ssr = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const tablePattern = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch;
  while ((tableMatch = tablePattern.exec(ssr)) !== null) {
    const tableHtml = tableMatch[1];
    const headMatch = /<thead[^>]*>([\s\S]*?)<\/thead>/i.exec(tableHtml);
    const headerText = headMatch ? headMatch[1].replace(/<[^>]+>/g, ' ').trim() : '';
    const rows = [];
    const trPattern = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trPattern.exec(tableHtml)) !== null) {
      const ids = [];
      const itemPattern = /\/item\/(\d+)\.png/g;
      let itemMatch;
      while ((itemMatch = itemPattern.exec(trMatch[1])) !== null) {
        const id = Number(itemMatch[1]);
        if (Number.isFinite(id) && id > 0) ids.push(id);
      }
      if (ids.length) rows.push(ids);
    }
    if (!rows.length) continue;
    if (/出门装|Starter/i.test(headerText)) result.starters.push(...rows);
    else if (/鞋子|Boots/i.test(headerText)) result.boots.push(...rows);
    else if (/核心装备|Core\s*Build|Core\s*Item/i.test(headerText)) result.coreBuilds.push(...rows);
  }
  return result;
}

export function opggTierOffset(tier) {
  switch (Number(tier)) {
    case 0: return 0.008;
    case 1: return 0.004;
    case 2: return 0;
    case 3: return -0.003;
    case 4: return -0.006;
    case 5: return -0.010;
    default: return 0;
  }
}

/**
 * Normalized OP.GG delta signal in [-0.025, +0.025].
 * Derived from OP.GG performance index (centered at 100) + tier offset.
 */
export function computeOpggDelta(row) {
  if (!row || !Number.isFinite(row.performance)) return 0;
  const raw = (row.performance - 100) / 400 + opggTierOffset(row.tier);
  return clamp(raw, -0.025, 0.025);
}

async function fetchAramHexJson(relPath, options = {}) {
  let lastError = null;
  for (const base of ARAMHEX_BASES) {
    try {
      return await fetchWithTimeout(`${base}/${relPath}`, options);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error(`AramHex 请求失败: ${relPath}`);
}

/**
 * Load AramHex dataset for the requested tier (`high` -> Top 5% >= 2400, `all` -> full CN pool).
 * Non-fatal: returns `{ available: false, error }` on any error.
 */
export async function loadAramHexBundle({
  dataset = 'high',
  championId = null,
  includeBuilds = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const mode = dataset === 'all' ? 'all' : 'high';
  try {
    const latest = await fetchAramHexJson('latest.json', { ttl: INDEX_CACHE_MS, timeoutMs });
    const dataPath = latest?.path;
    if (!dataPath) throw new Error('AramHex latest.json 缺少 path');
    const bandPrefix = mode === 'high' ? `${dataPath}/bands/high` : dataPath;
    const requests = [
      fetchAramHexJson(`${bandPrefix}/heroes.json`, { ttl: STATS_CACHE_MS, timeoutMs }),
      championId
        ? fetchAramHexJson(`${bandPrefix}/hero_augments.json`, { ttl: STATS_CACHE_MS, timeoutMs })
        : Promise.resolve(null),
    ];
    if (championId && includeBuilds) {
      requests.push(
        fetchAramHexJson(`${dataPath}/core_builds.json`, { ttl: STATS_CACHE_MS, timeoutMs }).catch(() => null),
        fetchAramHexJson(`${dataPath}/hero_item_recommendations.json`, { ttl: STATS_CACHE_MS, timeoutMs }).catch(() => null),
        fetchAramHexJson(`${dataPath}/hero_augment_items.json`, { ttl: STATS_CACHE_MS, timeoutMs }).catch(() => null),
      );
    }
    const [heroes, allHeroAugments, coreBuilds, itemRecs, augmentItems] = await Promise.all(requests);
    const champKey = championId ? String(championId) : null;
    return {
      available: true,
      provider: 'AramHex',
      license: 'CC BY-NC 4.0',
      repoUrl: 'https://github.com/czgreat/aramhex-data',
      patch: latest.patch ?? null,
      seq: latest.seq ?? null,
      dataPath: bandPrefix,
      dataset: mode,
      bandLabel: mode === 'high' ? '国服前 5%（≥2400）' : '国服全分段',
      heroes: heroes ?? {},
      championHero: champKey ? heroes?.[champKey] ?? null : null,
      championAugments: champKey ? allHeroAugments?.[champKey] ?? null : null,
      coreBuilds: champKey && coreBuilds ? coreBuilds[champKey] ?? [] : [],
      itemRecommendations: champKey && itemRecs ? itemRecs[champKey] ?? {} : {},
      augmentItems: champKey && augmentItems ? augmentItems[champKey] ?? {} : {},
    };
  } catch (error) {
    return {
      available: false,
      provider: 'AramHex',
      dataset: mode,
      error: error?.message ?? String(error),
    };
  }
}

/**
 * Load OP.GG ARAM: Mayhem global mixed-rank data.
 * Non-fatal: returns `{ available: false, error }` on any error.
 */
export async function loadOpggBundle({
  championSlug = null,
  includeTierList = true,
  includeAugments = true,
  includeBuild = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  try {
    const slug = championSlug ? String(championSlug).toLowerCase().replace(/[^a-z0-9-]/g, '') : '';
    const tasks = [
      includeTierList
        ? fetchWithTimeout(OPGG_BASE, { ttl: STATS_CACHE_MS, timeoutMs, kind: 'text' }).then(parseOpggChampionTiers).catch(() => null)
        : Promise.resolve(null),
      slug && includeAugments
        ? fetchWithTimeout(`${OPGG_BASE}/${slug}/augments`, { ttl: STATS_CACHE_MS, timeoutMs, kind: 'text' }).then(parseOpggAugments).catch(() => null)
        : Promise.resolve(null),
      slug && includeBuild
        ? fetchWithTimeout(`${OPGG_BASE}/${slug}/build`, { ttl: STATS_CACHE_MS, timeoutMs, kind: 'text' }).then(parseOpggBuildTables).catch(() => null)
        : Promise.resolve(null),
    ];
    const [championTiers, augments, build] = await Promise.all(tasks);
    const hasAny = Boolean((championTiers && Object.keys(championTiers).length)
      || (augments && Object.keys(augments).length)
      || (build && (build.coreBuilds?.length || build.boots?.length || build.starters?.length)));
    if (!hasAny) {
      return { available: false, provider: 'OP.GG', error: '未能从 OP.GG 解析到有效模式数据' };
    }
    return {
      available: true,
      provider: 'OP.GG',
      scope: 'global-all-mixed',
      scopeLabel: '全球全分段混合（不区分高分段）',
      championTiers: championTiers ?? {},
      augments: augments ?? {},
      build: build ?? { starters: [], boots: [], coreBuilds: [] },
    };
  } catch (error) {
    return {
      available: false,
      provider: 'OP.GG',
      error: error?.message ?? String(error),
    };
  }
}

/**
 * Fuse an augment candidate's ARAMKit stage score with AramHex (tier-matched) & OP.GG (tier-weighted).
 *
 * When `hasStageData === false`, the caller must NOT fabricate a stage win rate or rankingScore;
 * this helper returns only `externalReference` metadata for UI disclosure.
 */
export function fuseAugmentSignals({
  augmentId,
  baseScore,
  baseSampleCount = 0,
  baseChampionWinRate = 0.5,
  dataset = 'high',
  hasStageData = true,
  aramHex = null,
  opgg = null,
}) {
  const key = String(augmentId);
  const sources = hasStageData ? ['AK'] : [];
  let deltaTotal = 0;
  let aramHexRef = null;
  let opggRef = null;
  let aramHexWeight = 0;
  let opggWeight = 0;

  if (aramHex?.available) {
    const heroBase = Number(aramHex.championHero?.win_rate);
    const row = aramHex.championAugments?.[key];
    if (row && Number.isFinite(row.games) && row.games > 0 && Number.isFinite(row.wins)) {
      const prior = Number.isFinite(heroBase) ? heroBase : baseChampionWinRate;
      const smoothed = smoothRate(row.wins, row.games, prior, 300);
      const lift = smoothed - prior;
      aramHexWeight = 0.28 * (row.games / (row.games + 1500));
      aramHexRef = {
        games: row.games,
        winRate: Math.round((row.wins / row.games) * 10000) / 100,
        smoothedWinRate: Math.round(smoothed * 10000) / 100,
        liftPct: Math.round(lift * 10000) / 100,
        weight: Math.round(aramHexWeight * 1000) / 1000,
        lowSample: Boolean(row.low_sample),
        bandLabel: aramHex.bandLabel,
      };
      if (hasStageData) {
        const contribution = clamp(lift * aramHexWeight, -0.02, 0.025);
        deltaTotal += contribution;
        sources.push('AH');
      }
    }
  }

  if (opgg?.available) {
    const row = opgg.augments?.[key];
    if (row && Number.isFinite(row.performance)) {
      const opDelta = computeOpggDelta(row);
      const nHigh = Math.max(0, Number(baseSampleCount) || 0);
      // Strict tier differentiation: OP.GG is global all-rank mixed data.
      // In `high` mode, downweight heavily as high-MMR sample size grows (cap impact <= +-0.35%).
      if (dataset === 'high') {
        opggWeight = 0.14 * (400 / (nHigh + 400));
      } else {
        opggWeight = 0.20;
      }
      const rawContribution = opDelta * opggWeight;
      const cap = dataset === 'high' ? 0.0035 : 0.0050;
      const contribution = clamp(rawContribution, -cap, cap);
      opggRef = {
        tier: row.tier,
        performance: row.performance,
        popular: row.popular,
        weight: Math.round(opggWeight * 1000) / 1000,
        downweightedForHigh: dataset === 'high',
        contributionPct: Math.round(contribution * 10000) / 100,
      };
      if (hasStageData) {
        deltaTotal += contribution;
        sources.push('OP');
      }
    }
  }

  return {
    fusedScore: hasStageData && Number.isFinite(baseScore) ? baseScore + deltaTotal : null,
    fusionDelta: hasStageData ? Math.round(deltaTotal * 10000) / 10000 : 0,
    sources,
    externalReference: (aramHexRef || opggRef) ? { aramHex: aramHexRef, opgg: opggRef } : null,
    fusionNote: hasStageData
      ? buildFusionNote({ dataset, aramHexRef, opggRef })
      : buildMissingStageExternalNote({ aramHexRef, opggRef }),
  };
}

function buildFusionNote({ dataset, aramHexRef, opggRef }) {
  const parts = [];
  if (aramHexRef) {
    const sign = aramHexRef.liftPct >= 0 ? '+' : '';
    parts.push(`AramHex(${aramHexRef.bandLabel}) ${aramHexRef.winRate.toFixed(1)}% (${sign}${aramHexRef.liftPct.toFixed(1)}pp, ${aramHexRef.games}局)`);
  }
  if (opggRef) {
    const tag = dataset === 'high' ? 'OP.GG全分段参考·高分降权' : 'OP.GG全分段';
    parts.push(`${tag} 指数 ${opggRef.performance.toFixed(1)}`);
  }
  return parts.join(' · ');
}

function buildMissingStageExternalNote({ aramHexRef, opggRef }) {
  const parts = [];
  if (aramHexRef) parts.push(`跨站参考 AramHex ${aramHexRef.winRate.toFixed(1)}% (${aramHexRef.games}局，不区分阶段)`);
  if (opggRef) parts.push(`OP.GG 指数 ${opggRef.performance.toFixed(1)}`);
  return parts.join(' · ');
}

/**
 * Compute tier-aware champion fusion delta from AramHex (matched band) + OP.GG (all-rank mixed).
 */
export function fuseChampionSignal({ championId, baseWinRateRatio, baseSampleCount = 0, dataset = 'high', aramHex = null, opgg = null }) {
  const key = String(championId);
  const sources = ['AK'];
  let delta = 0;
  let aramHexChampion = null;
  let opggChampion = null;

  if (aramHex?.available) {
    const row = aramHex.heroes?.[key];
    if (row && Number.isFinite(row.games) && row.games > 0 && Number.isFinite(row.win_rate)) {
      const weight = 0.28 * (row.games / (row.games + 5000));
      const diff = clamp(row.win_rate - baseWinRateRatio, -0.04, 0.04);
      delta += diff * weight;
      sources.push('AH');
      aramHexChampion = {
        winRate: Math.round(row.win_rate * 10000) / 100,
        games: row.games,
        rank: row.rank ?? null,
        weight: Math.round(weight * 1000) / 1000,
      };
    }
  }

  if (opgg?.available) {
    const row = opgg.championTiers?.[key];
    if (row && Number.isFinite(row.tier)) {
      const opDelta = opggTierOffset(row.tier);
      const nHigh = Math.max(0, Number(baseSampleCount) || 0);
      const weight = dataset === 'high' ? 0.14 * (400 / (nHigh + 400)) : 0.20;
      const cap = dataset === 'high' ? 0.0025 : 0.004;
      delta += clamp(opDelta * weight, -cap, cap);
      sources.push('OP');
      opggChampion = {
        tier: row.tier,
        rank: row.rank ?? null,
        downweightedForHigh: dataset === 'high',
      };
    }
  }

  return {
    delta: Math.round(delta * 10000) / 10000,
    sources,
    aramHex: aramHexChampion,
    opgg: opggChampion,
  };
}

/** Build a transparent provenance summary listing all active data sources and tier rules. */
export function buildMultiSourceSummary({ dataset = 'high', aramHex = null, opgg = null }) {
  const mode = dataset === 'all' ? 'all' : 'high';
  return {
    dataset: mode,
    sources: [
      {
        id: 'aramkit',
        name: 'ARAMKit',
        role: '主源（分阶段海克斯与单海克斯构筑）',
        available: true,
        scope: mode === 'high' ? 'high 高分段（平台未公开具体 MMR 阈值）' : 'all 全分段',
      },
      {
        id: 'aramhex',
        name: 'AramHex',
        role: '国服大样本校对（CC BY-NC 4.0）',
        available: Boolean(aramHex?.available),
        scope: aramHex?.available ? `${aramHex.bandLabel} · v${aramHex.patch || '?'} (#${aramHex.seq || '?'})` : (aramHex?.error || '未加载'),
        weightPolicy: '按居中胜率差加权（上限 28%，低样本自动收缩）',
      },
      {
        id: 'opgg',
        name: 'OP.GG',
        role: '全球趋势与热门构筑辅源',
        available: Boolean(opgg?.available),
        scope: opgg?.available ? '全球全分段混合（无独立高分段）' : (opgg?.error || '未加载'),
        weightPolicy: mode === 'high'
          ? '高分段模式自动降权（随高分样本量衰减，单卡影响上限 ±0.35%）'
          : '全分段模式标准权重（单卡影响上限 ±0.50%）',
      },
    ],
  };
}

export function clearMultiSourceCache() {
  cache.clear();
  inflight.clear();
}
