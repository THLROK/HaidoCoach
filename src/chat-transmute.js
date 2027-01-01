/**
 * Conservative, local OCR hint parsing. Actual Chinese game messages have NOT
 * been verified: the grammar below is covered by constructed examples only.
 * Results are suggestions requiring confirmation; pickedIds is never changed.
 * Only catalog.name is authoritative (no slug/alias/fuzzy-name matching).
 * Whitespace alone is normalized for OCR matching; display names/rawText stay
 * unchanged, and normalized-name resource conflicts remain ambiguous.
 */
const VERB = /(?:已)?质变(?:获得|为|成)|转变(?:为|成)|转化为|变成|已质变/gu;
const RECENT_LIMIT = 256;
const ROLLBACK_SECONDS = 15;
const ONLY_EDGE_PUNCTUATION = /^[\s:：,，。.!！【】〖〗\[\]「」『』“”"'《》]*$/u;

function validId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function compact(value) {
  // Windows OCR can insert spaces between every Chinese character. Apply the
  // same whitespace-only normalization to OCR text and catalog lookup keys.
  // Punctuation, spelling and display names remain authoritative and unchanged.
  return value.replace(/\s+/gu, '');
}

function indexCatalog(catalog) {
  const names = new Map();
  const ids = new Map();
  const display = new Map();
  for (const row of Array.isArray(catalog) ? catalog : []) {
    const id = validId(row?.id);
    const actualName = typeof row?.name === 'string' ? row.name.trim() : '';
    const name = compact(actualName);
    if (id === null || !name) continue;
    if (!names.has(name)) names.set(name, new Set());
    if (!display.has(name)) display.set(name, actualName);
    if (!ids.has(id)) ids.set(id, new Set());
    names.get(name).add(id);
    ids.get(id).add(name);
  }
  // Duplicate identical rows are fine. Both name -> many IDs and ID -> many
  // names are ambiguous and must not be resolved by catalog order or pickedIds.
  const unique = new Map();
  for (const [name, candidates] of names) {
    if (candidates.size !== 1) continue;
    const [id] = candidates;
    if (ids.get(id).size === 1) unique.set(name, id);
  }
  return { names, unique, display };
}

function withoutTimestamp(text) {
  // Only the leading timestamp grammar accepts ASCII/full-width colons as
  // equivalent. Never normalize punctuation inside names or player messages.
  const bracketed = /^\s*(\[[^\]\r\n]*\]|【[^】\r\n]*】)/u.exec(text);
  if (bracketed && /^\d{1,3}[:：][0-5]\d(?:[:：][0-5]\d)?$/u.test(compact(bracketed[1].slice(1, -1)))) {
    return text.slice(bracketed[0].length).trim();
  }
  return text.replace(/^\s*\d{1,3}\s*[:：]\s*[0-5]\d(?:\s*[:：]\s*[0-5]\d)?(?:\s+|(?=[\u3400-\u9fff【〖\[]|$))\s*/u, '').trim();
}

function systemText(text) {
  let result = withoutTimestamp(text);
  // Known system labels are only syntactic allowances, not verified templates.
  result = result.replace(/^(?:\[\s*系\s*统(?:\s*提\s*示)?\s*\]|【\s*系\s*统(?:\s*提\s*示)?\s*】)\s*[:：]?\s*/u, '');
  result = result.replace(/^(?:系\s*统(?:\s*提\s*示)?|海\s*克\s*斯\s*提\s*示)\s*[:：]\s*/u, '');
  return result;
}

function isConversation(text, index) {
  const original = systemText(text);
  let value = compact(original);
  const channel = /^(?:\[|【|\()?\s*(?:all|team|chat|全部|所有人|队伍|团队|聊天)\s*(?:\]|】|\)|[:：]|\s|$)/iu;
  if (channel.test(original) || channel.test(value)) return true;
  // Colons inside an exact catalog name (e.g. “质变：混沌”) are part of that
  // name, not a player separator. Mask only those colons; any speaker separator
  // outside the name still rejects the entire line, even if the name is quoted.
  for (const name of index?.names.keys() ?? []) {
    if (!/[:：]/u.test(name)) continue;
    value = value.split(name).join(name.replace(/[:：]/gu, '·'));
  }
  const verb = new RegExp(VERB.source, 'u').exec(value);
  const colon = value.search(/[:：]/u);
  return colon >= 0 && (!verb || colon < verb.index);
}

function readName(value, index) {
  const phrase = compact(value);
  // Preserve punctuation that is part of a real name. Prefer the longest exact
  // name when shorter names are substrings (including names ending in “！”).
  let best = null;
  for (const name of index.names.keys()) {
    const at = phrase.indexOf(name);
    if (at < 0 || !ONLY_EDGE_PUNCTUATION.test(phrase.slice(0, at))
      || !ONLY_EDGE_PUNCTUATION.test(phrase.slice(at + name.length))) continue;
    if (!best || name.length > best.normalized.length) {
      best = { name: index.display.get(name), normalized: name, id: index.unique.get(name) ?? null };
    }
  }
  return best;
}

function sourcePhrase(value, index) {
  let result = value.trim();
  // Check the name before removing grammatical frames: catalog names may
  // themselves start with “海克斯” or “你的”, or end with “已”.
  for (let i = 0; i < 6; i++) {
    const exact = readName(result, index);
    if (exact) return exact;
    if (ONLY_EDGE_PUNCTUATION.test(result)) return { name: '', id: null };
    const next = result.replace(/^(?:你的|您的|你|您|已将|原有的|原来的|原海克斯|海克斯强化|海克斯|强化符文|从)\s*/u, '')
      .replace(/\s*(?:已经|成功|已)\s*$/u, '');
    if (next === result) break;
    result = next;
  }
  return null;
}

function parseText(rawText, index, pickedIds) {
  const original = systemText(rawText.replace(/\s*\n\s*/gu, ''));
  if (!original || isConversation(original, index)) return null;
  const text = compact(original);
  // Do not treat questions, negation, plans, or hypothetical discussion as an
  // actual conversion. Unknown wording is deliberately allowed to fall through.
  if (/[?？]|(?:没有|并未|尚未|未能|不会|不能|可以|可能|如果|假如|是否|将会|即将|想要|希望)/u.test(text)) return null;
  const verbs = [...text.matchAll(new RegExp(VERB.source, 'gu'))];
  if (verbs.length !== 1) return null;
  const verb = verbs[0];
  const before = sourcePhrase(text.slice(0, verb.index), index);
  if (!before || (before.name && before.id === null)) return null;
  let after = text.slice(verb.index + verb[0].length).trim();
  if (verb[0] === '已质变') after = after.replace(/^[,，:：]?\s*(?:并)?获得\s*/u, '');
  after = after.replace(/^[:：]\s*/u, '');
  const target = readName(after, index)
    ?? readName(after.replace(/^(?:海克斯强化|海克斯)\s*/u, ''), index);
  if (!target || target.id === null) return null;
  const { name: targetName, id: targetId } = target;

  let sourceId = null;
  let sourceName = '';
  let sourceInferred = false;
  if (before.name) {
    sourceName = before.name;
    sourceId = before.id;
  } else {
    const picked = Array.isArray(pickedIds) ? pickedIds : [];
    const candidates = [];
    for (const id of new Set(picked.map(validId))) {
      if (id === null) continue;
      for (const [name, uniqueId] of index.unique) {
        if (uniqueId === id && name.includes('质变')) candidates.push({ id, name: index.display.get(name) });
      }
    }
    // A picked ambiguous name must not disappear and create false uniqueness.
    const ambiguousPicked = [...index.names].some(([name, ids]) => name.includes('质变')
      && !index.unique.has(name) && [...ids].some((id) => picked.includes(id) || picked.includes(String(id))));
    if (!ambiguousPicked && candidates.length === 1 && candidates[0].id !== targetId) {
      sourceId = candidates[0].id;
      sourceName = candidates[0].name;
      sourceInferred = true;
    }
  }
  if (sourceId === targetId) return null;
  const sourceReason = sourceInferred
    ? '旧项依据已选中唯一名称含“质变”的海克斯推测，请核对'
    : sourceId === null ? '无法确定旧项，请用户选择' : '旧项来自提示中的精确名称';
  return {
    key: `transmute:${sourceId ?? '?'}:${targetId}`,
    rawText,
    targetId,
    targetName,
    sourceId,
    sourceName,
    sourceInferred,
    reason: `待用户确认：检测到明确转换动词与精确海克斯名称；${sourceReason}。`,
  };
}

function adjacent(first, second) {
  const dimensions = [first.x, first.y, first.width, first.height, second.x, second.y, second.width, second.height];
  if (!dimensions.every((value) => typeof value === 'number' && Number.isFinite(value))) return false;
  if (first.width <= 0 || second.width <= 0 || first.height <= 0 || second.height <= 0) return false;
  const height = Math.max(first.height, second.height);
  const gap = second.y - (first.y + first.height);
  return second.y - first.y >= Math.min(first.height, second.height) * 0.6
    && gap >= -height * 0.25 && gap <= Math.min(24, Math.max(12, height * 0.9))
    && Math.abs(second.x - first.x) <= Math.min(96, Math.max(40, height * 2.5));
}

/**
 * Pure function. Returns only confirmation suggestions, never mutates inputs.
 * Joins at most three adjacent OCR lines, with positive boxes, similar left
 * edges, and a vertical gap <= 24px. No geometry means single-line parsing only.
 */
export function detectTransmuteHints(lines, catalog, pickedIds) {
  const index = indexCatalog(catalog);
  const rows = (Array.isArray(lines) ? lines : []).map((line) => ({
    ...line,
    text: typeof line?.text === 'string' ? line.text.trim() : '',
    originalText: typeof line?.text === 'string' ? line.text : '',
  }));
  const blocked = new Set();
  for (let i = 0; i < rows.length; i++) {
    if (!isConversation(rows[i].text, index)) continue;
    blocked.add(i);
    // A player's entire wrapped block must not become standalone system hints.
    // Continue until a timestamp/system label, blank, or non-adjacent box starts
    // a new message. This exclusion has no three-line cap; parsing below does.
    for (let j = i + 1; j < rows.length; j++) {
      if (!rows[j].text || !adjacent(rows[j - 1], rows[j])
        || withoutTimestamp(rows[j].text) !== rows[j].text
        || systemText(rows[j].text) !== withoutTimestamp(rows[j].text)) break;
      blocked.add(j);
    }
  }
  // OCR normally supplies reading order. Preserve it: do not jump over an
  // intervening chat/blank line or invent adjacency by globally sorting boxes.
  const candidates = [];
  for (let start = 0; start < rows.length; start++) {
    if (!rows[start].text || blocked.has(start)) continue;
    for (let count = 1; count <= 3 && start + count <= rows.length; count++) {
      const last = rows[start + count - 1];
      if (!last.text || blocked.has(start + count - 1)) break;
      if (count > 1 && !adjacent(rows[start + count - 2], last)) break;
      const rawText = rows.slice(start, start + count).map((row) => row.originalText).join('\n');
      const hint = parseText(rawText, index, pickedIds);
      if (hint) candidates.push({ hint, start, end: start + count - 1 });
    }
  }
  // Prefer the complete multi-line message over its target-only suffix. This
  // prevents one OCR message creating both an explicit and an inferred hint.
  candidates.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const selected = [];
  const keys = new Set();
  for (const item of candidates) {
    if (keys.has(item.hint.key) || selected.some((previous) => previous.hint.targetId === item.hint.targetId
      && previous.start <= item.end && item.start <= previous.end)) continue;
    selected.push(item);
    keys.add(item.hint.key);
  }
  return selected.sort((a, b) => a.start - b.start).map(({ hint }) => hint);
}

function fingerprint(rawText) {
  // Keep punctuation: it may distinguish two real catalog names. Transition
  // keys already suppress harmless punctuation/wording changes for the same IDs.
  return rawText.split('\n').map(systemText).join('').replace(/\s/gu, '');
}

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > RECENT_LIMIT) map.delete(map.keys().next().value);
}

