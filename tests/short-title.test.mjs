import test from 'node:test';
import assert from 'node:assert/strict';
import {createCoachApi,matchAugmentNamesForTests as match} from '../src/backend.js';
import {titleSheet,unpackTitles} from '../src/title-recovery.js';
import {createOfflineStore} from '../src/offline-store.js';

const catalog = (await createOfflineStore().readOfflineResource('augments')).value;
const literals = new Set(Object.values(catalog).map(a=>a.name.normalize('NFKC')));
const labels = ['台风','珠光护手','钢化你心'];
const options = {windowWidth:1600,windowHeight:900};
const line = (text, x=480, y=354, width=36) => ({text,x,y,width,height:18});
const anchors = [.309,.50,.691];
const cards = labels.map((name,i)=>line(name,anchors[i]*1600-18));
const sheet = titleSheet(match(cards.slice(1),catalog,options),1600,900,cards.slice(1));
const row = (t,text)=>({text,x:t.left+5,y:t.top+5,width:t.w*t.copies-10,height:t.h-10});
const fakeApi = (t, lines, retry) => {
  const api = createCoachApi({createOcr:()=>({
    readGameWindow:async()=>({window:{width:1600,height:900},frame:4,lines}),
    readTitleBoxes:retry,stop(){},
  })});
  t.after(()=>api.close());
  return api;
};

test('台风 is a literal title, including separated adjacent glyphs, never a substring',()=>{
  for(const text of ['台风','台 风','台　风'])assert.equal(match([line(text)],catalog,options)[0].id,1087);
  assert.equal(match([line('台'),line('风',500)],catalog,options)[0].id,1087);
  for(const text of ['台','风','台凤','合风','飓风','台风来了','台 风 暴','强风','台北']){
    assert.equal(match([line(text)],catalog,options).length,0,text);
  }
  for(const lines of [[line('台'),line('风',500,385)],[line('台'),line('风',570)],
      [line('台'),line('来',497),line('风',510)]]){
    assert.equal(match(lines,catalog,options).length,0);
  }
});

test('retry requires repeated catalog text without contradictory or longer evidence',()=>{
  const [,a,b]=sheet.tiles;
  const recover=(lines,initial=[])=>unpackTitles(sheet,lines,initial,literals).map(x=>x.text);
  assert.deepEqual(recover([row(a,'台 风 台 风 台 风')]),['台风']);
  assert.deepEqual(recover([row(a,'台风台风'),row(b,'冰寒冰寒')]),[]);
  assert.deepEqual(recover([row(a,'台风台风')],[line('台风来了')]),[]);
  for(const text of ['风风风','台台台','台风','台凤台凤','风台风台'])assert.deepEqual(recover([row(a,text)]),[]);
});

test('one reliable neighbor restores two slots in one batch, preserving the original slot',async t=>{
  let retries=0;
  const api = fakeApi(t,[cards[1]],async(frame,batch)=>{
    retries++;
    assert.equal(frame,4);
    assert.deepEqual([...new Set(batch.tiles.map(t=>t.slot))],[0,2]);
    return {lines:batch.tiles.filter(t=>t.copies===3).map(t=>row(t,labels[t.slot].repeat(3)))};
  });
  const results=await Promise.all([api.scanAugmentsNow(),api.scanAugmentsNow()]);
  assert.equal(retries,1);
  assert.deepEqual(results[0].matches.map(m=>m.name),labels);
  assert.equal(results[0].matches[1].centerX,800);
});

test('no retry for complete or unrelated frames, failed retries keep primary titles',async t=>{
  for(const lines of [[],[line('台风',100,50)],cards]){
    let requests=0;
    const api=fakeApi(t,lines,async()=>{requests++;return {lines:[]}});
    await api.scanAugmentsNow();
    assert.equal(requests,0);
  }
  const api=fakeApi(t,cards.slice(1),async()=>{throw Error('expired')});
  assert.deepEqual((await api.scanAugmentsNow()).matches.map(m=>m.slotIndex),[1,2]);
});

test('description geometry alone cannot present an isolated card',async t=>{
  const descriptions=anchors.map(x=>line('获得额外的攻击速度',x*1600-65,395,130));
  let retries=0;
  const api=fakeApi(t,descriptions,async(frame,batch)=>{
    retries++;
    return {lines:[row(batch.tiles[1],'台风台风台风')]};
  });
  assert.deepEqual((await api.scanAugmentsNow()).matches,[]);
  assert.equal(retries,1);
});
