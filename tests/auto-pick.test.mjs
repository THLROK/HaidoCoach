import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {setTimeout as sleep} from 'node:timers/promises';
import {createCoachApi} from '../src/backend.js';
const hook=registerHooks({resolve(spec,ctx,next){
  return spec==='electron'?{shortCircuit:true,url:'data:text/javascript,export const BrowserWindow=null,screen=null'}:next(spec,ctx);
}});
const {createOverlayManager}=await import('../src/overlay-manager.js');
hook.deregister();

class Window {
  webContents={on(){},setWindowOpenHandler(){},isLoading:()=>false,executeJavaScript:async()=>{}};
  on(){} async loadURL(){} setAlwaysOnTop(){} setIgnoreMouseEvents(){}
  setBounds(b){this.bounds=b} getBounds(){return this.bounds}
  showInactive(){this.visible=true} hide(){this.visible=false} isVisible(){return this.visible}
  destroy(){this.dead=true} isDestroyed(){return this.dead}
}
const left={x:0,y:0,width:3840,height:2160,foreground:true};
const right={x:3840,y:352,width:2560,height:1440,foreground:true};
const negative={x:-3840,y:-352,width:3840,height:2160,foreground:true};
const makeFrame=(window=left,n=3)=>({
  window,layoutCount:n,
  matches:(n===3?[.309,.5,.691]:[.21,.403,.597,.79]).map((p,i)=>({
    id:[1048,1087,1152,3131][i],name:['珠光护手','台风','钢化你心','屹立不倒'][i],
    slotIndex:i,centerX:Math.round(window.width*p),titleY:Math.round(window.height*.4)
  }))
});
async function until(predicate) {
  for(let i=0;i<250;i++){if(predicate())return;await sleep(5)}
  assert.fail('timed out');
}
function setup(t,{visible=true,auto=false,window=left,n=3}={}) {
  let overlay,deliver,reads=0,closed=false,warms=0;
  const initial=makeFrame(window,n);
  const lines=initial.matches.map(m=>({x:m.centerX-30,y:m.titleY,text:m.name,width:60,height:40}));
  const cursor={
    warmup:async()=>{warms++},
    sample(){return new Promise(resolve=>{deliver=resolve})},
    stop(){deliver?.(null)},
  };
  const api=createCoachApi({
    onSessionUpdate:(s,source)=>overlay?.onSessionUpdated(s,source),
    onManualScan:scan=>overlay.watchManualScan(scan),
    createOcr:()=>({async readGameWindow(){
      reads++;
      return {window:{...window,foreground:closed},lines:closed?[]:lines};
    },stop(){}}),
  });
  api.recommend=async()=>({});
  api.readLiveState=async()=>({});
  overlay=createOverlayManager({api,cursorMonitorFactory:()=>cursor,BrowserWindowImpl:Window,screenImpl:{}});
  api.updateSession({championId:81,overlayEnabled:visible,livePhase:'in-game',autoRefreshEnabled:auto},'ui');
  t.after(()=>{overlay.destroy();api.close()});
  async function click(slot=1,extra={}) {
    await until(()=>deliver);
    const send=deliver;deliver=null;
    send({edge:true,x:window.x+initial.matches[slot].centerX,y:window.y+Math.round(window.height*.4),window,...extra});
    await new Promise(resolve=>setImmediate(resolve));
  }
  const disappear=async()=>{
    await overlay.applyScanResult({matches:[],window});
    assert.deepEqual(api.getSession().picked,[]);
    return overlay.applyScanResult({matches:[],window});
  };
  return {api,overlay,initial,click,disappear,closeCards(){closed=true},reads:()=>reads,warms:()=>warms};
}

test('all 21 game slot positions signal one choice after two absent frames and support undo',async t=>{
  for(const window of [left,right,negative])for(const n of [3,4])for(let i=0;i<n;i++){
    const x=setup(t,{window,n,auto:true});
    await x.overlay.applyScanResult(x.initial);
    await x.click(i);
    const expected=x.initial.matches[i].id;
    assert.equal((await x.disappear()).autoConfirmed,expected);
    const s=x.api.getSession();
    assert.deepEqual(s.picked,[expected]);
    assert.equal(s.lastAction.origin,'auto-card-click');
    assert.equal(s.stage,2);
    assert.deepEqual(s.offered,[]);
    assert.equal(x.overlay.getDebugSnapshot().awaitingManualChoice,null);
    await x.overlay.applyScanResult({matches:[],window});
    assert.deepEqual(x.api.getSession().picked,[expected]);
    await x.overlay.handleAction({action:'undo-pick'});
    assert.deepEqual(x.api.getSession().picked,[]);
    assert.equal(x.api.getSession().stage,1);
  }
});