/**
 * observe() returns NEW suggestions once, not the active/pending UI list. The
 * caller owns pending confirmation state and must discard it when scope resets.
 * dismiss(key) suppresses that transition for the rest of this scope. Recent
 * automatic detections/fingerprints/target summaries are LRU maps capped at 256
 * each; explicit dismissals are retained until reset. A source-less replay of
 * an already observed/dismissed target is suppressed conservatively; genuinely
 * separate events with unknown sources cannot be distinguished from an OCR crop.
 * Scope resets on match/champion changes or >=15s rollback from the high-water
 * gameTime. Invalid scope clears state and yields no hints. No clock or I/O.
 */
export class ChatHintTracker {
  constructor() {
    this.reset();
  }

  reset() {
    this.seen = new Map();
    this.fingerprints = new Map();
    this.recentTargets = new Map();
    this.dismissedTargets = new Set();
    this.dismissed = new Set();
    this.dismissedFingerprints = new Set();
    this.scopeKey = null;
    this.gameTime = null;
  }

  dismiss(key) {
    if (typeof key !== 'string' || !key) return;
    this.dismissed.add(key);
    const transition = /^transmute:(?:\d+|\?):(\d+)$/u.exec(key);
    if (transition) this.dismissedTargets.add(Number(transition[1]));
    const seen = this.seen.get(key);
    if (seen) this.dismissedFingerprints.add(seen);
  }

