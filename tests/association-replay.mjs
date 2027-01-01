import assert from 'node:assert/strict';
import {createOfflineStore} from '../src/offline-store.js';
import {synthesizeAugmentDrivenBuild as build,EXCLUSIVE_GROUPS} from '../src/item-engine.js';
const st=createOfflineStore();
const items=(await st.readOfflineResource('items')).value;
const augments=(await st.readOfflineResource('augments')).value;
let cases=0, signals=0, hints=0, defaults=0, sparse=0;
for (const dataset of ['high','all']) {
  const ranking=(await st.readOfflineDataFile('champion-rankings.json',dataset)).value;
  for (const hero of ranking.rows) {
    const id=Number(hero.id ?? hero.championId);
    const d=(await st.readOfflineDataFile('champion-details/'+id+'.json',dataset)).value;
    const links=d.itemEvidence;
    const stats=new Map(d.items.filtered.all.map(i=>[i.id,i]));
    for(const a of [null,...Object.keys(links).map(Number)]){
      const label=[dataset,id,a].join('/');
      const plan=build({championId:id,championBuilds:d.builds.filtered,championItemsAll:d.items.filtered.all,
        championWinRate:d.champion.stats.winRate,championAugments:d.augments.all,
        singleItemsById:links,pickedAugmentIds:a?[a]:[],items,augments});
      const order=plan.fullBuildOrder.map(i=>i.id);
      assert.equal(new Set(order).size,6,label);
      assert.deepEqual(plan.recommendedItems.slice(0,6).map(i=>i.id),order,label);
      for(const group of Object.values(EXCLUSIVE_GROUPS))assert.ok(order.filter(x=>group.has(x)).length<=1,label);
      assert.ok(plan.drivingAugmentIds.every(n=>n===a),label);
      if(a===null){
        defaults++;
        sparse+=order.filter(x=>(stats.get(x)?.pickRate??0)<.02).length;
      }
      for(const i of plan.recommendedItems){
        if(i.badge==='联动参考')signals++;
        if(i.badge==='条件备选')hints++;
        if(['联动参考','条件备选'].includes(i.badge)){
          assert.ok(a && links[a].all.some(row=>row.id===i.id && row.sampleCount>=300),label);
        }
      }
      cases++;
    }
  }
}
console.log({cases,defaults,signals,hints,sparse});
