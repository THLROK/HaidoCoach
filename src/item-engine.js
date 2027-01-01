/**
 * Authoritative ARAM: Mayhem item classification, multi-augment build driver,
 * real-time item priority re-ordering, and live inventory reconciliation.
 *
 * Designed to eliminate common ARAM build-advisor defects:
 *  1. Treating components (long sword, sheen, quiver, seekers, etc.) as completed items.
 *  2. Counting trinkets (poro-snax, wards, slot 6) or consumables/elixirs/anvils as items.
 *  3. Counting ARAM guardian starter items (2051/3112/3177/3184) as completed legendaries.
 *  4. Recommending unpurchasable conditional/transform reward IDs directly in shop order.
 *  5. Ignoring earlier picked augments or losing build synergy when picking a generic augment.
 *  6. Recommending boots on Cassiopeia (69) or duplicate unique-passive group items.
 */
import { assessItemContext, evidenceScore, percent, resistancePressure } from './item-evidence.js';
import { selectBuildRoute } from './recommendation-policy.js';

export const CASSIOPEIA_ID = 69;

/** Vision/trinket slot IDs (including ARAM Poro-Snax 2052). */
export const TRINKET_IDS = new Set([
  2052, // 魄罗佳肴
  2055, // 控制守卫
  3330, 3340, 3348, 3363, 3364,
  3513, 3599, 3600, 3901, 3902, 3903,
]);

/** Consumables, potions, elixirs, and stat-anvil tokens. */
export const CONSUMABLE_IDS = new Set([
  2003, 2010, 2031, 2033,
  2138, 2139, 2140, 2141,
  2421, 6032,
]);

/** Starter/guardian items that occupy a physical slot while early, but are NOT completed legendaries. */
export const STARTER_IDS = new Set([
  2051, // 守护者号角
  3112, // 守护者法球
  3177, // 守护者之刃
  3184, // 守护者战锤
  1054, 1055, 1056, // 多兰系列
  1082, // 黑暗封印
  1083, // 萃取
]);

export const BASIC_BOOTS_IDS = new Set([1001, 2422]);

/** Completed-item IDs that transform from a shop-purchasable base item (or unlock via augment). */
export const TRANSFORM_TO_BASE = new Map([
  [3040, 3003], // 炽天使之拥 -> 大天使之杖
  [3042, 3004], // 魔切 -> 魔宗
  [3121, 3119], // 末日寒冬 -> 凛冬之临
  [2530, 2526], // 歌之权冠 -> 耳语头环
]);

export const CONDITIONAL_ONLY_IDS = new Set([
  1111,   // 嘉文一世之靴
  223069, // 虚空献祭
  226668, // 终极九头蛇
  228002, // 沃格勒特的巫师帽
  994403, // 金铲铲
]);

/** Evolved/quest items treated as satisfying ownership of their prerequisite or family items. */
export const EQUIVALENT_OWNED_MAP = new Map([
  [3040, [3003]],
  [3003, [3040]],
  [3042, [3004]],
  [3004, [3042]],
  [3121, [3119]],
  [3119, [3121]],
  [2530, [2526]],
  [2526, [2530]],
  [228002, [3089, 3157]],
  [223069, [3068, 6664]],
  [226668, [3074, 3748, 6631, 6698]],
]);

/** Mutually exclusive unique-passive groups (at most one per completed build). */
export const EXCLUSIVE_GROUPS = {
  tear: new Set([3003, 3040, 3004, 3042, 3119, 3121, 2526, 2530]),
  lifeline: new Set([3053, 3156, 6673, 3003, 3040]),
  last_whisper: new Set([3033, 3036, 6694, 3302]),
  void_pen: new Set([3135, 3137, 3302]),
  hydra: new Set([3074, 3748, 6631, 6698, 226668]),
  spellblade: new Set([2510, 3078, 3100, 3508, 6662]),
  immolate: new Set([3068, 6664, 223069]),
};

/**
 * Semantic rules mapping well-known ARAM: Mayhem augments to directly driven shop items.
 * Used in combination with statistical surge signals to re-order items immediately on pick.
 */
