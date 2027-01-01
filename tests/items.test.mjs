import test from 'node:test';
import assert from 'node:assert/strict';
import {createOfflineStore} from '../src/offline-store.js';
import {classifyItem, isShopPurchasableCompleted, normalizeToPurchasableId, reconcileWithLiveInventory as reconcile, synthesizeAugmentDrivenBuild} from '../src/item-engine.js';
import {createCoachApi} from '../src/backend.js';
import {buildSummary} from '../src/overlay-recommendations.js';

const store = createOfflineStore();
const items = (await store.readOfflineResource('items')).value;
const augments = (await store.readOfflineResource('augments')).value;
const plan = (...ids) => ({fullBuildOrder:ids.map(id => ({id, type:items[id]?.categories?.includes('Boots') ? 'boots' : 'core'}))});
const next = inv => inv.nextItems.map(item=>item.id);

test('shop bases, transforms, conditional and unknown gear',()=>{
  for (const [base,final] of [[3003,3040],[3004,3042],[3119,3121],[2526,2530]]) {
    assert.equal(classifyItem(base,null,items),'completed');
    assert.equal(normalizeToPurchasableId(final,items),base);
    assert.equal(isShopPurchasableCompleted(final,items),false);
    for (const owned of [base,final]) {
      const inv = reconcile(plan(base,3119,3089),[owned],items);
      assert.deepEqual(next(inv),[3089]);
      assert.equal(inv.completedBuildCount,1);
    }
  }
  for(const id of [228002,223069,9999999,0,1058,3020])assert.equal(isShopPurchasableCompleted(id,items),false);
});
test('slot 6, duplicate records, basic boots, potions, starter and completed gear',()=>{
  const inv = reconcile(plan(3084,3006,3158,3089),[{slot:6,itemID:3084},{slot:1,itemID:3089},{slot:1,itemID:3089},1001,2051,2003],items);
  assert.equal(inv.ignoredTrinketsAndConsumables.length,2);
  assert.equal(inv.completedBuildCount,1);
  assert.equal(inv.physicalSlotsUsed,3);
  assert.deepEqual(next(inv),[3084,3006]);
  assert.deepEqual(next(reconcile(plan(3006,3158,3089),[3020],items)),[3089]);
  assert.deepEqual(next(reconcile(plan(3006,3158,3089),[],items,69)),[3089]);
});
test('component priority, reverse edges, duplicate recipe, cyclic recipe and urgent override',()=>{
  const p = plan(3084,3031);
  const inv = reconcile(p,[1038],items);
  assert.equal(next(inv)[0],3031);
  assert.equal(inv.nextItems[0].progressRatio,.37);
  assert.equal(next(reconcile({...p,semanticDriverItemIds:[3084]},[1038],items))[0],3084);
  const catalog={...items,3089:{...items[3089],from:[1058,1058]},1058:{...items[1058],from:[1058]}};
  for(const count of [1,2])assert.equal(reconcile(plan(3089),[{itemID:1058,count}],catalog).nextItems[0].progressRatio,Math.round(1200*count/catalog[3089].priceTotal*100)/100);
  assert.equal(reconcile(plan(3089),[1038],catalog).nextItems[0].progressRatio,0);
});
test('unique gear and quest replacements across live inventory',()=>{
  const p=plan(3157,3089,3074,3068,3508,3100,2510,3084);
  assert.deepEqual(next(reconcile(p,[228002,226668,223069,3078],items)),[3084]);
  assert.deepEqual(next(reconcile(plan(3036,3033,3135,3137,3084),[3302],items)),[3084]);
});
test('API returns inventory-adjusted next item, with zero shopping suggestions at six slots',async t=>{
  const api=createCoachApi();t.after(()=>api.close());
  const request=async bag=>{
    const url=new URL('http://test/api/aram-mayhem?op=recommend&champion=81&picked=1996&fast=1&live=0');
    url.searchParams.set('liveItems',JSON.stringify(bag));
    const response=await api.handle(new Request(url));
    assert.equal(response.status,200);
    return response.json();
  };
  const rec=await request([3042,3020]);
  const build=rec.augmentRecommendation.selectedBuild;
  assert.equal(build.recommendedItems[0].id,build.liveInventory.nextItems[0].id);
  assert.ok(!build.recommendedItems.some(i=>[3004,3042,3020].includes(i.id)));
  const full=await request([3042,3020,3078,3031,3036,3072]);
  assert.equal(buildSummary(full).nextItem,null);
  assert.deepEqual(full.augmentRecommendation.selectedBuild.recommendedItems,[]);
  assert.equal(buildSummary(full).fullOrder.filter(i=>i.owned).length,6);
});
test('special advisory keeps base build; unknown external items rejected',async()=>{
  const detail=(await store.readOfflineDataFile('champion-details/81.json')).value;
  const build=pickedAugmentIds=>synthesizeAugmentDrivenBuild({
    items,augments,championId:81,championBuilds:detail.builds.filtered,
    championItemsAll:detail.items.filtered.all,pickedAugmentIds,externalBuilds:{opggCoreBuilds:[[9999999]]},
  });
  const special=Object.keys(augments).find(id=>augments[id].name.includes('迷人蝴蝶'));
  assert.ok(special);
  assert.equal(build([special]).specialAugmentBuilds.length,1);
  assert.deepEqual(build([special]).fullBuildOrder,build([]).fullBuildOrder);
  assert.ok(!build([]).fallbackPoolIds.includes(9999999));
});
