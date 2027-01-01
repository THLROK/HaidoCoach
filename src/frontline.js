/**
 * Champion-role heuristic, not a prediction of this match's tankiness.
 * Damage taken is intentionally NOT used: ranged carries take large amounts
 * of damage in ARAM too. Augments/items can change a champion's role in-game.
 */
const STURDY_FIGHTERS = new Set([
  'aatrox', 'ambessa', 'darius', 'drmundo', 'garen', 'illaoi', 'jarvaniv',
  'jax', 'kled', 'mordekaiser', 'nasus', 'olaf', 'reksai', 'renekton',
  'riven', 'sett', 'shyvana', 'skarner', 'trundle', 'udyr', 'urgot',
  'vi', 'volibear', 'warwick', 'wukong', 'monkeyking', 'xinzhao', 'yorick',
]);
// Tags alone are broad. These champions are primarily ranged/mobile damage
// or require a temporary form; do not treat them as stable frontliners.
const NON_STABLE_FRONTLINE = new Set([
  'gnar', 'jayce', 'kayle', 'nidalee', 'quinn', 'teemo', 'smolder',
  'vladimir', 'viktor', 'swain', 'thresh',
]);

export function classifyFrontline(meta = {}) {
  const slug = String(meta.slug || meta.riotId || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const roles = new Set(meta.roles || []);
  if (NON_STABLE_FRONTLINE.has(slug)) {
    return { frontlineScore: 0, frontlineRole: '非稳定前排', frontlineBasis: '远程/形态或构筑依赖，不按稳定前排计数' };
  }
  if (roles.has('Tank')) {
    return { frontlineScore: 6, frontlineRole: '坦克前排', frontlineBasis: '英雄职业包含 Tank；按常见坦克职责估计' };
  }
  if (STURDY_FIGHTERS.has(slug)) {
    return { frontlineScore: 4, frontlineRole: '战士前排', frontlineBasis: '常见近战半肉战士；需要相应出装' };
  }
  if (roles.has('Fighter') || roles.has('Assassin')) {
    return { frontlineScore: 0, frontlineRole: '输出/切入', frontlineBasis: '战士或刺客标签不等于能稳定承伤开团' };
  }
  return { frontlineScore: 0, frontlineRole: '后排/辅助', frontlineBasis: '不属于稳定坦克或半肉战士前排' };
}