const AUGMENT_ITEM_RULES = [
  { pattern: /钢化你心|Steel\s*Your\s*Heart/i, items: [3084], preferredArchetype: 'tank', prioritySlot: 1, isUpgradeCore: true, label: '任务核心「心之钢」' },
  { pattern: /沃格勒特|Wooglet/i, items: [3089, 3157], preferredArchetype: 'ap', prioritySlot: 1, isUpgradeCore: true, label: '合成前置「灭世者死亡之帽 + 中娅沙漏」' },
  { pattern: /升级[：:]?\s*无尽|Upgrade.*Infinity/i, items: [3031], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「无尽之刃」' },
  { pattern: /升级[：:]?\s*耀光|Upgrade.*Sheen/i, items: [3078, 3100, 6662], pickOneByArchetype: true, prioritySlot: 1, isUpgradeCore: true, label: '强化核心咒刃装' },
  { pattern: /升级[：:]?\s*献祭|Upgrade.*Immolat/i, items: [3068, 6664], pickOneByArchetype: true, prioritySlot: 1, isUpgradeCore: true, label: '强化核心献祭装' },
  { pattern: /升级[：:]?\s*收集者|Upgrade.*Collector/i, items: [6676], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「收集者」' },
  { pattern: /升级[：:]?\s*破败|Upgrade.*Blade/i, items: [3153], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「破败王者之刃」' },
  { pattern: /升级[：:]?\s*卢登|Upgrade.*Luden/i, items: [6655], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「卢登的回声」' },
  { pattern: /升级[：:]?\s*兰德里|Upgrade.*Liandry/i, items: [6653], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「兰德里的折磨」' },
  { pattern: /升级[：:]?\s*中娅|Upgrade.*Zhonya/i, items: [3157], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「中娅沙漏」' },
  { pattern: /升级[：:]?\s*米凯尔|Upgrade.*Mikael/i, items: [3222], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「米凯尔的祝福」' },
  { pattern: /升级[：:]?\s*花晓之剑|Upgrade.*Blossoming/i, items: [124011], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「花晓之剑」' },
  { pattern: /升级[：:]?\s*贪欲九头蛇|Upgrade.*Ravenous/i, items: [3074], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「贪欲九头蛇」' },
  { pattern: /升级[：:]?\s*焚天|Upgrade.*Sundered/i, items: [6610], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「焚天」' },
  { pattern: /升级[：:]?\s*死亡之舞|Upgrade.*Death.?s.?Dance/i, items: [6333], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「死亡之舞」' },
  { pattern: /升级[：:]?\s*风暴狂涌|Upgrade.*Stormsurge/i, items: [4646], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「风暴狂涌」' },
  { pattern: /升级[：:]?\s*狂妄|Upgrade.*Hubris/i, items: [126697], prioritySlot: 1, isUpgradeCore: true, label: '强化核心「狂妄」' },
  { pattern: /心之钢|Heartsteel/i, items: [3084], prioritySlot: 1, isUpgradeCore: true, label: '联动核心「心之钢」' },
];

/**
 * Special / high-volatility augments whose mechanics encourage cross-archetype or
 * specialty items (including key components like 禁忌雕像 3114).
 * These augments DO NOT rewrite the champion's standard 6-item build order;
 * instead, their recommended items are displayed in a separate advisory panel
 * so the player can decide which slots to swap.
 */
const SPECIAL_AUGMENT_PROFILES = [
  {
    ids: [1206],
    pattern: /魔法转物理|法转物|escapade/i,
    tag: '法转物 · 法强转攻击力',
    summary: '每 1 法强转化为 0.6 额外攻击力并享 +15% 总攻击力放大；已保留英雄原六神装排序，可用以下高法强装择优替换中后期格子。',
    items: [
      { id: 3089, note: '极致法强放大转化攻击力' },
      { id: 3157, note: '金身保命+高法强' },
      { id: 3115, note: '攻速特效+高法强' },
      { id: 3100, note: '咒刃爆发+法强' },
      { id: 4645, note: '高法强+斩杀法穿' },
      { id: 4633, note: '持续作战+全能吸血' },
    ],
  },
  {
    ids: [1205],
    pattern: /物理转魔法|物转法|\badapt\b/i,
    tag: '物转法 · 攻击力转法强',
    summary: '每 1 额外攻击力转化为 1.67 法术强度；已保留英雄原六神装排序，可用以下高 AD 功能装择优替换常规法系装。',
    items: [
      { id: 3004, note: '高额 AD+法力续航' },
      { id: 3161, note: '高 AD+技能急速增伤' },
      { id: 6696, note: '穿甲+大招刷新循环' },
      { id: 6676, note: '高 AD+残血处决' },
      { id: 3072, note: '超高 AD+生命偷取' },
      { id: 3156, note: '高 AD+抗爆发护盾' },
    ],
  },
  {
    ids: [3163],
    pattern: /迷人蝴蝶|enchanting.?butterflies/i,
    tag: '蝴蝶爆发 · 300% 治疗护盾加成',
    summary: '蝴蝶伤害吃 300%【治疗与护盾强度】加成；已保留英雄原六神装排序，前期可考虑补「禁忌雕像」小件，中后期按需换入以下装。',
    items: [
      { id: 3114, note: '核心小件 · 性价比极高', badge: '600金小件' },
      { id: 6621, note: '最高治疗护盾强度面板' },
      { id: 3107, note: '群疗+治疗护盾强度' },
      { id: 6617, note: '链式治疗/护盾联动' },
      { id: 3222, note: '解控+治疗护盾强度' },
      { id: 3504, note: '团队攻速+治疗护盾强度' },
      { id: 6616, note: '团队法强+治疗护盾强度' },
    ],
  },
  {
    ids: [2004, 2133, 3025],
    pattern: /信念者的强化|仁慈打击|音之屏障|empowered.?by.?the.?faithful|mercy.?s.?strike|sound.?barrier/i,
    tag: '治疗护盾强度驱动',
    summary: '核心效果直接随【治疗与护盾强度】放大；已保留英雄原六神装排序，可根据局势用以下装替换辅助或尾槽装备。',
    items: [
      { id: 3114, note: '前期高性价比核心小件', badge: '600金小件' },
      { id: 6621, note: '叠加高额治疗护盾强度' },
      { id: 3107, note: '主动群疗+强度加成' },
      { id: 6617, note: '持续放大护盾/回复' },
      { id: 3222, note: '解控保护+强度' },
      { id: 6616, note: '技能急速+团队法强' },
    ],
  },
  {
    ids: [1324],
    pattern: /蛋白粉奶昔|protein.?shake/i,
    tag: '双抗转治疗护盾强度',
    summary: '额外护甲与魔抗按 35% 转化为治疗护盾强度；已保留原六神装排序，如需极致坦辅联动可择优替换以下双抗/保排装。',
    items: [
      { id: 6665, note: '顶级双抗放大面板' },
      { id: 3190, note: '双抗+群体护盾触发' },
      { id: 2502, note: '双抗+高频自疗' },
      { id: 3065, note: '放大治疗与护盾效果' },
      { id: 3107, note: '主动群疗配合双抗强度' },
      { id: 6617, note: '联动护盾回复' },
    ],
  },
  {
    ids: [1056, 3059, 2016],
    pattern: /由心及物|没法力.*没问题|注魔|mind.?to.?matter|no.?mana.?no.?problem|juiced/i,
    tag: '法力值转化核心',
    summary: '最大法力值会直接转化为生命/法强/特效伤害；已保留原六神装排序，可自行选择将以下法力装替换入常规出装。',
    items: [
      { id: 3003, note: '高法力+法强+救命盾' },
      { id: 3004, note: '高法力+攻击特效' },
      { id: 3119, note: '高法力+坦克护盾' },
      { id: 6657, note: '法力+生命+升级' },
      { id: 3110, note: '高法力+护甲减攻速' },
      { id: 6655, note: '法力+爆发消耗' },
    ],
  },
  {
    ids: [3063],
    pattern: /溺水之赠礼|gift.?of.?the.?drowned/i,
    tag: '生命值转穿甲',
    summary: '每 100 额外生命值转化为 5 穿甲；已保留原六神装排序，可考虑替换入高血量战士/坦克装来兼顾坦度与秒人。',
    items: [
      { id: 3084, note: '无限叠加生命值/穿甲' },
      { id: 2501, note: '巨额生命转攻击力' },
      { id: 3071, note: '生命+破甲协同' },
      { id: 3053, note: '生命+高额韧性护盾' },
      { id: 6610, note: '生命+暴击回血' },
      { id: 3748, note: '生命+普攻范围伤' },
    ],
  },
  {
    ids: [3058],
    pattern: /嗡嗡怪兽|tickle.?monster/i,
    tag: '攻击力转攻速',
    summary: '每 1 攻击力转为 1.8% 攻速并附带魔法特效；已保留原六神装排序，可按需换入以下特效输出装。',
    items: [
      { id: 3124, note: '幻影打击放大特效' },
      { id: 3153, note: '当前生命特效+吸血' },
      { id: 3302, note: '双抗与双穿叠加' },
      { id: 3091, note: '魔抗+高频魔法特效' },
      { id: 6672, note: '三环高频斩杀伤' },
    ],
  },
  {
    ids: [1048, 3123],
    pattern: /珠光护手|珠光手镯|jeweled.?gauntlet|jeweled.?bracelet/i,
    tag: '技能暴击放大',
    summary: '技能可暴击造成额外伤害；已保留原六神装排序，后期可自行评估换入以下增幅暴击/法强爆发装。',
    items: [
      { id: 4645, note: '残血法伤/暴击放大' },
      { id: 3031, note: '大幅提高暴击伤害' },
      { id: 3089, note: '法强提升兼顾暴击率' },
    ],
  },
  {
    ids: [1092],
    pattern: /易损|vulnerability/i,
    tag: '装备与持续伤害暴击',
    summary: '装备特效与灼烧持续伤害可暴击；已保留原六神装排序，可择优替换入以下持续/特效装。',
    items: [
      { id: 6653, note: '百分比灼烧可暴击' },
      { id: 2503, note: '法伤灼烧可暴击' },
      { id: 6676, note: '暴击率+残血斩杀' },
      { id: 3031, note: '强化暴击伤害上限' },
      { id: 2502, note: '坦系高频被动伤暴击' },
    ],
  },
  {
    ids: [1118],
    pattern: /会心治疗|critical.?healing/i,
    tag: '治疗护盾暴击',
    summary: '治疗与护盾可暴击且提升 40% 效果；已保留原六神装排序，可考虑替换以下核心保排装。',
    items: [
      { id: 3114, note: '高性价比核心小件', badge: '600金小件' },
      { id: 6617, note: '链式触发暴击治疗' },
      { id: 3107, note: '群疗收益翻倍' },
      { id: 6621, note: '叠加高额治疗护盾强度' },
    ],
  },
  {
    ids: [1002],
    pattern: /尖端发明家|apex.?inventor/i,
    tag: '100 装备急速（半 CD）',
    summary: '所有主动/冷却装备 CD 减半；已保留原六神装排序，可自行替换入以下高收益冷却触发装。',
    items: [
      { id: 3084, note: '心之钢叠层冷却减半' },
      { id: 2502, note: '无终绝望高频触发回血' },
      { id: 6692, note: '日蚀护盾高频刷新' },
      { id: 3119, note: '末日寒冬护盾高频触发' },
      { id: 3157, note: '中娅金身 CD 减半' },
      { id: 3107, note: '救赎 CD 减半' },
      { id: 3190, note: '鸟盾 CD 减半' },
    ],
  },
  {
    ids: [1029],
    pattern: /虚幻武器|ethereal.?weapon/i,
    tag: '技能触发攻击特效',
    summary: '技能可施加普攻特效（每目标 1s CD）；已保留原六神装排序，可按需换入以下强特效装。',
    items: [
      { id: 3100, note: 'AP 咒刃远程高频触发' },
      { id: 3078, note: 'AD 咒刃爆发加速' },
      { id: 3153, note: '百分比当前生命特效' },
      { id: 3115, note: '法系持续特效伤害' },
      { id: 3004, note: '魔切技能特效双触发' },
    ],
  },
];

function matchSpecialProfile(augId, augMeta = {}) {
  const id = Number(augId);
  const text = `${augMeta?.name || ''} ${augMeta?.slug || ''}`;
  return SPECIAL_AUGMENT_PROFILES.find(
    (prof) => prof.ids.includes(id) || prof.pattern.test(text),
  ) || null;
}

/**
 * Return standalone advisory items for a special / volatile augment (if matched).
 * Never mutates the champion's base 6-item build order.
 */
export function getSpecialAugmentAdvisory(
  augId,
  augMeta = {},
  itemsCatalog = {},
  singleItemBlock = null,
  baseItemMap = null,
  assetUrlForItem = (asset) => asset || '',
) {
  const id = Number(augId);
  const prof = matchSpecialProfile(id, augMeta);
  if (!prof) return null;

  const seen = new Set();
  const outItems = [];
  const pushItem = (itemId, extra = {}) => {
    const numId = Number(itemId);
    if (!Number.isInteger(numId) || numId <= 0 || seen.has(numId)) return;
    const meta = itemsCatalog?.[String(numId)] ?? {};
    if (!meta?.name && !extra.name) return;
    seen.add(numId);
    const isComponent = classifyItem(numId, null, itemsCatalog) === 'component';
    const price = Number(meta?.priceTotal) || null;
    outItems.push({
      id: numId,
      name: meta?.name || extra.name || `装备 ${numId}`,
      icon: meta?.icon ? assetUrlForItem(meta.icon) : '',
      priceTotal: price,
      isComponent,
      badge: extra.badge || (isComponent && price ? `${price}金小件` : ''),
      note: extra.note || '',
      winRate: Number.isFinite(extra.winRate) ? Math.round(extra.winRate * 10000) / 100 : null,
      pickRate: Number.isFinite(extra.pickRate) ? Math.round(extra.pickRate * 10000) / 100 : null,
      sampleCount: extra.sampleCount ?? 0,
    });
  };

  const singleRows = Array.isArray(singleItemBlock?.all) ? singleItemBlock.all : [];
  const singleById = new Map(singleRows.map((r) => [Number(r.id), r]));

  for (const spec of prof.items) {
    const stat = singleById.get(spec.id);
    pushItem(spec.id, {
      note: spec.note,
      badge: spec.badge,
      winRate: stat?.winRate,
      pickRate: stat?.pickRate,
      sampleCount: stat?.sampleCount ?? 0,
    });
  }

  // Append statistically surging completed items from hero+augment data (if loaded).
  if (baseItemMap && singleRows.length) {
    const surging = singleRows
      .filter((r) => !seen.has(Number(r.id)) && (r.sampleCount || 0) >= 200 && Number.isFinite(r.winRate) && isShopPurchasableCompleted(r.id, itemsCatalog))
      .map((r) => {
        const base = baseItemMap.get(Number(r.id));
        const pickDelta = (Number(r.pickRate) || 0) - (Number(base?.pickRate) || 0);
        return { r, pickDelta };
      })
      .filter((x) => x.pickDelta >= 0.15)
      .sort((a, b) => b.pickDelta - a.pickDelta)
      .slice(0, 3);
    for (const { r, pickDelta } of surging) {
      pushItem(r.id, {
        note: `选该海克斯时选取率 +${Math.round(pickDelta * 100)}pp`,
        winRate: r.winRate,
        pickRate: r.pickRate,
        sampleCount: r.sampleCount,
      });
    }
  }

  return {
    augmentId: id,
    augmentName: augMeta?.name || `#${id}`,
    tag: prof.tag,
    summary: prof.summary,
    items: outItems,
  };
}

function hasRichMetadata(meta) {
  return Boolean(meta && ('isFinal' in meta || 'categories' in meta || 'acquisition' in meta));
}

/**
 * Classify an item into one of 7 strictly mutually exclusive categories:
 *  'synthetic' | 'trinket' | 'consumable' | 'starter' | 'boots_basic' | 'boots_completed' | 'component' | 'completed'
 */
export function classifyItem(itemId, rawSlot = null, itemsCatalog = {}) {
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) return 'synthetic';
  const meta = itemsCatalog?.[String(id)] ?? null;
  if (meta?.acquisition === 'synthetic') return 'synthetic';

  if (Number(rawSlot?.slot) === 6 || TRINKET_IDS.has(id)) return 'trinket';

  const categories = Array.isArray(meta?.categories) ? meta.categories : [];
  if (CONSUMABLE_IDS.has(id) || categories.includes('Consumable') || rawSlot?.consumable === true) {
    return 'consumable';
  }

  if (STARTER_IDS.has(id)) return 'starter';

  if (BASIC_BOOTS_IDS.has(id)) return 'boots_basic';

  if (categories.includes('Boots')) {
    if (meta?.isFinal === true || (Number(meta?.priceTotal) || 0) >= 900) return 'boots_completed';
    return 'boots_basic';
  }

  // Minimal mock catalogs (unit tests like audit-source.test.mjs) only store { name }.
  if (!hasRichMetadata(meta)) {
    return 'completed';
  }

  // Special case in ARAMKit 16.23 items.json: Umbral Glaive (3179) has price 2800 & no `to` list.
  if (id === 3179 || meta.isFinal === true) return 'completed';

  if ((Array.isArray(meta?.to) && meta.to.length > 0) || meta?.isFinal === false) {
    return 'component';
  }


  // Fallback by gold cost if isFinal is absent on a real catalog item.
  return (Number(meta?.priceTotal) || 0) >= 2000 ? 'completed' : 'component';
}

/** Check whether an item can be purchased directly in the ARAM shop as a completed core/later item. */
export function isShopPurchasableCompleted(itemId, itemsCatalog = {}) {
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) return false;
  if (!itemsCatalog?.[id] || TRANSFORM_TO_BASE.has(id) || CONDITIONAL_ONLY_IDS.has(id)) return false;
  const meta = itemsCatalog?.[String(id)] ?? null;
  if (meta?.acquisition === 'conditional' || meta?.acquisition === 'transform' || meta?.acquisition === 'synthetic') {
    return false;
  }
  if (hasRichMetadata(meta) && meta?.purchasable === false) return false;
  const cls = classifyItem(id, null, itemsCatalog);
  return cls === 'completed';
}

/** Normalize a completed item ID to its shop-purchasable base ID when possible. */
export function normalizeToPurchasableId(itemId, itemsCatalog = {}) {
  const id = Number(itemId);
  const base = TRANSFORM_TO_BASE.get(id) ?? id;
  return isShopPurchasableCompleted(base, itemsCatalog) ? base : null;
}

/** Check whether an item is a shop-purchasable completed boot. */
export function isShopPurchasableBoot(itemId, itemsCatalog = {}, championId = null) {
  if (Number(championId) === CASSIOPEIA_ID) return false;
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0 || CONDITIONAL_ONLY_IDS.has(id)) return false;
  const meta = itemsCatalog?.[String(id)] ?? null;
  if (!meta || meta.acquisition === 'conditional' || meta.acquisition === 'transform' || meta.acquisition === 'synthetic') return false;
  if (hasRichMetadata(meta) && meta?.purchasable === false) return false;
  // Support minimal unit-test mock catalogs ({ name: '鞋子' }) without categories/isFinal fields.
  if (meta && !hasRichMetadata(meta)) return !BASIC_BOOTS_IDS.has(id);
  return classifyItem(id, null, itemsCatalog) === 'boots_completed';
}

export function getExclusiveGroups(itemId) {
  const id = Number(itemId);
  const groups = [];
  for (const [name, set] of Object.entries(EXCLUSIVE_GROUPS)) {
    if (set.has(id)) groups.push(name);
  }
  return groups;
}

function conflictsWithSet(itemId, usedIds) {
  const id = Number(itemId);
  if (usedIds.has(id)) return true;
  const equivs = EQUIVALENT_OWNED_MAP.get(id) ?? [];
  if (equivs.some((eq) => usedIds.has(eq))) return true;
  const groups = getExclusiveGroups(id);
  if (!groups.length) return false;
  for (const existing of usedIds) {
    for (const g of groups) {
      if (EXCLUSIVE_GROUPS[g].has(existing)) return true;
    }
  }
  return false;
}

function getBuildItemStatsMap(detailItems = []) {
  const map = new Map();
  for (const row of detailItems ?? []) {
    const id = Number(row?.id);
    if (!Number.isFinite(id) || id <= 0) continue;
    map.set(id, row);
  }
  return map;
}

function pickSpellbladeForArchetype(archetypeKey) {
  const k = String(archetypeKey || '');
  if (k === 'ap' || k === 'enchanter' || k === 'support' || k === 'utility') return 3100; // 巫妖之祸
  if (k === 'tank') return 6662; // 冰脉护手
  return 3078; // 三相之力
}

function pickImmolateForArchetype(archetypeKey) {
  const k = String(archetypeKey || '');
  return k === 'ap' ? 6664 : 3068; // 璀璨虚空 / 日炎圣盾
}

function extractSemanticDrivers(pickedAugmentIds, augmentsCatalog, archetypeKey, itemsCatalog = {}) {
  const drivers = [];
  for (const augId of pickedAugmentIds) {
    const meta = augmentsCatalog?.[String(augId)] ?? {};
    const text = `${meta.name || ''} ${meta.slug || ''} ${meta.description || ''}`;
    let matchedExplicit = false;
    for (const rule of AUGMENT_ITEM_RULES) {
      if (!rule.pattern.test(text)) continue;
      matchedExplicit = true;
      let targetItems = rule.items;
      if (rule.pickOneByArchetype) {
        if (rule.items.includes(3078)) targetItems = [pickSpellbladeForArchetype(archetypeKey)];
        else if (rule.items.includes(3068)) targetItems = [pickImmolateForArchetype(archetypeKey)];
      }
      for (const itemId of targetItems) {
        drivers.push({
          itemId,
          augmentId: augId,
          augmentName: meta.name || `#${augId}`,
          prioritySlot: rule.prioritySlot ?? 1,
          strength: 1.5,
          isUpgradeCore: Boolean(rule.isUpgradeCore),
          preferredArchetype: rule.preferredArchetype ?? null,
          reason: `受已选「${meta.name || augId}」驱动（${rule.label}）`,
          source: 'semantic',
        });
      }
    }
    // Generic fallback for any future `升级：XXX` augment present in itemsCatalog.
    if (!matchedExplicit && meta.name && itemsCatalog && Object.keys(itemsCatalog).length > 0) {
      const m = String(meta.name).match(/^升级[：:]\s*(.+)$/);
      const targetName = m?.[1]?.trim();
      if (targetName && targetName.length >= 2) {
        const itemEntries = Object.entries(itemsCatalog)
          .map(([id, im]) => ({ id: Number(id), name: String(im?.name || '').trim() }))
          .filter((e) => e.id > 0 && e.name && isShopPurchasableCompleted(e.id, itemsCatalog));
        const exactHit = itemEntries.find((e) => e.name === targetName);
        const partialHit = exactHit || itemEntries.find((e) => e.name.includes(targetName));
        if (partialHit) {
          drivers.push({
            itemId: partialHit.id,
            augmentId: augId,
            augmentName: meta.name,
            prioritySlot: 1,
            strength: 1.5,
            isUpgradeCore: true,
            preferredArchetype: null,
            reason: `受已选「${meta.name}」驱动（强化核心「${partialHit.name}」）`,
            source: 'semantic',
          });
        }
      }
    }
  }
  return drivers;
}

function getArchetypePickShareMap(archetypes = []) {
  const map = new Map();
  for (const arch of archetypes ?? []) {
    if (arch?.key) map.set(String(arch.key), Number(arch.pickRate) || 0);
  }
  return map;
}

/**
 * Multi-augment build synthesizer.
 *
 * Evaluates ALL picked augments (not only picked.at(-1)) to choose the best-supported
 * archetype route, detect augment-driven core items (statistical surge + semantic quest rules),
 * re-order the 6-slot build in real time, and filter out components/trinkets/consumables.
 */
export function synthesizeAugmentDrivenBuild({
  championId = null,
  pickedAugmentIds = [],
  championBuilds = {},
  singleBuildsById = {},
  singleItemsById = {},
  championItemsAll = [],
  championAugments = [],
  enemyItems = [],
  liveItems = [],
  augments = {},
  items = {},
  externalBuilds = {},
  championWinRate = 0.5,
  minSampleCount = 200,
  archetypeLabel = (k) => String(k || ''),
  assetUrlForItem = (asset) => asset || '',
}) {
  const picked = [...new Set((pickedAugmentIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const noBoots = Number(championId) === CASSIOPEIA_ID;
  let maxCoreCount = noBoots ? 6 : 5;
  const generalArchetypes = championBuilds?.archetypes ?? [];
  const generalRoute = selectBuildRoute(generalArchetypes, { minSampleCount });
  const baseArchShares = getArchetypePickShareMap(generalArchetypes);
  const baseItemMap = getBuildItemStatsMap(championItemsAll);

  // Separate special/volatile augments (e.g. 法转物, 物转法, 迷人蝴蝶) from regular augments
  // so they NEVER rewrite or scramble the champion's base 6-item build order.
  const specialAugmentBuilds = [];
  const regularPicked = [];
  for (const augId of picked) {
    const meta = augments?.[String(augId)] ?? {};
    const advisory = getSpecialAugmentAdvisory(
      augId,
      meta,
      items,
      singleItemsById?.[String(augId)] ?? null,
      baseItemMap,
      assetUrlForItem,
    );
    if (advisory) {
      specialAugmentBuilds.push(advisory);
    } else {
      regularPicked.push(augId);
    }
  }

  const mapItem = (id, row = null) => {
    const number = Number(id);
    const meta = items?.[String(number)] ?? {};
    return {
      id: number,
      name: number === 0 ? '不买鞋（统计选项）' : (meta?.name ?? `装备 ${number}`),
      icon: meta?.icon ? assetUrlForItem(meta.icon) : '',
      ...(row ? {
        winRate: Number.isFinite(row.winRate) ? Math.round(row.winRate * 10000) / 100 : null,
        pickRate: Number.isFinite(row.pickRate) ? Math.round(row.pickRate * 10000) / 100 : null,
        sampleCount: row.sampleCount ?? 0,
      } : {}),
    };
  };

  // 1. Evaluate regular picked augments only (special volatile augments keep base 6-item order intact).
  const generalPrior = Number.isFinite(generalRoute.route?.winRate)
    ? generalRoute.route.winRate
    : Number.isFinite(generalRoute.profile?.winRate)
      ? generalRoute.profile.winRate
      : (Number.isFinite(championWinRate) ? championWinRate : 0.5);

  const { signals, hints, cautions } = assessItemContext({
    baseItems:baseItemMap, championAugments, championWinRate, singleItemsById, picked:regularPicked,
    augments, minSampleCount, external:externalBuilds?.aramHexAugmentItems,
    normalize:id => normalizeToPurchasableId(id, items),
  });
  const candidates = [];
  for (let i = 0; i < regularPicked.length; i++) {
    const augId = regularPicked[i];
    const specificArchetypes = singleBuildsById?.[String(augId)]?.archetypes ?? [];
    if (!specificArchetypes.length) continue;
    const selected = selectBuildRoute(specificArchetypes, { prior: generalPrior, minSampleCount });
    if (!selected.route) continue;
    const archKey = String(selected.archetype?.key ?? '');
    const pickShare = Number(selected.archetype?.pickRate) || 0;
    const baseShare = baseArchShares.get(archKey) || 0;
    const shiftBoost = Math.max(0, pickShare - baseShare) * 0.04;
    const augPrior = championAugments.find(a => Number(a.id) === augId)?.winRate;
    const baseline = Number.isFinite(augPrior) ? augPrior : championWinRate;
    const routeFit = evidenceScore(selected.route, baseline) + 0.5 * evidenceScore(selected.archetype, baseline);
    // Semantic preference bonus when an augment explicitly defines a build (e.g. Steel Your Heart -> tank).
    const semRules = extractSemanticDrivers([augId], augments, archKey, items);
    const archMatchBonus = semRules.some((r) => r.preferredArchetype && r.preferredArchetype === archKey) ? 0.035 : 0;
    const driveScore = routeFit + shiftBoost + archMatchBonus;
    // A thin, unusual route needs support from a selected item interaction.
    const routeLinked = selected.route.purchaseOrder.some(x => signals.get(Number(x.id))?.augmentId === augId
      || semRules.some(d => d.itemId === Number(x.id)));
    if (!routeLinked && (pickShare < 0.08 || selected.profile.pickRate < 0.05
        || selected.route.pickRate < 0.06)) continue;
    candidates.push({
      augmentId: augId,
      augmentName: augments?.[String(augId)]?.name ?? `海克斯 ${augId}`,
      selected,
      archetypeKey: archKey,
      driveScore,
    });
  }

  candidates.sort((a, b) => b.driveScore - a.driveScore || b.selected.route.sampleCount - a.selected.route.sampleCount || a.augmentId - b.augmentId);
  const winner = candidates[0] ?? null;
  const activeRouteSel = winner ? winner.selected : generalRoute;
  const activeArchKey = activeRouteSel.archetype?.key ?? '';
  const augmentSpecific = Boolean(winner);
  const drivingAugmentIds = candidates.map((c) => c.augmentId);

  // 2. Collect item-level drive signals across regular picked augments only.
  const semanticDrivers = extractSemanticDrivers(regularPicked, augments, activeArchKey, items);
  const statDrivers = [...signals.values()];
  const pressure = resistancePressure(enemyItems, items);
  const ownedTags = (Array.isArray(liveItems) ? liveItems : []).map(i => items[i?.itemID ?? i?.id ?? i])
    .filter(i => i?.isFinal).map(i => i.categories || []);
  const physicalBuild = !ownedTags.some(tags => tags.includes('SpellDamage'))
    && ownedTags.filter(tags => tags.includes('Damage') || tags.includes('CriticalStrike')).length >= 2;
  const apRoute = activeArchKey === 'ap' && !physicalBuild;
  // Percent penetration is a response to observed MR. Keep two opening
  // purchases, never replace an explicit augment task or infer an AD build is AP.
  const counter = apRoute && pressure && isShopPurchasableCompleted(3135, items)
    && !semanticDrivers.some(d => EXCLUSIVE_GROUPS.void_pen.has(d.itemId))
    ? {itemId:3135, prioritySlot:2, strength:1, source:'counter',
        reason:pressure + '，提前补百分比法穿'} : null;

  // Merge drivers by itemId, keeping the highest priority / strongest reason.
  const driverByItem = new Map();
  for (const d of [...semanticDrivers, ...statDrivers].sort((a, b) => (a.source === 'semantic' ? -1 : 1) - (b.source === 'semantic' ? -1 : 1) || b.strength - a.strength)) {
    const existing = driverByItem.get(d.itemId);
    if (!existing) {
      driverByItem.set(d.itemId, d);
    } else if (d.prioritySlot < existing.prioritySlot) {
      driverByItem.set(d.itemId, { ...existing, prioritySlot: d.prioritySlot });
    }
  }

  // 3. Build sanitized, mutually exclusive core order (route purchaseOrder + augment-driven promotion).
  const rawRouteOrder = (activeRouteSel.route?.purchaseOrder ?? [])
    .map((entry) => normalizeToPurchasableId(entry?.id, items))
    .filter(Boolean);

  const promotedSlot1 = [];
  const promotedLater = [];
  const orderAdjustments = [];

  const sortedDrivers = [...driverByItem.values()].sort((a, b) =>
    a.prioritySlot - b.prioritySlot
    || (a.source === 'semantic' ? 0 : 1) - (b.source === 'semantic' ? 0 : 1)
    || b.strength - a.strength);

  for (const drv of sortedDrivers) {
    if (drv.prioritySlot === 1) promotedSlot1.push(drv);
    else promotedLater.push(drv);
  }

  // Collect candidate pool to pad up to maxCoreCount (5 + boots, or 6 on Cassiopeia).
  const laterCandidateRows = (activeRouteSel.laterItems ?? [])
    .map((row) => ({ id: normalizeToPurchasableId(row?.item?.id ?? row?.id, items), row }))
    .filter((entry) => entry.id);

  const externalPoolIds = [
    ...(externalBuilds?.aramHexCoreBuilds?.[0]?.items ?? []),
    ...(externalBuilds?.opggCoreBuilds?.[0] ?? []),
  ].map((id) => normalizeToPurchasableId(id, items)).filter(Boolean);

  const heroFallbackRows = (championItemsAll ?? [])
    .filter(row => row?.sampleCount >= minSampleCount && Number.isFinite(row.winRate))
    .map(row => ({
      id: normalizeToPurchasableId(row.id, items),
      score: evidenceScore(row, championWinRate) - (cautions.has(row.id) && !hints.has(row.id) ? 0.06 : 0),
      row,
    }))
    .filter(entry => entry.id)
    .sort((a,b) => b.score - a.score || b.row.sampleCount - a.row.sampleCount);
  const heroFallbackIds = heroFallbackRows.map(entry => entry.id);
  // Avoid laundering rare purchases through external or late fallback paths.
  const supported = id => !cautions.has(id) || hints.has(id);
  const relevant = entry => (entry.row.pickRate >= 0.05 || signals.has(entry.id)) && supported(entry.id);
  const reserve = [...laterCandidateRows.filter(relevant).map(e => e.id),
    ...heroFallbackRows.filter(e => e.row.pickRate >= 0.05 && supported(e.id)).map(e => e.id),
    ...externalPoolIds.filter(id => supported(id) && (baseItemMap.get(id)?.pickRate ?? 0.05) >= 0.05),
    ...laterCandidateRows.map(e => e.id), ...heroFallbackIds, ...externalPoolIds];

  const fullCoreIds = [];
  const usedCore = new Set();

  const tryAddCore = (itemId) => {
    const id = Number(itemId);
    if (!id || fullCoreIds.length >= maxCoreCount) return false;
    if (!isShopPurchasableCompleted(id, items)) return false;
    if (conflictsWithSet(id, usedCore)) return false;
    fullCoreIds.push(id);
    usedCore.add(id);
    return true;
  };

  // Preserve original route order so we can explain promotions clearly.
  const originalFirstIds = rawRouteOrder.slice(0, maxCoreCount);

  for (const drv of promotedSlot1) {
    const origIdx = originalFirstIds.indexOf(drv.itemId);
    if (tryAddCore(drv.itemId) && origIdx !== 0) {
      const name = items?.[String(drv.itemId)]?.name ?? `装备 ${drv.itemId}`;
      const newPos = fullCoreIds.length;
      orderAdjustments.push(
        origIdx > 0
          ? `${drv.reason}，【${name}】由第 ${origIdx + 1} 顺位前移至第 ${newPos} 顺位`
          : `${drv.reason}，已将【${name}】插入第 ${newPos} 优先成装`,
      );
    }
  }

  const knownDrivers = new Set(promotedSlot1.map(d => d.itemId));
  const fits = id => knownDrivers.has(id) || signals.has(id) ||
    (supported(id) && (baseItemMap.get(id)?.pickRate ?? 1) >= 0.02);
  if (counter) {
    const opening = rawRouteOrder.filter(id => !EXCLUSIVE_GROUPS.void_pen.has(id) && !knownDrivers.has(id) && fits(id));
    for (const id of opening) {
      if (fullCoreIds.length >= 2) break;
      tryAddCore(id);
    }
    if (fullCoreIds.length >= 2 && tryAddCore(counter.itemId)) orderAdjustments.push(counter.reason);
  }
  for (const id of rawRouteOrder) {
    if (fits(id)) tryAddCore(id);
  }
  for (const drv of promotedLater) {
    if (tryAddCore(drv.itemId)) {
      const name = items[drv.itemId]?.name || drv.itemId;
      orderAdjustments.push(drv.reason + '，后续可选【' + name + '】');
    }
  }
  for (const id of reserve) tryAddCore(id);

  // 4. Filter starters & boots strictly (no trinkets, no consumables, no basic boots 1001 as completed).
  const starterRow = activeRouteSel.starters?.[0] ?? null;
  const starterItems = (starterRow?.items ?? [])
    .map((entry) => Number(entry?.id))
    .filter((id) => {
      if (!Number.isInteger(id) || id <= 0) return false;
      const cls = classifyItem(id, null, items);
      return cls !== 'trinket' && cls !== 'synthetic';
    })
    .map((id) => mapItem(id, starterRow));

  const rarelyBuysBoots = (activeRouteSel.route?.boots ?? []).some(row =>
    Number(row.item?.id ?? row.id) === 0 && row.pickRate >= 0.90);
  const bootRows = noBoots || rarelyBuysBoots
    ? []
    : (activeRouteSel.boots ?? [])
      .filter(row => {
        const id = row.item?.id ?? row.id;
        return isShopPurchasableBoot(id, items, championId)
          && (row.pickRate ?? 1) >= 0.05 && (baseItemMap.get(id)?.pickRate ?? 1) >= 0.02;
      })
      .map((row) => mapItem(row?.item?.id ?? row?.id, row));

  // A selected augment can affect boot choice too. Require a substantial
  // conditional share, in addition to the positive adjusted evidence.
  const footwear = [...hints].filter(([id,h]) => h.competitive && h.row.pickRate >= 0.2
    && isShopPurchasableBoot(id, items, championId) && classifyItem(id,null,items)==='boots_completed')
    .sort((a,b) => b[1].strength - a[1].strength)[0];
  if (footwear && footwear[1].row.pickRate * 100 >= (bootRows[0]?.pickRate ?? 0) * 0.7) {
    const index = bootRows.findIndex(row => row.id === footwear[0]);
    if (index >= 0) bootRows.splice(index,1);
    bootRows.unshift(mapItem(footwear[0],footwear[1].row));
  }
  // Small single-augment cohorts frequently omit boots. Try supported
  // same-hero footwear before using external (all-rank) data.
  if (!noBoots && !rarelyBuysBoots && !bootRows.length) {
    const alternatives = championItemsAll.filter(row => row.sampleCount >= minSampleCount
      && row.pickRate >= 0.05 && isShopPurchasableBoot(row.id,items,championId));
    alternatives.sort((a,b) => evidenceScore(b,championWinRate) - evidenceScore(a,championWinRate));
    for (const row of alternatives.slice(0,3)) bootRows.push(mapItem(row.id,row));
  }
  // If no completed boots survived route filter, fall back to OP.GG completed boots (never Cassiopeia).
  if (!noBoots && !rarelyBuysBoots && !bootRows.length && externalBuilds?.opggBoots?.length) {
    for (const seq of externalBuilds.opggBoots) {
      const id = Number(seq?.[0]);
      if (isShopPurchasableBoot(id, items, championId) && !bootRows.some((b) => b.id === id)) {
        bootRows.push(mapItem(id));
      }
    }
  }

  // Sanitized core (first 3 from route + any slot-1 promoted items) and later items.
  // No supported boots in this route. Fill the sixth slot from eligible gear.
  if (!noBoots && !bootRows.length) {
    maxCoreCount = 6;
    for (const id of reserve) {
      if (fullCoreIds.length >= maxCoreCount) break;
      tryAddCore(id);
    }
  }
  const coreOrderIds = fullCoreIds.slice(0, Math.max(3, promotedSlot1.length));
  const coreItems = coreOrderIds.map((id) => ({
    ...mapItem(id),
    ...(driverByItem.has(id) ? { drivenBy: driverByItem.get(id).augmentName, driverReason: driverByItem.get(id).reason } : {}),
  }));

  const laterItems = laterCandidateRows
    .filter((entry) => !coreOrderIds.includes(entry.id))
    .slice(0, 6)
    .map((entry) => mapItem(entry.id, entry.row));

  const routeStats = new Map(laterCandidateRows.map(({id,row}) => [id,row]));
  for (const row of activeRouteSel.boots ?? []) routeStats.set(Number(row.item?.id ?? row.id),row);
  const describe = id => {
    if (driverByItem.has(id)) return driverByItem.get(id).reason;
    if (counter?.itemId === id && fullCoreIds.includes(id)) return counter.reason;
    if (hints.has(id)) return hints.get(id).reason;
    if (cautions.has(id) && !fullCoreIds.includes(id)) return cautions.get(id).reason;
    const stats = routeStats.get(id);
    if (!stats || !Number.isFinite(stats.pickRate)) return '';
    const segment = isShopPurchasableBoot(id, items, championId) ? '鞋子' : '后续';
    const note = apRoute && id === 3135 ? '，对手堆魔抗时可提前' : '';
    return '同路线' + segment + '选取 ' + percent(stats.pickRate) + '（' + stats.sampleCount + ' 局）' + note;
  };

  // Full 6-slot build order (5 core + boots after 1st/2nd core; Cassiopeia gets 6 core).
  const recommendedBoot = !noBoots && bootRows.length ? bootRows[0] : null;
  const fullBuildOrder = [];
  for (let i = 0; i < fullCoreIds.length; i++) {
    const id = fullCoreIds[i];
    fullBuildOrder.push({
      slot: fullBuildOrder.length + 1,
      type: 'core',
      ...mapItem(id),
      driverReason: describe(id),
      ...(driverByItem.has(id) ? { drivenBy: driverByItem.get(id).augmentName } : {}),
    });
    if (recommendedBoot && i === 1) {
      fullBuildOrder.push({
        slot: fullBuildOrder.length + 1,
        type: 'boots',
        ...recommendedBoot,
        driverReason: describe(recommendedBoot.id),
      });
    }
  }
  if (recommendedBoot && !fullBuildOrder.some((item) => item.type === 'boots')) {
    fullBuildOrder.push({
      slot: fullBuildOrder.length + 1,
      type: 'boots',
      ...recommendedBoot,
    });
  }

  // Reserve extra backup candidates for conflict replacement during live inventory reconciliation.
  const fallbackPoolIds = [];
  const poolSeen = new Set([...fullCoreIds, ...(recommendedBoot ? [recommendedBoot.id] : [])]);
  for (const id of reserve) {
    if (!id || poolSeen.has(id) || !isShopPurchasableCompleted(id, items)) continue;
    poolSeen.add(id);
    fallbackPoolIds.push(id);
  }

  const route = activeRouteSel.route;
  const profile = activeRouteSel.profile;
  const primaryDriverId = winner?.augmentId ?? null;
  const primaryDriverName = winner?.augmentName ?? '';
  const hasAnyDriver = Boolean(winner || driverByItem.size);

  // Label source honestly: when single augment picked matches winner, keep legacy-friendly format.
  let sourceLabel = '英雄通用';
  if (winner) {
    sourceLabel = regularPicked.length > 1 && winner.augmentId !== regularPicked.at(-1)
      ? `海克斯 · ${primaryDriverName}（多海克斯优选驱动）`
      : `海克斯 · ${primaryDriverName}`;
  } else if (regularPicked.length > 0 && driverByItem.size) {
    const firstDrv = driverByItem.values().next().value;
    sourceLabel = `海克斯驱动 · ${firstDrv?.augmentName || '已选组合'}`;
  } else if (specialAugmentBuilds.length > 0) {
    sourceLabel = `英雄通用（另附 ${specialAugmentBuilds.length} 项海克斯特殊适配）`;
  }

  const selectionNoteParts = [];
  if (!winner && regularPicked.length > 0) {
    selectionNoteParts.push(activeRouteSel.selectionNote.includes('没有样本数')
      ? `当前已选海克斯没有足够的单独构筑样本；改以英雄通用构筑为基底。${activeRouteSel.selectionNote}`
      : `当前已选海克斯样本不足以给出独立路线；改以英雄通用构筑为基底。${activeRouteSel.selectionNote}`);
  } else if (activeRouteSel.selectionNote) {
    selectionNoteParts.push(activeRouteSel.selectionNote);
  }
  if (winner && regularPicked.length > 1) {
    selectionNoteParts.push(`已综合全部 ${regularPicked.length} 个常规已选海克斯，由「${primaryDriverName}」主导流派（${archetypeLabel(activeArchKey)}）。`);
  }
  if (orderAdjustments.length) {
    selectionNoteParts.push(`已实时调整 ${orderAdjustments.length} 项出装顺位。`);
  }
  if (specialAugmentBuilds.length) {
    selectionNoteParts.push(`已保留英雄原本六神装排序；「${specialAugmentBuilds.map((s) => s.augmentName).join(' / ')}」的特殊适配装备已单独列出供自行择优替换。`);
  }

  // Preserve shopping order. Show the hero baseline consistently, not the
  // statistics of whichever augment was last clicked.
  const recommendedItems = [];
  const recSeen = new Set();
  const pushRec = (itemId, { badge = '', badgeTone = 'normal', reason = '', priorityTier = 4, customItem = null } = {}) => {
    const id = Number(itemId);
    if (!id || recSeen.has(id)) return;
    if (!customItem && !isShopPurchasableCompleted(id, items) && !isShopPurchasableBoot(id, items, championId)) return;
    const statsRow = baseItemMap.get(id);
    if (!reason) reason = describe(id);
    const mapped = customItem ? { ...mapItem(id, statsRow), ...customItem } : mapItem(id, statsRow);
    recSeen.add(id);
    recommendedItems.push({
      ...mapped,
      badge,
      badgeTone,
      reason,
      priorityTier,
    });
  };

  let rank = 0;
  for (const slot of fullBuildOrder) {
    const drv = driverByItem.get(slot.id);
    if (slot.type !== 'boots') rank++;
    let badge = slot.type === 'boots' ? '推荐鞋' : rank <= 3 ? '核心 #' + rank : '后续';
    let badgeTone = 'core';
    if (drv?.source === 'semantic') {
      badge = /任务/.test(drv.reason) ? '任务核心' : '升级核心';
      badgeTone = 'upgrade';
    } else if (counter?.itemId === slot.id || drv) {
      badge = drv ? '联动参考' : '对抗魔抗';
      badgeTone = 'synergy';
    }
    pushRec(slot.id, {badge, badgeTone, priorityTier:drv ? 0 : 3});
  }
  for (const [id, hint] of [...hints].filter(([id]) => !recSeen.has(id)).sort((a,b) => b[1].strength - a[1].strength).slice(0,4)) {
    pushRec(id, {badge:'条件备选', badgeTone:'synergy', reason:hint.reason, priorityTier:2});
  }
  for (const adv of specialAugmentBuilds) {
    for (const item of (adv.items || []).slice(0, 3)) {
      pushRec(item.id, {
        badge: `🧩 ${adv.augmentName}`,
        badgeTone: 'special',
        reason: item.note || adv.tag || '',
        priorityTier: 2,
        customItem: { id: item.id, name: item.name, icon: item.icon },
      });
    }
  }
  for (const id of reserve) {
    if (recommendedItems.length >= 14) break;
    const low = cautions.has(id) || (baseItemMap.get(id)?.pickRate ?? 1) < 0.05;
    pushRec(id, {badge:low ? '情境备选' : '备选', reason:describe(id) || (low ? '整体选取较少，需结合本局条件' : '')});
  }

  return {
    source: sourceLabel,
    augmentSpecific,
    multiAugmentDriven: hasAnyDriver && regularPicked.length > 1,
    specialAugmentBuilds,
    recommendedItems: recommendedItems.slice(0, 14),
    primaryDriverAugmentId: primaryDriverId,
    primaryDriverAugmentName: primaryDriverName,
    drivingAugmentIds: [...new Set([...drivingAugmentIds, ...[...driverByItem.values()].map((d) => d.augmentId)])],
    archetype: archetypeLabel(activeArchKey),
    archetypeKey: activeArchKey,
    winRate: route?.winRate != null ? Math.round(route.winRate * 10000) / 100
      : (profile?.winRate != null ? Math.round(profile.winRate * 10000) / 100 : null),
    pickRate: route?.pickRate != null ? Math.round(route.pickRate * 10000) / 100
      : (profile?.pickRate != null ? Math.round(profile.pickRate * 10000) / 100 : null),
    sampleCount: route?.sampleCount ?? profile?.sampleCount ?? activeRouteSel.archetype?.sampleCount ?? 0,
    starters: starterItems,
    coreItems,
    boots: bootRows,
    laterItems,
    fullBuildOrder: fullBuildOrder.slice(0, 6),
    purchaseOrder: coreOrderIds,
    orderAdjustments,
    fallbackPoolIds: fallbackPoolIds.slice(0, 20),
    fallbackItems: fallbackPoolIds.slice(0, 20).map(id => mapItem(id)),
    semanticDriverItemIds: sortedDrivers.filter((d) => d.source === 'semantic' && d.prioritySlot === 1).map((d) => d.itemId),
    route: route ? {
      sampleCount: route.sampleCount,
      winRate: Math.round(route.winRate * 10000) / 100,
      pickRate: Math.round(route.pickRate * 10000) / 100,
    } : null,
    profile: profile ? {
      sampleCount: profile.sampleCount,
      winRate: Math.round(profile.winRate * 10000) / 100,
      pickRate: Math.round(profile.pickRate * 10000) / 100,
      routeCoverageRate: profile.routeCoverageRate ?? null,
    } : null,
    hasRoute: Boolean(route),
    noBoots,
    selectionNote: selectionNoteParts.join(' '),
  };
}

/** Recursively compute how much gold of `targetId` is already covered by owned components. */
// The compact snapshot may only contain forward edges. Prefer explicit recipes
// (including repeated components); a reversed edge proves only one copy.
const recipeCache = new WeakMap();
function getRecipe(id, catalog) {
  const from = catalog[id]?.from;
  if (Array.isArray(from) && from.length) return from;
  if (!recipeCache.has(catalog)) {
    const reverse = new Map();
    for (const [key, meta] of Object.entries(catalog)) {
      if (!Array.isArray(meta?.to)) continue;
      for (const dest of new Set(meta.to.map(Number))) {
        if (!reverse.has(dest)) reverse.set(dest, []);
        reverse.get(dest).push(Number(key));
      }
    }
    recipeCache.set(catalog, reverse);
  }
  return recipeCache.get(catalog).get(Number(id)) ?? [];
}

function computeComponentProgress(targetId, ownedComponentCounts, itemsCatalog) {
  const targetMeta = itemsCatalog?.[String(targetId)];
  const totalCost = Number(targetMeta?.priceTotal) || 0;
  if (!targetMeta || totalCost <= 0 || !ownedComponentCounts.size) {
    return { ownedValue: 0, totalCost, ratio: 0, matchedComponents: [] };
  }
  const available = new Map(ownedComponentCounts);
  let ownedValue = 0;
  const matchedComponents = [];

  const visiting = new Set();
  const consume = (id) => {
    const key = Number(id);
    const meta = itemsCatalog?.[String(key)];
    if (!meta || visiting.has(key)) return;
    const count = available.get(key) || 0;
    if (count > 0) {
      available.set(key, count - 1);
      ownedValue += Number(meta.priceTotal) || 0;
      matchedComponents.push(meta.name || `#${key}`);
      return;
    }
    visiting.add(key);
    for (const sub of getRecipe(key, itemsCatalog)) consume(sub);
    visiting.delete(key);
  };

  for (const childId of getRecipe(targetId, itemsCatalog)) consume(childId);
  return {
    ownedValue,
    totalCost,
    ratio: Math.min(1, ownedValue / totalCost),
    matchedComponents,
  };
}

/**
 * Reconcile a 6-slot build plan with the player's actual live inventory.
 *
 * `rawItems` can be an array of item IDs OR Riot Live Client Data item objects
 * `{ itemID, slot, count, consumable }`.
 */
export function reconcileWithLiveInventory(plan, rawItems = [], itemsCatalog = {}, championId = null, assetUrl = value => value) {
  const noBoots = Number(championId) === CASSIOPEIA_ID;
  const completedCoreOwned = [];
  const completedBootsOwned = [];
  const basicBootsOwned = [];
  const componentsOwned = [];
  const startersOwned = [];
  const ignoredTrinketsAndConsumables = [];
  const ownedPermanentIds = new Set();
  const componentCounts = new Map();

  const seenSlots = new Set();
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    const id = Number(typeof raw === 'object' && raw !== null ? (raw.itemID ?? raw.id) : raw);
    if (!Number.isInteger(id) || id <= 0) continue;
    const slot = raw?.slot == null ? null : Number(raw.slot);
    if (Number.isInteger(slot) && slot >= 0 && slot < 6) {
      if (seenSlots.has(slot)) continue;
      seenSlots.add(slot);
    }
    const cls = classifyItem(id, typeof raw === 'object' ? raw : null, itemsCatalog);
    const name = itemsCatalog?.[String(id)]?.name ?? `装备 ${id}`;
    const entry = { id, name, category: cls, owned: true, type: cls === 'boots_completed' ? 'boots' : 'core' };

    if (cls === 'trinket' || cls === 'consumable' || cls === 'synthetic') {
      ignoredTrinketsAndConsumables.push(entry);
    } else if (cls === 'starter') {
      startersOwned.push(entry);
    } else if (cls === 'boots_basic') {
      basicBootsOwned.push(entry);
      componentCounts.set(id, (componentCounts.get(id) || 0) + 1);
    } else if (cls === 'boots_completed') {
      completedBootsOwned.push(entry);
      ownedPermanentIds.add(id);
    } else if (cls === 'component') {
      componentsOwned.push(entry);
      componentCounts.set(id, (componentCounts.get(id) || 0) + Math.max(1, Math.min(6, Math.floor(Number(raw?.count) || 1))));
    } else if (cls === 'completed') {
      completedCoreOwned.push(entry);
      ownedPermanentIds.add(id);
    }
  }

  // Register evolved/equivalent IDs so e.g. Seraph's (3040) marks Archangel's (3003) as owned.
  const satisfiedIds = new Set(ownedPermanentIds);
  for (const id of ownedPermanentIds) {
    for (const eq of EQUIVALENT_OWNED_MAP.get(id) ?? []) {
      satisfiedIds.add(eq);
    }
  }

  const completedBuildCount = completedCoreOwned.length + completedBootsOwned.length;
  const physicalSlotsUsed = completedCoreOwned.length + completedBootsOwned.length + startersOwned.length + basicBootsOwned.length + componentsOwned.length;
  const remainingSlots = Math.max(0, 6 - completedBuildCount);

  const usedWithOwned = new Set(satisfiedIds);
  const fullOrder = Array.isArray(plan?.fullBuildOrder) ? plan.fullBuildOrder : [];
  const nextItems = [];
  const semanticPrioritySet = new Set(plan?.semanticDriverItemIds ?? []);

  let hasBootAlready = noBoots || completedBootsOwned.length > 0;
  for (const slotItem of fullOrder) {
    if (nextItems.length >= remainingSlots) break;
    const id = Number(slotItem.id);
    if (slotItem.type === 'boots') {
      if (hasBootAlready || !isShopPurchasableBoot(id, itemsCatalog, championId)) continue;
      hasBootAlready = true;
      if (usedWithOwned.has(id)) continue;
      usedWithOwned.add(id);
      nextItems.push({ ...slotItem, reason: basicBootsOwned.length ? '已有草鞋，可升级二级鞋' : '' });
      continue;
    }
    if (!isShopPurchasableCompleted(id, itemsCatalog)) continue;
    if (conflictsWithSet(id, usedWithOwned)) continue;
    usedWithOwned.add(id);
    nextItems.push({ ...slotItem });
  }

  // Backfill remaining slots from fallback pool if owned items caused exclusive-group conflicts.
  if (nextItems.length < remainingSlots) {
    for (const id of plan?.fallbackPoolIds ?? []) {
      if (nextItems.length >= remainingSlots) break;
      if (!isShopPurchasableCompleted(id, itemsCatalog)) continue;
      if (conflictsWithSet(id, usedWithOwned)) continue;
      usedWithOwned.add(id);
      const meta = itemsCatalog?.[String(id)] ?? {};
      nextItems.push({
        id,
        type: 'core',
        name: meta.name ?? `装备 ${id}`,
        icon: plan?.fallbackItems?.find(item => item.id === id)?.icon ?? '',
        reason: '根据已持装备递补',
      });
    }
  }

  // Component continuation boost: promote a core item if >= 25% of its gold is already in components,
  // unless the current #1 recommendation is an urgent quest/semantic augment driver (e.g. Heartsteel).
  const firstIsUrgentDriver = nextItems.length > 0 && semanticPrioritySet.has(nextItems[0].id);
  const bootProgress = item => {
    const gold = Number(itemsCatalog[item.id]?.priceTotal);
    const value = Number(itemsCatalog[basicBootsOwned[0]?.id]?.priceTotal);
    return gold && value ? Math.min(1, value / gold) : 0;
  };
  const progressList = nextItems.map((item, idx) => {
    if (item.type === 'boots') {
      return { item, idx, ratio: bootProgress(item), matchedComponents: basicBootsOwned.map((b) => b.name) };
    }
    return { item, idx, ...computeComponentProgress(item.id, componentCounts, itemsCatalog) };
  });

  let componentBoostNote = '';
  if (!firstIsUrgentDriver) {
    const best = progressList
      .filter((p) => p.item.type === 'core' && p.ratio >= 0.25)
      .sort((a, b) => b.ratio - a.ratio || a.idx - b.idx)[0];
    if (best && best.idx > 0) {
      const [promoted] = nextItems.splice(best.idx, 1);
      const pct = Math.round(best.ratio * 100);
      promoted.reason = `背包已有合成小件（${best.matchedComponents.join('+')}，进度 ${pct}%），优先合成`;
      nextItems.unshift(promoted);
      componentBoostNote = promoted.reason;
    }
  }

  // Attach progress percentages to every next item for UI display.
  const progressById = new Map(progressList.map(p => [p.item.id, p]));
  const nextItemsWithProgress = nextItems.map((item, index) => {
    item.slot = completedBuildCount + index + 1;
    const prog = progressById.get(item.id);
    return {
      ...item,
      progressRatio: Math.round(prog.ratio * 100) / 100,
      ...(prog.ratio >= 0.25 && !item.reason ? { reason: `小件进度 ${Math.round(prog.ratio * 100)}%` } : {}),
    };
  });

  const sellStarterHint = (physicalSlotsUsed >= 6 && startersOwned.length > 0 && completedBuildCount < 6)
    ? '背包已满：合成下一件成装时请出售出门装腾出格子'
    : '';

  const completedOwned = [...completedCoreOwned, ...completedBootsOwned].map(entry => ({
    ...entry, icon: itemsCatalog[entry.id]?.icon ? assetUrl(itemsCatalog[entry.id].icon) : '',
  }));
  return {
    completedOwned,
    satisfiedIds: [...satisfiedIds],
    excludedIds: (plan?.recommendedItems ?? []).filter(row =>
      conflictsWithSet(row.id, satisfiedIds) ||
      ((noBoots || completedBootsOwned.length > 0) && classifyItem(row.id, null, itemsCatalog) === 'boots_completed')
    ).map(row => row.id),
    currentOrder: [...completedOwned, ...nextItemsWithProgress].slice(0, 6),
    completedCoreOwned,
    completedBootsOwned,
    basicBootsOwned,
    componentsOwned,
    startersOwned,
    ignoredTrinketsAndConsumables,
    completedBuildCount,
    maxBuildSlots: 6,
    physicalSlotsUsed,
    remainingSlots,
    nextItems: nextItemsWithProgress,
    componentBoostNote,
    sellStarterHint,
    noBoots,
  };
}
