/**
 * Transmute / random-augment pool evaluation, zero-dependency Chinese pinyin
 * initial search, and picked-list resolution engine (v1.2.0).
 *
 * Covers:
 *  - 1237 质变：黄金阶 (silver -> 1 random gold)
 *  - 1238 质变：棱彩阶 (gold   -> 1 random prismatic)
 *  - 1243 质变：混沌   (prismatic -> 2 random augments of any rarity)
 *  - 12317 潘朵拉的盒子 (prismatic -> replace all augments with random prismatics)
 *  - 1337 尊我为王     (prismatic -> quest bonus +1 random prismatic)
 *  - Plus dynamic fallback for future augments containing "质变".
 */

export const TRANSMUTE_META_IDS = new Set([1237, 1238, 1243, 12317]);
const ALL_RARITIES = ['silver', 'gold', 'prismatic'];

const FIXED_DEFINITIONS = {
  1237: {
    id: 1237,
    kind: 'transmute-gold',
    mode: 'replace',
    drawCount: 1,
    targetRarities: ['gold'],
    shortLabel: '随机 1 个黄金阶',
    immediate: true,
  },
  1238: {
    id: 1238,
    kind: 'transmute-prismatic',
    mode: 'replace',
    drawCount: 1,
    targetRarities: ['prismatic'],
    shortLabel: '随机 1 个棱彩阶',
    immediate: true,
  },
  1243: {
    id: 1243,
    kind: 'transmute-chaos',
    mode: 'replace',
    drawCount: 2,
    targetRarities: [...ALL_RARITIES],
    shortLabel: '随机 2 个海克斯',
    immediate: true,
  },
  12317: {
    id: 12317,
    kind: 'pandora',
    mode: 'replace-all',
    drawCount: null,
    targetRarities: ['prismatic'],
    shortLabel: '全部符文洗为随机棱彩',
    immediate: true,
  },
  1337: {
    id: 1337,
    kind: 'king-me',
    mode: 'bonus',
    drawCount: 1,
    targetRarities: ['prismatic'],
    shortLabel: '任务完成后额外获 1 个随机棱彩',
    immediate: false,
  },
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function shrinkRate(rate, sample, prior = 0.5, strength = 180) {
  const wr = Number.isFinite(rate) ? rate : prior;
  const n = Math.max(0, Number(sample) || 0);
  const p = Number.isFinite(prior) ? prior : 0.5;
  return (wr * n + p * strength) / (n + strength);
}

/** Return transmute metadata definition for an augment, or null if not a transmute/random card. */
export function getTransmuteDefinition(augmentId, meta = {}) {
  const id = Number(augmentId);
  if (FIXED_DEFINITIONS[id]) {
    return { ...FIXED_DEFINITIONS[id], targetRarities: [...FIXED_DEFINITIONS[id].targetRarities] };
  }
  const name = String(meta?.name || '');
  if (/质变/.test(name)) {
    const isPrismatic = /棱彩/.test(name);
    const isGold = /黄金/.test(name);
    return {
      id,
      kind: isPrismatic ? 'transmute-prismatic' : isGold ? 'transmute-gold' : 'transmute-dynamic',
      mode: 'replace',
      drawCount: /2个|两个|混沌/.test(name) ? 2 : 1,
      targetRarities: isPrismatic ? ['prismatic'] : isGold ? ['gold'] : [...ALL_RARITIES],
      shortLabel: isPrismatic ? '随机棱彩阶' : isGold ? '随机黄金阶' : '随机海克斯',
      immediate: true,
    };
  }
  return null;
}

/** Build a pending transmute prompt object when a player picks an immediate transmute card. */
export function buildPendingTransmute(sourceId, augmentsCatalog = {}, currentPicked = []) {
  const id = Number(sourceId);
  const meta = augmentsCatalog?.[String(id)] ?? {};
  const def = getTransmuteDefinition(id, meta);
  if (!def || !def.immediate) return null;
  const count = def.mode === 'replace-all'
    ? Math.max(1, Math.min(6, Array.isArray(currentPicked) ? currentPicked.length : 1))
    : (def.drawCount || 1);
  return {
    sourceId: id,
    sourceName: meta.name || `海克斯 ${id}`,
    kind: def.kind,
    mode: def.mode,
    drawCount: count,
    targetRarities: [...def.targetRarities],
    shortLabel: def.shortLabel,
  };
}

/**
 * Evaluate whether picking a transmute/random augment is worth it given the
 * CURRENT remaining augment pool, current picked synergies, and competing offered cards.
 */
export function evaluateTransmutePool({
  candidate,
  def,
  stageCandidatesById = new Map(),
  overallRowsById = new Map(),
  augments = {},
  pickedIds = [],
  offeredIds = [],
  stage = 1,
  championBaseWinRate = 0.5,
}) {
  if (!candidate || !def) return null;
  const pickedSet = new Set((pickedIds || []).map(Number).filter((n) => n > 0));
  const offeredSet = new Set((offeredIds || []).map(Number).filter((n) => n > 0));
  const raritySet = new Set(def.targetRarities || ALL_RARITIES);
  const stageNum = Number(stage) || 1;
  const baseWR = Number.isFinite(championBaseWinRate) ? championBaseWinRate : 0.5;

  let catalogPoolSize = 0;
  const buildPool = (enforceStageFilter) => {
    const out = [];
    for (const [rawId, meta] of Object.entries(augments || {})) {
      const id = Number(rawId);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (!meta || !raritySet.has(meta.rarity)) continue;
      if (id === Number(candidate.id) || TRANSMUTE_META_IDS.has(id)) continue;
      if (offeredSet.has(id)) continue;
      if (def.mode !== 'replace-all' && pickedSet.has(id)) continue;
      if (!enforceStageFilter) catalogPoolSize++;

      const overall = overallRowsById.get(id);
      if (enforceStageFilter && Array.isArray(overall?.availableStages) && overall.availableStages.length > 0
        && overall.stageAgnostic !== true && !overall.availableStages.includes(stageNum)) {
        continue;
      }

      const st = stageCandidatesById.get(id);
      let score = null;
      let tier = '';
      if (st && st.hasStageData && Number.isFinite(st.score)) {
        score = st.score;
        tier = st.tier || '';
      } else if (overall && Number.isFinite(overall.sampleCount) && overall.sampleCount > 0 && Number.isFinite(overall.winRate)) {
        score = shrinkRate(overall.winRate, overall.sampleCount, baseWR, 180);
        tier = overall.tier || overall.augmentTier || '';
      }
      if (!Number.isFinite(score)) continue;
      out.push({
        id,
        name: meta.name || `#${id}`,
        rarity: meta.rarity || '',
        tier,
        score,
        rankingScore: Math.round(score * 10000) / 100,
      });
    }
    return out;
  };

  let pool = buildPool(true);
  if (pool.length < 10) {
    catalogPoolSize = 0;
    pool = buildPool(false);
  } else {
    // Still count full catalog size for disclosure.
    catalogPoolSize = Object.entries(augments || {}).filter(([rawId, m]) => {
      const id = Number(rawId);
      return Number.isInteger(id) && id > 0 && m && raritySet.has(m.rarity)
        && id !== Number(candidate.id) && !TRANSMUTE_META_IDS.has(id)
        && !offeredSet.has(id) && (def.mode === 'replace-all' || !pickedSet.has(id));
    }).length;
  }

  if (!pool.length) return null;

  pool.sort((a, b) => b.score - a.score);
  const poolSize = pool.length;
  const expectedScore = pool.reduce((sum, g) => sum + g.score, 0) / poolSize;
  const expectedRankingScore = Math.round(expectedScore * 10000) / 100;

  const isHighTier = (g) => /^(?:S\+|S|A\+|A)$/i.test(String(g.tier || '')) || g.score >= baseWR + 0.02;
  const isTrapTier = (g) => /^(?:C|D)$/i.test(String(g.tier || '')) || g.score <= baseWR - 0.02;
  const highTierShare = Math.round((pool.filter(isHighTier).length / poolSize) * 1000) / 10;
  const trapShare = Math.round((pool.filter(isTrapTier).length / poolSize) * 1000) / 10;
  const topHits = pool.slice(0, 4).map(({ id, name, rarity, tier, rankingScore }) => ({
    id, name, rarity, tier, rankingScore,
  }));

  // Find strongest competing card among current offered options.
  let bestAlt = null;
  if (offeredSet.size >= 2) {
    for (const altId of offeredSet) {
      if (altId === Number(candidate.id)) continue;
      const altCand = stageCandidatesById.get(altId);
      if (altCand && altCand.hasStageData && Number.isFinite(altCand.score)) {
        if (!bestAlt || altCand.score > bestAlt.score) {
          bestAlt = { id: altId, name: altCand.name, score: altCand.score, rankingScore: Math.round(altCand.score * 10000) / 100 };
        }
      }
    }
  }
  const benchmarkScore = bestAlt
    ? bestAlt.score
    : (() => {
      const allStage = [...stageCandidatesById.values()]
        .filter((c) => c.hasStageData && Number.isFinite(c.score) && !TRANSMUTE_META_IDS.has(c.id))
        .map((c) => c.score)
        .sort((a, b) => b - a);
      return allStage.length ? allStage[Math.min(allStage.length - 1, Math.floor(allStage.length * 0.35))] : expectedScore;
    })();

  let effectiveScore = candidate.hasStageData && Number.isFinite(candidate.score) ? candidate.score : null;
  let beatProb = 0.5;
  let holdingsWarning = '';

  if (def.mode === 'replace' && def.drawCount === 1) {
    // 1237 (gold) / 1238 (prismatic): blend empirical card performance with current remaining pool expectation.
    if (candidate.hasStageData && Number.isFinite(candidate.score)) {
      effectiveScore = 0.55 * expectedScore + 0.45 * candidate.score;
    }
    beatProb = pool.filter((g) => g.score > benchmarkScore).length / poolSize;
  } else if (def.mode === 'replace' && def.drawCount === 2) {
    // 1243 (chaos): 2 random draws without replacement from quantile-sampled pool.
    const anchor = candidate.hasStageData && Number.isFinite(candidate.score)
      ? candidate.score
      : (baseWR + 0.012);
    effectiveScore = candidate.hasStageData
      ? clamp(anchor + 0.45 * (expectedScore - baseWR), 0.35, 0.78)
      : null;
    const basePair = effectiveScore ?? anchor;
    const sampleCount = Math.min(30, poolSize);
    const reps = [];
    for (let i = 0; i < sampleCount; i++) {
      const idx = Math.floor((i + 0.5) * poolSize / sampleCount);
      reps.push(pool[idx].score);
    }
    let wins = 0;
    let totalPairs = 0;
    for (let i = 0; i < reps.length; i++) {
      for (let j = i + 1; j < reps.length; j++) {
        const pairScore = basePair + 0.55 * ((reps[i] - expectedScore) + (reps[j] - expectedScore));
        if (pairScore > benchmarkScore) wins++;
        totalPairs++;
      }
    }
    beatProb = totalPairs > 0 ? wins / totalPairs : 0.5;
  } else if (def.mode === 'replace-all') {
    // 12317 (Pandora's Box): evaluates net upgrade/downgrade of replacing ALL current picked augments.
    let deltaHold = 0;
    const strongNames = [];
    const heldScores = [];
    for (const pid of pickedSet) {
      const pSt = stageCandidatesById.get(pid);
      const pOv = overallRowsById.get(pid);
      const pScore = (pSt && pSt.hasStageData && Number.isFinite(pSt.score))
        ? pSt.score
        : (pOv && Number.isFinite(pOv.sampleCount) && pOv.sampleCount > 0 && Number.isFinite(pOv.winRate))
          ? shrinkRate(pOv.winRate, pOv.sampleCount, baseWR, 180)
          : baseWR;
      heldScores.push(pScore);
      const diff = expectedScore - pScore;
      deltaHold += clamp(diff, -0.045, 0.045) * 0.55;
      if (pScore > expectedScore + 0.018) {
        strongNames.push(augments?.[String(pid)]?.name || `#${pid}`);
      }
    }
    if (strongNames.length > 0) {
      holdingsWarning = `警告：会洗掉你已有的强势海克斯「${strongNames.join(' / ')}」`;
    }
    if (candidate.hasStageData && Number.isFinite(candidate.score)) {
      effectiveScore = clamp(0.45 * candidate.score + 0.55 * expectedScore + deltaHold, 0.35, 0.75);
    }
    const targetAvg = heldScores.length
      ? (heldScores.reduce((a, b) => a + b, 0) + benchmarkScore) / (heldScores.length + 1)
      : benchmarkScore;
    // Compare mean of K prismatic draws against keeping current picks + best alternative.
    const k = Math.max(1, heldScores.length + 1);
    const variance = pool.reduce((s, g) => s + (g.score - expectedScore) ** 2, 0) / poolSize;
    const stdMean = Math.sqrt(variance / k);
    if (stdMean < 1e-6) {
      beatProb = expectedScore > targetAvg ? 1 : 0;
    } else {
      const z = (expectedScore - targetAvg) / stdMean;
      // Smooth logistic approximation of standard normal CDF.
      beatProb = 1 / (1 + Math.exp(-1.702 * z));
    }
    if (holdingsWarning) beatProb = Math.min(beatProb, 0.32);
  } else if (def.mode === 'bonus') {
    // 1337 (King Me): keeps card's own score and reports bonus prismatic pool info.
    beatProb = pool.filter((g) => g.score >= baseWR + 0.015).length / poolSize;
  }

  let verdict = 'situational';
  let verdictLabel = '均势可搏';
  if (def.mode === 'bonus') {
    verdict = 'worth';
    verdictLabel = '完成任务白送棱彩';
  } else if (holdingsWarning) {
    verdict = 'avoid';
    verdictLabel = '不建议洗牌';
  } else if (beatProb >= 0.55 || (bestAlt && effectiveScore !== null && effectiveScore >= bestAlt.score + 0.004)) {
    verdict = 'worth';
    verdictLabel = '值得质变';
  } else if (beatProb < 0.38) {
    verdict = 'avoid';
    verdictLabel = '不建议赌';
  }

  const beatProbPct = Math.round(clamp(beatProb, 0, 1) * 1000) / 10;
  const summaryParts = [
    verdictLabel,
    def.mode === 'bonus'
      ? `棱彩池 ${poolSize} 项，均分 ${expectedRankingScore.toFixed(1)}`
      : bestAlt
        ? `胜过「${bestAlt.name}」概率 ${beatProbPct.toFixed(0)}%`
        : `超越基准线概率 ${beatProbPct.toFixed(0)}%`,
    `好卡 ${highTierShare.toFixed(0)}% / 坑卡 ${trapShare.toFixed(0)}%`,
  ];
  if (holdingsWarning) summaryParts.unshift(holdingsWarning);

  return {
    kind: def.kind,
    mode: def.mode,
    drawCount: def.drawCount,
    targetRarities: [...def.targetRarities],
    shortLabel: def.shortLabel,
    poolSize,
    catalogPoolSize,
    expectedScore: Math.round(expectedScore * 10000) / 10000,
    expectedRankingScore,
    effectiveScore: effectiveScore !== null ? Math.round(effectiveScore * 10000) / 10000 : null,
    highTierShare,
    trapShare,
    beatProb: Math.round(clamp(beatProb, 0, 1) * 1000) / 1000,
    beatProbPct,
    verdict,
    verdictLabel,
    holdingsWarning,
    comparedWith: bestAlt ? { id: bestAlt.id, name: bestAlt.name, rankingScore: bestAlt.rankingScore } : null,
    topHits,
    summary: summaryParts.join(' · '),
  };
}

// --- Zero-dependency Chinese Pinyin initial generator ---
const PINYIN_COLLATOR = new Intl.Collator('zh-CN-u-co-pinyin');
const PINYIN_BOUNDARIES = [
  ['a', '阿'], ['b', '八'], ['c', '嚓'], ['d', '搭'], ['e', '妸'], ['f', '发'],
  ['g', '旮'], ['h', '哈'], ['j', '讥'], ['k', '咔'], ['l', '垃'], ['m', '妈'],
  ['n', '拿'], ['o', '噢'], ['p', '啪'], ['q', '期'], ['r', '然'], ['s', '撒'],
  ['t', '塌'], ['w', '挖'], ['x', '昔'], ['y', '压'], ['z', '匝'],
];
const PINYIN_OVERRIDES = {
  秘: 'm', 棱: 'l', 沌: 'd', 淬: 'c', 烁: 's', 噬: 's', 棘: 'j', 曜: 'y',
  铠: 'k', 魄: 'p', 狙: 'j', 蓄: 'x', 穹: 'q', 炽: 'c', 烬: 'j', 煞: 's',
  蚀: 's', 韧: 'r', 骸: 'h', 凛: 'l', 冥: 'm', 凰: 'h', 罡: 'g', 魇: 'y',
  飓: 'j', 羁: 'j', 绊: 'b', 霆: 't', 陨: 'y', 震: 'z', 盾: 'd', 嗜: 's',
  铸: 'z', 诀: 'j', 刃: 'r', 狱: 'y', 炼: 'l', 拳: 'q', 冲: 'c', 钢: 'g',
  化: 'h', 魂: 'h', 屹: 'y', 摸: 'm', 罪: 'z', 恶: 'e', 扳: 'b', 潘: 'p',
  朵: 'd', 沃: 'w', 格: 'g', 勒: 'l', 掠: 'l', 飙: 'b', 跃: 'y', 瞬: 's',
  幻: 'h', 影: 'y', 魅: 'm', 虹: 'h', 吸: 'x', 裁: 'c', 决: 'j', 耀: 'y',
  戮: 'l', 蔑: 'm', 渎: 'd', 瀚: 'h', 澜: 'l',
};

export function charToPinyinInitial(ch) {
  if (!ch) return '';
  if (/[a-z0-9]/i.test(ch)) return ch.toLowerCase();
  if (PINYIN_OVERRIDES[ch]) return PINYIN_OVERRIDES[ch];
  if (!/[\u4e00-\u9fff]/.test(ch)) return '';
  for (let i = PINYIN_BOUNDARIES.length - 1; i >= 0; i--) {
    if (PINYIN_COLLATOR.compare(ch, PINYIN_BOUNDARIES[i][1]) >= 0) {
      return PINYIN_BOUNDARIES[i][0];
    }
  }
  return 'a';
}

export function toPinyinInitials(text) {
  const s = String(text || '');
  let out = '';
  for (const ch of s) out += charToPinyinInitial(ch);
  return out;
}

export function getLetterGroup(initials) {
  const first = String(initials || '')[0]?.toLowerCase() || '';
  if (!first) return 'other';
  if (first >= 'a' && first <= 'g') return 'A-G';
  if (first >= 'h' && first <= 'n') return 'H-N';
  if (first >= 'o' && first <= 't') return 'O-T';
  return 'U-Z';
}

/** Search and filter transmute target augments by rarity, letter group, strength, or pinyin/Chinese query. */
export function searchTransmuteCandidates(catalog, query = '', options = {}) {
  const {
    targetRarities = ALL_RARITIES,
    pickedIds = [],
    excludeMeta = true,
    mode = 'replace',
    letterGroup = 'all',
    tierMap = null, // Map or Object: id -> { tier, winRate, rankingScore }
    limit = 60,
  } = options;

  const qRaw = String(query || '').trim().toLowerCase();
  const qCompact = qRaw.replace(/[\s·:：,，.。!！?？'"“”‘’()（）【】\[\]-]/g, '');
  const raritySet = targetRarities && targetRarities.length && !targetRarities.includes('all')
    ? new Set(targetRarities)
    : null;
  const pickedSet = new Set((pickedIds || []).map(Number).filter((n) => n > 0));

  const tierRank = (t) => {
    const s = String(t || '').toUpperCase();
    if (s === 'S+' || s === 'S') return 0;
    if (s === 'A+' || s === 'A') return 1;
    if (s === 'B') return 2;
    if (s === 'C') return 3;
    if (s === 'D') return 4;
    return 5;
  };
  const getMetaStats = (id) => {
    if (!tierMap) return null;
    return tierMap instanceof Map ? tierMap.get(id) ?? null : tierMap[String(id)] ?? null;
  };

  const results = [];
  for (const row of Array.isArray(catalog) ? catalog : []) {
    const id = Number(row?.id);
    const name = String(row?.name || '');
    if (!Number.isInteger(id) || id <= 0 || !name) continue;
    if (excludeMeta && TRANSMUTE_META_IDS.has(id)) continue;
    if (mode !== 'replace-all' && pickedSet.has(id)) continue;
    if (raritySet && !raritySet.has(row.rarity)) continue;

    const initials = row._initials ?? toPinyinInitials(name);
    const group = getLetterGroup(initials);
    if (letterGroup && letterGroup !== 'all' && letterGroup !== 'recommended' && group !== letterGroup) {
      continue;
    }

    const st = getMetaStats(id);
    if (letterGroup === 'recommended' && st && tierRank(st.tier) > 1) continue;

    let matchRank = 5;
    if (!qCompact) {
      matchRank = 0;
    } else {
      const nameCompact = name.toLowerCase().replace(/[\s·:：,，.。!！?？'"“”‘’()（）【】\[\]-]/g, '');
      const slugCompact = String(row.slug || '').toLowerCase().replace(/[\s_-]/g, '');
      if (String(id) === qCompact || nameCompact === qCompact || initials === qCompact) matchRank = 0;
      else if (nameCompact.startsWith(qCompact) || initials.startsWith(qCompact)) matchRank = 1;
      else if (nameCompact.includes(qCompact) || initials.includes(qCompact) || slugCompact.includes(qCompact)) matchRank = 2;
      else continue;
    }

    results.push({
      id,
      name,
      slug: row.slug || '',
      rarity: row.rarity || '',
      icon: row.icon || '',
      initials,
      letterGroup: group,
      tier: st?.tier || '',
      winRate: Number.isFinite(st?.winRate) ? st.winRate : null,
      rankingScore: Number.isFinite(st?.rankingScore) ? st.rankingScore : null,
      _matchRank: matchRank,
      _tierRank: tierRank(st?.tier),
    });
  }

  results.sort((a, b) =>
    a._matchRank - b._matchRank
    || a._tierRank - b._tierRank
    || (Number(b.rankingScore) || -1) - (Number(a.rankingScore) || -1)
    || a.name.localeCompare(b.name, 'zh-CN'));

  return results.slice(0, limit).map(({ _matchRank, _tierRank, ...rest }) => rest);
}

/**
 * Apply a transmute resolution to the current picked augment ID list.
 */
export function resolveTransmutePick({ picked = [], sourceId, targetIds = [], mode = 'replace', maxPicked = 6 }) {
  const current = [...new Set((picked || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const src = Number(sourceId);
  const targets = [...new Set((targetIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0 && n !== src))];

  if (!targets.length) {
    return { ok: false, ids: current, error: '请先选择至少一个质变结果海克斯。' };
  }

  if (mode === 'replace-all') {
    return { ok: true, ids: targets.slice(0, maxPicked) };
  }

  if (mode === 'bonus') {
    const merged = [...current];
    for (const id of targets) {
      if (!merged.includes(id) && merged.length < maxPicked) merged.push(id);
    }
    return { ok: true, ids: merged };
  }

  // Standard 'replace' mode (1-for-1 or Chaos 1-for-2 inline expansion).
  const idx = current.indexOf(src);
  if (idx < 0) {
    return { ok: false, ids: current, error: '原质变海克斯已不在已选列表中，请核对后重试。' };
  }
  const filteredTargets = targets.filter((id) => !current.includes(id));
  if (!filteredTargets.length) {
    return { ok: false, ids: current, error: '目标海克斯已经在已选列表中。' };
  }

  const next = [];
  for (let i = 0; i < current.length; i++) {
    if (i === idx) {
      for (const tid of filteredTargets) {
        if (next.length < maxPicked) next.push(tid);
      }
    } else if (!filteredTargets.includes(current[i]) && next.length < maxPicked) {
      next.push(current[i]);
    }
  }
  return { ok: true, ids: next };
}
