import test from 'node:test';
import assert from 'node:assert/strict';
import {createCoachApi} from '../src/backend.js';
import {createOfflineStore} from '../src/offline-store.js';

test('all heroes across both offline datasets through the recommendation API',async t=>{
  const api=createCoachApi();
  t.after(()=>api.close());
  const store=createOfflineStore();
  const items=(await store.readOfflineResource('items')).value;
  let cases=0, builds=0;
  for(const dataset of ['high','all']){
    const ranking=await store.readOfflineDataFile('champion-rankings.json',dataset);
    for(const row of ranking.value.rows){
      const id=row.id??row.championId;
      const rec=await api.recommend({
        dataset, fast:true, useLive:false, currentChampionId:id, stage:3,
        pickedAugmentIds:[1152,1996,1318,1048].slice(0,(cases%4)+1),
        offeredAugmentIds:[1058,3078,1077,3131],
        liveItems:[{itemID:3042,slot:0},{itemID:1001,slot:1},{itemID:2052,slot:6}],
      });
      const build=rec.augmentRecommendation.selectedBuild;
      const live=build.liveInventory;
      assert.equal(live.completedBuildCount,1);
      assert.equal(live.currentOrder.length,6);
      assert.ok(!live.nextItems.some(i=>[3004,3042,3040,3003,3119,2526].includes(i.id)));
      assert.equal(build.recommendedItems[0]?.id,live.nextItems[0]?.id);
      for(const b of [rec.guide.standardBuild,build,...rec.guide.builds]){
        builds++;
        for(const item of b.fullBuildOrder){
          assert.ok(items[item.id]?.purchasable);
          if(Number(id)===69)assert.notEqual(item.type,'boots');
        }
      }
      cases++;
    }
  }
  t.diagnostic(cases+' recommendation calls, '+builds+' builds');
  assert.equal(cases,2*(await store.getOfflineStatus()).championCount);
});