test('main OCR button arms verification when auto refresh or even the overlay is off',async t=>{
  for(const visible of [true,false]){
    const x=setup(t,{visible});
    const result=await (await x.api.handle(new Request('coach://app/api/aram-mayhem?op=ocr'))).json();
    assert.equal(result.matches.length,3);
    assert.ok(x.warms());
    x.closeCards();
    await x.click();
    await until(()=>x.api.getSession().picked.length===1);
    assert.deepEqual(x.api.getSession().picked,[1087]);
    assert.equal(x.reads(),3);
    assert.equal(!!x.overlay.getWindows().edgeWin,visible);
    assert.equal(x.overlay.getDebugSnapshot().awaitingManualChoice,null);
  }
});

test('movement, wrong display, an old event, reroll and unrecognized slots never auto-select',async t=>{
  for(const extra of [{edge:false},{window:right},{window:{...left,foreground:false}},
      {x:4000},{x:18},{y:180},{y:1530},{at:Date.now()-5000}]){
    const x=setup(t);
    await x.overlay.applyScanResult(x.initial);
    await x.click(1,extra);
    await x.disappear();
    assert.deepEqual(x.api.getSession().picked,[]);
    assert.equal(x.overlay.getDebugSnapshot().awaitingManualChoice.length,3);
  }
  const x=setup(t);
  await x.overlay.applyScanResult({...x.initial,matches:x.initial.matches.filter(m=>m.slotIndex!==1)});
  await x.click(1);
  await x.disappear();
  assert.deepEqual(x.api.getSession().picked,[]);
});

test('invalidate the old slot on reroll, keep the new one and discard clicks during play',async t=>{
  const x=setup(t);
  await x.overlay.applyScanResult(x.initial);
  await x.click(1,{y:1510});
  await x.click(1);
  const rerolled=makeFrame();
  Object.assign(rerolled.matches[1],{id:3131,name:'屹立不倒'});
  await x.overlay.applyScanResult(rerolled);
  await x.click(1);
  await x.click(0);
  await x.overlay.applyScanResult({matches:[],window:left});
  await x.click(2);
  await x.overlay.applyScanResult({matches:[],window:left});
  assert.deepEqual(x.api.getSession().picked,[3131]);
});

test('changed offers, context switches and side-panel corrections invalidate pending clicks',async t=>{
  for(const action of ['reroll','champion','disable','manual','reset','dismiss']){
    const x=setup(t);
    await x.overlay.applyScanResult(x.initial);
    await x.click();
    if(action==='reroll'){
      const next=makeFrame();
      Object.assign(next.matches[1],{id:3131,name:'屹立不倒'});
      await x.overlay.applyScanResult(next);
    }else if(action==='champion')x.api.updateSession({championId:4},'ui');
    else if(action==='disable')x.api.updateSession({overlayEnabled:false},'ui');
    else if(action==='manual')x.api.updateSession({picked:[1048]},'ui');
    else if(action==='reset')x.api.updateSession({autoResetSeq:1},'auto-match-reset');
    else await x.overlay.handleAction({action:'dismiss-cards'});
    for(let n=0;n<2;n++)await x.overlay.applyScanResult({window:left,matches:[]});
    assert.deepEqual(x.api.getSession().picked,action==='manual'?[1048]:[],action);
  }
});

test('a focus click without dismissal expires and does not get recorded',async t=>{
  const x=setup(t);
  await x.overlay.applyScanResult(x.initial);
  await x.click();
  await until(()=>x.reads()>=7);
  await x.disappear();
  assert.deepEqual(x.api.getSession().picked,[]);
  assert.ok(x.overlay.getDebugSnapshot().awaitingManualChoice);
});

test('two reads of the same frame cannot substitute for two different frames',async t=>{
  const x=setup(t);
  await x.overlay.applyScanResult(x.initial);
  await x.click();
  const blank={matches:[],window:left,ms:45};
  await x.overlay.applyScanResult(blank);
  await x.overlay.applyScanResult(blank);
  assert.deepEqual(x.api.getSession().picked,[]);
  await x.overlay.applyScanResult({...blank});
  assert.deepEqual(x.api.getSession().picked,[1087]);
});

test('a delayed click from a previous title cannot select its replacement',async t=>{
  const x=setup(t);
  await x.overlay.applyScanResult(x.initial);
  const at=Date.now();
  await sleep(12);
  const next=makeFrame();
  Object.assign(next.matches[1],{id:3131,name:'屹立不倒'});
  await x.overlay.applyScanResult(next);
  await x.click(1,{at});
  await x.disappear();
  assert.deepEqual(x.api.getSession().picked,[]);
});

test('a press sampled before dismissal can arrive after OCR, a single visible title is not dismissal',async t=>{
  const x=setup(t);
  await x.overlay.applyScanResult(x.initial);
  const at=Date.now();
  await x.overlay.applyScanResult({matches:[],window:left,startedAt:at+1});
  await x.click(1,{at});
  for(let i=0;i<2;i++)await x.overlay.applyScanResult({matches:[x.initial.matches[1]],window:left});
  assert.deepEqual(x.api.getSession().picked,[]);
  await x.disappear();
  assert.deepEqual(x.api.getSession().picked,[1087]);
});
