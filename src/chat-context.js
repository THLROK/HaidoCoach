/** Minimal Live Client Data interpretation for screenshot gating. No logs of player names. */
let scopeSequence = 0;
export function getChatGameScope(game, champions, previous = null) {
  const data = game?.gameData ?? game?.gameInfo ?? {};
  const gameTime = Number(data.gameTime);
  if (!Number.isFinite(gameTime) || gameTime < 0 || !Array.isArray(game?.allPlayers)) return null;
  const active = game.activePlayer ?? {};
  const identity = row => row?.riotId || (row?.riotIdGameName && row?.riotIdTagLine
    ? `${row.riotIdGameName}#${row.riotIdTagLine}` : row?.summonerName) || '';
  const activeName = identity(active);
  const player = activeName ? game.allPlayers.find(row => identity(row) === activeName) : null;
  if (!player) return null; // Never assume ORDER/first player is the local player.
  const raw = String(player.rawChampionName || '').replace(/^game_character_displayname_/, '');
  const norm = value => String(value || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  const names = [raw, player.championName].filter(Boolean).map(norm);
  const row = Object.entries(champions || {}).find(([, meta]) => [meta.riotId, meta.slug, meta.name, meta.title].some(name => name && names.includes(norm(name))));
  if (!row) return null;
  const championId = Number(row[0]);
  const apiId = data.gameId ?? game.gameId;
  const externalId = apiId == null ? null : String(apiId);
  const highWater = previous?.maxGameTime ?? previous?.gameTime ?? 0;
  const same = previous && previous.championId === championId && previous.externalId === externalId && highWater - gameTime < 15;
  const matchKey = same ? previous.matchKey : `${externalId == null ? 'local' : `game:${externalId}`}:${Date.now()}:${++scopeSequence}`;
  return { matchKey, championId, gameTime, maxGameTime: same ? Math.max(highWater, gameTime) : gameTime, externalId };
}
