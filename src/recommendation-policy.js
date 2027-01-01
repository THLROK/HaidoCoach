import {evidenceScore} from './item-evidence.js';

/**
 * Select supported build statistics without treating upstream array order/rank
 * as a recommendation. All selected rows are references to the input objects.
 * `starters` contains starter-combination rows (read .items on each row).
 * The ordered core is `route?.purchaseOrder`; profile.itemSet is unordered.
 */
export function selectBuildRoute(archetypes, options = {}) {
  const minSample = Math.max(200, positive(options.minSampleCount, 200));
  const strength = positive(options.strength, 500);
  const prior = rate(options.prior) ? options.prior : 0.5;
  const minStarterShare = Math.max(0.005, nonnegative(options.minStarterShare, 0.005));
  const minProfileCoverage = Math.min(1, nonnegative(options.minProfileCoverage, 0.5));
  const enough = (row) => row && rate(row.winRate)
    && Number.isFinite(row.sampleCount) && row.sampleCount >= minSample;
  const score = (row, parentPrior) => evidenceScore(row, parentPrior, strength);
  const ranked = (rows, parentPrior) => [...rows].sort((a, b) =>
    score(b, parentPrior) - score(a, parentPrior) || b.sampleCount - a.sampleCount);
  const validRoutes = (profile) => list(profile.routes).filter((row) =>
    enough(row) && itemList(row.purchaseOrder));
  const validProfiles = (arch) => list(arch.profiles).filter((row) =>
    enough(row) && itemList(row.itemSet));
  const hasRoute = (profile) => validRoutes(profile).length > 0;
  const qualified = list(archetypes).filter((arch) => enough(arch) && validProfiles(arch).length);
  // Prefer a supported concrete route to an otherwise strong but unavailable build.
  const withRoutes = qualified.filter((arch) => validProfiles(arch).some(hasRoute));
  const archetype = ranked(withRoutes.length ? withRoutes : qualified, prior)[0] ?? null;
  if (!archetype) return empty('没有样本数至少 200 且统计与核心装备有效的构筑；暂不推荐具体路线。');

  const profiles = validProfiles(archetype);
  const routedProfiles = profiles.filter(hasRoute);
  const supportedProfiles = routedProfiles.length ? routedProfiles : profiles;
  // routeCoverageRate is coverage of recorded routes within a profile, not win rate.
  // Missing coverage is unknown and does not claim to meet this preference.
  const coveredProfiles = supportedProfiles.filter((profile) =>
    Number.isFinite(profile.routeCoverageRate) && profile.routeCoverageRate >= minProfileCoverage
    && profile.routeCoverageRate <= 1);
  const profile = ranked(coveredProfiles.length ? coveredProfiles : supportedProfiles, archetype.winRate)[0];
  const route = ranked(validRoutes(profile), profile.winRate)[0] ?? null;
  if (!route) return {
    archetype, profile, route: null, starters: [], boots: [], laterItems: [],
    selectionNote: '流派与装备组合有足够样本，但没有样本数至少 200 的有效购买顺序；暂不推荐具体路线。',
  };

  const starters = ranked(list(route.starters).filter((row) => enough(row)
    && row.sampleCount >= route.sampleCount * minStarterShare && itemList(row.items)), route.winRate);
  const boots = ranked(list(route.boots).filter((row) => enough(row) && itemRow(row)), route.winRate)
    .filter((row) => Number(row?.item?.id ?? row?.id) !== 0);
  const laterItems = ranked(list(route.laterItems).filter((row) => enough(row) && itemRow(row)), route.winRate);
  const missing = [!starters.length && '出门装', !boots.length && '鞋子', !laterItems.length && '后续装备'].filter(Boolean);
  return {
    archetype, profile, route, starters, boots, laterItems,
    selectionNote: `同流派、同购买阶段内兼顾选取率与收缩胜率（先验强度 ${strength}）；路线 ${route.sampleCount} 例。`
      + (missing.length ? `${missing.join('、')}没有达标样本，保留为空。` : ''),
  };
}

function rate(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonnegative(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function itemList(value) {
  return Array.isArray(value) && value.length > 0
    && value.every((item) => Number.isInteger(Number(item?.id)) && Number(item.id) > 0);
}

function itemRow(row) {
  const id = row?.item?.id ?? row?.id;
  return Number.isInteger(Number(id)) && Number(id) > 0
    && id !== null && id !== undefined && id !== '';
}

function empty(selectionNote) {
  return { archetype: null, profile: null, route: null, starters: [], boots: [], laterItems: [], selectionNote };
}
