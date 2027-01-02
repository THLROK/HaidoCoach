/**
 * Host half of the ARAM Mayhem coach plugin.
 *
 * Data source: the free public ARAMKit dataset (https://data.aramkit.cn).
 * League state source: local Riot client APIs (LCU + Live Client Data), read only.
 *
 * The plugin does not inject into League, does not click anything, and exposes
 * the data through one same-origin HTTP route plus read-only agent tools.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';
import { titleSheet, unpackTitles } from './title-recovery.js';
import { createScreenOcr } from './ocr.js';
import { classifyFrontline } from './frontline.js';
import { selectBuildRoute } from './recommendation-policy.js';
import { ChatHintTracker } from './chat-transmute.js';
import { getChatGameScope } from './chat-context.js';
import {
  loadAramHexBundle,
  loadOpggBundle,
  fuseAugmentSignals,
  fuseChampionSignal,
  buildMultiSourceSummary,
} from './multi-source.js';
import {
  synthesizeAugmentDrivenBuild,
  reconcileWithLiveInventory,
  isShopPurchasableCompleted,
  normalizeToPurchasableId,
  isShopPurchasableBoot,
  classifyItem,
  getSpecialAugmentAdvisory,
} from './item-engine.js';
import { createOfflineStore } from './offline-store.js';
import { MatchLifecycleTracker } from './match-tracker.js';
import {
  getTransmuteDefinition,
  buildPendingTransmute,
  evaluateTransmutePool,
  resolveTransmutePick,
  toPinyinInitials,
} from './transmute-engine.js';

const DATA_BASE = 'https://data.aramkit.cn';
const ROUTE_PATH = '/api/aram-mayhem';
const STATS_CACHE_MS = 6 * 60 * 60 * 1000;
const VERSION_CACHE_MS = 10 * 60 * 1000;
const LCU_TIMEOUT_MS = 1500;
const LCU_AUTH_TIMEOUT_MS = 1200;

const cache = new Map();
const inflight = new Map();
const clientTargetCache = { at: 0, value: undefined, note: '' };
const damageCache = new Map();

async function fetchJson(url, ttl = STATS_CACHE_MS) {
  const now = Date.now();
  const cached = cache.get(url);
  if (cached && now - cached.at < ttl) return cached.value;

  const running = inflight.get(url);
  if (running) return running;

  const promise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'ARAMMayhemCoach/1.0' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => inflight.delete(url));

  inflight.set(url, promise);
  const value = await promise;
  cache.set(url, { value, at: Date.now() });
  if (cache.size > 400) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) cache.delete(oldest[0]);
  }
  return value;
}

const defaultOfflineStore = createOfflineStore();
let activeOfflineStore = defaultOfflineStore;

async function getVersions({ fast = false } = {}) {
  if (fast) {
    const off = await activeOfflineStore.readOfflineVersions();
    if (off) return off;
  }
  try {
    return await fetchJson(`${DATA_BASE}/data/versions.json`, VERSION_CACHE_MS);
  } catch (err) {
    const off = await activeOfflineStore.readOfflineVersions();
    if (off) return { ...off, __offlineFallback: true };
    throw err;
  }
}

async function resolveVersion(version, { fast = false } = {}) {
  if (version && typeof version === 'object' && version.version && version.dataPath && version.resourcePath) return version;
  const catalog = await getVersions({ fast });
  const exact = version ? catalog.versions.find((row) => row.version === String(version)) : null;
  const latest = catalog.versions.find((row) => row.version === catalog.latest) ?? catalog.versions[0];
  if (!exact && version) {
    // The caller asked for a stale version. Do not silently switch data sets.
    throw new Error(`数据版本 ${version} 当前不可用；最新可用版本为 ${catalog.latest ?? '未知'}`);
  }
  const chosen = exact ?? latest;
  if (!chosen) throw new Error('ARAMKit 没有返回可用版本');
  return catalog.__offlineFallback ? { ...chosen, __offlineFallback: true } : chosen;
}

function sourceReceipt(chosen, dataset) {
  return { provider: 'ARAMKit', indexUrl: `${DATA_BASE}/data/versions.json`, version: chosen.version,
    dataDate: chosen.dataDate, dataPath: chosen.dataPath, resourcePath: chosen.resourcePath,
    dataset, sampleCount: dataset === 'all' ? chosen.allMatches ?? null : chosen.highMatches ?? null };
}

function statsPath(versionPath, dataset) {
  return `${versionPath}/stats/${dataset === 'all' ? 'all' : 'high'}`;
}

async function getDataFile(file, dataset, version, { fast = false } = {}) {
  if (fast) {
    const off = await activeOfflineStore.readOfflineDataFile(file, dataset);
    if (off) return { chosen: off.chosen, value: off.value, offline: true };
  }
  const chosen = await resolveVersion(version, { fast });
  if (chosen.__offlineFallback) {
    const off = await activeOfflineStore.readOfflineDataFile(file, dataset);
    if (off) return { chosen: { ...off.chosen, __offlineFallback: true }, value: off.value, offline: true, offlineFallback: true };
  }
  const url = `${DATA_BASE}/${statsPath(chosen.dataPath, dataset)}/${file}`;
  try {
    return { chosen, value: await fetchJson(url), offline: false };
  } catch (err) {
    if (chosen.version !== 'unit') {
      const off = await activeOfflineStore.readOfflineDataFile(file, dataset);
      if (off) return { chosen: { ...off.chosen, __offlineFallback: true }, value: off.value, offline: true, offlineFallback: true };
    }
    throw err;
  }
}

async function getResourceFile(kind, locale, version, { fast = false } = {}) {
  if (fast) {
    const off = await activeOfflineStore.readOfflineResource(kind);
    if (off) return { chosen: off.chosen, value: off.value, offline: true };
  }
  const chosen = await resolveVersion(version, { fast });
  if (chosen.__offlineFallback) {
    const off = await activeOfflineStore.readOfflineResource(kind);
    if (off) return { chosen: { ...off.chosen, __offlineFallback: true }, value: off.value, offline: true, offlineFallback: true };
  }
  const normalizedLocale = locale === 'en-US' ? 'en-US' : 'zh-CN';
  const url = `${DATA_BASE}/${chosen.resourcePath}/${normalizedLocale}/resources/${kind}.json`;
  try {
    return { chosen, value: await fetchJson(url), offline: false };
  } catch (err) {
    if (chosen.version !== 'unit') {
      const off = await activeOfflineStore.readOfflineResource(kind);
      if (off) return { chosen: { ...off.chosen, __offlineFallback: true }, value: off.value, offline: true, offlineFallback: true };
    }
    throw err;
  }
}

function pct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 10000) / 100;
}

function tierBonus(tier) {
  switch (String(tier || '')) {
    case 'S':
    case 'S+': return 0.008;
    case 'A':
    case 'A+': return 0.004;
    case 'B': return 0;
    case 'C': return -0.004;
    case 'D': return -0.008;
    default: return 0;
  }
}

function shrinkRate(rate, sample, prior = 0.5, strength = 180) {
  const wr = Number.isFinite(rate) ? rate : prior;
  const n = Math.max(0, Number(sample) || 0);
  const p = Number.isFinite(prior) ? prior : 0.5;
  return (wr * n + p * strength) / (n + strength);
}

function pairKey(a, b) {
  return `${Math.min(a, b)}:${Math.max(a, b)}`;
}

const ARCHETYPE_LABELS = {
  crit: '暴击流',
  bruiser: '半肉战士',
  ad: '纯攻击力',
  ap: '法术流',
  tank: '坦克流',
  onhit: '攻击特效',
  on_hit: '攻击特效',
  lethality: '穿甲流',
  assassin: '刺客流',
  enchanter: '软辅',
  support: '辅助',
  poke: '消耗流',
  burst: '爆发流',
  dps: '持续输出',
  hybrid: '混合流',
};

function archetypeLabel(key) {
  return ARCHETYPE_LABELS[String(key)] ?? String(key ?? '');
}

function itemName(items, id) {
  if (id === null || id === undefined) return '';
  if (Number(id) === 0) return '不买鞋（统计选项）';
  const row = items?.[String(id)];
  return row?.name ?? `装备 ${id}`;
}

function augmentName(augments, id) {
  return augments?.[String(id)]?.name ?? `海克斯 ${id}`;
}

function championName(champions, id) {
  return champions?.[String(id)]?.name ?? `英雄 ${id}`;
}

function compactChampionRow(row, champions) {
  const meta = champions?.[String(row.id)] ?? {};
  return {
    id: Number(row.id),
    slug: meta.slug ?? String(row.id),
    riotId: meta.riotId ?? meta.slug ?? String(row.id),
    name: meta.name ?? String(row.id),
    title: meta.title ?? '',
    icon: meta.icon ?? '',
    roles: Array.isArray(meta.roles) ? meta.roles : [],
    rank: row.rank,
    tier: row.tier,
    winRate: pct(row.winRate),
    pickRate: pct(row.pickRate),
    sampleCount: row.sampleCount,
    blueWinRate: pct(row.blueWinRate),
    redWinRate: pct(row.redWinRate),
  };
}

function compactAugmentRow(row, augments) {
  const meta = augments?.[String(row.id)] ?? {};
  return {
    id: Number(row.id),
    slug: meta.slug ?? String(row.id),
    name: meta.name ?? String(row.id),
    rarity: meta.rarity ?? '',
    icon: meta.icon ? `${meta.icon}` : '',
    rank: row.rank,
    tier: row.tier,
    winRate: pct(row.winRate),
    pickRate: pct(row.pickRate),
    sampleCount: row.sampleCount,
    availableStages: row.availableStages ?? null,
    stageAgnostic: row.stageAgnostic ?? null,
  };
}

function assetUrl(_chosen, asset) {
  if (!asset) return '';
  return `${DATA_BASE}/${String(asset).replace(/^\/+/, '')}`;
}

function decorateItemRows(items, rows, chosen, limit = 8, priorWinRate = 0.5) {
  const stable = (rows ?? [])
    .filter((row) => Number.isFinite(row?.sampleCount) && row.sampleCount >= 200 && Number.isFinite(row?.winRate))
    .map((row) => ({ row, rankingScore: shrinkRate(row.winRate, row.sampleCount, priorWinRate, 500) }))
    .sort((a, b) => b.rankingScore - a.rankingScore || b.row.sampleCount - a.row.sampleCount);
  return stable
    .filter(({ row }) => Number(row.id) > 0 && isShopPurchasableCompleted(row.id, items))
    .slice(0, limit)
    .map(({ row, rankingScore }) => ({
      id: Number(row.id),
      name: itemName(items, row.id),
      icon: assetUrl(chosen, items?.[String(row.id)]?.icon),
      winRate: pct(row.winRate),
      rankingScore: pct(rankingScore),
      pickRate: pct(row.pickRate),
      sampleCount: row.sampleCount,
    }));
}

const WARDEN_PROTECTORS = new Set([
  'braum', 'tahmkench', 'shen', 'zilean', 'renata', 'bard', 'taric',
  'rakan', 'alistar', 'thresh', 'ivern', 'galio', 'milio',
]);

const PURE_UTILITY_SLUGS = new Set([
  'soraka', 'janna', 'lulu', 'nami', 'yuumi', 'milio', 'sona', 'ivern',
  'braum', 'leona', 'alistar', 'nautilus', 'blitzcrank', 'thresh', 'rakan',
  'taric', 'tahmkench', 'shen', 'renata',
]);

function normalizeChampSlug(meta) {
  return String(meta?.slug || meta?.riotId || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function summarizeSkillOrder(orderStr) {
  const raw = String(orderStr || '').trim();
  const letters = raw.toUpperCase().match(/[QWE]/g) ?? [];
  const unique = [];
  for (const ch of letters) {
    if (!unique.includes(ch)) unique.push(ch);
    if (unique.length === 3) break;
  }
  const [primary, secondary, tertiary] = unique;
  if (!primary) {
    return { order: raw, primary: '', secondary: '', tertiary: '', label: raw, fullLabel: raw };
  }
  const sec = secondary || '';
  const ter = tertiary || '';
  return {
    order: unique.join('>') || raw,
    primary,
    secondary: sec,
    tertiary: ter,
    label: sec ? `主${primary}副${sec}` : `主${primary}`,
    fullLabel: sec && ter ? `主 ${primary} · 副 ${sec} · 次 ${ter}（有 R 点 R）` : `主 ${primary}${sec ? ` · 副 ${sec}` : ''}`,
  };
}

function classifyTacticalRole(meta, p, hasProtect, hasCc, isLowDpsUtility) {
  const roles = new Set((meta?.roles || []).map(String));
  if (p.frontlineScore >= 6) return '坦克前排';
  if (p.frontlineScore >= 4) return '战士前排';
  if (hasProtect && (isLowDpsUtility || roles.has('Support'))) return '软辅保护';
  if (isLowDpsUtility && hasCc) return '开团辅助';
  if (roles.has('Marksman') && p.damageType !== 'AP') return '射手主C';
  if (roles.has('Mage') && p.damageType !== 'AD') return '法师主C';
  if (roles.has('Assassin') || (roles.has('Fighter') && p.frontlineScore === 0)) return '近战切入';
  if (p.damageType === 'AD') return '物理输出';
  if (p.damageType === 'AP') return '法术输出';
  return p.frontlineRole || '均衡位';
}

function isHeroProtect(slug, p) {
  if (p?.fromRealStats) {
    return (Number(p.healShield) || 0) >= 2500 || WARDEN_PROTECTORS.has(slug);
  }
  return (Number(p?.healShield) || 0) >= 4;
}

function isHeroCc(p) {
  if (p?.fromRealStats) {
    return (Number(p.ccSeconds) || 0) >= 28;
  }
  return (Number(p?.ccSeconds) || 0) >= 8;
}

function resolveDamageType(meta, adShare, apShare, totalDamage) {
  const roles = new Set((meta?.roles || []).map(String));
  if (!totalDamage) return '未知';
  if (roles.has('Marksman') && adShare >= 0.46) return 'AD';
  if (adShare >= 0.56) return 'AD';
  if (apShare >= 0.56) return 'AP';
  return '混合';
}

async function getChampionProfile(id, dataset, version, { fast = false } = {}) {
  const chosen = await resolveVersion(version, { fast });
  const cacheKey = `${dataset}:${chosen.dataPath}:${id}:${fast ? 'f' : 'l'}`;
  const hit = damageCache.get(cacheKey);
  if (hit && Date.now() - hit.at < STATS_CACHE_MS) return hit.value;

  const [{ value }, champRes] = await Promise.all([
    getDataFile(`champion-details/${id}.json`, dataset, chosen, { fast }),
    getResourceFile('champions', 'zh-CN', chosen, { fast }).catch(() => ({ value: {} })),
  ]);
  const meta = champRes.value?.[String(id)] ?? {};
  const stats = value?.champion?.stats ?? {};
  const physical = Number(stats.physicalDamageToChampions ?? 0);
  const magic = Number(stats.magicDamageToChampions ?? 0);
  const trueDamage = Number(stats.trueDamageToChampions ?? 0);
  const totalDamage = physical + magic + trueDamage;
  const adShare = totalDamage ? physical / totalDamage : 0;
  const apShare = totalDamage ? magic / totalDamage : 0;
  const duration = Number(stats.gameDuration ?? 0);
  const profile = {
    id: Number(id),
    fromRealStats: totalDamage > 0,
    totalDamage: Math.round(totalDamage),
    dpm: duration > 60 ? Math.round(totalDamage / (duration / 60)) : 0,
    damageType: resolveDamageType(meta, adShare, apShare, totalDamage),
    adShare: Math.round(adShare * 100),
    apShare: Math.round(apShare * 100),
    // Diagnostic only, never used to count frontliners.
    damageTaken: Number(stats.damageTaken ?? 0),
    damageSelfMitigated: Number(stats.damageSelfMitigated ?? 0),
    ccSeconds: Math.round(Number(stats.timeCcingOthers ?? 0)),
    healShield: Math.round(Number(stats.healsOnTeammates ?? 0) + Number(stats.damageShieldedOnTeammates ?? 0)),
    winRate: pct(value?.champion?.stats?.winRate ?? null),
    kda: Number(stats.kda ?? 0),
    duration,
  };
  damageCache.set(cacheKey, { value: profile, at: Date.now() });
  if (damageCache.size > 600) {
    const oldest = [...damageCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) damageCache.delete(oldest[0]);
  }
  return profile;
}

async function loadProfiles(ids, dataset, version, concurrency = 5, { fast = false } = {}) {
  const out = {};
  const unique = [...new Set((ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  let cursor = 0;
  async function worker() {
    while (cursor < unique.length) {
      const index = cursor++;
      const id = unique[index];
      try {
        out[String(id)] = await getChampionProfile(id, dataset, version, { fast });
      } catch {
        out[String(id)] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  return out;
}

function inferRoleProfile(roles) {
  const set = new Set((roles || []).map(String));
  const type = set.has('Mage') ? 'AP' : (set.has('Marksman') || set.has('Fighter') || set.has('Assassin')) ? 'AD' : '未知';
  return {
    damageType: type,
    frontlineScore: set.has('Tank') ? 6 : set.has('Fighter') ? 3 : 0,
    ccSeconds: set.has('Support') ? 3 : 0,
    healShield: set.has('Support') ? 10 : 0,
  };
}

function buildTeamAnalysis(teamIds, candidateIds, profiles, championRowsById, localChampionId, external = {}) {
  const { dataset = 'high', aramHex = null, opgg = null, teammatesOnly = false } = external;
  const rowById = new Map((championRowsById || []).map((row) => [row.id, row]));
  const local = Number(localChampionId) > 0 ? [Number(localChampionId)] : [];
  const analyzedIds = teammatesOnly
    ? [...new Set((teamIds || []).map(Number).filter((id) => id > 0))].slice(0, 4)
    : [...new Set([
      ...(teamIds || []).map(Number).filter((id) => id > 0 && id !== Number(localChampionId || -1)),
      ...local,
    ])];

  const summary = { ad: 0, ap: 0, hybrid: 0, adCarry: 0, apCarry: 0, frontline: 0, cc: 0, protect: 0, players: [] };
  for (const id of analyzedIds) {
    const meta = rowById.get(id) ?? {};
    const slug = normalizeChampSlug(meta);
    const p = { ...(profiles?.[String(id)] ?? inferRoleProfile(meta.roles)), ...classifyFrontline(meta) };
    const role = (!teammatesOnly && id === Number(localChampionId)) ? '你' : '队友';
    const hasProtect = isHeroProtect(slug, p);
    const hasCc = isHeroCc(p);
    const isLowDpsUtility = PURE_UTILITY_SLUGS.has(slug)
      || (p.fromRealStats && p.dpm > 0 && p.dpm < 1050 && (hasProtect || p.frontlineScore >= 4));
    const tacticalRole = classifyTacticalRole(meta, p, hasProtect, hasCc, isLowDpsUtility);

    if (p.damageType === 'AD') {
      summary.ad++;
      if (!isLowDpsUtility) summary.adCarry++;
    } else if (p.damageType === 'AP') {
      summary.ap++;
      if (!isLowDpsUtility) summary.apCarry++;
    } else {
      summary.hybrid++;
      if (!isLowDpsUtility && (p.adShare || 0) >= 40) summary.adCarry++;
      if (!isLowDpsUtility && (p.apShare || 0) >= 40) summary.apCarry++;
    }
    if (p.frontlineScore >= 4) summary.frontline++;
    if (hasCc) summary.cc++;
    if (hasProtect) summary.protect++;

    summary.players.push({
      id,
      name: meta.name ?? championName(null, id),
      icon: meta.icon ?? '',
      role,
      winRate: meta.winRate ?? null,
      tier: meta.tier ?? '',
      damageType: p.damageType,
      frontlineScore: p.frontlineScore,
      frontlineRole: p.frontlineRole,
      frontlineBasis: p.frontlineBasis,
      tacticalRole,
      hasProtect,
      hasCc,
      isLowDpsUtility,
      ccSeconds: p.ccSeconds,
      healShield: p.healShield,
    });
  }

  const effectiveAd = teammatesOnly ? summary.adCarry : summary.ad;
  const effectiveAp = teammatesOnly ? summary.apCarry : summary.ap;
  const notes = [];
  const fillSuggestions = [];
  if (teammatesOnly && analyzedIds.length === 0) {
    notes.push('暂未读取到其余 4 名队友（本面板仅检测队友阵容，不再计入你当前查看或选中的英雄）');
  } else {
    if (summary.frontline < 1) {
      notes.push('队友缺少稳定前排 / 开团，建议你优先补坦克或重装战士');
      fillSuggestions.push({ tag: '急需前排开团', type: 'warn', detail: '队友中无稳定坦克或半肉前排' });
    }
    if (effectiveAp < 1) {
      notes.push('队友缺少主力 AP 输出，对面纯堆护甲会很难处理');
      fillSuggestions.push({ tag: '建议补主力 AP', type: 'indigo', detail: '辅助/纯坦的魔法伤害不计入主力 AP' });
    }
    if (effectiveAd < 1) {
      notes.push('队友缺少主力 AD 输出，对面纯堆魔抗会很难处理');
      fillSuggestions.push({ tag: '建议补主力 AD', type: 'rose', detail: '队友缺乏稳定物理持续输出' });
    }
    if (summary.protect < 1) {
      notes.push('队友缺少治疗 / 护盾 / 保排能力，可选软辅或守护型前排');
      fillSuggestions.push({ tag: '可补保护/续航', type: 'mint', detail: '队友缺乏有效治疗或护盾支持' });
    }
    if (summary.cc < 2) {
      notes.push('队友稳定控制偏少，选人或海克斯建议补硬控与开团手段');
      fillSuggestions.push({ tag: '建议补硬控链', type: 'sky', detail: '队友控制能力不足 2 人' });
    }
    if (effectiveAd >= 3) {
      fillSuggestions.push({ tag: '避免再选 AD', type: 'muted', detail: `队友已有 ${effectiveAd} 名主力 AD` });
    }
    if (effectiveAp >= 3) {
      fillSuggestions.push({ tag: '避免再选 AP', type: 'muted', detail: `队友已有 ${effectiveAp} 名主力 AP` });
    }
    if (!notes.length) {
      notes.push('队友已具备前排、伤害与保护框架；优先选自己最熟、当前分段胜率最高的英雄');
      fillSuggestions.push({ tag: '阵容均衡·选高胜率', type: 'mint', detail: '可自由选择强势位或绝活英雄' });
    }
  }

  const teamAverage = analyzedIds.length
    ? analyzedIds.reduce((sum, id) => sum + (Number(rowById.get(id)?.winRate) || 0), 0) / analyzedIds.length
    : 0;

  // Evaluate candidate replacements strictly against the OTHER teammates.
  const otherPlayers = teammatesOnly
    ? summary.players
    : summary.players.filter((player) => player.id !== Number(localChampionId));
  const needs = {
    frontline: otherPlayers.filter((player) => player.frontlineScore >= 4).length,
    ad: otherPlayers.filter((player) => (teammatesOnly ? (player.damageType === 'AD' && !player.isLowDpsUtility) : player.damageType === 'AD')).length,
    ap: otherPlayers.filter((player) => (teammatesOnly ? (player.damageType === 'AP' && !player.isLowDpsUtility) : player.damageType === 'AP')).length,
    protect: otherPlayers.filter((player) => player.hasProtect).length,
    cc: otherPlayers.filter((player) => player.hasCc).length,
  };
  const teammateSet = new Set(teammatesOnly ? analyzedIds : []);
  const candidates = [...new Set([...candidateIds, ...local].map(Number).filter((id) => id > 0 && !teammateSet.has(id)))]
    .map((id) => {
      const meta = rowById.get(id) ?? {};
      const slug = normalizeChampSlug(meta);
      const p = { ...(profiles?.[String(id)] ?? inferRoleProfile(meta.roles)), ...classifyFrontline(meta) };
      const cProtect = isHeroProtect(slug, p);
      const cCc = isHeroCc(p);
      const cUtil = PURE_UTILITY_SLUGS.has(slug)
        || (p.fromRealStats && p.dpm > 0 && p.dpm < 1050 && (cProtect || p.frontlineScore >= 4));
      const winRate = Number(meta.winRate) || 0;
      const sample = Number(meta.sampleCount) || 0;
      const confidence = Math.min(0.012, sample / 15000 * 0.001);
      let bonus = tierBonus(meta.tier);
      const reasons = [];

      if (!meta.roles) reasons.push('候选英雄不在全量排行内，按原始胜率提示');

      if (!teammatesOnly || analyzedIds.length > 0) {
        if (needs.frontline < 1 && p.frontlineScore >= 4) { bonus += 0.008; reasons.push('补前排'); }
        if (needs.frontline < 1 && p.frontlineScore < 4) { bonus -= 0.008; reasons.push('换入后仍缺前排'); }
        if (needs.ap < 1 && p.damageType === 'AP' && !cUtil) { bonus += 0.007; reasons.push('补 AP'); }
        if (needs.ad < 1 && p.damageType === 'AD' && !cUtil) { bonus += 0.007; reasons.push('补 AD'); }
        if (needs.ap >= 3 && p.damageType === 'AP' && !cUtil) { bonus -= 0.005; reasons.push('避免 AP 溢出'); }
        if (needs.ad >= 3 && p.damageType === 'AD' && !cUtil) { bonus -= 0.005; reasons.push('避免 AD 溢出'); }
        if (needs.protect < 1 && cProtect) { bonus += 0.006; reasons.push('补保护'); }
        if (needs.cc < 2 && cCc) { bonus += 0.006; reasons.push('补控制'); }
      }

      const samplePenalty = sample < 2000 ? -0.006 : 0;
      if (samplePenalty < 0) reasons.push('样本较低，提示谨慎');
      const fusion = fuseChampionSignal({
        championId: id,
        baseWinRateRatio: winRate / 100,
        baseSampleCount: sample,
        dataset,
        aramHex,
        opgg,
      });
      if (fusion.aramHex) reasons.push(`AramHex ${fusion.aramHex.winRate.toFixed(1)}%`);
      if (fusion.opgg) reasons.push(`OP.GG T${fusion.opgg.tier}${fusion.opgg.downweightedForHigh ? '(降权)' : ''}`);
      const score = winRate / 100 + bonus + confidence + samplePenalty + fusion.delta;
      return {
        id,
        name: meta.name ?? championName(null, id),
        slug: meta.slug,
        roles: meta.roles ?? [],
        tier: meta.tier ?? '',
        winRate,
        pickRate: meta.pickRate ?? null,
        sampleCount: sample,
        score,
        sources: fusion.sources,
        externalReference: (fusion.aramHex || fusion.opgg) ? { aramHex: fusion.aramHex, opgg: fusion.opgg } : null,
        reasons,
      };
    })
    .sort((a, b) => b.score - a.score);

  return {
    teammatesOnly,
    teammateCount: analyzedIds.length,
    teamAverageWinRate: Number(teamAverage.toFixed(2)),
    counts: {
      ad: effectiveAd,
      ap: effectiveAp,
      hybrid: summary.hybrid,
      adCarry: summary.adCarry,
      apCarry: summary.apCarry,
      frontline: summary.frontline,
      cc: summary.cc,
      protect: summary.protect,
      teammateCount: analyzedIds.length,
    },
    frontlineMethod: '仅检测其余 4 名队友；按坦克/半肉战士职责估计前排，并剔除纯辅助/低伤害功能位的主C计数。',
    fillSuggestions,
    notes,
    players: summary.players,
    candidates: candidates.slice(0, 10),
  };
}

function compactAugmentCandidate(row, augments, priorById) {
  const meta = augments?.[String(row.id)] ?? {};
  const suppliedPrior = priorById?.[String(row.id)]?.augmentWinRate ?? row.augmentWinRate;
  const prior = Number.isFinite(suppliedPrior) ? suppliedPrior : 0.5;
  const adjusted = shrinkRate(row.winRate, row.sampleCount, prior, 180);
  return {
    id: Number(row.id),
    slug: meta.slug ?? String(row.id),
    name: meta.name ?? String(row.id),
    rarity: meta.rarity ?? '',
    icon: meta.icon ? assetUrlForAugment(meta.icon) : '',
    tier: row.tier ?? priorById?.[String(row.id)]?.augmentTier ?? '',
    winRate: pct(row.winRate),
    pickRate: pct(row.pickRate),
    sampleCount: row.sampleCount ?? 0,
    // Shrinkage is a ranking input, not a calibrated individual win probability.
    shrunkWinRate: Math.round(adjusted * 10000) / 100,
    score: adjusted,
    synergyBonus: 0,
    reasons: [],
    evidenceScope: 'all-augment-prior',
  };
}

const AUGMENT_ASSET_BASE = { value: '' };
function assetUrlForAugment(asset) {
  return AUGMENT_ASSET_BASE.value ? `${AUGMENT_ASSET_BASE.value}/${asset}` : asset;
}

async function loadAugmentCombos(ids, dataset, version) {
  const combos = new Map();
  const unique = [...new Set((ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  await Promise.all(unique.map(async (id) => {
    try {
      const { value } = await getDataFile(`augment-details/${id}.json`, dataset, version);
      for (const row of value?.combinations ?? []) {
        if (!Array.isArray(row.augmentIds) || row.augmentIds.length !== 2) continue;
        const [a, b] = row.augmentIds.map(Number);
        if (!Number.isFinite(row.winRate)) continue;
        const key = pairKey(a, b);
        if (!combos.has(key)) combos.set(key, {
          winRate: row.winRate, sampleCount: Number(row.sampleCount) || 0, source: '全局搭配',
        });
      }
    } catch {
      // Some augment details are omitted when the sample is too small. That is expected.
    }
  }));
  return combos;
}

function rankAugments(championDetail, options = {}) {
  const {
    stage = 2,
    pickedAugmentIds = [],
    offeredAugmentIds = [],
    augments = {},
    championCombos = [],
    augmentCombos = new Map(),
    items = {},
    allAugmentPriorById = {},
    dataset = 'high',
    championBuilds = {},
    singleBuildsById = {},
    singleItemsById = {},
    championId = null,
    liveItems = [],
    enemyItems = [],
    aramHex = null,
    opgg = null,
  } = options;
  const stageKey = String(stage);
  // A stage is its own statistical population. Never silently replace an empty
  // stage with the champion's all-stage rows (that labels global stats as stage stats).
  const stageRows = championDetail?.augments?.stages?.[stageKey];
  const rows = (Array.isArray(stageRows) ? stageRows : [])
    .filter((row) => !row.availableStages || row.availableStages.includes(Number(stageKey)) || row.stageAgnostic === true);

  const overallRows = championDetail?.augments?.all ?? [];
  const championBaseWinRate = Number.isFinite(championDetail?.champion?.stats?.winRate)
    ? championDetail.champion.stats.winRate
    : 0.5;
  const priorById = { ...allAugmentPriorById };
  const heroSingleRateById = {};
  for (const row of overallRows) {
    priorById[String(row.id)] = {
      augmentWinRate: Number.isFinite(row.augmentWinRate) ? row.augmentWinRate : null,
      augmentTier: row.augmentTier ?? row.tier,
    };
    if (Number.isFinite(row.winRate) && row.winRate > 0 && row.winRate < 1) {
      heroSingleRateById[String(row.id)] = row.winRate;
    }
  }

  for (const row of championCombos ?? []) {
    if (!Array.isArray(row.augmentIds) || row.augmentIds.length !== 2 || !Number.isFinite(row.winRate)) continue;
    const [a, b] = row.augmentIds.map(Number);
    const key = pairKey(a, b);
    if (!augmentCombos.has(key)) augmentCombos.set(key, {
      winRate: row.winRate,
      sampleCount: Number(row.sampleCount) || 0,
      source: '英雄搭配',
    });
  }

  const picked = [...new Set((pickedAugmentIds || []).map(Number).filter((n) => n > 0))];
  const offered = [...new Set((offeredAugmentIds || []).map(Number).filter((n) => n > 0))];

  let candidates = rows.map((row) => ({
    ...compactAugmentCandidate(row, augments, priorById),
    evidenceScope: 'champion-stage',
    globalAugmentPriorWinRate: priorById[String(row.id)]?.augmentWinRate ?? null,
    globalAugmentPriorTier: priorById[String(row.id)]?.augmentTier ?? null,
    hasStageData: Number.isFinite(row.sampleCount) && row.sampleCount > 0 && Number.isFinite(row.winRate) && row.winRate >= 0 && row.winRate <= 1,
    stageAvailable: true,
  }));

  // Keep real offered names visible even if this champion/stage has no sample,
  // but do not borrow all-stage/global win rates or fabricate a 50% score.
  const seen = new Set(candidates.map((candidate) => candidate.id));
  for (const id of offered) {
    if (seen.has(id)) continue;
    const overall = overallRows.find((row) => Number(row.id) === id);
    const metadata = augments?.[String(id)] ?? {};
    const stageAvailable = overall?.stageAgnostic === true || !Array.isArray(overall?.availableStages)
      || overall.availableStages.includes(Number(stageKey));
    const realStageRow = stageAvailable ? (stageRows ?? []).find((row) => Number(row.id) === id) : null;
    const candidate = realStageRow
      ? { ...compactAugmentCandidate(realStageRow, augments, priorById), hasStageData: stageAvailable && Number(realStageRow.sampleCount) > 0, stageAvailable, evidenceScope: 'champion-stage' }
      : {
        id, slug: metadata.slug ?? String(id), name: metadata.name ?? `海克斯 ${id}`,
        rarity: metadata.rarity ?? '', icon: metadata.icon ? assetUrlForAugment(metadata.icon) : '',
        tier: '', winRate: null, pickRate: null, sampleCount: 0,
        shrunkWinRate: null, score: null, rankingScore: null, synergyBonus: 0,
        hasStageData: false, stageAvailable, evidenceScope: stageAvailable ? 'no-champion-stage-sample' : 'not-available-in-stage', reasons: [], itemBuild: null,
      };
    candidate.offered = true;
    candidate.reasons = [stageAvailable
      ? '该英雄此阶段样本不足，不参与胜率排序'
      : `此海克斯不在第 ${stageKey} 阶段的可用列表`];
    candidates.push(candidate);
    seen.add(id);
  }

  // The general route is identical across candidates in one request.
  const commonBuild = buildFromArchetypes(championBuilds?.archetypes ?? [], items, { championId });
  const baseItemMapForSpecial = new Map(
    (championDetail?.items?.filtered?.all ?? []).map((row) => [Number(row?.id), row]),
  );
  const attachSpecial = (cand) => {
    const meta = augments?.[String(cand.id)] ?? {};
    const advisory = getSpecialAugmentAdvisory(
      cand.id,
      meta,
      items,
      singleItemsById?.[String(cand.id)] ?? null,
      baseItemMapForSpecial,
      assetUrlForItem,
    );
    if (advisory) {
      cand.specialAdvisory = advisory;
      if (cand.itemBuild && typeof cand.itemBuild === 'object') {
        cand.itemBuild = {
          ...cand.itemBuild,
          specialAugmentBuilds: [advisory],
        };
      }
    }
  };

  for (const candidate of candidates) {
    candidate.tier = candidate.tier || (candidate.hasStageData ? priorById[String(candidate.id)]?.augmentTier : '') || '';
    candidate.synergyBonus = 0;
    candidate.reasons ??= [];
    if (offered.includes(candidate.id)) candidate.offered = true;
    if (!candidate.hasStageData) {
      const ext = fuseAugmentSignals({
        augmentId: candidate.id,
        baseScore: null,
        baseSampleCount: 0,
        baseChampionWinRate: championBaseWinRate,
        dataset,
        hasStageData: false,
        aramHex,
        opgg,
      });
      candidate.score = null;
      candidate.rankingScore = null;
      candidate.shrunkWinRate = null;
      candidate.winRate = null;
      candidate.pickRate = null;
      candidate.sources = [];
      candidate.externalReference = ext.externalReference;
      if (ext.fusionNote) candidate.reasons.push(ext.fusionNote);
      candidate.itemBuild = buildForAugment(candidate.id, championBuilds, singleBuildsById, items, championId, commonBuild);
      attachSpecial(candidate);
      continue;
    }
    candidate.reasons = [];
    if (offered.includes(candidate.id)) candidate.reasons.push(offered.length >= 4 ? '当前四选一' : '当前三选一');
    for (const pickedId of picked) {
      if (pickedId === candidate.id) continue;
      const combo = augmentCombos.get(pairKey(candidate.id, pickedId));
      if (!combo || combo.sampleCount < 200 || !Number.isFinite(combo.winRate)) continue;
      const pickedName = augmentName(augments, pickedId);
      if (combo.source === '全局搭配') {
        const candidateWin = candidate.globalAugmentPriorWinRate;
        const pickedWin = priorById[String(pickedId)]?.augmentWinRate;
        if (!Number.isFinite(candidateWin) || !Number.isFinite(pickedWin)) continue;
        const expected = (candidateWin + pickedWin) / 2;
        const delta = combo.winRate - expected;
        const weight = Math.min(1, combo.sampleCount / 1200);
        const contribution = Math.max(-0.015, Math.min(0.022, delta * 0.38 * weight));
        candidate.score += contribution;
        candidate.synergyBonus += contribution;
        if (contribution > 0.002) candidate.reasons.push(`与 ${pickedName} 的全局组合样本 ${combo.sampleCount}，胜率 ${Math.round(combo.winRate * 1000) / 10}%`);
        else if (contribution < -0.002) candidate.reasons.push(`与 ${pickedName} 的全局组合收益偏低，样本 ${combo.sampleCount}`);
      } else if (combo.source === '英雄搭配') {
        // Log-odds independent baseline using ONLY same-hero marginals (never mix with global baselines).
        const candHeroWin = heroSingleRateById[String(candidate.id)];
        const pickHeroWin = heroSingleRateById[String(pickedId)];
        if (!Number.isFinite(candHeroWin) || !Number.isFinite(pickHeroWin)) continue;
        const base = Math.max(0.05, Math.min(0.95, championBaseWinRate));
        const logit = (p) => Math.log(Math.max(0.001, Math.min(0.999, p)) / (1 - Math.max(0.001, Math.min(0.999, p))));
        const sigmoid = (x) => 1 / (1 + Math.exp(-x));
        const expected = sigmoid(logit(candHeroWin) + logit(pickHeroWin) - logit(base));
        const delta = combo.winRate - expected;
        const weight = Math.min(1, combo.sampleCount / 800);
        const contribution = Math.max(-0.018, Math.min(0.026, delta * 0.48 * weight));
        candidate.score += contribution;
        candidate.synergyBonus += contribution;
        if (contribution > 0.002) candidate.reasons.push(`与 ${pickedName} 的英雄组合样本 ${combo.sampleCount}，胜率 ${Math.round(combo.winRate * 1000) / 10}%`);
        else if (contribution < -0.002) candidate.reasons.push(`与 ${pickedName} 的英雄组合收益偏低，样本 ${combo.sampleCount}`);
      }
    }

    const fusion = fuseAugmentSignals({
      augmentId: candidate.id,
      baseScore: candidate.score,
      baseSampleCount: candidate.sampleCount,
      baseChampionWinRate: championBaseWinRate,
      dataset,
      hasStageData: true,
      aramHex,
      opgg,
    });
    candidate.score = Number.isFinite(fusion.fusedScore) ? fusion.fusedScore : candidate.score;
    candidate.sources = fusion.sources;
    candidate.fusionDelta = fusion.fusionDelta;
    candidate.externalReference = fusion.externalReference;
    if (fusion.fusionNote) candidate.reasons.push(fusion.fusionNote);

    // Keep the numeric value labelled as a ranking score, not a calibrated probability.
    candidate.score = Math.round(candidate.score * 10000) / 10000;
    candidate.rankingScore = Math.round(candidate.score * 10000) / 100;
    candidate.reasons.push('排序分是启发式比较分，不是胜率概率。');
    if (candidate.sampleCount < 200) candidate.reasons.push('英雄-阶段样本不足 200，低样本仅供参考。');
    else if (candidate.sampleCount < 600) candidate.reasons.push('英雄-阶段样本较少（<600），谨慎比较。');
    candidate.itemBuild = buildForAugment(candidate.id, championBuilds, singleBuildsById, items, championId, commonBuild);
    if (candidate.itemBuild.augmentSpecific) candidate.itemBuild.source = `海克斯 · ${augmentName(augments, candidate.id)}`;
    attachSpecial(candidate);
  }

  // Compute transmute pool expected value & worth-it verdict AFTER synergy + multi-source fusion.
  const stageCandidatesById = new Map(candidates.map((c) => [Number(c.id), c]));
  const overallRowsById = new Map(overallRows.map((r) => [Number(r.id), r]));
  for (const candidate of candidates) {
    const def = getTransmuteDefinition(candidate.id, augments?.[String(candidate.id)] ?? {});
    if (!def) continue;
    const analysis = evaluateTransmutePool({
      candidate,
      def,
      stageCandidatesById,
      overallRowsById,
      augments,
      pickedIds: picked,
      offeredIds: offered,
      stage: Number(stageKey),
      championBaseWinRate,
    });
    if (!analysis) continue;
    candidate.transmuteAnalysis = analysis;
    if (candidate.hasStageData && analysis.effectiveScore !== null && def.mode !== 'bonus') {
      candidate.score = Math.round(analysis.effectiveScore * 10000) / 10000;
      candidate.rankingScore = Math.round(candidate.score * 10000) / 100;
    }
    candidate.reasons = [`🎲 ${analysis.summary}`, ...(candidate.reasons || [])];
  }

  candidates.sort((a, b) => {
    const aOffered = offered.includes(a.id) ? 1 : 0;
    const bOffered = offered.includes(b.id) ? 1 : 0;
    if (aOffered !== bOffered) return bOffered - aOffered;
    if (Boolean(a.hasStageData) !== Boolean(b.hasStageData)) return a.hasStageData ? -1 : 1;
    return (Number(b.score) || 0) - (Number(a.score) || 0);
  });

  // Multi-augment driven build synthesizer (evaluates ALL picked augments + live inventory).
  const selectedId = picked.at(-1) ?? null;
  const selectedName = selectedId ? augmentName(augments, selectedId) : '';
  const externalBuilds = {
    aramHexCoreBuilds: aramHex?.available ? aramHex.coreBuilds : [],
    aramHexAugmentItems: aramHex?.available ? aramHex.augmentItems : {},
    opggCoreBuilds: opgg?.available ? opgg.build?.coreBuilds : [],
    opggBoots: opgg?.available ? opgg.build?.boots : [],
  };
  const synthesized = synthesizeAugmentDrivenBuild({
    championId,
    pickedAugmentIds: picked,
    championBuilds,
    singleBuildsById,
    singleItemsById,
    championItemsAll: championDetail?.items?.filtered?.all ?? [],
    championAugments: overallRows,
    liveItems,
    enemyItems,
    augments,
    items,
    externalBuilds,
    championWinRate: championBaseWinRate,
    archetypeLabel,
    assetUrlForItem,
  });
  const liveInventory = liveItems?.length
    ? reconcileWithLiveInventory(synthesized, liveItems, items, championId, assetUrlForItem)
    : null;
  const selectedBuild = liveInventory ? {
    ...synthesized, liveInventory,
    recommendedItems: liveInventory.remainingSlots
      ? [
          ...liveInventory.nextItems.map((item, index) => {
            const stat = synthesized.recommendedItems.find(i => i.id === item.id);
            return {
              ...item, ...stat,
              badge: index ? '待购 ' + (index + 1) : '下一件',
              reason: [...new Set([item.reason, item.driverReason, stat?.reason].filter(Boolean))].join(' · '),
            };
          }),
          ...synthesized.recommendedItems.filter(i => !liveInventory.excludedIds.includes(i.id)
            && !liveInventory.nextItems.some(n => n.id === i.id)),
        ].slice(0, 14)
      : [],
  } : synthesized;

  const recommendable = candidates.filter((candidate) => candidate.hasStageData !== false && candidate.stageAvailable !== false);
  const unpickedRecommendable = recommendable.filter((candidate) => !picked.includes(candidate.id));
  const recommended = offered.length
    ? candidates.filter((candidate) => offered.includes(candidate.id))
    : unpickedRecommendable.slice(0, 8);
  const recommendedByRarity = {
    prismatic: unpickedRecommendable.filter((candidate) => candidate.rarity === 'prismatic').slice(0, 16),
    gold: unpickedRecommendable.filter((candidate) => candidate.rarity === 'gold').slice(0, 16),
    silver: unpickedRecommendable.filter((candidate) => candidate.rarity === 'silver').slice(0, 16),
  };

  return {
    dataset,
    stage: Number(stageKey),
    pickedAugmentIds: picked,
    offeredAugmentIds: offered,
    stageHasData: candidates.some((candidate) => candidate.hasStageData),
    recommended,
    recommendedByRarity,
    selectedAugmentId: selectedId,
    selectedAugmentName: selectedName,
    selectedBuild,
    multiSource: buildMultiSourceSummary({ dataset, aramHex, opgg }),
  };
}

function mapBuildItem(id, items, row = null) {
  const number = Number(id);
  return {
    id: number,
    name: itemName(items, number),
    icon: items?.[String(number)]?.icon ? assetUrlForItem(items[String(number)].icon) : '',
    ...(row ? { winRate: pct(row.winRate), pickRate: pct(row.pickRate), sampleCount: row.sampleCount } : {}),
  };
}

function buildFromArchetypes(archetypes, items, options = {}) {
  const selected = selectBuildRoute(archetypes, options);
  const { archetype, profile, route } = selected;
  const starter = selected.starters[0];
  const ids = rows => [...new Set((rows ?? []).map(item => normalizeToPurchasableId(item?.id, items)).filter(Boolean))];
  const purchaseOrder = ids(route?.purchaseOrder);
  const later = new Map();
  for (const row of selected.laterItems) {
    const id = normalizeToPurchasableId(row?.item?.id ?? row?.id, items);
    if (id && !purchaseOrder.includes(id) && !later.has(id)) later.set(id, mapBuildItem(id, items, row));
  }
  return {
    coreItems: purchaseOrder.map(id => mapBuildItem(id, items)),
    starters: (starter?.items ?? []).map((item) => mapBuildItem(item.id, items, starter)),
    boots: selected.boots.filter(row => isShopPurchasableBoot(row?.item?.id ?? row?.id, items, options.championId))
      .map(row => mapBuildItem(row?.item?.id ?? row?.id, items, row)),
    laterItems: [...later.values()],
    purchaseOrder,
    route: route ? { sampleCount: route.sampleCount, winRate: pct(route.winRate), pickRate: pct(route.pickRate) } : null,
    profile: profile ? { sampleCount: profile.sampleCount, winRate: pct(profile.winRate), pickRate: pct(profile.pickRate), routeCoverageRate: profile.routeCoverageRate ?? null } : null,
    archetypeKey: archetype?.key ?? '',
    selectionNote: selected.selectionNote,
    hasRoute: Boolean(route),
  };
}

function buildForAugment(augmentId, championBuilds, singleBuildsById, items, championId, commonBuild) {
  const generalArchetypes = championBuilds?.archetypes ?? [];
  const general = commonBuild ?? buildFromArchetypes(generalArchetypes, items, { championId });
  if (augmentId == null) {
    const archetype = selectBuildRoute(generalArchetypes)?.archetype;
    return {
      source: '英雄通用', augmentSpecific: false,
      archetype: archetypeLabel(general.archetypeKey),
      winRate: general.route?.winRate ?? general.profile?.winRate ?? pct(archetype?.winRate),
      pickRate: general.route?.pickRate ?? general.profile?.pickRate ?? pct(archetype?.pickRate),
      sampleCount: general.route?.sampleCount ?? general.profile?.sampleCount ?? archetype?.sampleCount ?? 0,
      ...general,
    };
  }

  const specificArchetypes = singleBuildsById?.[String(augmentId)]?.archetypes ?? [];
  const generalPrior = general.route?.winRate ?? general.profile?.winRate;
  const specific = buildFromArchetypes(specificArchetypes, items, {
    championId,
    prior: Number.isFinite(generalPrior) ? generalPrior / 100 : 0.5,
  });
  if (specific.hasRoute) {
    const archetype = selectBuildRoute(specificArchetypes)?.archetype;
    return {
      source: `海克斯 ${augmentId}`, augmentSpecific: true,
      archetype: archetypeLabel(specific.archetypeKey),
      winRate: specific.route?.winRate,
      pickRate: specific.route?.pickRate,
      sampleCount: specific.route?.sampleCount ?? 0,
      ...specific,
    };
  }

  const archetype = selectBuildRoute(generalArchetypes)?.archetype;
  return {
    source: '英雄通用', augmentSpecific: false,
    archetype: archetypeLabel(archetype?.key),
    winRate: general.route?.winRate ?? general.profile?.winRate ?? pct(archetype?.winRate),
    pickRate: general.route?.pickRate ?? general.profile?.pickRate ?? pct(archetype?.pickRate),
    sampleCount: general.route?.sampleCount ?? general.profile?.sampleCount ?? archetype?.sampleCount ?? 0,
    ...general,
    selectionNote: specific.selectionNote.includes('没有样本数')
      ? `该海克斯没有足够的单独构筑样本；改显示英雄通用构筑。${general.selectionNote}`
      : `该海克斯样本不足以给出具体购买路线；改显示英雄通用构筑。${general.selectionNote}`,
  };
}

function summarizeArchetypeBuild(arch, items, options = {}) {
  const {
    championBaseWinRate = 0.5,
    totalSamples = 0,
    championItemsAll = [],
    championId = null,
  } = options;
  const build = buildFromArchetypes(arch ? [arch] : [], items, { championId });
  const sampleCount = Number(build.route?.sampleCount) || Number(build.profile?.sampleCount) || Number(arch?.sampleCount) || 0;
  const archetypeSampleCount = Number(arch?.sampleCount) || Number(build.profile?.sampleCount) || sampleCount;
  const winRatePct = build.route?.winRate ?? build.profile?.winRate ?? pct(arch?.winRate);
  const winRateRatio = typeof winRatePct === 'number' && Number.isFinite(winRatePct) ? winRatePct / 100 : championBaseWinRate;
  const breadthShare = totalSamples > 0 ? archetypeSampleCount / totalSamples : (Number(arch?.pickRate) || 0);
  const archetypeShare = totalSamples > 0 ? pct(archetypeSampleCount / totalSamples) : pct(arch?.pickRate);
  const shrunkWr = shrinkRate(winRateRatio, archetypeSampleCount, championBaseWinRate, 500);
  const compositeScore = Math.round((shrunkWr + 0.045 * Math.sqrt(Math.max(0, Math.min(1, breadthShare)))) * 10000) / 100;
  const synthesized = synthesizeAugmentDrivenBuild({
    championId,
    pickedAugmentIds: [],
    championBuilds: { archetypes: arch ? [arch] : [] },
    singleBuildsById: {},
    singleItemsById: {},
    championItemsAll,
    augments: {},
    items,
    externalBuilds: {},
    championWinRate: championBaseWinRate,
    archetypeLabel,
    assetUrlForItem,
  });
  const fullBuildOrder = synthesized?.fullBuildOrder?.length ? synthesized.fullBuildOrder : [];
  return {
    ...build,
    key: arch?.key ?? '',
    keyLabel: archetypeLabel(arch?.key),
    winRate: winRatePct,
    pickRate: build.route?.pickRate ?? build.profile?.pickRate ?? pct(arch?.pickRate),
    sampleCount,
    archetypeSampleCount,
    archetypeShare,
    compositeScore,
    fullBuildOrder,
    build: {
      ...build,
      fullBuildOrder,
      source: '英雄通用',
      archetype: archetypeLabel(arch?.key),
      winRate: winRatePct,
      sampleCount,
      archetypeShare,
      compositeScore,
    },
  };
}

function assetUrlForItem(asset) {
  return AUGMENT_ASSET_BASE.value ? `${AUGMENT_ASSET_BASE.value}/${asset}` : asset;
}

async function resolveChampionId(raw, version) {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (/^\d+$/.test(value)) return Number(value);
  const { value: champions } = await getResourceFile('champions', 'zh-CN', version);
  const lower = value.toLowerCase();
  const found = Object.entries(champions).find(([, meta]) =>
    (meta.slug || '').toLowerCase() === lower || (meta.riotId || '').toLowerCase() === lower || (meta.name || '') === value,
  );
  if (!found) throw new Error(`找不到英雄：${raw}`);
  return Number(found[0]);
}

function normalizeIds(value) {
  const list = Array.isArray(value) ? value : value == null ? [] : [value];
  return [...new Set(list.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
}

async function recommend(params = {}) {
  const fast = Boolean(params.fast);
  const dataset = params.dataset === 'all' ? 'all' : 'high';
  // Pin the exact publication for the entire recommendation, even if the index updates mid-request.
  const version = await resolveVersion(params.version || undefined, { fast });
  const stage = Math.min(4, Math.max(1, Number(params.stage) || 1));
  const [championRowsResult, championResourceResult] = await Promise.all([
    getDataFile('champion-rankings.json', dataset, version, { fast }),
    getResourceFile('champions', 'zh-CN', version, { fast }),
  ]);
  const chosen = championRowsResult.chosen;
  let usedOffline = Boolean(fast || version.__offlineFallback || championRowsResult.offline || championResourceResult.offline);
  let offlineFallback = Boolean(!fast && (version.__offlineFallback || championRowsResult.offlineFallback || championResourceResult.offlineFallback));
  AUGMENT_ASSET_BASE.value = DATA_BASE;

  const championRows = (championRowsResult.value?.rows ?? []).map((row) => compactChampionRow(row, championResourceResult.value));

  const live = !fast && params.useLive !== false ? await readLiveState().catch(() => null) : null;
  const candidateIds = normalizeIds(params.candidates ?? params.candidateChampionIds).length
    ? normalizeIds(params.candidates ?? params.candidateChampionIds)
    : (live?.candidates ?? []).map((x) => x.id);
  const effectiveCandidates = candidateIds.length ? candidateIds : championRows.slice(0, 12).map((row) => row.id);
  const teamIds = normalizeIds(params.team ?? params.teamChampionIds).length
    ? normalizeIds(params.team ?? params.teamChampionIds)
    : (live?.team ?? []).filter((x) => !x.isLocal).map((x) => x.championId).filter(Boolean);
  const currentChampionId = normalizeIds([params.currentChampionId]).length
    ? normalizeIds([params.currentChampionId])[0]
    : (live?.currentChampionId ?? null);
  const offeredIds = normalizeIds(params.offeredAugmentIds);
  const pickedIds = normalizeIds(params.pickedAugmentIds);
  const liveItems = Array.isArray(params.liveItems)
    ? params.liveItems
    : (Number(live?.currentChampionId) === Number(currentChampionId) && Array.isArray(live?.localItems) ? live.localItems : []);
  const enemyItems = Array.isArray(params.enemyItems) ? params.enemyItems
    : Number(live?.currentChampionId) === Number(currentChampionId)
      ? (live.enemy ?? []).map(p => p.items ?? []) : [];
  const currentMeta = currentChampionId ? championResourceResult.value?.[String(currentChampionId)] ?? {} : null;
  const currentSlug = currentMeta?.slug || currentMeta?.riotId || null;

  // Fetch AramHex (tier-matched) & OP.GG (global all-rank) in parallel only in online mode.
  const [aramHex, opgg] = fast
    ? [null, null]
    : await Promise.all([
      loadAramHexBundle({ dataset, championId: currentChampionId, includeBuilds: Boolean(currentChampionId) }).catch(() => null),
      loadOpggBundle({ championSlug: currentSlug, includeTierList: true, includeAugments: Boolean(currentSlug), includeBuild: Boolean(currentSlug) }).catch(() => null),
    ]);

  const analysisIds = [...effectiveCandidates, ...teamIds, ...(currentChampionId ? [currentChampionId] : [])];
  const profiles = await loadProfiles(analysisIds, dataset, version, fast ? 12 : 5, { fast });
  const championAnalysis = buildTeamAnalysis(
    teamIds,
    effectiveCandidates,
    profiles,
    championRows,
    currentChampionId,
    { dataset, aramHex, opgg, teammatesOnly: true },
  );

  let augmentResult = null;
  let guideResult = null;
  if (currentChampionId) {
    const [detail, augmentsResource, itemsResource, summonerSpellsResource] = await Promise.all([
      getDataFile(`champion-details/${currentChampionId}.json`, dataset, version, { fast }),
      getResourceFile('augments', 'zh-CN', version, { fast }),
      getResourceFile('items', 'zh-CN', version, { fast }),
      getResourceFile('summoner-spells', 'zh-CN', version, { fast }),
    ]);
    if (detail.offline) usedOffline = true;
    if (detail.offlineFallback) offlineFallback = true;
    // Lazy-load 3.66MB single-augments.json ONLY when player has picked/offered/previewed an augment (and not in fast mode).
    const needSingle = !fast && !detail.offline && (pickedIds.length > 0 || offeredIds.length > 0 || Boolean(params.augmentId));
    let singleError = null;
    const single = needSingle
      ? await getDataFile(`champion-details/${currentChampionId}-single-augments.json`, dataset, version)
        .catch((error) => { singleError = error.message; return null; })
      : null;
    const comboMap = fast ? new Map() : await loadAugmentCombos(pickedIds, dataset, version);
    const priorById = {};
    for (const row of detail.value?.augments?.all ?? []) {
      priorById[String(row.id)] = {
        augmentWinRate: Number.isFinite(row.augmentWinRate) ? row.augmentWinRate : null,
        augmentTier: row.augmentTier ?? row.tier,
      };
    }
    const singleBuildsById = Object.fromEntries(
      (single?.value?.builds ?? []).map((row) => [String(row.augmentId), { archetypes: row.archetypes ?? [] }]),
    );
    // Use same-publication conditional data even before the online request
    // finishes. Do not mix rank bands or carry old links across patches.
    let localEvidence = detail.value?.itemEvidence;
    if (!localEvidence && !single) {
      const local = await activeOfflineStore.readOfflineDataFile('champion-details/' + currentChampionId + '.json', dataset);
      if (local && local.chosen.dataPath === detail.chosen.dataPath) localEvidence = local.value.itemEvidence;
    }
    const singleItemsById = single?.value?.items?.length ? Object.fromEntries(
      single.value.items.map((row) => [String(row.augmentId), row]),
    ) : localEvidence ?? {};
    const championBuilds = { archetypes: detail.value?.builds?.filtered?.archetypes ?? [] };
    augmentResult = rankAugments(detail.value, {
      stage,
      pickedAugmentIds: pickedIds,
      offeredAugmentIds: offeredIds,
      augments: augmentsResource.value,
      championCombos: detail.value?.augmentCombinations ?? [],
      augmentCombos: comboMap,
      items: itemsResource.value,
      allAugmentPriorById: priorById,
      dataset,
      championBuilds,
      singleBuildsById,
      singleItemsById,
      championId: currentChampionId,
      liveItems,
      enemyItems,
      aramHex,
      opgg,
    });
    augmentResult.singleBuildDataAvailable = Boolean(single);
    augmentResult.dataWarnings = singleError ? ['单海克斯出装数据请求失败，已退回同分段英雄通用构筑；没有改用全分段。'] : [];

    const guideMeta = championResourceResult.value?.[String(currentChampionId)] ?? {};
    const standardBuild = synthesizeAugmentDrivenBuild({
      championId: currentChampionId,
      pickedAugmentIds: [],
      championBuilds,
      singleBuildsById: {},
      singleItemsById,
      championItemsAll: detail.value?.items?.filtered?.all ?? [],
      championAugments: detail.value?.augments?.all ?? [],
      augments: augmentsResource.value,
      items: itemsResource.value,
      externalBuilds: {
        aramHexCoreBuilds: aramHex?.available ? aramHex.coreBuilds : [],
        opggCoreBuilds: opgg?.available ? opgg.build?.coreBuilds : [],
        opggBoots: opgg?.available ? opgg.build?.boots : [],
      },
      championWinRate: detail.value?.champion?.stats?.winRate ?? 0.5,
      archetypeLabel,
      assetUrlForItem,
    });
    const rawSummoners = detail.value?.summoners ?? [];
    const filteredSummoners = rawSummoners.filter((row) => (Number(row.sampleCount) || 0) >= 30);
    const rankedSummoners = (filteredSummoners.length ? filteredSummoners : rawSummoners)
      .slice()
      .sort((a, b) => (Number(b.pickRate) || 0) - (Number(a.pickRate) || 0) || (Number(b.winRate) || 0) - (Number(a.winRate) || 0))
      .slice(0, 3)
      .map((row) => ({
        spells: (row.spells ?? []).map((spell) => Number(spell.id)),
        spellNames: (row.spells ?? []).map((spell) => summonerSpellsResource.value?.[String(spell.id)]?.name ?? `技能 ${spell.id}`),
        spellIcons: (row.spells ?? []).map((spell) => assetUrl(chosen, summonerSpellsResource.value?.[String(spell.id)]?.icon)),
        winRate: pct(row.winRate),
        pickRate: pct(row.pickRate),
        sampleCount: row.sampleCount,
      }));
    const rawSkills = detail.value?.skills ?? [];
    const mainstreamSkills = rawSkills.filter((row) => (Number(row.pickRate) || 0) >= 0.05);
    const rankedSkills = (mainstreamSkills.length ? mainstreamSkills : rawSkills)
      .slice()
      .sort((a, b) => (Number(b.pickRate) || 0) - (Number(a.pickRate) || 0) || (Number(b.winRate) || 0) - (Number(a.winRate) || 0))
      .slice(0, 3)
      .map((row) => ({
        ...summarizeSkillOrder(row.order),
        winRate: pct(row.winRate),
        pickRate: pct(row.pickRate),
        sampleCount: row.sampleCount,
      }));
    const heroProf = profiles?.[String(currentChampionId)] ?? inferRoleProfile(guideMeta.roles);
    const heroFront = classifyFrontline(guideMeta);
    const heroSlug = normalizeChampSlug(guideMeta);
    const heroProtect = isHeroProtect(heroSlug, heroProf);
    const heroCc = isHeroCc(heroProf);
    const heroUtil = PURE_UTILITY_SLUGS.has(heroSlug)
      || (heroProf.fromRealStats && heroProf.dpm > 0 && heroProf.dpm < 1050 && (heroProtect || heroFront.frontlineScore >= 4));
    const dmgLabel = heroProf.damageType === 'AD'
      ? `物理输出${heroProf.adShare ? ` (AD ${heroProf.adShare}%)` : ''}`
      : heroProf.damageType === 'AP'
        ? `法术输出${heroProf.apShare ? ` (AP ${heroProf.apShare}%)` : ''}`
        : heroProf.damageType === '混合'
          ? `混合输出 (${heroProf.adShare || 0}%/${heroProf.apShare || 0}%)`
          : '定位未知';
    guideResult = {
      champion: {
        id: currentChampionId,
        slug: guideMeta.slug,
        name: guideMeta.name,
        roles: guideMeta.roles ?? [],
        balance: guideMeta.balance ?? null,
      },
      positioning: {
        tacticalRole: classifyTacticalRole(guideMeta, { ...heroProf, ...heroFront }, heroProtect, heroCc, heroUtil),
        damageLabel: dmgLabel,
        buildStyle: standardBuild?.archetype || '',
      },
      standardBuild,
      augmentStatsMap: Object.fromEntries(
        (detail.value?.augments?.all ?? []).map((row) => [String(row.id), {
          tier: row.tier || row.augmentTier || '',
          winRate: pct(row.winRate),
          rankingScore: pct(shrinkRate(row.winRate, row.sampleCount, detail.value?.champion?.stats?.winRate ?? 0.5, 180)),
          sampleCount: row.sampleCount ?? 0,
        }]),
      ),
      summoners: rankedSummoners,
      skills: rankedSkills,
      builds: (() => {
        const rawArchs = detail.value?.builds?.filtered?.archetypes ?? [];
        const hasEnough = rawArchs.some((a) => (Number(a?.sampleCount) || 0) >= 150);
        const usableArchs = hasEnough ? rawArchs.filter((a) => (Number(a?.sampleCount) || 0) >= 150) : rawArchs;
        const totalSamples = usableArchs.reduce((sum, a) => sum + Math.max(0, Number(a?.sampleCount) || 0), 0);
        const baseWr = detail.value?.champion?.stats?.winRate ?? 0.5;
        return usableArchs
          .map((arch) => summarizeArchetypeBuild(arch, itemsResource.value, {
            championBaseWinRate: baseWr,
            totalSamples,
            championItemsAll: detail.value?.items?.filtered?.all ?? [],
            championId: currentChampionId,
          }))
          .sort((a, b) => (Number(b.compositeScore) || 0) - (Number(a.compositeScore) || 0)
            || (Number(b.archetypeSampleCount) || 0) - (Number(a.archetypeSampleCount) || 0))
          .slice(0, 5);
      })(),
      items: decorateItemRows(itemsResource.value, detail.value?.items?.filtered?.all, chosen, 16, detail.value?.champion?.stats?.winRate ?? 0.5),
    };
  }

  const multiSource = buildMultiSourceSummary({ dataset, aramHex, opgg });
  const dataSourceMode = fast
    ? 'offline-instant'
    : (offlineFallback ? 'offline-fallback' : 'online');

  return {
    ok: true,
    version: chosen.version,
    dataDate: chosen.dataDate,
    dataset,
    dataSourceMode,
    offlineFallback,
    usedOffline,
    multiSource,
    provenance: {
      provider: 'ARAMKit + AramHex + OP.GG',
      indexUrl: `${DATA_BASE}/data/versions.json`,
      dataPath: chosen.dataPath,
      resourcePath: chosen.resourcePath,
      statsBase: `${DATA_BASE}/${statsPath(chosen.dataPath, dataset)}`,
      dataDate: chosen.dataDate,
      version: chosen.version,
      dataset,
      sampleCount: dataset === 'high' ? chosen.highMatches ?? null : chosen.allMatches ?? null,
      highDefinition: '主源 ARAMKit high（具体阈值未公开）+ AramHex 国服前 5%（≥2400）；OP.GG 无独立高分段，高分模式下自动降权。',
      buildMethod: '综合全部已选海克斯驱动流派与实时顺序调整；严格过滤小件、饰品、消耗品与不可直购任务装备。',
      multiSource,
    },
    live: live ? { phase: live.phase, mode: live.mode, source: live.source, note: live.note } : null,
    currentChampionId,
    championRecommendation: JSON.parse(JSON.stringify(championAnalysis.candidates.slice(0, 6))),
    teamAnalysis: {
      ...championAnalysis,
      candidates: JSON.parse(JSON.stringify(championAnalysis.candidates)),
    },
    augmentRecommendation: augmentResult ? JSON.parse(JSON.stringify(augmentResult)) : null,
    guide: guideResult,
  };
}

function parseLockfile(text) {
  const parts = String(text || '').trim().split(':');
  if (parts.length < 5 || !parts[2] || !parts[3]) return null;
  const port = Number(parts[2]);
  const password = String(parts[3]);
  if (!Number.isFinite(port) || port <= 0 || !password) return null;
  return {
    source: 'lockfile',
    port,
    authCandidates: [password],
    installDirectory: '',
  };
}

function lockfileCandidates() {
  const env = process.env;
  const configured = env.LOL_COACH_LOCKFILE || env.DSH_LOL_LOCKFILE;
  const known = [
    configured,
    'C:/Riot Games/League of Legends/lockfile',
    'D:/Riot Games/League of Legends/lockfile',
    'E:/Riot Games/League of Legends/lockfile',
    'F:/Riot Games/League of Legends/lockfile',
    'G:/Riot Games/League of Legends/lockfile',
    'H:/Riot Games/League of Legends/lockfile',
    'C:/Program Files/Riot Games/League of Legends/lockfile',
    'D:/Program Files/Riot Games/League of Legends/lockfile',
    'C:/WeGameApps/英雄联盟/lockfile',
    'D:/WeGameApps/英雄联盟/lockfile',
    'E:/WeGameApps/英雄联盟/lockfile',
    'C:/WeGameApps/英雄联盟（含经典模式）/LeagueClient/lockfile',
    'D:/WeGameApps/英雄联盟（含经典模式）/LeagueClient/lockfile',
    'E:/WeGameApps/英雄联盟（含经典模式）/LeagueClient/lockfile',
  ].filter(Boolean);
  return [...new Set(known)];
}

function parseLeagueClientUxLog(text, filePath = '') {
  const content = String(text || '');
  if (!content) return null;
  const tokens = [];
  let port = 0;

  const portMatch = content.match(/--app-port=(\d+)/i);
  if (portMatch) {
    const parsedPort = Number(portMatch[1]);
    if (Number.isFinite(parsedPort) && parsedPort > 0) port = parsedPort;
  }
  const tokenMatch = content.match(/--remoting-auth-token=([^\s"']+)/i);
  if (tokenMatch && tokenMatch[1]) {
    tokens.push(String(tokenMatch[1]).replace(/^["']|["']$/g, ''));
  }

  const urlMatch = content.match(/https:\/\/riot:([^@\s"']+)@127\.0\.0\.1:(\d+)/i);
  if (urlMatch) {
    if (!port) {
      const parsedPort = Number(urlMatch[2]);
      if (Number.isFinite(parsedPort) && parsedPort > 0) port = parsedPort;
    }
    if (urlMatch[1]) {
      tokens.push(String(urlMatch[1]).replace(/^["']|["']$/g, ''));
    }
  }

  const authCandidates = [...new Set(tokens.filter(Boolean))];
  if (!Number.isFinite(port) || port <= 0 || !authCandidates.length) return null;

  let installDirectory = '';
  if (filePath) {
    installDirectory = String(filePath)
      .replace(/\\/g, '/')
      .replace(/\/[^/]+$/, '')
      .replace(/\/(?:Game\/)?Logs\/LeagueClient Logs$/i, '')
      .replace(/\/LeagueClient$/i, '')
      .replace(/\/$/, '');
  }

  return {
    source: filePath ? `ux-log:${filePath}` : 'ux-log',
    port,
    authCandidates,
    installDirectory,
  };
}

async function readUxLogHead(filePath, maxBytes = 65536) {
  let handle = null;
  try {
    handle = await fs.open(filePath, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    if (bytesRead <= 0) return null;
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    return parseLeagueClientUxLog(text, filePath);
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function probeClientProcessAndRegistry() {
  const ps = [
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;',
    '$regPaths = @();',
    'foreach ($key in @("HKCU:\\Software\\Tencent\\LOL","HKLM:\\SOFTWARE\\Tencent\\LOL","HKLM:\\SOFTWARE\\WOW6432Node\\Tencent\\LOL")) {',
    '  try {',
    '    $item = Get-ItemProperty -Path $key -ErrorAction SilentlyContinue;',
    '    if ($item) {',
    '      foreach ($prop in @("InstallPath","Path")) {',
    '        $val = $item.$prop;',
    '        if ($val) { $regPaths += [string]$val }',
    '      }',
    '    }',
    '  } catch {}',
    '}',
    '$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match "^(LeagueClient|LeagueClientUx|RiotClientServices)\\.exe$" } | ForEach-Object { @{ name = [string]$_.Name; pid = [int]$_.ProcessId; cmd = [string]$_.CommandLine } });',
    '@{ regPaths = @($regPaths | Select-Object -Unique); procs = $procs } | ConvertTo-Json -Compress -Depth 4',
  ].join(' ');
  const { output, errorText, timedOut } = await runPowerShell(ps, 4000);
  let regPaths = [];
  let procs = [];
  const raw = String(output || '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      regPaths = Array.isArray(parsed?.regPaths) ? parsed.regPaths.filter(Boolean).map(String) : [];
      procs = Array.isArray(parsed?.procs) ? parsed.procs.filter(Boolean) : [];
    } catch {
      // Fallback safely on malformed output.
    }
  }
  return { regPaths, procs, errorText, timedOut };
}

async function discoverInstallDirectories(regPaths = []) {
  const dirs = new Set();
  const addDir = (value) => {
    const clean = normalizeInstallDirectory(value).replace(/\\/g, '/').replace(/\/$/, '');
    if (clean) dirs.add(clean);
  };

  const configured = process.env.LOL_COACH_LOCKFILE || process.env.DSH_LOL_LOCKFILE;
  if (configured) {
    addDir(String(configured).replace(/\\/g, '/').replace(/\/lockfile_?$/i, '').replace(/\/LeagueClient$/i, ''));
  }
  for (const regPath of regPaths) addDir(regPath);

  const drives = ['C', 'D', 'E', 'F', 'G', 'H'];
  for (const d of drives) {
    addDir(`${d}:/Riot Games/League of Legends`);
    addDir(`${d}:/Program Files/Riot Games/League of Legends`);
    addDir(`${d}:/Tencent Games/英雄联盟`);
  }

  for (const d of drives) {
    const wgRoot = `${d}:/WeGameApps`;
    let entries;
    try {
      entries = await fs.readdir(wgRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = `${wgRoot}/${entry.name}`;
      if (/英雄联盟|league/i.test(entry.name)) {
        addDir(fullPath);
        continue;
      }
      try {
        const lcStat = await fs.stat(`${fullPath}/LeagueClient`);
        if (lcStat.isDirectory()) addDir(fullPath);
      } catch {
        // Not a League install directory.
      }
    }
  }

  return [...dirs];
}

async function isLcuTargetReachable(target) {
  if (!target?.port || !target?.authCandidates?.length) return false;
  for (const auth of target.authCandidates) {
    try {
      await requestJson(`https://127.0.0.1:${target.port}/lol-gameflow/v1/gameflow-phase`, {
        auth,
        timeout: 800,
      });
      return true;
    } catch {
      // Try next token or skip unreachable candidate.
    }
  }
  return false;
}

async function findTargetFromUxLogs(installDirs, runningPids) {
  const candidateMap = new Map();
  const pidList = runningPids ? [...runningPids].map((p) => String(p)).filter(Boolean) : [];
  const maxAgeMs = 48 * 60 * 60 * 1000;
  const now = Date.now();

  for (const dir of installDirs) {
    const logDirs = [
      `${dir}/LeagueClient`,
      `${dir}/Logs/LeagueClient Logs`,
      `${dir}/Game/Logs/LeagueClient Logs`,
      dir,
    ];
    for (const logDir of logDirs) {
      let names;
      try {
        names = await fs.readdir(logDir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!/_LeagueClientUx\.log$/i.test(name)) continue;
        const fullPath = `${logDir}/${name}`.replace(/\\/g, '/');
        if (candidateMap.has(fullPath)) continue;
        let stat;
        try {
          stat = await fs.stat(fullPath);
          if (!stat.isFile() || stat.size === 0) continue;
        } catch {
          continue;
        }
        const pidMatched = pidList.length > 0 && pidList.some((pid) => name.includes(`_${pid}_LeagueClientUx.log`) || name.includes(`_${pid}_`));
        if (!pidMatched && now - stat.mtimeMs > maxAgeMs) continue;
        candidateMap.set(fullPath, { filePath: fullPath, mtimeMs: stat.mtimeMs, pidMatched });
      }
    }
  }

  const candidates = [...candidateMap.values()]
    .sort((a, b) => Number(b.pidMatched) - Number(a.pidMatched) || b.mtimeMs - a.mtimeMs)
    .slice(0, 4);

  for (const candidate of candidates) {
    const target = await readUxLogHead(candidate.filePath);
    if (target && await isLcuTargetReachable(target)) return target;
  }
  return null;
}

function cliArg(commandLine, name) {
  const match = String(commandLine).match(
    new RegExp(`(?:^|[\\s"'])--${name}(?:[=\\s]+)(?:"([^"]*)"|([^"\\s]+))`, 'i'),
  );
  if (!match) return null;
  const value = match[1] ?? match[2];
  return value ? String(value).replace(/^["']|["']$/g, '') : null;
}

function normalizeInstallDirectory(value) {
  if (!value) return '';
  const dir = String(value).replace(/^["']|["']$/g, '').replace(/\/$/, '');
  return dir;
}

function targetFromLockfilePath(path, source = 'lockfile') {
  return {
    source,
    port: null,
    authCandidates: [],
    installDirectory: path.replace(/[\\/]+lockfile_?$/i, ''),
  };
}

function readCliTarget(line) {
  const installDirectory = normalizeInstallDirectory(cliArg(line, 'install-directory'));
  const port = Number(cliArg(line, 'app-port') || cliArg(line, 'lcu-port') || 0);
  const tokens = [cliArg(line, 'remoting-auth-token'), cliArg(line, 'password'), cliArg(line, 'riotclient-auth-token')]
    .filter(Boolean)
    .map((token) => token.replace(/^["']|["']$/g, ''));
  if (!Number.isFinite(port) || port <= 0 || !tokens.length) return null;
  return {
    source: 'process',
    port,
    authCandidates: [...new Set(tokens)],
    installDirectory,
  };
}

function readProcessOutputTarget(output) {
  const lines = String(output || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  for (const line of lines) {
    const target = readCliTarget(line);
    if (target) return target;
  }
  return null;
}

function runPowerShell(script, timeout = 3000) {
  return new Promise((resolve) => {
    execFile(process.env.ComSpec && String(process.env.ComSpec).toLowerCase().includes('powershell') ? process.env.ComSpec : 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolve({
        output: String(stdout || ''),
        errorText: String(stderr || ''),
        timedOut: Boolean(error?.killed) || /timed out|timeout/i.test(String(error?.message || '')),
      });
    });
  });
}

async function readLockfileAtPath(path) {
  try {
    const stat = await fs.stat(path);
    if (!stat.isFile() || stat.size === 0) return null;
    const text = await fs.readFile(path, 'utf8');
    return parseLockfile(text);
  } catch {
    return null;
  }
}

async function findClientTarget({ force = false } = {}) {
  if (force) {
    clientTargetCache.at = 0;
    clientTargetCache.value = undefined;
    clientTargetCache.note = '';
  }
  if (clientTargetCache.at && Date.now() - clientTargetCache.at < 8000) {
    return clientTargetCache.value;
  }

  const probe = { source: '', notes: [] };

  // 1) known lockfiles, including user-configured and WeGame folders.
  for (const path of lockfileCandidates()) {
    const target = await readLockfileAtPath(path);
    if (target) {
      target.source = `lockfile:${path}`;
      clientTargetCache.value = target;
      clientTargetCache.at = Date.now();
      clientTargetCache.note = `已通过 lockfile 连接客户端。`;
      return target;
    }
  }

  // 2) scan running client processes and Tencent registry paths in one call.
  const { regPaths, procs, errorText, timedOut } = await probeClientProcessAndRegistry();
  for (const proc of procs) {
    const fromProcess = readCliTarget(proc?.cmd || '');
    if (fromProcess) {
      if (fromProcess.installDirectory) {
        const lockPath = `${fromProcess.installDirectory.replace(/[\\/]+$/, '')}/lockfile`;
        const lockTarget = await readLockfileAtPath(lockPath);
        if (lockTarget) {
          lockTarget.source = `lockfile:${lockPath}`;
          clientTargetCache.value = lockTarget;
          clientTargetCache.at = Date.now();
          clientTargetCache.note = '已通过客户端安装目录的 lockfile 连接。';
          return lockTarget;
        }
      }
      clientTargetCache.value = fromProcess;
      clientTargetCache.at = Date.now();
      clientTargetCache.note = `已通过客户端进程参数连接（端口 ${fromProcess.port}）。`;
      return fromProcess;
    }
  }

  if (timedOut) probe.notes.push('进程扫描超时。');
  if (errorText.trim()) probe.notes.push('进程扫描出错。');

  // 3) WeGame/Tencent elevated-client fallback: check discovered lockfiles & LeagueClientUx logs.
  const runningLeaguePids = new Set(
    procs
      .filter((p) => /^(LeagueClient|LeagueClientUx)\.exe$/i.test(String(p?.name || '')))
      .map((p) => Number(p?.pid))
      .filter((pid) => Number.isFinite(pid) && pid > 0),
  );
  const installDirs = await discoverInstallDirectories(regPaths);
  for (const dir of installDirs) {
    for (const lockPath of [`${dir}/lockfile`, `${dir}/LeagueClient/lockfile`]) {
      const lockTarget = await readLockfileAtPath(lockPath);
      if (lockTarget) {
        lockTarget.source = `lockfile:${lockPath}`;
        clientTargetCache.value = lockTarget;
        clientTargetCache.at = Date.now();
        clientTargetCache.note = '已通过 lockfile 连接客户端。';
        return lockTarget;
      }
    }
  }

  const uxTarget = await findTargetFromUxLogs(installDirs, runningLeaguePids);
  if (uxTarget) {
    clientTargetCache.value = uxTarget;
    clientTargetCache.at = Date.now();
    clientTargetCache.note = `已通过客户端运行日志连接（端口 ${uxTarget.port}）。`;
    return uxTarget;
  }

  // 4) explicit environment variables for custom launchers.
  const envPort = Number(process.env.LeagueClientPort || 0);
  const envPassword = process.env.LeagueClientPassword || '';
  if (envPort > 0 && envPassword) {
    const target = {
      source: 'env',
      port: envPort,
      authCandidates: [envPassword],
      installDirectory: '',
    };
    clientTargetCache.value = target;
    clientTargetCache.at = Date.now();
    clientTargetCache.note = '已通过环境变量连接客户端。';
    return target;
  }

  clientTargetCache.value = null;
  clientTargetCache.at = Date.now();
  clientTargetCache.note = runningLeaguePids.size > 0
    ? '检测到英雄联盟客户端正在运行，但未能读取连接令牌（WeGame 管理员权限启动且未找到可读日志）。可右键“海斗教练”以管理员身份运行，或设置环境变量 LOL_COACH_LOCKFILE。'
    : probe.notes.join(' ');
  return null;
}

function requestJson(url, { auth, timeout = LCU_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      host: '127.0.0.1',
      method: 'GET',
      rejectUnauthorized: false,
      timeout,
      headers: {
        accept: 'application/json',
        ...(auth ? { authorization: `Basic ${Buffer.from(`riot:${auth}`).toString('base64')}` } : {}),
      },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        text += chunk;
        if (text.length > 2_000_000) request.destroy(new Error('LCU response too large'));
      });
      response.on('end', () => {
        const status = response.statusCode ?? 0;
        if (status >= 400) {
          const error = new Error(`LCU ${status} for ${new URL(url).pathname}`);
          error.status = status;
          reject(error);
          return;
        }
        try { resolve(JSON.parse(text)); } catch { resolve(text); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('LCU timeout')));
    request.on('error', reject);
    request.end();
  });
}

async function lcuGet(target, endpoint) {
  if (!target?.port) throw new Error('客户端端口未知');
  const errors = [];
  const authList = target.authCandidates?.length ? target.authCandidates : [null];
  for (const auth of authList) {
    try {
      return await requestJson(`https://127.0.0.1:${target.port}${endpoint}`, {
        auth,
        timeout: LCU_AUTH_TIMEOUT_MS,
      });
    } catch (error) {
      errors.push(`${auth ? 'token' : 'no-auth'}:${error.status ?? error.message}`);
    }
  }
  throw new Error(`无法连接 League Client API：${errors.join('; ')}`);
}

function gameClientRequest(endpoint) {
  return requestJson(`https://127.0.0.1:2999${endpoint}`, { timeout: LCU_TIMEOUT_MS });
}


function collectCandidateIds(session) {
  const out = new Map();
  const add = (id, source) => {
    const value = Number(id);
    if (!Number.isFinite(value) || value <= 0) return;
    if (!out.has(value)) out.set(value, { id: value, source });
  };
  const bench = session?.benchChampions ?? session?.bench ?? [];
  for (const row of bench) add(row?.championId ?? row?.id ?? row, 'bench');
  const local = (session?.myTeam ?? []).find((m) => Number(m.cellId) === Number(session.localPlayerCellId));
  if (local?.championId) add(local.championId, 'current');
  for (const action of session?.actions ?? []) {
    for (const a of Array.isArray(action) ? action : [action]) {
      if (Number(a?.actorCellId) === Number(session.localPlayerCellId) && a?.championId) add(a.championId, 'action');
    }
  }
  return [...out.values()];
}

function normalizeTeam(session) {
  const team = (session?.myTeam ?? []).map((member) => ({
    cellId: Number(member.cellId),
    championId: Number(member.championId) || null,
    assignedPosition: member.assignedPosition ?? null,
    isLocal: Number(member.cellId) === Number(session.localPlayerCellId),
  }));
  return team;
}

function resolveChampionIdFromLive(championName, rawChampionName, championsMap = {}) {
  const entries = Object.entries(championsMap || {});
  if (!entries.length) return null;
  const raw = String(rawChampionName || '').trim();
  const disp = String(championName || '').trim();

  // 1) Strip Riot internal key prefix (e.g. game_character_displayname_Jhin -> jhin)
  const rawStripped = raw.replace(/^game_character_displayname_/i, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (rawStripped.length > 0) {
    const hit = entries.find(([, meta]) =>
      String(meta?.slug || '').toLowerCase().replace(/[^a-z0-9]/g, '') === rawStripped
      || String(meta?.riotId || '').toLowerCase().replace(/[^a-z0-9]/g, '') === rawStripped);
    if (hit) return Number(hit[0]);
  }

  // 2) Exact Chinese name/title match (Tencent CN Live Client Data returns localized names like 戏命师 / 烬)
  if (disp) {
    const dispNoSpace = disp.replace(/\s+/g, '');
    const hit = entries.find(([, meta]) => {
      const mName = String(meta?.name || '').trim();
      const mTitle = String(meta?.title || '').trim();
      return mName === disp
        || mTitle === disp
        || (mName && mTitle && (`${mName}${mTitle}` === dispNoSpace || `${mTitle}${mName}` === dispNoSpace));
    });
    if (hit) return Number(hit[0]);
  }

  // 3) ASCII lowercase slug/riotId fallback (guarded so Chinese strings never collapse to "")
  const ascii = disp.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (ascii.length > 0) {
    const hit = entries.find(([, meta]) =>
      String(meta?.slug || '').toLowerCase().replace(/[^a-z0-9]/g, '') === ascii
      || String(meta?.riotId || '').toLowerCase().replace(/[^a-z0-9]/g, '') === ascii);
    if (hit) return Number(hit[0]);
  }

  return null;
}

async function readInGameFromClient({ lcuGameId = null, phaseRaw = 'InProgress', lcuChampionId = null } = {}) {
  const game = await gameClientRequest('/liveclientdata/allgamedata');
  const active = game?.activePlayer;
  const rawGameTime = Number(game?.gameData?.gameTime ?? game?.gameInfo?.gameTime);
  const gameTime = Number.isFinite(rawGameTime) ? rawGameTime : null;
  const gameId = game?.gameData?.gameId ?? lcuGameId ?? null;
  const players = (game?.allPlayers ?? game?.playerList ?? []).map((row) => ({
    name: row.riotId || row.summonerName || row.championName,
    riotId: row.riotId || (row.riotIdGameName && row.riotIdTagLine ? `${row.riotIdGameName}#${row.riotIdTagLine}` : ''),
    riotIdGameName: row.riotIdGameName || '',
    summonerName: row.summonerName || '',
    championName: row.championName,
    rawChampionName: row.rawChampionName || '',
    team: row.team,
    rawItems: (row.items ?? []).filter(Boolean).map((item) => ({
      itemID: Number(item?.itemID ?? item?.id ?? 0),
      slot: Number.isFinite(Number(item?.slot)) ? Number(item.slot) : null,
      count: Number(item?.count ?? 1),
      consumable: Boolean(item?.consumable),
    })).filter((item) => item.itemID > 0),
    items: (row.items ?? []).map((item) => item?.itemID ?? item?.id).filter(Boolean),
  }));
  const normId = (v) => String(v || '').trim().toLowerCase();
  const activeCandidates = [
    active?.riotId,
    active?.riotIdGameName && active?.riotIdTagLine ? `${active.riotIdGameName}#${active.riotIdTagLine}` : '',
    active?.riotIdGameName,
    active?.summonerName,
  ].map(normId).filter(Boolean);
  // Prefer the full Riot ID. A shared game name alone must not select another player's bag.
  let localPlayer = null;
  for (const candidate of activeCandidates) {
    const matches = players.filter(p => [p.riotId, p.riotIdGameName, p.summonerName, p.name]
      .some(name => normId(name) === candidate));
    if (matches.length === 1) { localPlayer = matches[0]; break; }
  }
  const championResource = await getResourceFile('champions', 'zh-CN', undefined, { fast: true }).catch(() => null)
    || await getResourceFile('champions', 'zh-CN').catch(() => null);
  const championsMap = championResource?.value ?? {};
  const byName = (name, rawName = '') => resolveChampionIdFromLive(name, rawName, championsMap);
  const localId = byName(localPlayer?.championName, localPlayer?.rawChampionName)
    ?? byName(active?.championName, active?.rawChampionName)
    ?? (Number(lcuChampionId) > 0 ? Number(lcuChampionId) : null);
  const activeTeam = String(localPlayer?.team ?? active?.team ?? 'ORDER').toUpperCase();
  const teamPlayers = players
    .filter((x) => String(x.team).toUpperCase() === activeTeam)
    .map((x) => {
      const cid = byName(x.championName, x.rawChampionName);
      return {
        ...x,
        championId: cid,
        isLocal: Boolean((localPlayer && x.name === localPlayer.name && x.championName === localPlayer.championName) || (localId && cid === localId)),
      };
    });
  return {
    phase: 'in-game',
    phaseRaw: phaseRaw || 'InProgress',
    gameId,
    gameTime,
    source: 'live-client-data',
    mode: game?.gameInfo?.gameMode ?? game?.gameData?.gameMode ?? game?.gameInfo?.mapName ?? 'ARAM Mayhem',
    currentChampionId: localId,
    currentChampionName: localPlayer?.championName ?? active?.championName ?? null,
    localItems: localPlayer?.rawItems ?? [],
    team: teamPlayers,
    enemy: (localPlayer?.team || active?.team)
      ? players.filter(x => x.team && String(x.team).toUpperCase() !== activeTeam) : [],
    note: '对局中：已读取实时背包与阵容；悬浮窗支持自动识别海克斯、刷新更新与出装联动。',
  };
}

async function readLiveState({ refresh = false } = {}) {
  const target = await findClientTarget({ force: refresh });
  if (!target) {
    // Fallback: probe Live Client Data (:2999) directly in case LCU lockfile isn't exposed.
    try {
      return await readInGameFromClient({ lcuGameId: null, phaseRaw: 'InProgress' });
    } catch {
      return {
        phase: 'offline',
        note: clientTargetCache.note || '没有找到可用的 League Client（lockfile / 进程令牌）。请启动客户端后点击“重新查找客户端”。',
        candidates: [],
        team: [],
      };
    }
  }

  const result = { phase: 'unknown', source: 'lcu', candidates: [], team: [], gameId: null, phaseRaw: '' };
  let connected = false;
  let phaseRaw = '';
  let lcuGameId = null;
  let lcuChampionId = null;
  try {
    phaseRaw = String(await lcuGet(target, '/lol-gameflow/v1/gameflow-phase') ?? '');
    connected = phaseRaw.trim().length > 0;
    result.phase = phaseRaw;
    result.phaseRaw = phaseRaw;
  } catch {
    // Some clients do not expose gameflow during certain transitions; session checks still work.
  }
  if (connected) {
    const gfSession = await lcuGet(target, '/lol-gameflow/v1/session').catch(() => null);
    if (gfSession?.gameData?.gameId != null) {
      lcuGameId = gfSession.gameData.gameId;
      result.gameId = lcuGameId;
    }
    const selections = gfSession?.gameData?.playerChampionSelections;
    if (Array.isArray(selections) && selections.length) {
      const me = await lcuGet(target, '/lol-summoner/v1/current-summoner').catch(() => null);
      if (me) {
        const myKey = String(me.puuid || me.summonerId || '').trim();
        const hit = selections.find((s) =>
          (me.puuid && s.puuid && String(s.puuid) === String(me.puuid))
          || (me.summonerId && s.summonerId && String(s.summonerId) === String(me.summonerId))
          || (myKey && String(s.summonerInternalName || '').trim() && String(s.summonerInternalName) === String(me.internalName || '')));
        if (Number(hit?.championId) > 0) lcuChampionId = Number(hit.championId);
      }
    }
  }

  if (String(result.phase).toLowerCase().includes('inprogress') || String(result.phase).toLowerCase().includes('active')) {
    try {
      return await readInGameFromClient({ lcuGameId, phaseRaw, lcuChampionId });
    } catch (error) {
      result.note = `读取对局状态失败：${error.message}`;
      result.source = 'game-client';
    }
  }

  try {
    const session = await lcuGet(target, '/lol-champ-select/v1/session');
    connected = true;
    const team = normalizeTeam(session);
    const local = team.find((x) => x.isLocal);
    return {
      phase: 'champ-select',
      phaseRaw: phaseRaw || 'ChampSelect',
      gameId: lcuGameId,
      source: 'lcu-champ-select',
      mode: session?.gameMode ?? session?.queueId ?? 'ARAM Mayhem',
      candidates: collectCandidateIds(session),
      team,
      currentChampionId: local?.championId ?? null,
      localCellId: Number(session?.localPlayerCellId) || null,
      note: '已进入选人。若候选列表为空，请确认模式是否已经分配海克斯大乱斗共享备选席。',
    };
  } catch (error) {
    if (!result.note) result.note = `客户端已连接，但当前不在选人：${error.message}`;
  }

  if (connected) {
    const phaseLabels = {
      None: '大厅',
      Lobby: '大厅',
      Matchmaking: '匹配中',
      ReadyCheck: '确认对局',
      ChampSelect: '选人',
      InProgress: '对局中',
      WaitingForStats: '结算中',
      EndOfGame: '结算',
    };
    const label = phaseLabels[phaseRaw] || phaseRaw || '未知';
    return {
      phase: 'lobby',
      source: 'lcu',
      phaseRaw,
      gameId: lcuGameId,
      candidates: [],
      team: [],
      note: `客户端已连接（当前阶段：${label}）。等待进入海克斯大乱斗选人。`,
    };
  }

  if (!connected) {
    clientTargetCache.at = 0;
  }

  return {
    phase: 'offline',
    source: 'lcu',
    candidates: [],
    team: [],
    note: result.note || '找到客户端进程，但无法完成认证。',
  };
}

function normalizeOcrText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\u00a0·:：,，.。!！?？'"“”‘’()（）【】\[\]<>《》|/\\_-]/g, '')
    .trim();
}

function editDistance(a, b) {
  if (a === b) return 0;
  const left = String(a);
  const right = String(b);
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + cost,
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function textSimilarity(text, name) {
  if (!text || !name) return 0;
  if (text === name) return 1;
  if (name.length <= 2) {
    // Substrings like 台风 in 台风来了 are not title matches.
    return 0;
  }
  if (text.includes(name)) return 0.92;
  if (text.length < 3 || Math.min(text.length, name.length) < 0.62 * Math.max(text.length, name.length)) return 0;
  const distance = editDistance(text, name);
  const score = 1 - distance / Math.max(text.length, name.length);
  return score >= 0.62 ? score : 0;
}

/**
 * Infer whether the visible augment cards belong to a 3-card or 4-card layout,
 * and assign deterministic slotIndex (0..layoutCount-1) so a single rerolling card
 * does not shift its neighbors.
 */
