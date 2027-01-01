import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {createCoachApi,matchAugmentNamesForTests as match} from '../src/backend.js';
import {createRecommendationFeed} from '../src/overlay-recommendations.js';
import {createOfflineStore} from '../src/offline-store.js';
const hooks=registerHooks({resolve(spec,context,next){
  return spec==='electron'?{shortCircuit:true,url:'data:text/javascript,export const BrowserWindow=null,screen=null'}:next(spec,context);
}});
const {createOverlayManager,computeCardTopBounds}=await import('../src/overlay-manager.js');
hooks.deregister();
const catalog=(await createOfflineStore().readOfflineResource('augments')).value;
const anchors=n=>n===4?[.21,.403,.597,.79]:[.309,.5,.691];
const win={x:0,y:0,width:1920,height:1080,foreground:true};
const frame=(n,w=1920)=>anchors(n).map((pos,i)=>({
  text:['珠 光 护 手','钢化你心','升级：无尽之刃','屹立不倒'][i], x:Math.round(pos*w)-45,y:Math.round(.226*w),width:90,height:25,
}));
const matches=n=>match(frame(n),catalog,{windowWidth:1920,windowHeight:1080});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('three/four cards and one missing slot at four resolutions',()=>{
  for(const n of [3,4])for(const w of [1280,1632,1920,2560]){
    for(let missing=-1;missing<n;missing++){
      const lines=frame(n,w).filter((_,i)=>i!==missing);
      const found=match(lines,catalog,{windowWidth:w,windowHeight:w*9/16});
      assert.deepEqual(found.map(c=>c.slotIndex),anchors(n).map((_,i)=>i).filter(i=>i!==missing));
      assert.ok(found.every(c=>c.layoutCount===n));
    }
  }
  assert.deepEqual(match([{text:'无关文本',x:3,y:3}],catalog),[]);
});
test('same-frame OCR requests share a scan, retry only missing slot, no network',async t=>{
  let reads=0,retries=0;
  const lines=frame(4);
  const api=createCoachApi({createOcr:()=>({
    async readGameWindow(){reads++;return {window:win,lines:lines.filter((_,i)=>i!==1)}},
    async readGameWindowBox(box){retries++;assert.ok(box.invert);return {lines:[lines[1]]}},
    stop(){},
  })});t.after(()=>api.close());
  t.mock.method(globalThis,'fetch',async()=>{throw Error('offline')});
  const scans=await Promise.all(Array.from({length:12},()=>api.scanAugmentsNow()));
  assert.equal(reads,1);assert.equal(retries,1);assert.equal(scans[0].matches.length,4);
  assert.equal(globalThis.fetch.mock.callCount(),0);
  await api.scanAugmentsNow();assert.equal(reads,2);
});
test('window geometry stays above card at high DPI and on a left-hand display',()=>{
  for(const dpi of [1,1.25,1.5,1.75,2])for(const w of [1280,1920,2560])for(const n of [3,4]){
    const screenApi={screenToDipPoint:({x,y})=>({x:Math.round(x/dpi),y:Math.round(y/dpi)}),
      getDisplayMatching:()=>({bounds:{x:Math.round(-w/dpi),y:0,width:Math.round(w/dpi),height:Math.round(w*9/16/dpi)}})};
    let right=-Infinity;
    for (const pos of anchors(n)){
      const b=computeCardTopBounds({card:{centerX:w*pos},winPhys:{x:-w,y:0,width:w,height:w*9/16},layoutCount:n,screenApi});
      assert.ok(b.y+b.height<=b.cardTopDipY-8);
      assert.ok(b.x>right);right=b.x+b.width;
    }
  }
});
test('blocked online response cannot block local scores or overwrite a reroll',async()=>{
  const s={championId:81,offered:[1],picked:[]}, pending=[], seen=[];
  const feed=createRecommendationFeed({
    getSession:()=>s,readLiveState:()=>new Promise(()=>{}),
    recommend:({fast,offeredAugmentIds:[id]})=>fast?'local'+id:new Promise(resolve=>pending.push(resolve)),
  },rec=>seen.push(rec));
  await feed.refresh();await feed.refresh();
  s.offered=[2];await feed.refresh();
  assert.deepEqual(seen,['local1','local2']);
  pending[1]('online2');pending[0]('stale');await tick();
  assert.deepEqual(seen,['local1','local2','online2']);
  feed.reset();
});
class FakeWindow {
  webContents={on(){},setWindowOpenHandler(){},isLoading:()=>false,executeJavaScript:async()=>{}};
  on(){} async loadURL(){} setAlwaysOnTop(){} setIgnoreMouseEvents(){}
  setBounds(b){this.bounds=b} getBounds(){return this.bounds}
  showInactive(){this.visible=true} hide(){this.visible=false} isVisible(){return this.visible}
  destroy(){this.dead=true} isDestroyed(){return this.dead}
}
function setup(t){
  let overlay;
  const api=createCoachApi({onSessionUpdate:(s,source)=>overlay?.onSessionUpdated(s,source)});
  const rec=api.recommend;
  const calls=[];
  api.recommend=async opts=>{calls.push(opts);return opts.fast?rec(opts):new Promise(()=>{})};
  api.readLiveState=async()=>({currentChampionId:81,localItems:[3042,3020]});
  overlay=createOverlayManager({api,BrowserWindowImpl:FakeWindow,screenImpl:{},enableNativeCursor:false});
  t.after(()=>{overlay.destroy();api.close()});
  api.updateSession({championId:81,overlayEnabled:true,livePhase:'in-game',autoRefreshEnabled:false},'ui');
  return {api,overlay,calls};
}
test('overlay lifecycle, inventory, 30 repeated frames, reroll, confirm and undo',async t=>{
  const {api,overlay,calls}=setup(t);
  const full={window:win,layoutCount:4,matches:matches(4)};
  await overlay.applyScanResult(full);await tick();
  const before=calls.length;
  for(let i=0;i<30;i++)await overlay.applyScanResult(full);
  assert.equal(calls.length,before);
  assert.equal(overlay.getDebugSnapshot().cardBounds.length,4);
  assert.equal(overlay.getDebugSnapshot().build.completedCount,2);
  await overlay.applyScanResult({...full,matches:full.matches.slice(1)});
  assert.equal(overlay.getDebugSnapshot().activeSlots.find(c=>c.slot===0).refreshing,true);
  const stale=await overlay.handleAction({action:'confirm-pick',slotIndex:0,augmentId:1048});
  assert.equal(stale.ok,false);
  await overlay.applyScanResult({window:win,layoutCount:3,matches:matches(3)});
  assert.equal(overlay.getDebugSnapshot().cardBounds.length,3);
  const pick=await overlay.handleAction({action:'confirm-pick',slotIndex:1,augmentId:1152});
  assert.ok(pick.ok);assert.deepEqual(api.getSession().picked,[1152]);
  assert.equal(overlay.getDebugSnapshot().build.nextItem.id,3084);
  assert.equal(overlay.getDebugSnapshot().cardBounds.length,0);
  await overlay.handleAction({action:'undo-pick'});assert.deepEqual(api.getSession().picked,[]);
  await overlay.applyScanResult(full);await overlay.applyScanResult({});await overlay.applyScanResult({});
  assert.equal(overlay.getDebugSnapshot().awaitingManualChoice.length,4);
});
test('a delayed scan cannot reopen the overlay after disable',async t=>{
  const {api,overlay}=setup(t);
  let done; api.scanAugmentsNow=()=>new Promise(resolve=>{done=resolve});
  const task=overlay.runScan();
  api.updateSession({overlayEnabled:false},'ui');
  done({window:win,layoutCount:4,matches:matches(4)});
  assert.ok((await task).stale);
  assert.equal(overlay.getDebugSnapshot().cardBounds.length,0);
});
test('distinct catalog titles keep significant punctuation; no one-character fuzzy guess',()=>{
  for(const [text,id] of [['罪 恶 快 感',1322],['罪恶快感！',3004],['罪恶快感!',3004],['邦 ！',2111],['邦',undefined]]){
    const result=match([{text,x:300,y:350,width:120,height:25}],catalog);
    assert.equal(result[0]?.id,id);
  }
});
