// Exercise the production crop, WinRT OCR and both entry points. The only
// simulated inputs are window state and pixels. Never capture the desktop.
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import {createCoachApi} from '../src/backend.js';
import {createScreenOcr} from '../src/ocr.js';

const mocks = String.raw`
# Exercise the actual POINT ABI on this Windows version. No images are read.
$testPoint = New-Object AramCoach.POINT
$null = [AramCoach.Native]::WindowFromPoint($testPoint)
function Find-GameWindow {
  $script:gameVerified = -not $d.test.unverified
  $script:hits = 0
  return [IntPtr]123
}
function Mock-WindowRect($hwnd, $ref) {
  $rect = New-Object AramCoach.RECT
  $rect.Left = $d.test.left; $rect.Top = $d.test.top
  if ($d.test.moved -and $script:hits -gt 0) { $rect.Left += 50 }
  $rect.Right = $rect.Left + $d.test.w; $rect.Bottom = $rect.Top + $d.test.h
  $ref.Value = $rect
  return $true
}
function Mock-Hit($pt) {
  $script:hits++
  if ($pt.X -lt $d.test.left -or $pt.X -ge $d.test.left + $d.test.w -or
      $pt.Y -lt $d.test.top -or $pt.Y -ge $d.test.top + $d.test.h) { throw 'wrong screen' }
  if ($d.test.covered) { return [IntPtr]::Zero }
  return [IntPtr]123
}
function New-Frame {
  $image = New-Object Drawing.Bitmap $d.test.w, $d.test.h
  $g = [Drawing.Graphics]::FromImage($image)
  $g.Clear([Drawing.Color]::MidnightBlue)
  $font = New-Object Drawing.Font 'Microsoft YaHei',([single]($d.test.h * 0.025)),([Drawing.FontStyle]::Bold),([Drawing.GraphicsUnit]::Pixel)
  $format = New-Object Drawing.StringFormat
  $format.Alignment = [Drawing.StringAlignment]::Center
  $labels = @('珠光护手','台风','钢化你心')
  $anchors = @(0.309,0.5,0.691)
  for ($i=0; $i -lt 3; $i++) {
    $g.DrawString($labels[$i], $font, [Drawing.Brushes]::White, [single]($d.test.w*$anchors[$i]), [single]($d.test.h*0.39), $format)
  }
  $g.Dispose(); $font.Dispose(); $format.Dispose()
  return $image
}
function Read-WindowBitmap($handle,$w,$h) {
  if ($d.test.noPrint) { throw 'unexpected PrintWindow attempt' }
  if ($d.test.print -eq 'ok') { return New-Frame }
  if ($d.test.print -eq 'black') { return New-Object Drawing.Bitmap $w,$h }
}
function Read-ScreenArea($x,$y,$w,$h) {
  if ($d.test.covered -or $d.test.iconic -or $d.test.unverified) { throw 'forbidden screen capture' }
  if (($x - $d.test.left) -ne [int]($d.test.w*.05) -or ($y - $d.test.top) -ne [int]($d.test.h*.33) -or
      $w -ne [int]($d.test.w*.90) -or $h -ne [int]($d.test.h*.17)) { throw 'wrong physical crop' }
  if ($d.test.screenBlack) { return New-Object Drawing.Bitmap $w,$h }
  $image = New-Frame
  try {
    $r = [Drawing.Rectangle]::new(($x-$d.test.left),($y-$d.test.top),$w,$h)
    return $image.Clone($r,$image.PixelFormat)
  } finally { $image.Dispose() }
}
`;
let scenario = {}, boots=0;
function virtualWindows(exe,args,opts) {
  boots++;
  const child=spawn(exe,args,opts);
  const write=child.stdin.write.bind(child.stdin);
  child.stdin.write=(line,...rest)=>{
    if(line.startsWith('Invoke-Expression')){
      const b64=line.split("'")[1];
      const body=Buffer.from(b64,'base64').toString('utf8')
        .replaceAll('[AramCoach.Native]::GetWindowRect($handle, [ref]$current)','(Mock-WindowRect $handle ([ref]$current))')
        .replaceAll('[AramCoach.Native]::GetWindowRect($hwnd, [ref]$rect)','(Mock-WindowRect $hwnd ([ref]$rect))')
        .replaceAll('[AramCoach.Native]::IsIconic($handle)','$d.test.iconic')
        .replaceAll('[AramCoach.Native]::IsIconic($hwnd)','$d.test.iconic')
        .replace('[AramCoach.Native]::WindowFromPoint($pt)','Mock-Hit $pt')
        .replace('[AramCoach.Native]::GetForegroundWindow()', 'if ($d.test.fg) { [IntPtr]123 } else { [IntPtr]456 }')
        .replace('$titreMemo = $null',()=>mocks+'\n$titreMemo = $null');
      assert.ok(body.includes(mocks));
      line=line.replace(b64,Buffer.from(body).toString('base64'));
    } else {
      line=JSON.stringify({...JSON.parse(line),test:scenario})+'\n';
    }
    return write(line,...rest);
  };
  return child;
}
const api=createCoachApi({createOcr:()=>createScreenOcr({spawnImpl:virtualWindows})});
const left={w:3840,h:2160,left:0,top:0};
const displays=[left,{...left,left:-3840,top:-352},{w:2560,h:1440,left:3840,top:352}];
async function button() {
  const response=await api.handle(new Request('coach://app/api/aram-mayhem?op=ocr'));
  const result=await response.json();
  assert.equal(result.ok,true,JSON.stringify(result));
  return result;
}
let passed=0;
try {
  for(const display of displays){
    for(const scene of [
      {fg:false,noPrint:true},
      {fg:true,print:'ok'},
      {fg:true,print:'fail'},
      {fg:true,print:'black'},
      {fg:false,covered:true,print:'ok'},
    ]){
      scenario={...display,...scene};
      const [scan,overlay]=await Promise.all([button(),api.scanAugmentsNow()]);
      assert.equal(scan.mode,scene.print==='ok'?'print-window':'screen-fallback',JSON.stringify(scan));
      assert.deepEqual(scan.window,{x:display.left,y:display.top,width:display.w,height:display.h,foreground:scene.fg});
      assert.deepEqual(scan.matches,overlay.matches);
      assert.deepEqual(scan.matches.map(m=>m.name),['珠光护手','台风','钢化你心']);
      assert.ok(Math.abs(scan.matches[1].centerX-display.w/2)<20 && scan.matches[1].y>display.h*.37);
      passed++;
    }
  }
  for(const [flags,expected] of [
    [{iconic:true},/最小化/],
    [{covered:true,print:'fail'},/可见/],
    [{covered:true,print:'black'},/可见/],
    [{unverified:true},/可见/],
    [{moved:true},/未读到/],
    [{screenBlack:true},/未读到/],
  ]){
    scenario={...left,...flags};
    const result=await button();
    assert.equal(result.capture,'unavailable',JSON.stringify(result));
    assert.match(result.note,expected);
    assert.deepEqual(result.matches,[]);
    await assert.rejects(api.scanAugmentsNow(),e=>e.captureUnavailable===true);
    passed++;
  }
  scenario={...left,noPrint:true};
  assert.equal((await button()).matches[1].name,'台风');
  assert.equal(boots,1);
  console.log('PASS:',passed+1,'simulated display/focus scenarios, one OCR process');
} finally {api.close()}