function inferCardSlots(cards, windowWidth = 0) {
  const sorted = [...cards].sort((a, b) => a.centerX - b.centerX);
  if (!sorted.length) return { layoutCount: 3, cards: [] };

  const SLOTS_3 = [0.309, 0.500, 0.691];
  const SLOTS_4 = [0.210, 0.403, 0.597, 0.790];

  if (!windowWidth || windowWidth <= 0) {
    const layoutCount = sorted.length >= 4 ? 4 : 3;
    return {
      layoutCount,
      cards: sorted.map((card, idx) => ({ ...card, slotIndex: idx, layoutCount })),
    };
  }

  const ratios = sorted.map((c) => c.centerX / windowWidth);
  const assignMse = (anchors) => {
    const assigned = [];
    const used = new Set();
    let err = 0;
    for (const r of ratios) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < anchors.length; i++) {
        if (used.has(i)) continue;
        const d = Math.abs(r - anchors[i]);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
      used.add(bestIdx);
      assigned.push(bestIdx);
      err += bestDist * bestDist;
    }
    return { assigned, mse: err / ratios.length };
  };

  let layoutCount = 3;
  let assigned;
  if (sorted.length >= 4) {
    layoutCount = 4;
    assigned = assignMse(SLOTS_4).assigned;
  } else {
    const hasCenter = ratios.some((r) => r >= 0.465 && r <= 0.535);
    const fit3 = assignMse(SLOTS_3);
    const fit4 = assignMse(SLOTS_4);
    if (!hasCenter && fit4.mse < fit3.mse * 0.75) {
      layoutCount = 4;
      assigned = fit4.assigned;
    } else {
      layoutCount = 3;
      assigned = fit3.assigned;
    }
  }

  return {
    layoutCount,
    cards: sorted.map((card, idx) => ({
      ...card,
      slotIndex: assigned[idx],
      layoutCount,
    })),
  };
}

