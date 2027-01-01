// Deterministic synthetic title strips through the actual WinRT worker, including
// the same-frame recovery sheet. Never captures or interacts with the desktop.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createScreenOcr} from '../src/ocr.js';
import {createCoachApi} from '../src/backend.js';

const worker = createScreenOcr({language:'zh-CN'});
let file, batches=0;
const api = createCoachApi({createOcr:()=>({
  readGameWindow:()=>worker.readAugmentImage(file),
  readTitleBoxes:(frame,sheet)=>{batches++;return worker.readTitleBoxes(frame,sheet)},
  stop:()=>worker.stop(),
})});
const cases = [
  ['three',['大力','灵巧','台风']],
  ['four',['冰寒','易损','渴血','台风']],
  ['faint',['力量','鞭挞','台风']],
  ['negative',[null,'珠光护手','钢化你心']],
];
try {
  for(let round=0; round<3; round++){
    for (const [key, names] of cases) {
      file = fileURLToPath(new URL('./frames/short-'+key+'.png',import.meta.url));
      const scan = await api.scanAugmentsNow();
      const captured=names.map((_,slot)=>scan.matches.find(m=>m.slotIndex===slot)?.name ?? null);
      assert.deepEqual(captured,names,key + ' ' + JSON.stringify(captured));
      assert.equal(scan.layoutCount,names.length);
    }
  }
  const first = await worker.readAugmentImage(file);
  await worker.readAugmentImage(file);
  await assert.rejects(worker.readTitleBoxes(first.frame,{w:50,h:50,tiles:[]}),/frame expired/);
  console.log('PASS: 12 synthetic frames, '+batches+' retry sheets, stale frame rejected');
} finally { api.close(); }
