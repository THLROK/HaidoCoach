// Layout for one complementary OCR pass, all coordinates relative to the game.
// The worker draws the requested crops from the same capture into a single sheet.
const anchors = {3:[.309, .5, .691], 4:[.21, .403, .597, .79]};
const median = xs => [...xs].sort((a,b) => a-b)[Math.floor(xs.length/2)];
const center = line => line.y + line.height/2;
const compact = text => String(text || '').normalize('NFKC').replace(/\s/g, '');

// With no titles at all, use aligned description lines only to locate the
// crop. Their text never becomes an augment candidate.
function descriptionRow(lines, width, height) {
  const rows = lines.filter(l => l.y > height*.415 && l.y < height*.486
    && l.height >= height*.009 && l.height <= height*.022
    && l.width < width*.18 && compact(l.text).match(/\p{Script=Han}/gu)?.length >= 5);
  for (const grid of Object.values(anchors)) {
    for (const row of rows) {
      const group = new Map();
      for (const l of rows) {
        if (Math.abs(l.y-row.y) > height*.007) continue;
        const x = l.x + l.width/2;
        const slot = grid.findIndex(a => Math.abs(a*width-x) < width*.022);
        if (slot >= 0) group.set(slot, {x:x-grid[slot]*width, y:center(l)});
      }
      if (group.size >= 2) return {grid, size:Math.round(height*.024),
        shift:median([...group.values()].map(v => v.x)),
        y:median([...group.values()].map(v => v.y)) - height*.047};
    }
  }
  return null;
}

export function titleSheet(matches, width, height, lines = []) {
  if (width < 240 || height < 160) return null;
  const row = matches.length ? null : descriptionRow(lines,width,height);
  const grid = row?.grid ?? anchors[matches[0]?.layoutCount];
  if (!grid || matches.length >= grid.length || !(width > 0 && height > 0)) return null;
  const good = matches.filter(m => m.height > 0 && Number.isFinite(m.centerX));
  if (!row && !good.length) return null;
  const y = row?.y ?? median(good.map(center));
  const size = row?.size ?? Math.round(Math.max(.016 * height, Math.min(.042 * height, median(good.map(m => m.height)))));
  const shift = row?.shift ?? median(good.map(m => m.centerX - grid[m.slotIndex] * width));
  // A lone piece of UI text must be an exact hit in a plausible title position.
  if (matches.length === 1 && (matches[0].score !== 1 || Math.abs(shift) > width * .022
    || y < .35 * height || y > .475 * height || good[0].height < .013 * height)) return null;
  if (!Number.isFinite(shift) || Math.abs(shift) > width*.05) return null;
  const tiles = [];
  let top = 10;
  function add(slot, cx, sw, sh, scale, copies) {
    const w = Math.round(sw * scale), h = Math.round(sh * scale);
    tiles.push({slot, x:Math.round(cx - sw/2), y:Math.round(y - sh/2),
      width:sw, height:sh, left:12, top, w, h, copies});
    top += h + 16;
  }
  for (let slot=0; slot<grid.length; slot++) {
    if (matches.some(m => m.slotIndex === slot)) continue;
    const cx = grid[slot]*width + shift;
    // Full title first, including long labels. Adjacent copies help Windows
    // segment very short text that it sometimes discards as an empty line.
    const wide = Math.round(width*(grid.length === 4 ? .165 : .185));
    // A partially read long title needs a wider, higher-resolution retry.
    const partial = lines.some(l => Math.abs(center(l)-y) < size*.68
      && Math.abs(l.x+l.width/2-cx) < wide*.36 && compact(l.text).length >= 3);
    add(slot, cx, wide, Math.round(height*.068), Math.min(1,760/wide), 1);
    if (partial) {
      add(slot, cx, wide, Math.round(height*.068), Math.min(1.55,760/wide), 1);
    } else {
      add(slot, cx, Math.round(size*3.1), Math.round(size*1.7), 38/size, 3);
    }
    add(slot, cx, Math.round(size*3.9), Math.round(size*1.9), 30/size, 3);
  }
  return {size, layout:grid.length, w:24+Math.max(...tiles.map(t => t.w*t.copies)), h:top, tiles};
}

export function unpackTitles(sheet, lines, primaryLines, exact) {
  const recovered = [];
  for (const slot of new Set(sheet.tiles.map(t => t.slot))) {
    const tiles = sheet.tiles.filter(t => t.slot === slot);
    const full = tiles[0];
    const inTile = t => lines.filter(l => center(l) >= t.top && center(l) < t.top + t.h)
      .sort((a,b) => a.x-b.x);
    const raw = tiles.filter(t => t.copies === 1).flatMap(t => inTile(t).map(l => ({
      text:l.text, x:Math.round(t.x + (l.x-t.left)*t.width/t.w),
      y:Math.round(t.y + (l.y-t.top)*t.height/t.h),
      width:Math.round(l.width*t.width/t.w), height:Math.round(l.height*t.height/t.h),
      pass:t.top,
    })));
    const cx = full.x+full.width/2, cy = full.y+full.height/2, size = sheet.size;
    const near = l => Math.abs(l.x + l.width/2 - cx) < full.width*.36 && Math.abs(center(l)-cy) < size*.68;
    recovered.push(...raw.filter(near));
    // Check the uncropped text for evidence of a longer label before
    // accepting any repeated inner substring.
    const source = [...raw,...primaryLines].filter(near).map(l => compact(l.text));
    const candidates = new Set();
    for (const t of tiles.filter(t => t.copies > 1)) {
      const text = inTile(t).map(l => compact(l.text)).join('');
      // Require two or three complete copies of the same catalog title.
      // Preserve punctuation and never guess based on a single character.
      const m = text.match(/^(.{2,4}?)\1(?:\1)?$/u);
      if (m && exact.has(m[1]) && !source.some(s => (s.match(/\p{Script=Han}/gu)?.length ?? 0) > m[1].length)) {
        candidates.add(m[1]);
      }
    }
    if (candidates.size !== 1) continue;
    const text = [...candidates][0];
    if (raw.some(l => near(l) && exact.has(compact(l.text)))) continue;
    const width = Math.round(size * text.length);
    recovered.push({text, x:Math.round(cx-width/2), y:Math.round(cy-size/2),
      width, height:Math.round(size)});
  }
  return recovered;
}