// Keep punctuation on the first pass. Two catalog names differ only by “！”.
const literalTitle = text => String(text || '').normalize('NFKC').replace(/\s/g, '').toLowerCase();
const ocrIndexes = new WeakMap();
function ocrIndex(catalog) {
  if (!ocrIndexes.has(catalog)) {
    const literal = new Map();
    const allEntries = Object.entries(catalog)
      .map(([id, meta]) => ({ id: Number(id), name: meta?.name || '', normalized: normalizeOcrText(meta?.name) }))
      .filter(entry => entry.id > 0 && entry.normalized.length);
    for (const entry of allEntries) {
      const key = literalTitle(entry.name);
      if (key.length >= 2 && !literal.has(key)) literal.set(key, entry);
    }
    const entries = allEntries.filter(entry => entry.normalized.length >= 2);
    const exact = new Map();
    for (const entry of entries) if (!exact.has(entry.normalized)) exact.set(entry.normalized, entry);
    ocrIndexes.set(catalog, { entries, literal, exact });
  }
  return ocrIndexes.get(catalog);
}

function matchAugmentNames(lines, augments, options = {}) {
  const windowWidth = Number(options?.windowWidth) || 0;
  const windowHeight = Number(options?.windowHeight) || 0;
  const minSep = windowWidth ? Math.max(75, Math.round(windowWidth * 0.085)) : 90;
  const maxYDiff = windowHeight ? Math.max(24, Math.round(windowHeight * 0.025)) : 28;

  const { entries, literal, exact } = ocrIndex(augments ?? {});
  const cards = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineW = Number(line.width) || 0;
    const lineH = Number(line.height) || 0;
    const variants = [{ text: line.text, x: line.x, y: line.y, width: lineW, height: lineH }];
    for (let lookahead = 1; lookahead <= 2; lookahead += 1) {
      const next = lines[index + lookahead];
      if (!next) break;
      if (line.pass !== next.pass) continue;
      if (Math.abs(next.x - line.x) > 110) break;
      if (next.y - line.y > 120) break;
      if (normalizeOcrText(line.text).length === 1 && normalizeOcrText(next.text).length === 1) {
        // Only join genuine split glyphs on the same baseline.
        const unit = Math.max(8,lineH,Number(next.height)||0);
        if (lookahead !== 1 || Math.abs(next.y-line.y) > unit*.55 || next.x-line.x > unit*1.9 || next.x <= line.x) continue;
      }
      const minX = Math.min(line.x, next.x);
      const minY = Math.min(line.y, next.y);
      const maxX = Math.max(line.x + lineW, next.x + (Number(next.width) || 0));
      const maxY = Math.max(line.y + lineH, next.y + (Number(next.height) || 0));
      variants.push({
        text: `${line.text} ${next.text}`,
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
      });
    }

    for (const variant of variants) {
      const normalized = normalizeOcrText(variant.text);
      const hit = literal.get(literalTitle(variant.text)) ?? exact.get(normalized);
      if (hit) {
        cards.push({ ...variant, id: hit.id, name: hit.name, score: 1 });
        continue;
      }
      if (normalized.length < 2) continue;
      let best = null;
      let runnerUp = 0;
      for (const entry of entries) {
        const score = textSimilarity(normalized, entry.normalized);
        if (score > 0 && (!best || score > best.score)) {
          runnerUp = best?.score ?? runnerUp;
          best = {
            id: entry.id,
            name: entry.name,
            score,
            text: variant.text,
            x: variant.x,
            y: variant.y,
            width: variant.width,
            height: variant.height,
          };
        } else if (entry.name !== best?.name && score > runnerUp) {
          runnerUp = score;
        }
      }
      // A short noisy label must not be forced into an unrelated augment.
      if (best && (best.score === 1 || (best.score >= 0.74 && best.score - runnerUp >= 0.0799))) cards.push(best);
    }
  }

  const unique = new Map();
  for (const card of cards) {
    const previous = unique.get(card.id);
    if (!previous || card.score > previous.score) unique.set(card.id, card);
  }
  const recognized = [...unique.values()];
  let aligned = [];
  for (const anchor of recognized) {
    const group = recognized.filter((card) => Math.abs(card.y - anchor.y) <= maxYDiff)
      .sort((a, b) => b.score - a.score);
    const separated = [];
    for (const card of group) {
      const cx = card.x + (card.width || 0) / 2;
      if (separated.every((other) => Math.abs(cx - (other.x + (other.width || 0) / 2)) >= minSep)) {
        separated.push(card);
      }
    }
    if (separated.length > aligned.length || (separated.length === aligned.length
      && separated.reduce((sum, card) => sum + card.score, 0) > aligned.reduce((sum, card) => sum + card.score, 0))) {
      aligned = separated;
    }
  }
  // If more than 1 card is aligned and we know windowWidth, filter out sidebar false positives
  // whose horizontal center deviates wildly from the symmetric 3-card or 4-card game anchors.
  if (windowWidth > 0 && aligned.length >= 2) {
    const SLOTS_3 = [0.309, 0.500, 0.691];
    const SLOTS_4 = [0.210, 0.403, 0.597, 0.790];
    const tol = 0.068;
    const nearAny = (card, anchors) => {
      const r = (card.x + (card.width || 0) / 2) / windowWidth;
      return anchors.some((a) => Math.abs(r - a) <= tol);
    };
    const in3 = aligned.filter((c) => nearAny(c, SLOTS_3));
    const in4 = aligned.filter((c) => nearAny(c, SLOTS_4));
    if (in3.length === aligned.length) {
      aligned = in3;
    } else if (in4.length === aligned.length) {
      aligned = in4;
    } else {
      const scoreFit = (group, anchors) => {
        if (group.length < 2) return Infinity;
        const sumErr = group.reduce((acc, c) => {
          const r = (c.x + (c.width || 0) / 2) / windowWidth;
          return acc + Math.min(...anchors.map((a) => Math.abs(r - a)));
        }, 0);
        return sumErr / group.length;
      };
      const e3 = scoreFit(in3, SLOTS_3);
      const e4 = scoreFit(in4, SLOTS_4);
      const best = (in4.length >= in3.length && e4 < e3 * 0.85) ? in4 : (in3.length >= 2 ? in3 : in4);
      if (best.length >= 2) aligned = best;
    }
  }
  const rawCards = aligned
    .sort((a, b) => (a.x - b.x) || (a.y - b.y))
    .slice(0, 4)
    .map((card) => ({
      id: card.id,
      name: card.name,
      score: Math.round(card.score * 1000) / 1000,
      text: card.text,
      x: card.x,
      y: card.y,
      width: card.width || 0,
      height: card.height || 0,
      centerX: Math.round(card.x + (card.width || 0) / 2),
      titleY: card.y,
    }));
  return inferCardSlots(rawCards, windowWidth).cards;
}

