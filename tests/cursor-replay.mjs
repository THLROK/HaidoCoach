// Run the actual Windows worker loops on synthetic state changes. Never sample,
// move, or generate input on the user's desktop during this replay.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createCursorMonitor, createScreenOcr} from '../src/ocr.js';
import {createCoachApi} from '../src/backend.js';
import {fileURLToPath} from 'node:url';
import {registerHooks} from 'node:module';
import {setTimeout as sleep} from 'node:timers/promises';

let starts=0,scenario='tap';
const inputMocks=String.raw`
function Find-GameWindow {
  $script:gameVerified = $true
  return [IntPtr]123
}
function Mock-Button {
  $script:step++
  if ($kind -eq 'held') { return -32768 }
  if ($kind -eq 'none') { return 0 }
  if ($script:step -eq 2) { return -32768 }
  return 0
}
function Mock-Cursor($ref) {
  $point = New-Object AramCoach.POINT
  $point.X = -1920; $point.Y = 548
  if ($kind -eq 'third') { $point.X = -2956; $point.Y = -64 }
  $ref.Value = $point
  return $true
}
function Mock-Rect($ref) {
  $r = New-Object AramCoach.RECT
  $r.Left=-3840; $r.Top=-352; $r.Right=0; $r.Bottom=1808
  if ($kind -eq 'third') { $r.Right=-2560; $r.Bottom=368 }
  $ref.Value=$r
  return $true
}
`;
function spawnFake(exe,args,options) {
  starts++;
  const child=spawn(exe,args,options);
  const send=child.stdin.write.bind(child.stdin);
  child.stdin.write=(line,...rest)=>{
    if(line.startsWith('Invoke-Expression')){
      const b64=line.split("'")[1];
      const ps=Buffer.from(b64,'base64').toString('utf8')
        .replace('$prevDown = $false',()=>inputMocks+'\n$prevDown = $false')
        .replace('$watch = [Diagnostics.Stopwatch]::StartNew()',()=>`
    $script:step = 0
    $line,$kind = $line.Split('|')
    $watch = [Diagnostics.Stopwatch]::StartNew()`)
        .replaceAll('[AramCoach.Native]::GetAsyncKeyState(1)', '(Mock-Button)')
        .replace('[AramCoach.Native]::GetCursorPos([ref]$pt)','(Mock-Cursor ([ref]$pt))')
        .replace('[AramCoach.Native]::WindowFromPoint($pt)',"if ($kind -eq 'covered') { [IntPtr]::Zero } else { [IntPtr]123 }")
        .replace('[AramCoach.Native]::IsIconic($hwnd)',"($kind -eq 'iconic')")
        .replace('[AramCoach.Native]::GetForegroundWindow() -ne $hwnd',"($kind -eq 'other')")
        .replace('[AramCoach.Native]::GetWindowRect($hwnd, [ref]$rect)','(Mock-Rect ([ref]$rect))');
      assert.doesNotMatch(ps,/::GetAsyncKeyState\(|::GetCursorPos\(/);
      line=line.replace(b64,Buffer.from(ps).toString('base64'));
    }else line=line.trim()+'|'+scenario+'\n';
    if(scenario==='third' && !line.startsWith('Invoke-Expression'))scenario='none';
    return send(line,...rest);
  };
  return child;
}

const cursor=createCursorMonitor({spawnImpl:spawnFake});
try {
  const first=await Promise.all(Array.from({length:12},()=>cursor.sample({begin:true})));
  assert.equal(first.filter(Boolean).length,1);
  assert.equal(starts,1);
  assert.deepEqual(first[0].window,{x:-3840,y:-352,width:3840,height:2160,foreground:true});
  assert.equal(first[0].x,-1920);
  assert.equal(first[0].y,548);
  assert.ok(Math.abs(first[0].at-Date.now())<1000);
  for(scenario of ['held','none','covered','iconic','other']) {
    assert.equal(await cursor.sample({begin:true}),null,scenario);
  }
  for(let round=0;round<3;round++){
    scenario='tap';
    cursor.restart();
    await cursor.warmup();
    for(let i=0;i<15;i++)assert.equal((await cursor.sample()).edge,true);
  }
  assert.equal(starts,4);
  console.log('PASS: startup contention, held button, other windows, 3 restarts and 45 single-sample presses');
}finally{cursor.stop()}

// Main window scan -> WinRT OCR of local card image -> simulated quick
// click at the third card -> two fresh reads of an empty area -> session.
const hooks=registerHooks({resolve(spec,ctx,next){
  return spec==='electron'?{shortCircuit:true,url:'data:text/javascript,export const BrowserWindow=null,screen=null'}:next(spec,ctx);
}});
const {createOverlayManager}=await import('../src/overlay-manager.js');
hooks.deregister();
const file=fileURLToPath(new URL('./frames/short-three.png',import.meta.url));
const ocr=createScreenOcr();
let overlay,frames=0;
const api=createCoachApi({
  onSessionUpdate:(s,source)=>overlay?.onSessionUpdated(s,source),
  onManualScan:scan=>overlay.watchManualScan(scan),
  createOcr:()=>({
    readGameWindow:async()=>{
      const result=++frames===1 ? await ocr.readAugmentImage(file) :
        await ocr.readImageBox(file,{x:0,y:0,width:1280,height:80,scale:1});
      return {...result,window:{...result.window,x:-3840,y:-352,foreground:frames>1}};
    },
    readTitleBoxes:(frame,sheet)=>ocr.readTitleBoxes(frame,sheet),
    stop:()=>ocr.stop(),
  }),
});
overlay=createOverlayManager({api,cursorMonitorFactory:()=>createCursorMonitor({spawnImpl:spawnFake})});
try {
  api.updateSession({championId:4,livePhase:'in-game',overlayEnabled:false,autoRefreshEnabled:false},'ui');
  scenario='third';
  const response=await api.handle(new Request('coach://app/api/aram-mayhem?op=ocr'));
  const scan=await response.json();
  assert.deepEqual(scan.matches.map(m=>m.name),['大力','灵巧','台风']);
  for(let i=0;i<100&&!api.getSession().picked.length;i++)await sleep(50);
  const s=api.getSession();
  assert.deepEqual(s.picked,[1087]);
  assert.equal(frames,3);
  assert.deepEqual(s.offered,[]);
  assert.equal(s.lastAction.origin,'auto-card-click');
  assert.equal(s.stage,2);
  assert.equal(overlay.getDebugSnapshot().awaitingManualChoice,null);
  console.log('PASS: main OCR button -> third card -> 台风 -> stage 2, no manual confirmation');
}finally{overlay.destroy();api.close()}
