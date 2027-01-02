import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoachApi } from '../src/backend.js';

/**
 * Mirrors the left-side ranked hero pool selection logic in src/renderer.js:
 * when a champ-select or bench candidate pool is active, teammate-picked heroes
 * stay in the ranked list (with inTeam=true for green border) instead of vanishing.
 */
function buildLeftRankedPool({ champions, candidateIds, teamIds, livePhase = 'champ-select', showAll = false }) {
  const candidateSet = new Set(candidateIds);
  const teamSet = new Set(teamIds);
  const hasCandidatePool = candidateIds.length > 0 || (livePhase === 'champ-select' && teamIds.length > 0);
  const rows = showAll
    ? champions
    : (hasCandidatePool
      ? champions.filter((row) => candidateSet.has(row.id) || teamSet.has(row.id))
      : champions.filter((row, idx) => idx < 30 || teamSet.has(row.id)));
  return rows.map((row) => ({ id: row.id, name: row.name, inTeam: teamSet.has(row.id), onBench: candidateSet.has(row.id) }));
}

test('teammate-picked bench heroes remain in left ranked list with green border flag and swap cleanly', () => {
  const champions = [
    { id: 157, name: '疾风剑豪' },
    { id: 4, name: '卡牌大师' },
    { id: 427, name: '翠神' },
    { id: 40, name: '风暴之怒' },
    { id: 202, name: '戏命师' },
    { id: 103, name: '九尾妖狐' },
    { id: 81, name: '探险家' },
  ];

  // T0: Bench has [157, 4, 427], local has 202, teammates hold [40, 103].
  const t0 = buildLeftRankedPool({
    champions,
    candidateIds: [157, 4, 427, 202],
    teamIds: [40, 103],
  });
  assert.deepEqual(t0.map((r) => r.id), [157, 4, 427, 40, 202, 103]);
  assert.equal(t0.find((r) => r.id === 157).inTeam, false);
  assert.equal(t0.find((r) => r.id === 40).inTeam, true);
  assert.equal(t0.find((r) => r.id === 103).inTeam, true);

  // T1: Teammate grabs 157 (疾风剑豪) from bench and puts 40 (风暴之怒) onto bench.
  const t1 = buildLeftRankedPool({
    champions,
    candidateIds: [40, 4, 427, 202],
    teamIds: [157, 103],
  });
  // 157 stays at rank #1 (never vanishes!) and flips to inTeam=true (green border);
  // 40 stays at rank #4 and flips back to inTeam=false (available on bench).
  assert.deepEqual(t1.map((r) => r.id), [157, 4, 427, 40, 202, 103]);
  assert.equal(t1.find((r) => r.id === 157).inTeam, true);
  assert.equal(t1.find((r) => r.id === 40).inTeam, false);
  assert.equal(t1.find((r) => r.id === 202).inTeam, false);
});

test('offline +队 simulation keeps default top-30 visible without collapsing to 1 hero', () => {
  const champions = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, name: `Hero${i + 1}` }));
  const pool = buildLeftRankedPool({
    champions,
    candidateIds: [],
    teamIds: [5, 35],
    livePhase: 'offline',
  });
  assert.equal(pool.length, 31); // top 30 + teammate hero #35
  assert.equal(pool.find((r) => r.id === 5).inTeam, true);
  assert.equal(pool.find((r) => r.id === 35).inTeam, true);
  assert.equal(pool.find((r) => r.id === 1).inTeam, false);
});

test('right-hand championRecommendation excludes champions already held by teammates', async (t) => {
  const api = createCoachApi();
  t.after(() => api.close());
  const rec = await api.recommend({
    dataset: 'high',
    fast: true,
    useLive: false,
    currentChampionId: 202,
    candidates: [157, 4, 427, 40, 202],
    team: [157, 40, 103, 81],
  });
  const recommendedIds = (rec.championRecommendation || []).map((c) => c.id);
  // 157 and 40 are held by teammates -> must NOT appear in "推荐选择" even if passed in candidates.
  assert.ok(!recommendedIds.includes(157), 'teammate hero 157 must not be recommended as pick');
  assert.ok(!recommendedIds.includes(40), 'teammate hero 40 must not be recommended as pick');
  // Selectable bench/local heroes (4, 427, 202) remain recommended.
  assert.ok(recommendedIds.includes(4));
  assert.ok(recommendedIds.includes(427));
  assert.ok(recommendedIds.includes(202));
  // Team analysis still strictly analyzes the 4 teammates.
  assert.equal(rec.teamAnalysis.teammateCount, 4);
  assert.deepEqual(rec.teamAnalysis.players.map((p) => p.id).sort((a, b) => a - b), [40, 81, 103, 157]);
});
