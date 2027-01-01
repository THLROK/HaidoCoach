// Real Windows OCR against local synthetic frames. Never captures the desktop.
import { fileURLToPath } from 'node:url';
import { createScreenOcr } from '../src/ocr.js';
import { createOfflineStore } from '../src/offline-store.js';
import { matchAugmentNamesForTests as match } from '../src/backend.js';
const worker = createScreenOcr({ language:'zh-CN' });
const catalog = (await createOfflineStore().readOfflineResource('augments')).value;
const times = [];
let total = 0, correct = 0;
try {
  const info = await worker.warmup();
  console.log('OCR language', info.langue);
  for (let round=0; round<=3; round++) {
    for (const width of [1280,1920,2560]) for (const n of [3,4]) {
      const file = fileURLToPath(new URL('./frames/'+width+'-'+n+'.png',import.meta.url));
      const started = performance.now();
      const result = await worker.readAugmentImage(file);
      const ms = performance.now()-started;
      const cards = match(result.lines,catalog,{windowWidth:width,windowHeight:width*9/16});
      if (!round) continue;
      times.push(ms);
      total+=n;
      correct+=cards.filter(c=>[1048,1152,1336,3131][c.slotIndex]===c.id).length;
    }
  }
  times.sort((a,b)=>a-b);
  const middle=times.length/2;
  console.log({total,correct,frames:times.length,medianMs:Math.round((times[middle-1]+times[middle])/2)});
  if (total!==correct) process.exitCode=1;
} finally { worker.stop(); }
