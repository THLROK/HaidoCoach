/**
 * Automatic match lifecycle detector for HaidoCoach (v1.2.0).
 *
 * Detects end-of-match, new champion select, gameId changes, game clock rollback,
 * and champion swaps in-game so stale augment/build data from previous matches
 * is cleared automatically without losing state during brief disconnects/reconnects
 * or champ-select bench swaps.
 */

let localMatchSeq = 0;

function isReconnectPhase(phaseRaw) {
  return String(phaseRaw || '').toLowerCase().includes('reconnect');
}

function makeMatchKey(prefix, gameId = null, champId = null) {
  if (gameId != null && String(gameId).trim() !== '' && String(gameId) !== '0') {
    return `game:${String(gameId)}`;
  }
  localMatchSeq += 1;
  return champId ? `${prefix}:${champId}:${Date.now()}:${localMatchSeq}` : `${prefix}:${Date.now()}:${localMatchSeq}`;
}

export class MatchLifecycleTracker {
  constructor() {
    this.reset();
  }

  reset() {
    this.activeMatchKey = null;
    this.lastPhase = '';
    this.lastPhaseRaw = '';
    this.currentGameId = null;
    this.inGameChampionId = null;
    this.highWaterGameTime = null;
    this.hadInGameData = false;
  }

  /**
   * Observe a `readLiveState()` payload plus the current session snapshot.
   * Returns `{ shouldClear, matchKey, reason }`.
   */
  observe(live, currentSession = {}) {
    const phase = String(live?.phase || 'offline');
    const phaseRaw = String(live?.phaseRaw || '');
    const gameId = live?.gameId != null && String(live.gameId) !== '' && String(live.gameId) !== '0'
      ? String(live.gameId)
      : null;
    const gameTime = Number.isFinite(Number(live?.gameTime)) && live?.gameTime !== null
      ? Number(live.gameTime)
      : null;
    const champId = Number(live?.currentChampionId) > 0 ? Number(live.currentChampionId) : null;

    const hasSessionData = Boolean(
      (Array.isArray(currentSession?.picked) && currentSession.picked.length > 0)
      || (Array.isArray(currentSession?.offered) && currentSession.offered.length > 0)
      || Number(currentSession?.stage) > 1
      || currentSession?.pendingTransmute
    );

    // Offline or Reconnect must NEVER wipe active match data.
    if (phase === 'offline' || isReconnectPhase(phaseRaw)) {
      return {
        shouldClear: false,
        matchKey: this.activeMatchKey,
        reason: '',
      };
    }

    // Case A: Match ended and returned to post-game / lobby.
    if (phase === 'lobby') {
      if (this.lastPhase === 'in-game' || this.hadInGameData) {
        this.reset();
        this.lastPhase = 'lobby';
        this.lastPhaseRaw = phaseRaw;
        return {
          shouldClear: true,
          matchKey: null,
          reason: '检测到对局结束，已自动清空本局旧数据',
        };
      }
      this.lastPhase = 'lobby';
      this.lastPhaseRaw = phaseRaw;
      return {
        shouldClear: false,
        matchKey: this.activeMatchKey,
        reason: '',
      };
    }

    // Case B: Entered champion select (new match lobby or gameId changed).
    if (phase === 'champ-select') {
      const gameIdChanged = Boolean(gameId && this.currentGameId && gameId !== this.currentGameId);
      const enteredNewSelect = this.lastPhase !== 'champ-select';
      if (enteredNewSelect || gameIdChanged) {
        const nextKey = makeMatchKey('cs', gameId, champId);
        this.activeMatchKey = nextKey;
        this.currentGameId = gameId;
        this.inGameChampionId = null;
        this.highWaterGameTime = null;
        this.hadInGameData = false;
        this.lastPhase = 'champ-select';
        this.lastPhaseRaw = phaseRaw;
        return {
          shouldClear: true,
          matchKey: nextKey,
          reason: '检测到新一局选人，已自动清空旧对局数据',
        };
      }
      // Same champ-select session: bench swaps must NOT trigger repeated reset banners.
      if (gameId && !this.currentGameId) this.currentGameId = gameId;
      this.lastPhase = 'champ-select';
      this.lastPhaseRaw = phaseRaw;
      return {
        shouldClear: false,
        matchKey: this.activeMatchKey,
        reason: '',
      };
    }

    // Case C: Active in-game.
    if (phase === 'in-game') {
      const gameIdChanged = Boolean(gameId && this.currentGameId && gameId !== this.currentGameId);
      const clockRolledBack = Boolean(
        gameTime !== null
        && this.highWaterGameTime !== null
        && (this.highWaterGameTime - gameTime) >= 25,
      );
      const champChangedInGame = Boolean(
        champId
        && this.inGameChampionId
        && champId !== this.inGameChampionId,
      );
      const freshMatchWithStaleOffline = Boolean(
        !this.activeMatchKey
        && this.lastPhase !== 'champ-select'
        && gameTime !== null
        && gameTime < 120
        && hasSessionData,
      );

      if (gameIdChanged || clockRolledBack || champChangedInGame || freshMatchWithStaleOffline) {
        const nextKey = makeMatchKey('live', gameId, champId);
        this.activeMatchKey = nextKey;
        this.currentGameId = gameId;
        this.inGameChampionId = champId;
        this.highWaterGameTime = gameTime ?? 0;
        this.hadInGameData = true;
        this.lastPhase = 'in-game';
        this.lastPhaseRaw = phaseRaw;
        return {
          shouldClear: true,
          matchKey: nextKey,
          reason: '检测到新对局开始，已自动清空旧数据',
        };
      }

      // Same match continuing (including champ-select -> in-game transition).
      if (!this.activeMatchKey) {
        this.activeMatchKey = makeMatchKey('live', gameId, champId);
      }
      if (gameId) this.currentGameId = gameId;
      if (champId) this.inGameChampionId = champId;
      if (gameTime !== null) {
        this.highWaterGameTime = this.highWaterGameTime === null
          ? gameTime
          : Math.max(this.highWaterGameTime, gameTime);
      }
      this.hadInGameData = true;
      this.lastPhase = 'in-game';
      this.lastPhaseRaw = phaseRaw;
      return {
        shouldClear: false,
        matchKey: this.activeMatchKey,
        reason: '',
      };
    }

    // Unknown transition: preserve state.
    this.lastPhase = phase;
    this.lastPhaseRaw = phaseRaw;
    return {
      shouldClear: false,
      matchKey: this.activeMatchKey,
      reason: '',
    };
  }
}