  observe(lines, catalog, pickedIds, scope) {
    const championId = validId(scope?.championId);
    if (typeof scope?.matchKey !== 'string' || !scope.matchKey.trim() || championId === null
      || typeof scope.gameTime !== 'number' || !Number.isFinite(scope.gameTime) || scope.gameTime < 0) {
      this.reset();
      return [];
    }
    const scopeKey = JSON.stringify([scope.matchKey, championId]);
    if (this.scopeKey !== scopeKey || (this.gameTime !== null && this.gameTime - scope.gameTime >= ROLLBACK_SECONDS)) this.reset();
    this.scopeKey = scopeKey;
    this.gameTime = Math.max(this.gameTime ?? 0, scope.gameTime);
    const hints = [];
    for (const hint of detectTransmuteHints(lines, catalog, pickedIds)) {
      const textKey = `${hint.targetId}:${fingerprint(hint.rawText)}`;
      const explicitSource = hint.sourceId !== null && !hint.sourceInferred;
      const targetSeen = this.recentTargets.has(hint.targetId);
      // A later OCR crop can retain only “verb + target”, losing the explicit
      // source. Suppress this weaker replay, while allowing two distinct named
      // sources to convert to the same target. An explicit observation resolves
      // a previously unknown source without creating another UI notification.
      const weakReplay = explicitSource
        ? targetSeen && this.recentTargets.get(hint.targetId) === null
        : targetSeen || this.dismissedTargets.has(hint.targetId);
      const duplicate = this.seen.has(hint.key) || this.fingerprints.has(textKey) || weakReplay
        || this.dismissed.has(hint.key) || this.dismissedFingerprints.has(textKey);
      // A suppressed crop may infer the wrong old augment from current picks.
      // Do not poison the transition key for a later, genuinely explicit source.
      if (explicitSource || !weakReplay) remember(this.seen, hint.key, textKey);
      remember(this.fingerprints, textKey, hint.key);
      const resolvedSource = explicitSource ? hint.sourceId : this.recentTargets.get(hint.targetId) ?? null;
      remember(this.recentTargets, hint.targetId, resolvedSource);
      if (!duplicate) hints.push(hint);
    }
    return hints;
  }
}
