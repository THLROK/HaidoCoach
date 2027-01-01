// Scores are only comparable among peers (same champion, rank, route and stage).
// A doubling of pick share counts roughly as much as a 2.8 point win-rate edge.
// Bound both the win-rate influence and the effect of sparse, rounded pick rates.
export function evidenceScore(row, prior, strength = 500) {
  const n = Math.max(0, Number(row?.sampleCount) || 0);
  const p = Math.min(1, Math.max(0, Number(row?.pickRate) || 0));
  const delta = (Number.isFinite(row?.winRate) ? row.winRate - prior : 0) * n / (n + strength);
  return Math.max(-0.04, Math.min(0.04, delta)) + 0.04 * Math.log(p + 0.012);
}

const valid = (row, min) => row?.sampleCount >= min && Number.isFinite(row.sampleCount)
  && Number.isFinite(row.winRate) && row.winRate >= 0 && row.winRate <= 1
  && Number.isFinite(row.pickRate) && row.pickRate > 0 && row.pickRate <= 1;

export const percent = value => (value * 100).toFixed(1) + '%';

// Compare the same item with and without conditioning on a selected augment.
// The hero + augment population is often stronger on its own. Subtract that
// offset before attributing any score to an interaction. Marginals overlap,
// so these are screening heuristics, never causal estimates or joint win rates.
export function assessItemContext({baseItems, championAugments, championWinRate, singleItemsById,
  picked, augments, minSampleCount, external, normalize}) {
  const prior = new Map(championAugments.map(a => [Number(a.id), a]));
  const signals = new Map(), hints = new Map(), cautions = new Map();
  const min = Math.max(300, minSampleCount);
  for (const [key, block] of Object.entries(singleItemsById ?? {})) {
    const aid = Number(key);
    const aug = prior.get(aid);
    if (!aug || !Number.isFinite(aug.winRate) || aug.winRate <= 0 || aug.winRate >= 1
        || !(aug.sampleCount >= min) || !Array.isArray(block?.all)) continue;
    const name = augments[aid]?.name || '#' + aid;
    const selected = picked.includes(aid);
    const externalRows = external?.[aid]?.items;
    const offset = aug.winRate - championWinRate;
    for (const row of block.all) {
      const id = Number(row?.id);
      const base = baseItems.get(id);
      if (!valid(row, min) || !valid(base, min)) continue;
      const rise = row.pickRate - base.pickRate;
      const ratio = row.pickRate / base.pickRate;
      const residual = row.winRate - base.winRate - offset;
      const noise = Math.sqrt(0.25 * (1 / row.sampleCount + 1 / base.sampleCount + 1 / aug.sampleCount));
      const evidence = residual * row.sampleCount / (row.sampleCount + 500);
      const selective = rise >= 0.025 && ratio >= 1.35;
      const context = '「' + name + '」下选取 ' + percent(row.pickRate) + '，英雄整体 ' + percent(base.pickRate);
      if (!selected) {
        // Never grant a bonus for an offered, unpicked augment. Only flag
        // concentration if this subgroup represents a material share of purchases.
        const share = row.sampleCount / base.sampleCount;
        if (base.pickRate < 0.12 && selective && ratio >= 2.5 && share >= 0.18 && share <= 1
            && residual > noise && (!cautions.has(id) || share > cautions.get(id).share)) {
          cautions.set(id, {share, reason: context + '，本局未选，暂作备选'});
        }
        continue;
      }
      if (selective && residual > Math.max(0.01, 1.5 * noise)) {
        const strength = Math.min(rise, 0.4) + Math.min(0.08, evidence) * 2;
        if ((hints.get(id)?.strength ?? -1) >= strength) continue;
        hints.set(id, {strength, row, competitive: row.winRate + 0.01 >= aug.winRate, reason: context + '，条件样本 ' + row.sampleCount + ' 局'});
        // A rare item can become a situational alternative without displacing
        // core purchases. A late-only observation cannot justify rushing it.
        if (row.pickRate < 0.08 || row.winRate + 0.01 < aug.winRate || normalize(id) !== id) continue;
        const first = block.slots?.['1']?.find(v => Number(v.id) === id);
        const early = valid(first, min) && first.pickRate >= 0.25;
        const ext = Array.isArray(externalRows) && externalRows.find(v => Number(v.item) === id);
        const corroborated = ext && !ext.low_sample && ext.games >= min && ext.control?.games >= min
          && ext.wins >= 0 && ext.wins <= ext.games && ext.control.wins >= 0 && ext.control.wins <= ext.control.games
          && ext.wins / ext.games - ext.control.wins / ext.control.games >= 0.025;
        signals.set(id, {itemId:id, augmentId:aid, augmentName:name, prioritySlot:early ? 1 : 3,
          strength, source:'stat', reason:context + '，扣除海克斯整体胜率差后仍高 '
            + (evidence * 100).toFixed(1) + ' 个百分点（' + row.sampleCount + ' 局）'
            + (corroborated ? '，AramHex 对照同向' : '')});
      }
    }
  }
  return {signals, hints, cautions};
}

// Use observed completed purchases only. Do not infer resistances from champion
// labels, count the same item twice, or treat a single pair of boots as stacking.
export function resistancePressure(enemyItems, items) {
  const counts = (Array.isArray(enemyItems) ? enemyItems : []).slice(0,5).map(bag => {
    const ids = Array.isArray(bag) ? bag.map(entry => Number(entry?.itemID ?? entry?.id ?? entry)) : [];
    return [...new Set(ids)].filter(id => {
      const item = items[id];
      return item?.isFinal && item.categories?.includes('SpellBlock') && !item.categories.includes('Boots');
    }).length;
  });
  const buyers = counts.filter(Boolean).length;
  return buyers >= 2 ? '敌方已有 ' + buyers + ' 人购买魔抗成装'
    : counts.some(n => n >= 2) ? '敌方已有一人购买至少两件魔抗成装' : '';
}