function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Keep agent tool results small; the panel route returns the full data. */
function compactRecommendationForTool(value) {
  const team = value.teamAnalysis
    ? {
      teamAverageWinRate: value.teamAnalysis.teamAverageWinRate,
      counts: value.teamAnalysis.counts,
      notes: value.teamAnalysis.notes,
      players: value.teamAnalysis.players,
    }
    : null;
  const aug = value.augmentRecommendation
    ? {
      dataset: value.augmentRecommendation.dataset,
      stage: value.augmentRecommendation.stage,
      pickedAugmentIds: value.augmentRecommendation.pickedAugmentIds,
      offeredAugmentIds: value.augmentRecommendation.offeredAugmentIds,
      selectedAugmentId: value.augmentRecommendation.selectedAugmentId,
      selectedAugmentName: value.augmentRecommendation.selectedAugmentName,
      selectedBuild: value.augmentRecommendation.selectedBuild,
      recommended: (value.augmentRecommendation.recommended ?? []).slice(0, 3).map((row) => ({
        id: row.id,
        name: row.name,
        rarity: row.rarity,
        tier: row.tier,
        rankingScore: row.rankingScore,
        evidenceScope: row.evidenceScope,
        stageAvailable: row.stageAvailable,
        winRate: row.winRate,
        pickRate: row.pickRate,
        sampleCount: row.sampleCount,
        synergyBonus: row.synergyBonus,
        reasons: row.reasons,
      })),
    }
    : null;
  return {
    version: value.version,
    dataDate: value.dataDate,
    dataset: value.dataset,
    live: value.live,
    currentChampionId: value.currentChampionId,
    championRecommendation: value.championRecommendation,
    teamAnalysis: team,
    augmentRecommendation: aug,
    guide: value.guide
      ? { champion: value.guide.champion, summoners: value.guide.summoners, skills: value.guide.skills }
      : null,
  };
}

