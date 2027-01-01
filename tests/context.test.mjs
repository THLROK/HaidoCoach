import test from 'node:test';
import assert from 'node:assert/strict';
import { assessItemContext, evidenceScore } from '../src/item-evidence.js';
import { createCoachApi } from '../src/backend.js';
import { createRecommendationFeed, buildSummary } from '../src/overlay-recommendations.js';

const get = async (t,id,opts={})=>{
  const api=createCoachApi();
  t.after(()=>api.close());
  const data=await api.recommend({fast:true, useLive:false, currentChampionId:id, dataset:'high',...opts});
  return data.augmentRecommendation.selectedBuild;
};
const ids = list => list.map(i=>i.id);
const mr = [[4401],[3065]];

test('low pick and high WR cannot override a much more common purchase in the same slot',()=>{
  const n=20000;
  const score=(p,w)=>evidenceScore({pickRate:p,winRate:w,sampleCount:n},.55);
  assert.ok(score(.4,.54)>score(.005,.9));
  assert.ok(score(.35,.65)>score(.11,.67));
  assert.ok(score(.25,.59)>score(.26,.56));
});
test('subtract hero+augment win rate, ignore unavailable controls, noise and unpicked offers',()=>{
  const input=(wr,pickRate=.25,n=3000,picked=[1],championAugments=[{id:1,winRate:.60,sampleCount:12000}])=>{
    const row={id:3135,pickRate,winRate:wr,sampleCount:n};
    return assessItemContext({baseItems:new Map([[3135,{sampleCount:15000,winRate:.55,pickRate:.09}]]),
      championAugments,championWinRate:.50,picked,augments:{1:{name:'甲'}},minSampleCount:200,
      singleItemsById:{1:{all:[row]}},normalize:x=>x,
      external:{1:{items:[{item:3135,wins:700,games:1000}]}}});
  };
  assert.equal(input(.65).signals.size,0);
  assert.equal(input(.74,.09).signals.size,0);
  assert.equal(input(.90,.4,290).signals.size,0);
  assert.equal(input(.78,.25,3000,[1],[]).signals.size,0);
  assert.equal(input(.75,.25,3000,[]).signals.size,0);
  assert.ok(input(.75,.25,3000,[]).cautions.has(3135));
  assert.equal(input(.75).signals.get(3135).prioritySlot,3);
});
test('TF high-rank: late AP penetration uses route evidence even when overall WR ranks below top 20',async t=>{
  const b=await get(t,4);
  const staff=b.recommendedItems.find(i=>i.id===3135);
  assert.equal(staff.pickRate,27.94);
  assert.match(staff.reason,/同路线后续选取 45.1%/);
  assert.equal(b.recommendedItems.indexOf(staff),4);
  assert.deepEqual(ids(b.recommendedItems.slice(0,6)),ids(b.fullBuildOrder));
  assert.equal(ids(b.fullBuildOrder).includes(3146),false);
});
test('MR response advances only in AP builds and respects owned percent penetration',async t=>{
  for(const [enemyItems,early] of [[[],false],[[[3111],[3111]],false],[[[4401]],false],[[[4401,4401]],false],
      [[[4401,3065]],true],[mr,true]]){
    const b=await get(t,4,{enemyItems,liveItems:[6655,4645,3020]});
    assert.equal(b.recommendedItems[0].id===3135,early);
    assert.equal(b.recommendedItems[0].id,b.liveInventory.nextItems[0].id);
    if(early)assert.match(b.recommendedItems[0].reason,/魔抗/);
  }
  const owned=await get(t,4,{enemyItems:mr,liveItems:[6655,4645,3020,3137]});
  assert.ok(!ids(owned.recommendedItems).includes(3135));
  const physical=await get(t,157,{enemyItems:mr});
  assert.ok(!ids(physical.fullBuildOrder).includes(3135));
});
test('Yasuo: rare MR purchase is an optional, explained link only after selecting the augment',async t=>{
  const b=await get(t,157,{offeredAugmentIds:[3264]});
  assert.equal(b.boots[0].id,3006);
  assert.ok(!ids(b.fullBuildOrder).includes(4401));
  assert.ok(!b.recommendedItems.some(i=>i.reason.includes('「秘术卫士」下选取')));
  const picked=await get(t,157,{pickedAugmentIds:[3264]});
  const alt=picked.recommendedItems.find(i=>i.id===4401);
  assert.equal(alt?.badge,'条件备选');
  assert.match(alt.reason,/秘术卫士.*4.4%.*0.7%.*455/);
  assert.ok(!ids(picked.fullBuildOrder).includes(4401));
  assert.equal((await get(t,157,{pickedAugmentIds:[1336,3264]})).fullBuildOrder[0].id,3031);
});
test('renderer endpoint and overlay follow enemy purchases without a local inventory change',async t=>{
  const api=createCoachApi();
  t.after(()=>api.close());
  const query=new URLSearchParams({op:'recommend',champion:'4',fast:'1',live:'0',dataset:'high',
    liveItems:JSON.stringify([6655,4645,3020]),enemyItems:JSON.stringify(mr)});
  const response=await api.handle(new Request('http://localhost/api/aram-mayhem?'+query));
  assert.equal(buildSummary(await response.json()).nextItem.id,3135);
  let enemy=[],published;
  const feed=createRecommendationFeed({
    getSession:()=>({championId:4,stage:2,dataset:'high',picked:[],offered:[]}),
    readLiveState:async()=>({currentChampionId:4,localItems:[6655,4645,3020],enemy}),
    recommend:opts=>api.recommend({...opts,fast:true}),
  }, rec=>{published=buildSummary(rec)});
  for(const [bags,id] of [[[],3089],[mr,3135],[[],3089]]){
    enemy=bags.map(items=>({items}));
    await feed.refresh({forceLive:true});
    for(let n=0;n<50 && published?.nextItem?.id!==id;n++)await new Promise(r=>setTimeout(r,10));
    assert.equal(published?.nextItem?.id,id);
  }
  feed.reset();
});
