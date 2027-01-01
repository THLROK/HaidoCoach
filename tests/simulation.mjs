import assert from 'node:assert/strict';
import {createOfflineStore} from '../src/offline-store.js';
import {synthesizeAugmentDrivenBuild as build,reconcileWithLiveInventory as live,EXCLUSIVE_GROUPS,TRANSFORM_TO_BASE} from '../src/item-engine.js';
const store=createOfflineStore();
const res=async k=>(await store.readOfflineResource(k)).value;
const items=await res('items'),augments=await res('augments');
const groups=Object.values(EXCLUSIVE_GROUPS);
let plans=0,inventories=0,heroes=new Set(),issues={},examples={};
function check(ok,label,...example){
  if(ok)return;
  issues[label]=(issues[label]||0)+1;
  examples[label]??=example;
}
const upgrades=new Map([[1152,[3084]],[1156,[3089,3157]],[1318,[3157]],[1319,[3068,6664]],[1320,[6676]],[1336,[3031]],[1379,[124011]],[1996,[3078,3100,6662]],[2140,[3074]],[2143,[6610]],[2157,[6333]],[3150,[4646]]]);
const mixes=[[],...[...upgrades.keys()].map(id=>[id]),[1152,1996,1319],[1048,1156,1318],[1336,1320,2140,2157]];
for(const dataset of ['high','all']){
  const ranking=(await store.readOfflineDataFile('champion-rankings.json',dataset)).value;
  for(const row of ranking.rows){
    const id=Number(row.id??row.championId);
    const detail=(await store.readOfflineDataFile('champion-details/'+id+'.json',dataset))?.value;
    assert.ok(detail,id+' missing');
    heroes.add(id);
    for (const picks of mixes){
      const plan=build({championId:id,championBuilds:detail.builds.filtered,championItemsAll:detail.items.filtered.all,pickedAugmentIds:picks,augments,items});
      plans++;
      const order=plan.fullBuildOrder,ids=order.map(i=>i.id);
      for (const a of picks){
        const u=upgrades.get(a);
        if(u)check(a===1156?u.every(x=>ids.includes(x)):u.some(x=>ids.includes(x)),'upgrade',id,a,ids);
      }
      check(ids.length===6,'length',id,ids);
      check(new Set(ids).size===ids.length,'duplicate',id,ids);
      check(order.filter(x=>x.type==='boots').length<=(id===69?0:1),'boots',id,ids);
      for (const x of ids)check(items[x]?.purchasable&&items[x]?.acquisition==='shop'&&(items[x]?.isFinal||x===3179),'notShop',id,x);
      for(const g of groups)check(ids.filter(x=>g.has(x)).length<=1,'exclusive',id,ids);
      for (const bag of [ids,ids.slice(0,3),[3042,3020,3053,3036,3074,6662],[1001,1058,1038,2051,2003,2052],[3040,3158,3135,3078],[228002,223069,226668]]){
        const inv=live(plan,bag,items,id);
        inventories++;
        const next=inv.nextItems.map(x=>x.id);
        check(!next.some(x=>bag.includes(x)||bag.some(k=>TRANSFORM_TO_BASE.get(k)===x)),'repeated',id,bag,next);
        check(inv.completedCoreOwned.length+inv.completedBootsOwned.length+next.length<=6,'overflow',id,bag,next);
        if(bag===ids&&bag.length===6)check(!next.length,'full',id,ids,next);
        for(const g of groups)check(next.filter(x=>g.has(x)).length+(bag.some(x=>g.has(x))?1:0)<=1,'conflictOwned',id,bag,next);
      }
    }
  }
}
console.log(JSON.stringify({heroes:heroes.size,plans,inventories,issues,examples}));
assert.equal(heroes.size,(await store.getOfflineStatus()).championCount);
assert.deepEqual(issues,{});