function toolResultText(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

function toolOutputSchema() {
  return {
    schema: { type: 'object' },
    render(_args, value) {
      return toolResultText(value);
    },
    presentationMeta(_args, value) {
      return { kind: 'fetch', value };
    },
  };
}


export function createCoachApi({
  createOcr = createScreenOcr,
  readChatGame = () => gameClientRequest('/liveclientdata/allgamedata'),
  readLive = readLiveState,
  onSessionUpdate = null,
  onOverlayAction = null,
  onManualScan = null,
  userDataDir = null,
} = {}) {
  const offlineStore = userDataDir ? createOfflineStore({ userDataDir }) : defaultOfflineStore;
  activeOfflineStore = offlineStore;
  const screenOcr = createOcr({ language: 'zh-CN' });
  const chatTracker = new ChatHintTracker();
  const matchTracker = new MatchLifecycleTracker();
  let chatScope = null;
  let chatBusy = false;
  let chatGeneration = 0;
  let closed = false;
  let cachedAugmentsCatalog = [];
  let cachedAugmentsResource = {};
  let catalogSource = null;
  const dismissedTransmuteIds = new Set();
  const session = {
    revision: 0,
    championId: null,
    dataset: 'high',
    stage: 1,
    picked: [],
    offered: [],
    overlayEnabled: false,
    livePhase: 'offline',
    autoRefreshEnabled: true,
    edgeSide: 'right',
    edgeYRatio: 0.42,
    matchKey: null,
    autoResetSeq: 0,
    lastAutoReset: null,
    pendingTransmute: null,
    updatedAt: Date.now(),
    lastAction: null,
  };

  async function ensureAugmentCatalogLoaded() {
    if (catalogSource === cachedAugmentsResource && cachedAugmentsCatalog.length) return { map: cachedAugmentsResource, list: cachedAugmentsCatalog };
    try {
      if (!Object.keys(cachedAugmentsResource).length) {
        const resources = await getResourceFile('augments', 'zh-CN', undefined, { fast: true });
        if (!Object.keys(cachedAugmentsResource).length) cachedAugmentsResource = resources.value ?? {};
      }
      catalogSource = cachedAugmentsResource;
      cachedAugmentsCatalog = Object.entries(cachedAugmentsResource)
        .filter(([id, meta]) => Number(id) > 0 && typeof meta?.name === 'string' && meta.name.trim())
        .map(([id, meta]) => ({
          id: Number(id),
          name: meta.name,
          slug: meta.slug ?? '',
          rarity: meta.rarity ?? '',
          icon: meta.icon ? `${DATA_BASE}/${String(meta.icon).replace(/^\/+/, '')}` : '',
          _initials: toPinyinInitials(meta.name),
        }));
    } catch {
      // Non-fatal fallback.
    }
    return { map: cachedAugmentsResource, list: cachedAugmentsCatalog };
  }

  function getSession() {
    return {
      ...session,
      picked: [...session.picked],
      offered: [...session.offered],
      pendingTransmute: session.pendingTransmute ? { ...session.pendingTransmute, targetRarities: [...(session.pendingTransmute.targetRarities || [])] } : null,
      lastAutoReset: session.lastAutoReset ? { ...session.lastAutoReset } : null,
    };
  }

  function syncPendingTransmuteFromPicked(prevPicked, nextPicked) {
    // Remove dismissed flags for augments no longer held.
    for (const id of [...dismissedTransmuteIds]) {
      if (!nextPicked.includes(id)) dismissedTransmuteIds.delete(id);
    }
    // Clear pending if its source augment was replaced/removed.
    if (session.pendingTransmute && !nextPicked.includes(session.pendingTransmute.sourceId)) {
      session.pendingTransmute = null;
    }
    // Auto-open prompt when a NEW immediate transmute augment enters picked.
    const newlyAdded = nextPicked.filter((id) => !prevPicked.includes(id));
    for (const id of newlyAdded) {
      if (dismissedTransmuteIds.has(id)) continue;
      const meta = cachedAugmentsResource?.[String(id)] ?? {};
      const pending = buildPendingTransmute(id, cachedAugmentsResource, nextPicked);
      if (pending) {
        session.pendingTransmute = pending;
        break;
      }
    }
  }

  function updateSession(patch = {}, source = 'ui') {
    let changed = false;
    const prevPicked = [...session.picked];
    if ('championId' in patch) {
      const nextChamp = Number(patch.championId) > 0 ? Number(patch.championId) : null;
      if (nextChamp !== session.championId) { session.championId = nextChamp; changed = true; }
    }
    if ('dataset' in patch && (patch.dataset === 'high' || patch.dataset === 'all')) {
      if (patch.dataset !== session.dataset) { session.dataset = patch.dataset; changed = true; }
    }
    if ('stage' in patch) {
      const nextStage = Math.min(4, Math.max(1, Math.round(Number(patch.stage) || 1)));
      if (nextStage !== session.stage) { session.stage = nextStage; changed = true; }
    }
    if ('picked' in patch && Array.isArray(patch.picked)) {
      const nextPicked = normalizeIds(patch.picked).slice(0, 6);
      if (JSON.stringify(nextPicked) !== JSON.stringify(session.picked)) {
        session.picked = nextPicked;
        changed = true;
        if (!('pendingTransmute' in patch)) {
          syncPendingTransmuteFromPicked(prevPicked, nextPicked);
        }
      }
    }
    if ('offered' in patch && Array.isArray(patch.offered)) {
      const nextOffered = normalizeIds(patch.offered).slice(0, 4);
      if (JSON.stringify(nextOffered) !== JSON.stringify(session.offered)) { session.offered = nextOffered; changed = true; }
    }
    if ('overlayEnabled' in patch && typeof patch.overlayEnabled === 'boolean') {
      if (patch.overlayEnabled !== session.overlayEnabled) { session.overlayEnabled = patch.overlayEnabled; changed = true; }
    }
    if ('autoRefreshEnabled' in patch && typeof patch.autoRefreshEnabled === 'boolean') {
      if (patch.autoRefreshEnabled !== session.autoRefreshEnabled) { session.autoRefreshEnabled = patch.autoRefreshEnabled; changed = true; }
    }
    if ('edgeSide' in patch && (patch.edgeSide === 'left' || patch.edgeSide === 'right')) {
      if (patch.edgeSide !== session.edgeSide) { session.edgeSide = patch.edgeSide; changed = true; }
    }
    if ('edgeYRatio' in patch && Number.isFinite(Number(patch.edgeYRatio))) {
      const nextY = Math.max(0.08, Math.min(0.86, Number(patch.edgeYRatio)));
      if (Math.abs(nextY - session.edgeYRatio) > 0.001) { session.edgeYRatio = nextY; changed = true; }
    }
    if ('livePhase' in patch && typeof patch.livePhase === 'string') {
      if (patch.livePhase !== session.livePhase) { session.livePhase = patch.livePhase; changed = true; }
    }
    if ('matchKey' in patch) {
      if (patch.matchKey !== session.matchKey) { session.matchKey = patch.matchKey; changed = true; }
    }
    if ('autoResetSeq' in patch && Number.isFinite(Number(patch.autoResetSeq))) {
      if (Number(patch.autoResetSeq) !== session.autoResetSeq) { session.autoResetSeq = Number(patch.autoResetSeq); changed = true; }
    }
    if ('lastAutoReset' in patch) {
      session.lastAutoReset = patch.lastAutoReset;
      changed = true;
    }
    if ('pendingTransmute' in patch) {
      session.pendingTransmute = patch.pendingTransmute;
      changed = true;
    }
    if ('lastAction' in patch) {
      session.lastAction = patch.lastAction;
      changed = true;
    }
    if (changed) {
      session.revision += 1;
      session.updatedAt = Date.now();
      onSessionUpdate?.(getSession(), source);
    }
    return getSession();
  }

  function applyLiveLifecycle(state) {
    const lifecycle = matchTracker.observe(state, session);
    const nextPhase = state?.phase || 'offline';
    if (lifecycle.shouldClear) {
      chatTracker.reset();
      chatScope = null;
      dismissedTransmuteIds.clear();
      const nextSeq = session.autoResetSeq + 1;
      const nextChamp = state.phase === 'lobby'
        ? null
        : (Number(state.currentChampionId) > 0 ? Number(state.currentChampionId) : null);
      updateSession({
        championId: nextChamp,
        stage: 1,
        picked: [],
        offered: [],
        pendingTransmute: null,
        livePhase: nextPhase,
        matchKey: lifecycle.matchKey,
        autoResetSeq: nextSeq,
        lastAutoReset: { seq: nextSeq, reason: lifecycle.reason, at: Date.now() },
      }, 'auto-match-reset');
    } else if ((lifecycle.matchKey && lifecycle.matchKey !== session.matchKey) || nextPhase !== session.livePhase) {
      updateSession({
        ...(lifecycle.matchKey ? { matchKey: lifecycle.matchKey } : {}),
        livePhase: nextPhase,
      }, 'live-phase');
    }
    return lifecycle;
  }

  async function resolveTransmuteAction(body = {}) {
    await ensureAugmentCatalogLoaded();
    const srcId = Number(body?.sourceId || session.pendingTransmute?.sourceId || 0);
    if (body?.dismiss) {
      if (srcId > 0) dismissedTransmuteIds.add(srcId);
      updateSession({ pendingTransmute: null }, 'transmute-dismiss');
      return { ok: true, dismissed: srcId, session: getSession() };
    }
    if (body?.reopen && srcId > 0) {
      dismissedTransmuteIds.delete(srcId);
      const pending = buildPendingTransmute(srcId, cachedAugmentsResource, session.picked);
      if (!pending) return { ok: false, error: '该海克斯不是可替换的质变海克斯' };
      updateSession({ pendingTransmute: pending }, 'transmute-open');
      return { ok: true, pendingTransmute: pending, session: getSession() };
    }
    const targetIds = Array.isArray(body?.targetIds) ? body.targetIds : [];
    const meta = cachedAugmentsResource?.[String(srcId)] ?? {};
    const def = getTransmuteDefinition(srcId, meta);
    const mode = body?.mode || def?.mode || 'replace';
    const result = resolveTransmutePick({
      picked: session.picked,
      sourceId: srcId,
      targetIds,
      mode,
      maxPicked: 6,
    });
    if (!result.ok) return { ok: false, error: result.error, session: getSession() };
    dismissedTransmuteIds.delete(srcId);
    const names = targetIds.map((id) => cachedAugmentsResource?.[String(id)]?.name || `#${id}`).join(' + ');
    updateSession({
      picked: result.ids,
      pendingTransmute: null,
      lastAction: { type: 'resolve-transmute', sourceId: srcId, targetIds, names, at: Date.now() },
    }, 'transmute-resolve');
    return { ok: true, picked: result.ids, names, session: getSession() };
  }

  // Main UI and overlay can request the same frame. Only one request owns retries.
  let pendingScan = null;
  function scanAugmentsNow({ restart = false } = {}) {
    if (pendingScan && !restart) return pendingScan;
    const task = scanFrame(restart).finally(() => {
      if (pendingScan === task) pendingScan = null;
    });
    pendingScan = task;
    return task;
  }

  async function scanFrame(restart) {
    const started = performance.now();
    if (restart) {
      await screenOcr.restart();
      onOverlayAction?.({ action: 'restart-cursor' });
    }
    const startedAt = Date.now();
    const [result, catalog] = await Promise.all([
      screenOcr.readGameWindow(), ensureAugmentCatalogLoaded(),
    ]);
    const augmentsResource = { value: catalog.map };
    if (!catalog.list.length) throw new Error('海克斯词库暂不可用');
    const winW = result.window?.width ?? screenOcr.info?.largeur ?? 0;
    const winH = result.window?.height ?? screenOcr.info?.hauteur ?? 0;
    let mergedLines = Array.isArray(result.lines) ? [...result.lines] : [];
    let matches = matchAugmentNames(mergedLines, augmentsResource.value, {
      windowWidth: winW,
      windowHeight: winH,
    });
    let layoutCount = matches[0]?.layoutCount ?? (matches.length >= 4 ? 4 : 3);
    const sheet = result.frame && screenOcr.readTitleBoxes && titleSheet(matches,winW,winH,mergedLines);
    if (sheet) {
      const extra = await screenOcr.readTitleBoxes(result.frame, sheet).catch(() => null);
      if (extra?.lines?.length) {
        const recovered = unpackTitles(sheet,extra.lines,mergedLines,ocrIndex(catalog.map).literal);
        // Match retries separately so text from two OCR passes cannot be
        // concatenated. Only fill a missing slot on the original layout.
        const fresh = matchAugmentNames(recovered, catalog.map, {windowWidth:winW,windowHeight:winH});
        if (!matches.length) {
          if (fresh.length >= 2 && fresh.every(card => card.score === 1 && card.layoutCount === sheet.layout)) {
            matches = fresh;
            layoutCount = sheet.layout;
          }
        } else {
          for (const card of fresh) {
            if (card.layoutCount === layoutCount && !matches.some(m => m.slotIndex === card.slotIndex || m.id === card.id)) {
              matches.push(card);
            }
          }
        }
        matches.sort((a,b) => a.slotIndex-b.slotIndex);
        mergedLines.push(...recovered.map(({pass, ...line}) => line));
      }
    } else if ((!result.frame || !screenOcr.readTitleBoxes) && matches.length >= 2 && matches.length < layoutCount && winW > 0 && winH > 0 && typeof screenOcr.readGameWindowBox === 'function') {
      const anchors = layoutCount >= 4 ? [0.210, 0.403, 0.597, 0.790] : [0.309, 0.500, 0.691];
      const foundSlots = new Set(matches.map((m) => m.slotIndex));
      const missingSlots = anchors.map((_, idx) => idx).filter((idx) => !foundSlots.has(idx)).slice(0, 2);
      const avgY = matches.reduce((sum, m) => sum + (Number(m.titleY) || Number(m.y) || 0), 0) / matches.length;
      const boxW = Math.round(winW * (layoutCount >= 4 ? 0.165 : 0.185));
      const boxH = Math.round(winH * 0.068);
      let addedAny = false;
      for (const slotIdx of missingSlots) {
        const anchorX = Math.round(winW * anchors[slotIdx]);
        const box = {
          x: Math.max(0, Math.round(anchorX - boxW / 2)),
          y: Math.max(0, Math.round(avgY - boxH * 0.45)),
          width: boxW,
          height: boxH,
          // Invert the original pixels for a complementary pass. Upscaling the
          // already readable title again tends to blur small Chinese strokes.
          scale: 1.0,
          invert: true,
        };
        const retry = await screenOcr.readGameWindowBox(box).catch(() => null);
        if (Array.isArray(retry?.lines) && retry.lines.length) {
          mergedLines = mergedLines.concat(retry.lines);
          addedAny = true;
        }
      }
      if (addedAny) {
        const rematched = matchAugmentNames(mergedLines, augmentsResource.value, {
          windowWidth: winW,
          windowHeight: winH,
        });
        if (rematched.length > matches.length) {
          matches = rematched;
          layoutCount = matches[0]?.layoutCount ?? (matches.length >= 4 ? 4 : 3);
        }
      }
    }
    return {
      ms: Math.round(performance.now() - started),
      startedAt,
      captureMs: result.ms,
      mode: result.mode ?? null,
      window: result.window ?? null,
      lineCount: mergedLines.length,
      layoutCount,
      matches,
      lines: mergedLines,
    };
  }

  return {
    close() { closed = true; chatTracker.reset(); screenOcr.stop(); },
    getSession,
    updateSession,
    resolveTransmuteAction,
    ensureAugmentCatalogLoaded,
    scanAugmentsNow,
    warmupOcr: () => Promise.all([screenOcr.warmup?.(), ensureAugmentCatalogLoaded()]),
    readLiveState: readLive,
    recommend,
    async handle(request) {
        const url = new URL(request.url, 'http://127.0.0.1');
        const op = url.searchParams.get('op') ?? 'versions';
        try {
          if (op === 'session') {
            if (request.method === 'GET' || request.method === 'HEAD') {
              return Response.json({ ok: true, session: getSession() });
            }
            if (request.method === 'POST') {
              const body = await request.json().catch(() => ({}));
              await ensureAugmentCatalogLoaded();
              const updated = updateSession(body, body?.source || 'ui');
              return Response.json({ ok: true, session: updated });
            }
            return Response.json({ ok: false, error: '不支持的方法' }, { status: 405 });
          }
          if (op === 'resolve-transmute') {
            if (request.method !== 'POST') {
              return Response.json({ ok: false, error: '只允许 POST' }, { status: 405 });
            }
            const body = await request.json().catch(() => ({}));
            const result = await resolveTransmuteAction(body);
            return Response.json(result, { status: result.ok ? 200 : 400 });
          }
          if (op === 'offline-status') {
            return Response.json({ ok: true, op, offline: await offlineStore.getOfflineStatus() });
          }
          if (op === 'offline-refresh') {
            if (request.method !== 'POST') {
              return Response.json({ ok: false, error: '只允许 POST' }, { status: 405 });
            }
            const status = await offlineStore.updateFromNetwork();
            cache.clear();
            damageCache.clear();
            cachedAugmentsCatalog = [];
            cachedAugmentsResource = {};
            catalogSource = null;
            return Response.json({ ok: true, op, offline: status });
          }
          if (op === 'ocr-restart') {
            if (request.method !== 'POST') {
              return Response.json({ ok: false, error: '只允许 POST' }, { status: 405 });
            }
            const restarted = await screenOcr.restart();
            onOverlayAction?.({ action: 'restart-cursor' });
            return Response.json({
              ok: true,
              op,
              screen: {
                width: restarted.info?.largeur ?? screenOcr.info?.largeur ?? null,
                height: restarted.info?.hauteur ?? screenOcr.info?.hauteur ?? null,
                language: restarted.info?.langue ?? screenOcr.info?.langue ?? null,
              },
            });
          }
          if (op === 'overlay-action') {
            if (request.method !== 'POST') {
              return Response.json({ ok: false, error: '只允许 POST' }, { status: 405 });
            }
            const body = await request.json().catch(() => ({}));
            const result = onOverlayAction ? await onOverlayAction(body) : { ok: false, error: '悬浮窗服务未初始化' };
            return Response.json({ ok: result?.ok !== false, session: getSession(), ...result });
          }
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            return Response.json({ ok: false, error: '只允许 GET' }, { status: 405 });
          }
          if (op === 'chat-reset') {
            chatGeneration += 1;
            chatScope = null;
            chatTracker.reset();
            return Response.json({ ok: true, status: 'reset' });
          }
          if (op === 'chat-scan') {
            const generation = chatGeneration;
            // Requests happen only while the user enables the monitor. Screenshot
            // capture is additionally gated on a live game and matching champion.
            if (closed || chatBusy) return Response.json({ ok: true, status: 'busy', hints: [], captured: false });
            chatBusy = true;
            try {
              let game;
              try { game = await readChatGame(); } catch {
                chatScope = null; chatTracker.reset();
                return Response.json({ ok: true, status: 'waiting-game', captured: false, hints: [], note: '等待游戏对局，未截图。' });
              }
              if (closed || generation !== chatGeneration) return Response.json({ ok: true, status: 'closed', captured: false, hints: [] });
              const resources = await getResourceFile('champions', 'zh-CN');
              const scope = getChatGameScope(game, resources.value, chatScope);
              if (!scope) {
                chatScope = null; chatTracker.reset();
                return Response.json({ ok: true, status: 'waiting-player', captured: false, hints: [], note: '尚不能确认本机玩家和英雄，未截图。' });
              }
              if (closed || generation !== chatGeneration) return Response.json({ ok: true, status: 'closed', hints: [], captured: false });
              chatScope = scope;
              const championId = Number(url.searchParams.get('champion') || 0);
              if (scope.championId !== championId) {
                return Response.json({ ok: true, status: 'champion-mismatch', scope, captured: false, hints: [], note: '助手当前英雄与对局英雄不同，请先更新英雄选择。' });
              }
              const picked = normalizeIds(String(url.searchParams.get('picked') || '').split(','));
              const augments = await getResourceFile('augments', 'zh-CN', undefined, { fast: true });
              const catalog = Object.entries(augments.value).map(([id, meta]) => ({ id: Number(id), ...meta }));
              if (!picked.some(id => /质变/.test(augments.value[String(id)]?.name || ''))) {
                return Response.json({ ok: true, status: 'waiting-transmute', scope, captured: false, hints: [], note: '已开启；已选记录中有质变海克斯时才截图监听。' });
              }
              if (closed || generation !== chatGeneration) return Response.json({ ok: true, status: 'closed', captured: false, hints: [] });
              const result = await screenOcr.readGameChat();
              if (closed || generation !== chatGeneration) return Response.json({ ok: true, status: 'closed', captured: false, hints: [] });
              const hints = chatTracker.observe(result.lines, catalog, picked, scope);
              return Response.json({ ok: true, status: 'watching', scope, captured: true, ms: result.ms, hints, note: hints.length ? '发现疑似质变提示，请核对后确认替换。' : '正监听左下角聊天区；识别结果只用于质变候选，不会自动改已选。' });
            } catch (error) {
              return Response.json({ ok: true, status: 'capture-unavailable', scope: chatScope, hints: [], captured: false, note: `聊天区识别暂停：${error.message}` });
            } finally { chatBusy = false; }
          }
          if (op === 'versions') {
            const versions = await getVersions();
            return Response.json({ ok: true, ...versions });
          }
          if (op === 'live') {
            const state = await readLive({ refresh: url.searchParams.get('refresh') === '1' });
            applyLiveLifecycle(state);
            return Response.json({
              ok: true,
              ...state,
              matchKey: session.matchKey,
              autoResetSeq: session.autoResetSeq,
              lastAutoReset: session.lastAutoReset,
            });
          }
          if (op === 'champions') {
            const fast = url.searchParams.get('fast') === '1';
            const dataset = url.searchParams.get('dataset') === 'all' ? 'all' : 'high';
            const version = await resolveVersion(url.searchParams.get('version') || undefined, { fast });
            const [rankings, resources] = await Promise.all([
              getDataFile('champion-rankings.json', dataset, version, { fast }),
              getResourceFile('champions', 'zh-CN', version, { fast }),
            ]);
            AUGMENT_ASSET_BASE.value = DATA_BASE;
            const rows = (rankings.value?.rows ?? []).map((row) => compactChampionRow(row, resources.value));
            return Response.json({
              ok: true, op, dataset, version: rankings.chosen.version, dataDate: rankings.chosen.dataDate,
              dataSourceMode: fast ? 'offline-instant' : (rankings.offlineFallback ? 'offline-fallback' : 'online'),
              offlineFallback: Boolean(rankings.offlineFallback),
              provenance: sourceReceipt(rankings.chosen, dataset),
              assetsBase: AUGMENT_ASSET_BASE.value, rows,
            });
          }
          if (op === 'augment-catalog') {
            const fast = url.searchParams.get('fast') === '1';
            const resources = await getResourceFile('augments', 'zh-CN', undefined, { fast });
            if (!fast || !Object.keys(cachedAugmentsResource).length) {
              cachedAugmentsResource = resources.value ?? cachedAugmentsResource;
            }
            return Response.json({
              ok: true, version: resources.chosen.version, assetsBase: DATA_BASE,
              dataSourceMode: fast ? 'offline-instant' : (resources.offlineFallback ? 'offline-fallback' : 'online'),
              catalog: Object.entries(resources.value ?? {})
                .filter(([id, meta]) => Number(id) > 0 && typeof meta?.name === 'string' && meta.name.trim())
                .map(([id, meta]) => ({ id: Number(id), name: meta.name, slug: meta.slug ?? '', rarity: meta.rarity ?? '', icon: meta.icon ?? '', initials: toPinyinInitials(meta.name) })),
            });
          }
          if (op === 'augments') {
            const fast = url.searchParams.get('fast') === '1';
            const dataset = url.searchParams.get('dataset') === 'all' ? 'all' : 'high';
            const version = await resolveVersion(url.searchParams.get('version') || undefined, { fast });
            const [rankings, resources] = await Promise.all([
              getDataFile('augment-rankings.json', dataset, version, { fast }),
              getResourceFile('augments', 'zh-CN', version, { fast }),
            ]);
            AUGMENT_ASSET_BASE.value = DATA_BASE;
            const rows = (rankings.value?.all ?? []).map((row) => compactAugmentRow(row, resources.value));
            const stageMap = {};
            for (const [stage, stageRows] of Object.entries(rankings.value?.stages ?? {})) {
              stageMap[stage] = (stageRows ?? []).map((row) => compactAugmentRow(row, resources.value));
            }
            return Response.json({
              ok: true, op, dataset, version: rankings.chosen.version, dataDate: rankings.chosen.dataDate,
              dataSourceMode: fast ? 'offline-instant' : (rankings.offlineFallback ? 'offline-fallback' : 'online'),
              offlineFallback: Boolean(rankings.offlineFallback),
              provenance: sourceReceipt(rankings.chosen, dataset),
              assetsBase: AUGMENT_ASSET_BASE.value, rows, stages: stageMap,
              // Full name catalog is intentionally not filtered by statistics.
              catalog: Object.entries(resources.value ?? {})
                .filter(([id, meta]) => Number(id) > 0 && typeof meta?.name === 'string' && meta.name.trim())
                .map(([id, meta]) => ({ id: Number(id), name: meta.name, slug: meta.slug ?? '', rarity: meta.rarity ?? '', icon: meta.icon ?? '' })),
            });
          }
          if (op === 'guide') {
            const dataset = url.searchParams.get('dataset') === 'all' ? 'all' : 'high';
            const version = await resolveVersion(url.searchParams.get('version') || undefined);
            const rawId = url.searchParams.get('champion') ?? url.searchParams.get('id');
            const id = await resolveChampionId(rawId, version);
            const withSingle = url.searchParams.get('singleAugments') !== '0';
            const [detail, augmentsResource, itemsResource, single] = await Promise.all([
              getDataFile(`champion-details/${id}.json`, dataset, version),
              getResourceFile('augments', 'zh-CN', version),
              getResourceFile('items', 'zh-CN', version),
              withSingle
                ? getDataFile(`champion-details/${id}-single-augments.json`, dataset, version).catch(() => null)
                : Promise.resolve(null),
            ]);
            AUGMENT_ASSET_BASE.value = DATA_BASE;
            const championResource = await getResourceFile('champions', 'zh-CN', version);
            const singleBuildsById = Object.fromEntries((single?.value?.builds ?? []).map((row) => [String(row.augmentId), { archetypes: row.archetypes ?? [] }]));
            const singleItemsById = Object.fromEntries((single?.value?.items ?? []).map((row) => [String(row.augmentId), row]));
            const stageMap = {};
            for (const [stage, rows] of Object.entries(detail.value?.augments?.stages ?? {})) {
              stageMap[stage] = (rows ?? []).map((row) => {
                const meta = augmentsResource.value?.[String(row.id)] ?? {};
                return {
                  ...compactAugmentRow(row, augmentsResource.value),
                  augmentWinRate: pct(row.augmentWinRate),
                  augmentTier: row.augmentTier ?? '',
                  icon: assetUrl(detail.chosen, meta.icon),
                };
              });
            }
            const overallAugments = (detail.value?.augments?.all ?? []).map((row) => ({
              ...compactAugmentRow(row, augmentsResource.value),
              augmentWinRate: pct(row.augmentWinRate),
              augmentRank: row.augmentRank,
              augmentTier: row.augmentTier,
            }));
            return Response.json({
              ok: true, op, dataset, version: detail.chosen.version, dataDate: detail.chosen.dataDate,
              assetsBase: AUGMENT_ASSET_BASE.value,
              id,
              champion: {
                id,
                ...compactChampionRow({
                  id,
                  rank: detail.value?.champion?.rank,
                  tier: detail.value?.champion?.tier,
                  winRate: detail.value?.champion?.stats?.winRate,
                  pickRate: detail.value?.champion?.stats?.pickRate,
                  sampleCount: detail.value?.champion?.stats?.sampleCount,
                }, championResource.value),
              },
              summoners: (detail.value?.summoners ?? []).slice(0, 5).map((row) => ({
                spells: (row.spells ?? []).map((x) => Number(x.id)),
                winRate: pct(row.winRate),
                pickRate: pct(row.pickRate),
                sampleCount: row.sampleCount,
              })),
              skills: (detail.value?.skills ?? []).slice(0, 6).map((row) => ({
                order: row.order,
                winRate: pct(row.winRate),
                pickRate: pct(row.pickRate),
                sampleCount: row.sampleCount,
              })),
              augments: overallAugments,
              stages: stageMap,
              augmentCombinations: (detail.value?.augmentCombinations ?? []).slice(0, 20).map((row) => ({
                augmentIds: row.augmentIds,
                winRate: pct(row.winRate),
                pickRate: pct(row.pickRate),
                sampleCount: row.sampleCount,
              })),
              items: {
                all: decorateItemRows(itemsResource.value, detail.value?.items?.filtered?.all, detail.chosen, 20),
              },
              builds: (detail.value?.builds?.filtered?.archetypes ?? []).slice(0, 4).map((arch) => summarizeArchetypeBuild(arch, itemsResource.value, { championId: id, championItemsAll: detail.value?.items?.filtered?.all ?? [] })),
              singleAugmentItems: Object.fromEntries(Object.entries(singleItemsById).map(([id, row]) => [
                id,
                decorateItemRows(itemsResource.value, row?.all, detail.chosen, 12),
              ])),
              singleAugmentBuilds: Object.fromEntries(Object.keys(singleBuildsById).map(augId => [
                augId,
                buildForAugment(Number(augId), { archetypes: detail.value?.builds?.filtered?.archetypes ?? [] }, singleBuildsById, itemsResource.value, id),
              ])),
            });
          }
          if (op === 'augment-detail') {
            const dataset = url.searchParams.get('dataset') === 'all' ? 'all' : 'high';
            const version = await resolveVersion(url.searchParams.get('version') || undefined);
            const id = Number(url.searchParams.get('id'));
            if (!Number.isFinite(id) || id <= 0) return Response.json({ ok: false, error: '缺少海克斯 id' }, { status: 400 });
            const [detail, resources] = await Promise.all([
              getDataFile(`augment-details/${id}.json`, dataset, version),
              getResourceFile('augments', 'zh-CN', version),
            ]);
            AUGMENT_ASSET_BASE.value = DATA_BASE;
            return Response.json({
              ok: true, op, id, version: detail.chosen.version, dataDate: detail.chosen.dataDate,
              combinations: (detail.value?.combinations ?? []).map((row) => ({
                augmentIds: row.augmentIds,
                winRate: pct(row.winRate),
                pickRate: pct(row.pickRate),
                sampleCount: row.sampleCount,
              })),
              stageRows: Object.fromEntries(Object.entries(detail.value?.stages ?? {}).map(([stage, rows]) => [
                stage,
                (rows ?? []).map((row) => compactAugmentRow(row, resources.value)),
              ])),
              topChampions: (detail.value?.champions?.all ?? []).slice(0, 12).map((row) => ({
                championId: Number(row.championId),
                winRate: pct(row.winRate),
                tier: row.tier,
                sampleCount: row.sampleCount,
              })),
            });
          }
          if (op === 'ocr') {
            const scope = () => JSON.stringify([session.matchKey,session.autoResetSeq,session.championId,
              session.livePhase,session.overlayEnabled,session.picked]);
            const previous = scope();
            let scan;
            try {
              scan = await scanAugmentsNow({ restart: url.searchParams.get('restart') === '1' });
            } catch (error) {
              // A hidden game is a capture issue. Leave the worker and any
              // existing offers intact, including the overlay's click state.
              if (!error?.captureUnavailable) throw error;
              return Response.json({ ok:true, op, matches:[], capture:'unavailable', note:error.message });
            }
            if (scope() !== previous) {
              return Response.json({ok:true, op, matches:[], note:'本次识别期间对局或已选记录发生了变化，已忽略旧画面。'});
            }
            if (scan.matches.length >= 2) await onManualScan?.(scan);
            const debug = url.searchParams.get('debug') === '1';
            const totalSlots = scan.layoutCount || (scan.matches.length >= 4 ? 4 : 3);
            return Response.json({
              ok: true,
              op,
              ms: scan.ms,
              mode: scan.mode,
              window: scan.window,
              layoutCount: totalSlots,
              lineCount: scan.lineCount,
              capture: scan.mode === 'screen-fallback' ? 'screen' : 'game-window',
              screen: {
                width: screenOcr.info?.largeur ?? null,
                height: screenOcr.info?.hauteur ?? null,
                language: screenOcr.info?.langue ?? null,
              },
              matches: scan.matches,
              ...(debug ? { lines: scan.lines.slice(0, 40) } : {}),
              note: scan.matches.length
                ? undefined
                : '没有匹配到海克斯名称。请在卡牌完整显示时点击，并优先使用无边框窗口模式。',
            });
          }
          if (op === 'recommend') {
            const stage = Number(url.searchParams.get('stage') || 1);
            const picked = normalizeIds(String(url.searchParams.get('picked') || '').split(','));
            let enemyItems;
            try {
              const bags = JSON.parse(url.searchParams.get('enemyItems') || 'null');
              if (Array.isArray(bags)) enemyItems = bags.slice(0,5).map(b => Array.isArray(b) ? b.slice(0,7) : []);
            } catch { /* optional enemy item data */ }
            const liveItemsRaw = url.searchParams.get('liveItems');
            let liveItems = undefined;
            if (liveItemsRaw) {
              try {
                const parsed = JSON.parse(liveItemsRaw);
                if (Array.isArray(parsed)) liveItems = parsed;
              } catch {
                liveItems = String(liveItemsRaw).split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0);
              }
            }
            const value = await recommend({
              fast: url.searchParams.get('fast') === '1',
              dataset: url.searchParams.get('dataset'),
              version: url.searchParams.get('version') || undefined,
              currentChampionId: Number(url.searchParams.get('champion') || 0) || undefined,
              stage,
              offeredAugmentIds: String(url.searchParams.get('offered') || '').split(',').map(Number).filter(Boolean),
              pickedAugmentIds: String(url.searchParams.get('picked') || '').split(',').map(Number).filter(Boolean),
              augmentId: Number(url.searchParams.get('augmentId') || 0) || undefined,
              candidateChampionIds: String(url.searchParams.get('candidates') || '').split(',').map(Number).filter(Boolean),
              teamChampionIds: String(url.searchParams.get('team') || '').split(',').map(Number).filter(Boolean),
              liveItems, enemyItems,
              useLive: url.searchParams.get('live') !== '0',
            });
            return Response.json(value);
          }
          return Response.json({ ok: false, error: `未知 op: ${op}` }, { status: 400 });
        } catch (error) {
          return Response.json({ ok: false, error: String(error?.message ?? error) }, { status: 502 });
        }
    }
  };
}

export { matchAugmentNames as matchAugmentNamesForTests, inferCardSlots as __inferCardSlotsForTests, classifyItem as __classifyItemForTests };

export { buildTeamAnalysis as __teamAnalysisForTests, recommend as __recommendForTests, rankAugments as __rankAugmentsForTests, buildForAugment as __buildForTests, parseLeagueClientUxLog as __parseLeagueClientUxLogForTests, resolveChampionIdFromLive as __resolveChampionIdFromLiveForTests };
