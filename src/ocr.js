/*
 * Windows screen OCR worker & lightweight cursor monitor (1.1.0).
 *
 * Adapted from mohamed-ali-akir/lol-companion (MIT):
 * https://github.com/mohamed-ali-akir/lol-companion/blob/main/ocr.js
 *
 * Improvements in 1.1.0:
 *  - Pure in-memory System.Reflection.Emit P/Invoke (zero csc.exe / %TEMP% compilation).
 *  - Pure in-memory MemoryStream -> WinRT BitmapDecoder (uncompressed BMP, no temporary files).
 *  - Accurate League in-game window lookup (prefers League of Legends.exe MainWindowHandle).
 *  - Full-width title crop (0.05W..0.95W, 0.33H..0.50H, scaled up to 2350px) supporting 2/3/4 cards.
 *  - Physical-pixel title captures on visible games, even when the coach owns focus.
 *  - Separate lightweight createCursorMonitor() for non-blocking card-click auto-confirmation.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const REQUEST_TIMEOUT_MS = 12000;
const START_TIMEOUT_MS = 15000;

function resolvePowerShellExe(spawnImpl) {
  if (spawnImpl !== spawn) return 'powershell.exe';
  const sysRoot = process.env.SystemRoot || process.env.windir;
  if (sysRoot) {
    const candidate = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (existsSync(candidate)) return candidate;
  }
  return 'powershell.exe';
}

const NATIVE_SETUP = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Console]::InputEncoding = [Text.Encoding]::UTF8

$asmName = New-Object System.Reflection.AssemblyName('AramCoachDynamic')
$asm = [AppDomain]::CurrentDomain.DefineDynamicAssembly($asmName, [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
$mod = $asm.DefineDynamicModule('Main')

$ptBuilder = $mod.DefineType('AramCoach.POINT', 'Public,SequentialLayout,Sealed', [System.ValueType])
[void]$ptBuilder.DefineField('X', [int], 'Public')
[void]$ptBuilder.DefineField('Y', [int], 'Public')
$ptType = $ptBuilder.CreateType()

$rectBuilder = $mod.DefineType('AramCoach.RECT', 'Public,SequentialLayout,Sealed', [System.ValueType])
[void]$rectBuilder.DefineField('Left', [int], 'Public')
[void]$rectBuilder.DefineField('Top', [int], 'Public')
[void]$rectBuilder.DefineField('Right', [int], 'Public')
[void]$rectBuilder.DefineField('Bottom', [int], 'Public')
$rectType = $rectBuilder.CreateType()

$tb = $mod.DefineType('AramCoach.Native', 'Public,Abstract,Sealed')
function Add-PInvoke($name, $ret, [Type[]]$params, $charset = [System.Runtime.InteropServices.CharSet]::Auto) {
  $mb = $tb.DefinePInvokeMethod($name, 'user32.dll', 'Public,Static,PinvokeImpl', [System.Reflection.CallingConventions]::Standard, $ret, $params, [System.Runtime.InteropServices.CallingConvention]::Winapi, $charset)
  $mb.SetImplementationFlags($mb.GetMethodImplementationFlags() -bor [System.Reflection.MethodImplAttributes]::PreserveSig)
}
Add-PInvoke 'SetProcessDPIAware' ([bool]) @()
Add-PInvoke 'SetThreadDpiAwarenessContext' ([IntPtr]) @([IntPtr])
Add-PInvoke 'WindowFromPoint' ([IntPtr]) @($ptType)
Add-PInvoke 'GetAncestor' ([IntPtr]) @([IntPtr], [uint32])
Add-PInvoke 'GetSystemMetrics' ([int]) @([int])
Add-PInvoke 'GetForegroundWindow' ([IntPtr]) @()
Add-PInvoke 'IsWindowVisible' ([bool]) @([IntPtr])
Add-PInvoke 'IsIconic' ([bool]) @([IntPtr])
Add-PInvoke 'GetWindowRect' ([bool]) @([IntPtr], $rectType.MakeByRefType())
Add-PInvoke 'PrintWindow' ([bool]) @([IntPtr], [IntPtr], [uint32])
Add-PInvoke 'GetAsyncKeyState' ([int16]) @([int])
Add-PInvoke 'GetCursorPos' ([bool]) @($ptType.MakeByRefType())
Add-PInvoke 'GetWindowTextW' ([int]) @([IntPtr], [System.Text.StringBuilder], [int]) ([System.Runtime.InteropServices.CharSet]::Unicode)
Add-PInvoke 'GetWindowThreadProcessId' ([uint32]) @([IntPtr], [uint32].MakeByRefType())
Add-PInvoke 'GetWindow' ([IntPtr]) @([IntPtr], [uint32])
Add-PInvoke 'GetDesktopWindow' ([IntPtr]) @()
[void]$tb.CreateType()
# The OCR and cursor loops both need virtual-desktop physical pixels. In
# particular the foreground monitor's scale cannot be applied to the game.
try {
  $previousDpi = [AramCoach.Native]::SetThreadDpiAwarenessContext([IntPtr](-4))
  if ($previousDpi -eq [IntPtr]::Zero) {
    $previousDpi = [AramCoach.Native]::SetThreadDpiAwarenessContext([IntPtr](-3))
  }
  if ($previousDpi -eq [IntPtr]::Zero) { [void][AramCoach.Native]::SetProcessDPIAware() }
} catch { [void][AramCoach.Native]::SetProcessDPIAware() }

function Find-GameWindow {
  $script:gameVerified = $false
  # 1) Prefer the real in-game DirectX process window.
  try {
    $procs = Get-Process -Name 'League of Legends' -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
      if ($p.MainWindowHandle -ne [IntPtr]::Zero -and [AramCoach.Native]::IsWindowVisible($p.MainWindowHandle)) {
        $script:gameVerified = $true
        return $p.MainWindowHandle
      }
    }
  } catch {}
  # 2) Fallback: walk top-level windows without EnumWindows delegate compilation.
  $desk = [AramCoach.Native]::GetDesktopWindow()
  $h = [AramCoach.Native]::GetWindow($desk, 5)
  $fallback = [IntPtr]::Zero
  $steps = 0
  while ($h -ne [IntPtr]::Zero -and $steps -lt 2000) {
    $steps++
    if ([AramCoach.Native]::IsWindowVisible($h)) {
      $sb = New-Object System.Text.StringBuilder 512
      $len = [AramCoach.Native]::GetWindowTextW($h, $sb, $sb.Capacity)
      if ($len -gt 0) {
        $title = $sb.ToString()
        if ($title.IndexOf('League of Legends (TM) Client', [StringComparison]::OrdinalIgnoreCase) -ge 0) {
          $script:gameVerified = ($title.Trim() -eq 'League of Legends (TM) Client')
          return $h
        }
        if ($fallback -eq [IntPtr]::Zero -and (
          $title.IndexOf('League of Legends', [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
          $title.IndexOf('英雄联盟', [StringComparison]::OrdinalIgnoreCase) -ge 0
        )) {
          $fallback = $h
        }
      }
    }
    $h = [AramCoach.Native]::GetWindow($h, 2)
  }
  return $fallback
}
`;

const SCRIPT = NATIVE_SETUP + String.raw`
try {
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
  $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
  $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $asyncTypeName = 'IAsyncOperation' + [char]0x60 + '1'
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq $asyncTypeName
  })[0]
  function Attendre($op, [Type]$type) {
    $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
    $t.Wait(-1) | Out-Null
    $t.Result
  }
  $moteur = $null
  foreach ($tag in @('%LANGUE%', 'zh-Hans-CN', 'zh-Hans')) {
    if ([string]::IsNullOrWhiteSpace($tag)) { continue }
    try {
      $langObj = New-Object Windows.Globalization.Language $tag
      $moteur = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj)
      if ($moteur -ne $null) { break }
    } catch {}
  }
  if ($moteur -eq $null) {
    try {
      foreach ($avail in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {
        if ($avail.LanguageTag -like 'zh*') {
          $moteur = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($avail)
          if ($moteur -ne $null) { break }
        }
      }
    } catch {}
  }
  if ($moteur -eq $null) {
    $moteur = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
  if ($moteur -eq $null) {
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @{ erreur = 'Windows OCR engine unavailable' }))
    exit 1
  }
  $largeurEcran = [AramCoach.Native]::GetSystemMetrics(0)
  $hauteurEcran = [AramCoach.Native]::GetSystemMetrics(1)
} catch {
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @{ erreur = $_.Exception.Message }))
  exit 1
}

function Is-FrameBlack($bmp) {
  $w = $bmp.Width
  $h = $bmp.Height
  if ($w -le 4 -or $h -le 4) { return $true }
  for ($iy = 1; $iy -le 4; $iy++) {
    $py = [int]($h * $iy / 5.0)
    for ($ix = 1; $ix -le 4; $ix++) {
      $px = [int]($w * $ix / 5.0)
      $c = $bmp.GetPixel($px, $py)
      if (($c.R + $c.G + $c.B) -gt 6) { return $false }
    }
  }
  return $true
}

# A window can be visible on a second display without being active. Only
# allow screen reads at the game location, never at the mouse or coach.
function Test-TitleVisible($handle, $bounds) {
  if (-not $script:gameVerified -or [AramCoach.Native]::IsIconic($handle)) { return $false }
  $current = New-Object AramCoach.RECT
  if (-not [AramCoach.Native]::GetWindowRect($handle, [ref]$current) -or
      $current.Left -ne $bounds.x -or $current.Top -ne $bounds.y -or
      ($current.Right - $current.Left) -ne $bounds.largeur -or
      ($current.Bottom - $current.Top) -ne $bounds.hauteur) { return $false }
  $pt = New-Object AramCoach.POINT
  foreach ($ry in @(0.365,0.41,0.46)) {
    $pt.Y = $bounds.y + [int]($bounds.hauteur * $ry)
    foreach ($rx in @(0.21,0.309,0.403,0.5,0.597,0.691,0.79)) {
      $pt.X = $bounds.x + [int]($bounds.largeur * $rx)
      $hit = [AramCoach.Native]::WindowFromPoint($pt)
      if ($hit -ne $handle -and [AramCoach.Native]::GetAncestor($hit, 2) -ne $handle) { return $false }
    }
  }
  return $true
}

function Read-WindowBitmap($handle, $w, $h) {
  $image = New-Object System.Drawing.Bitmap $w, $h
  $graphics = $null; $dc = [IntPtr]::Zero; $ok = $false
  try {
    $graphics = [System.Drawing.Graphics]::FromImage($image)
    $dc = $graphics.GetHdc()
    $ok = [AramCoach.Native]::PrintWindow($handle, $dc, 2)
  } finally {
    if ($dc -ne [IntPtr]::Zero) { $graphics.ReleaseHdc($dc) }
    if ($graphics) { $graphics.Dispose() }
    if (-not $ok) { $image.Dispose() }
  }
  if ($ok) { return $image }
}

function Read-ScreenArea($x, $y, $w, $h) {
  $image = New-Object System.Drawing.Bitmap $w, $h
  $graphics = $null
  try {
    $graphics = [System.Drawing.Graphics]::FromImage($image)
    $graphics.CopyFromScreen($x, $y, 0, 0, $image.Size)
    return $image
  } catch {
    $image.Dispose()
    throw
  } finally { if ($graphics) { $graphics.Dispose() } }
}

function Title-Region($bounds) {
  return [Drawing.Rectangle]::new([int]($bounds.largeur * 0.05), [int]($bounds.hauteur * 0.33),
    [Math]::Max(1,[int]($bounds.largeur * 0.90)), [Math]::Max(1,[int]($bounds.hauteur * 0.17)))
}

function Read-GameTitles($handle, $bounds, $region) {
  # A visible, unfocused DirectX window may return stale pixels or black
  # even if PrintWindow reports success. Skip the full-frame copy there.
  $visible = -not $bounds.premierPlan -and (Test-TitleVisible $handle $bounds)
  if (-not $visible) {
    $image = Read-WindowBitmap $handle $bounds.largeur $bounds.hauteur
    if ($image) {
      try { $strip = $image.Clone($region, $image.PixelFormat) }
      finally { $image.Dispose() }
      if (-not (Is-FrameBlack $strip)) { return @{ image = $strip; mode = 'print-window' } }
      $strip.Dispose()
    }
    if (-not (Test-TitleVisible $handle $bounds)) {
      throw '请保持游戏的海克斯标题区域可见。独占全屏切换窗口后若游戏最小化，请改用无边框窗口。'
    }
  }
  $strip = Read-ScreenArea ($bounds.x + $region.X) ($bounds.y + $region.Y) $region.Width $region.Height
  # Discard the pixels if the window was covered or moved during capture.
  if (-not (Test-TitleVisible $handle $bounds) -or (Is-FrameBlack $strip)) {
    $strip.Dispose()
    throw '未读到游戏画面，请保持卡牌可见并使用无边框窗口。'
  }
  return @{ image = $strip; mode = 'screen-fallback' }
}

function Lire-Bitmap($bmp) {
  $sbm = $null
  $ras = $null
  $ms = New-Object System.IO.MemoryStream
  try {
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Bmp)
    $ms.Position = 0
    $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($ms)
    $decodeur = Attendre ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $sbm = Attendre ($decodeur.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $resultat = Attendre ($moteur.RecognizeAsync($sbm)) ([Windows.Media.Ocr.OcrResult])
    $lignes = @()
    foreach ($ligne in $resultat.Lines) {
      if ($ligne.Words.Count -eq 0) { continue }
      $x1 = $bmp.Width; $y1 = $bmp.Height; $x2 = 0; $y2 = 0
      foreach ($word in $ligne.Words) {
        $b = $word.BoundingRect
        if ($b.X -lt $x1) { $x1 = $b.X }
        if ($b.Y -lt $y1) { $y1 = $b.Y }
        if ($b.X + $b.Width -gt $x2) { $x2 = $b.X + $b.Width }
        if ($b.Y + $b.Height -gt $y2) { $y2 = $b.Y + $b.Height }
      }
      $lignes += @{
        texte = $ligne.Text
        x = [int]$x1
        y = [int]$y1
        largeur = [int]($x2 - $x1)
        hauteur = [int]($y2 - $y1)
      }
    }
    return ,$lignes
  } finally {
    if ($null -ne $sbm) { $sbm.Dispose() }
    if ($null -ne $ras) { $ras.Dispose() }
    $ms.Dispose()
  }
}

[Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @{
  pret = $true
  langue = $moteur.RecognizerLanguage.LanguageTag
  largeur = $largeurEcran
  hauteur = $hauteurEcran
}))

# Keep at most one title strip, never the game frame. A retry must use the
# same pixels even when a player rerolls or dismisses a card in between.
$titreMemo = $null
while ($true) {
  $demande = [Console]::In.ReadLine()
  if ($demande -eq $null) { break }
  try {
    $readingWindow = $false
    $d = $demande | ConvertFrom-Json
    $chrono = [Diagnostics.Stopwatch]::StartNew()
    $fenetreRect = $null
    $captureMode = 'screen'
    $dx = 0; $dy = 0
    $scale = 1.0
    if ($d.feuille) {
      if (!$titreMemo -or $d.numero -ne $titreMemo.numero) { throw 'OCR frame expired' }
      $sheet = $null; $sg = $null; $attr = $null
      try {
        $sheet = New-Object System.Drawing.Bitmap ([int]$d.feuille.w), ([int]$d.feuille.h)
        $sg = [System.Drawing.Graphics]::FromImage($sheet)
        $sg.Clear([System.Drawing.Color]::White)
        $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $cm = New-Object System.Drawing.Imaging.ColorMatrix
        $cm.Matrix00 = -1; $cm.Matrix11 = -1; $cm.Matrix22 = -1
        $cm.Matrix40 = 1; $cm.Matrix41 = 1; $cm.Matrix42 = 1
        $attr = New-Object System.Drawing.Imaging.ImageAttributes
        $attr.SetColorMatrix($cm)
        foreach ($tile in $d.feuille.tiles) {
          $srcX = [int]($tile.x - $titreMemo.x)
          $srcY = [int]($tile.y - $titreMemo.y)
          for ($k = 0; $k -lt $tile.copies; $k++) {
            $target = [Drawing.Rectangle]::new([int]($tile.left + $k * $tile.w), [int]$tile.top, [int]$tile.w, [int]$tile.h)
            $sg.DrawImage($titreMemo.image, $target, $srcX, $srcY, [int]$tile.width, [int]$tile.height, [Drawing.GraphicsUnit]::Pixel, $attr)
          }
        }
        $sg.Dispose(); $sg = $null
        $lines = Lire-Bitmap $sheet
        $out = @{ lignes = $lines; ms = $chrono.ElapsedMilliseconds; mode = 'title-retry' }
        [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 5 -InputObject $out))
      } finally {
        if ($sg) { $sg.Dispose() }
        if ($attr) { $attr.Dispose() }
        if ($sheet) { $sheet.Dispose() }
        $titreMemo.image.Dispose(); $titreMemo = $null
      }
      continue
    }
    if ($d.titres -and $titreMemo) { $titreMemo.image.Dispose(); $titreMemo = $null }
    if ($d.fenetre) {
      $readingWindow = $true
      $hwnd = Find-GameWindow
      if ($hwnd -eq [IntPtr]::Zero) { throw '未找到对局窗口，请进入游戏后再识别。' }
      if ([AramCoach.Native]::IsIconic($hwnd)) {
        throw '游戏已最小化。请恢复窗口，若点击另一块屏幕会最小化游戏，请把游戏切换为无边框窗口。'
      }
      $rect = New-Object AramCoach.RECT
      if (-not [AramCoach.Native]::GetWindowRect($hwnd, [ref]$rect)) { throw '无法读取游戏窗口尺寸' }
      $l = $rect.Right - $rect.Left
      $h = $rect.Bottom - $rect.Top
      if ($l -le 0 -or $h -le 0) { throw '游戏窗口尺寸为 0' }
      $fg = [AramCoach.Native]::GetForegroundWindow()
      $isFg = ($fg -eq $hwnd)
      $fenetreRect = @{ x = $rect.Left; y = $rect.Top; largeur = $l; hauteur = $h; premierPlan = $isFg }
      if ($d.titres) {
        $zone = Title-Region $fenetreRect
        $capture = Read-GameTitles $hwnd $fenetreRect $zone
        $bmp = $capture.image; $captureMode = $capture.mode
        $dx = $zone.X; $dy = $zone.Y
      } else {
        $bmp = Read-WindowBitmap $hwnd $l $h
        $captureMode = 'print-window'
        if (-not $bmp) {
          if (-not $isFg) { throw '窗口截图失败，请保持游戏可见。' }
          $bmp = Read-ScreenArea $rect.Left $rect.Top $l $h
          $captureMode = 'screen-fallback'
        }
      }
      $readingWindow = $false
    } elseif ($d.fichier) {
      $img = [System.Drawing.Image]::FromFile($d.fichier)
      $haut = [int]($d.haut)
      $bas = [int]($d.bas)
      if ($bas -le $haut) { $bas = $img.Height }
      $zone = New-Object System.Drawing.Rectangle 0, $haut, $img.Width, ($bas - $haut)
      $bmp = New-Object System.Drawing.Bitmap $zone.Width, $zone.Height
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.DrawImage($img, (New-Object System.Drawing.Rectangle 0, 0, $zone.Width, $zone.Height), $zone, [System.Drawing.GraphicsUnit]::Pixel)
      $g.Dispose(); $img.Dispose(); $dx = 0; $dy = $haut
      $fenetreRect = @{ x = 0; y = 0; largeur = $bmp.Width; hauteur = ($bas); premierPlan = $true }
      $captureMode = 'file'
    } else {
      $x = [int]($d.x)
      $y = [int]($d.y)
      $l = [int]($d.largeur)
      $h = [int]($d.hauteur)
      if ($l -le 0) { $l = $largeurEcran }
      if ($h -le 0) { $h = $hauteurEcran }
      $bmp = New-Object System.Drawing.Bitmap $l, $h
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($x, $y, 0, 0, $bmp.Size)
      $g.Dispose(); $dx = $x; $dy = $y
      $captureMode = 'screen'
    }

    if ($d.boite) {
      $bx = [Math]::Max(0, [Math]::Min($bmp.Width - 1, [int]($d.boite.x)))
      $by = [Math]::Max(0, [Math]::Min($bmp.Height - 1, [int]($d.boite.y)))
      $bw = [Math]::Max(1, [Math]::Min($bmp.Width - $bx, [int]($d.boite.largeur)))
      $bh = [Math]::Max(1, [Math]::Min($bmp.Height - $by, [int]($d.boite.hauteur)))
      $scale = if ($d.boite.echelle -and [double]$d.boite.echelle -gt 0) { [Math]::Min(4.0, [double]$d.boite.echelle) } else { 3.0 }
      $scaledW = [Math]::Max(1, [int]($bw * $scale))
      $scaledH = [Math]::Max(1, [int]($bh * $scale))
      $scaled = New-Object System.Drawing.Bitmap $scaledW, $scaledH
      $graphics = [System.Drawing.Graphics]::FromImage($scaled)
      $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $ia = $null
      if ($d.boite.inverser) {
        $cm = New-Object System.Drawing.Imaging.ColorMatrix
        $cm.Matrix00 = -1; $cm.Matrix11 = -1; $cm.Matrix22 = -1
        $cm.Matrix40 = 1; $cm.Matrix41 = 1; $cm.Matrix42 = 1
        $ia = New-Object System.Drawing.Imaging.ImageAttributes
        $ia.SetColorMatrix($cm)
        $graphics.DrawImage($bmp, (New-Object System.Drawing.Rectangle 0, 0, $scaledW, $scaledH), $bx, $by, $bw, $bh, [System.Drawing.GraphicsUnit]::Pixel, $ia)
      } else {
        $graphics.DrawImage($bmp, (New-Object System.Drawing.Rectangle 0, 0, $scaledW, $scaledH), (New-Object System.Drawing.Rectangle $bx, $by, $bw, $bh), [System.Drawing.GraphicsUnit]::Pixel)
      }
      if ($ia) { $ia.Dispose() }
      $graphics.Dispose()
      $bmp.Dispose()

      if ($d.fenetre -and $fenetreRect.premierPlan -and (Is-FrameBlack $scaled)) {
        $rawBox = New-Object System.Drawing.Bitmap $bw, $bh
        $gs = [System.Drawing.Graphics]::FromImage($rawBox)
        $gs.CopyFromScreen(($fenetreRect.x + $bx), ($fenetreRect.y + $by), 0, 0, $rawBox.Size)
        $gs.Dispose()
        $scaled.Dispose()
        $scaled = New-Object System.Drawing.Bitmap $scaledW, $scaledH
        $g3 = [System.Drawing.Graphics]::FromImage($scaled)
        $g3.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        if ($d.boite.inverser) {
          $cm2 = New-Object System.Drawing.Imaging.ColorMatrix
          $cm2.Matrix00 = -1; $cm2.Matrix11 = -1; $cm2.Matrix22 = -1
          $cm2.Matrix40 = 1; $cm2.Matrix41 = 1; $cm2.Matrix42 = 1
          $ia2 = New-Object System.Drawing.Imaging.ImageAttributes
          $ia2.SetColorMatrix($cm2)
          $g3.DrawImage($rawBox, (New-Object System.Drawing.Rectangle 0, 0, $scaledW, $scaledH), 0, 0, $bw, $bh, [System.Drawing.GraphicsUnit]::Pixel, $ia2)
          $ia2.Dispose()
        } else {
          $g3.DrawImage($rawBox, (New-Object System.Drawing.Rectangle 0, 0, $scaledW, $scaledH), (New-Object System.Drawing.Rectangle 0, 0, $bw, $bh), [System.Drawing.GraphicsUnit]::Pixel)
        }
        $g3.Dispose()
        $rawBox.Dispose()
        $captureMode = 'screen-fallback'
      }

      $bmp = $scaled
      $dx = $bx
      $dy = $by
    } elseif ($d.titres -or $d.chat) {
      if ($d.chat) {
        $cropX = [int]($bmp.Width * 0.01)
        $cropY = [int]($bmp.Height * 0.55)
        $cropW = [int]($bmp.Width * 0.38)
        $cropH = [int]($bmp.Height * 0.32)
        $scale = [Math]::Min(3.0, 2500.0 / [Math]::Max(1, $cropW))
      } else {
        if ($d.fenetre) {
          # Read-GameTitles already cropped the physical pixels.
          $cropX = 0; $cropY = 0; $cropW = $bmp.Width; $cropH = $bmp.Height
        } else {
          $zone = Title-Region $fenetreRect
          $cropX = $zone.X; $cropY = $zone.Y; $cropW = $zone.Width; $cropH = $zone.Height
        }
        $scale = [Math]::Min(2.5, [Math]::Min(2350.0, [double][Windows.Media.Ocr.OcrEngine]::MaxImageDimension) / [Math]::Max(1, $cropW))
      }
      if ($cropW -lt 1) { $cropW = 1 }
      if ($cropH -lt 1) { $cropH = 1 }
      $scaledW = [Math]::Max(1, [int]($cropW * $scale))
      $scaledH = [Math]::Max(1, [int]($cropH * $scale))
      $scaled = New-Object System.Drawing.Bitmap $scaledW, $scaledH
      $graphics = [System.Drawing.Graphics]::FromImage($scaled)
      $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $graphics.DrawImage($bmp, (New-Object System.Drawing.Rectangle 0, 0, $scaledW, $scaledH), (New-Object System.Drawing.Rectangle $cropX, $cropY, $cropW, $cropH), [System.Drawing.GraphicsUnit]::Pixel)
      $graphics.Dispose()
      $dx += $cropX; $dy += $cropY
      if ($d.titres -and $d.numero) {
        if (-not $d.fenetre) {
          $strip = $bmp.Clone($zone, $bmp.PixelFormat)
          $bmp.Dispose()
        } else { $strip = $bmp }
        $titreMemo = @{ image = $strip; x = $dx; y = $dy; numero = $d.numero }
      } else { $bmp.Dispose() }

      if ($d.chat -and $d.fenetre -and $fenetreRect.premierPlan -and (Is-FrameBlack $scaled)) {
        $rawStrip = New-Object System.Drawing.Bitmap $cropW, $cropH
        $gs = [System.Drawing.Graphics]::FromImage($rawStrip)
        $gs.CopyFromScreen(($fenetreRect.x + $cropX), ($fenetreRect.y + $cropY), 0, 0, $rawStrip.Size)
        $gs.Dispose()
        $scaled.Dispose()
        $scaled = New-Object System.Drawing.Bitmap $scaledW, $scaledH
        $g3 = [System.Drawing.Graphics]::FromImage($scaled)
        $g3.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g3.DrawImage($rawStrip, (New-Object System.Drawing.Rectangle 0, 0, $scaledW, $scaledH), (New-Object System.Drawing.Rectangle 0, 0, $cropW, $cropH), [System.Drawing.GraphicsUnit]::Pixel)
        $g3.Dispose()
        $rawStrip.Dispose()
        $captureMode = 'screen-fallback'
      }

      $bmp = $scaled
    }

    try { $lignes = Lire-Bitmap $bmp } finally { $bmp.Dispose() }
    foreach ($ligne in $lignes) {
      $ligne.x = [int]($ligne.x / $scale + $dx)
      $ligne.y = [int]($ligne.y / $scale + $dy)
      $ligne.largeur = [int]($ligne.largeur / $scale)
      $ligne.hauteur = [int]($ligne.hauteur / $scale)
    }
    $out = @{ lignes = $lignes; ms = $chrono.ElapsedMilliseconds; mode = $captureMode }
    if ($fenetreRect -ne $null) { $out.fenetreRect = $fenetreRect }
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 5 -InputObject $out))
  } catch {
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @{ erreur = $_.Exception.Message; capture = $readingWindow }))
  }
}
`;

const CURSOR_SCRIPT = NATIVE_SETUP + String.raw`
# The JS side requests short observation windows only while cards are visible.
# Sampling here avoids missing a quick press between two Electron timers.
$coachPid = [uint32]%COACH_PID%
$prevDown = $false
[Console]::Out.WriteLine('{"pret":true}')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $eventData = $null
    $vk = if ([AramCoach.Native]::GetSystemMetrics(23) -ne 0) { 2 } else { 1 }
    if ($line -eq 'begin') { $prevDown = ([AramCoach.Native]::GetAsyncKeyState($vk) -band 0x8000) -ne 0 }
    do {
      $down = ([AramCoach.Native]::GetAsyncKeyState($vk) -band 0x8000) -ne 0
      $pressed = $down -and -not $prevDown
      $prevDown = $down
      if ($pressed) {
        $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $pt = New-Object AramCoach.POINT
        if (-not [AramCoach.Native]::GetCursorPos([ref]$pt)) { continue }
        $hwnd = Find-GameWindow
        if (-not $script:gameVerified -or $hwnd -eq [IntPtr]::Zero -or
            [AramCoach.Native]::IsIconic($hwnd) -or
            [AramCoach.Native]::GetForegroundWindow() -ne $hwnd) { continue }
        $rect = New-Object AramCoach.RECT
        if (-not [AramCoach.Native]::GetWindowRect($hwnd, [ref]$rect)) { continue }
        if ($pt.X -lt $rect.Left -or $pt.X -ge $rect.Right -or $pt.Y -lt $rect.Top -or $pt.Y -ge $rect.Bottom) { continue }
        $hit = [AramCoach.Native]::WindowFromPoint($pt)
        if ($hit -ne [IntPtr]::Zero -and $coachPid -gt 0) {
          $hitPid = [uint32]0
          [void][AramCoach.Native]::GetWindowThreadProcessId($hit, [ref]$hitPid)
          if ($hitPid -eq $coachPid) { continue }
        }
        $eventData = @{
          x = $pt.X; y = $pt.Y; at = $at
          win = @{ x = $rect.Left; y = $rect.Top; largeur = ($rect.Right - $rect.Left)
                   hauteur = ($rect.Bottom - $rect.Top); premierPlan = $true }
        }
        break
      }
      [Threading.Thread]::Sleep(4)
    } while ($watch.ElapsedMilliseconds -lt 180)
    if ($eventData) {
      [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 4 -InputObject $eventData))
    } else { [Console]::Out.WriteLine('{}') }
  } catch {
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @{ erreur = $_.Exception.Message }))
  }
}
`;

function writeBootstrap(child, scriptText, language, coachPid = 0) {
  let body = language ? scriptText.replace('%LANGUE%', language) : scriptText;
  body = body.replace('%COACH_PID%', String(Number(coachPid) || 0));
  const b64 = Buffer.from(body, 'utf8').toString('base64');
  // Terminate with a blank line so PowerShell `-Command -` executes immediately without buffering.
  child.stdin.write(`Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))\n\n`);
}

function normalizeLines(value) {
  const raw = Array.isArray(value) ? value : value ? [value] : [];
  return raw
    .filter((line) => line && typeof line.texte === 'string'
      && [line.x, line.y, line.largeur, line.hauteur].every(Number.isFinite))
    .map((line) => ({
      text: line.texte,
      x: line.x,
      y: line.y,
      width: line.largeur,
      height: line.hauteur,
    }));
}

function normalizeWindowRect(raw) {
  if (!raw || ![raw.x, raw.y, raw.largeur, raw.hauteur].every(Number.isFinite)) return null;
  if (raw.largeur <= 0 || raw.hauteur <= 0) return null;
  return {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width: Math.round(raw.largeur),
    height: Math.round(raw.hauteur),
    foreground: Boolean(raw.premierPlan),
  };
}

export function createScreenOcr({
  language = 'zh-CN', spawnImpl = spawn,
  startTimeoutMs = START_TIMEOUT_MS, requestTimeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  let session = null;
  let info = null;
  let disposed = false;
  let serial = Promise.resolve();

  function transportError(message, cause) {
    const error = new Error(message, cause ? { cause } : undefined);
    error.ocrTransport = true;
    return error;
  }

  function retire(current, error) {
    if (!current || current.dead) return;
    current.dead = true;
    clearTimeout(current.startTimer);
    if (session === current) { session = null; info = null; }
    current.rejectBoot?.(error);
    current.rejectBoot = null;
    current.resolveBoot = null;
    if (current.pending) {
      const waiting = current.pending;
      current.pending = null;
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
    try { current.child?.stdin?.end(); } catch { /* closed pipe */ }
    try { current.child?.kill(); } catch { /* already exited */ }
  }

  function start() {
    if (disposed) throw new Error('OCR 服务已关闭，请重新打开海斗教练。');
    if (session && !session.dead) return session;
    const current = { child: null, dead: false, buffer: '', stderrText: '', pending: null, startTimer: null, resolveBoot: null, rejectBoot: null, boot: null };
    current.boot = new Promise((resolve, reject) => { current.resolveBoot = resolve; current.rejectBoot = reject; });
    current.boot.catch(() => {});
    session = current;
    try {
      current.child = spawnImpl(resolvePowerShellExe(spawnImpl), [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-Command', '-',
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      // Pipe a single-line base64 Invoke-Expression loader over stdin to avoid Windows' 32KB command-line limit.
      writeBootstrap(current.child, SCRIPT, language || 'zh-CN');
    } catch (cause) {
      retire(current, transportError('无法启动 Windows OCR 工作进程。', cause));
      return current;
    }
    const child = current.child;
    current.startTimer = setTimeout(() => {
      retire(current, transportError('屏幕 OCR 启动超时；已清理本次进程，可再次点击识别。'));
    }, startTimeoutMs);

    const exitSuffix = () => {
      const detail = current.stderrText.trim().replace(/\s+/g, ' ').slice(0, 240);
      return detail ? `（${detail}）` : '';
    };
    child.stderr?.on('data', (chunk) => {
      if (current.dead || current.stderrText.length >= 1024) return;
      current.stderrText += chunk.toString('utf8').slice(0, 1024 - current.stderrText.length);
    });
    child.on('error', (cause) => retire(current, transportError(`屏幕 OCR 进程启动失败。${cause?.message ? `（${cause.message}）` : ''}`, cause)));
    child.on('exit', () => retire(current, transportError(`屏幕 OCR 进程意外退出。${exitSuffix()}`)));
    child.on('close', () => retire(current, transportError(`屏幕 OCR 进程连接已断开。${exitSuffix()}`)));
    child.stdin?.on('error', (cause) => retire(current, transportError('屏幕 OCR 输入连接中断。', cause)));
    child.stdout?.on('error', (cause) => retire(current, transportError('屏幕 OCR 输出连接中断。', cause)));
    child.stdout.on('data', (chunk) => {
      if (current.dead || session !== current) return;
      current.buffer += chunk.toString('utf8');
      if (current.buffer.length > 4 * 1024 * 1024) {
        retire(current, transportError('屏幕 OCR 响应超出限制，已重置工作进程。'));
        return;
      }
      let index;
      while ((index = current.buffer.indexOf('\n')) >= 0) {
        const line = current.buffer.slice(0, index).replace(/^\uFEFF/, '').trim();
        current.buffer = current.buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.pret) {
          if (!current.resolveBoot) continue;
          clearTimeout(current.startTimer);
          current.startTimer = null;
          info = message;
          current.resolveBoot(message);
          current.resolveBoot = null;
          current.rejectBoot = null;
          continue;
        }
        if (current.rejectBoot && message.erreur) {
          retire(current, new Error(`Windows OCR 初始化失败：${message.erreur}。请确认已安装中文 OCR 语言包。`));
          return;
        }
        const waiting = current.pending;
        if (!waiting) continue;
        current.pending = null;
        clearTimeout(waiting.timer);
        if (message.erreur) waiting.reject(Object.assign(new Error(message.erreur), { captureUnavailable: !!message.capture }));
        else {
          const win = normalizeWindowRect(message.fenetreRect);
          waiting.resolve({
            lines: normalizeLines(message.lignes),
            ms: Number(message.ms) || 0,
            mode: message.mode || null,
            ...(win ? { window: win } : {}),
          });
        }
      }
    });
    return current;
  }

  async function once(payload) {
    const current = start();
    await current.boot;
    if (disposed) throw new Error('OCR 服务已关闭，请重新打开海斗教练。');
    if (current.dead || session !== current) throw transportError('屏幕 OCR 进程已重置。');
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, timer: null };
      current.pending = pending;
      pending.timer = setTimeout(() => {
        retire(current, transportError('屏幕 OCR 响应超时，已重置工作进程。'));
      }, requestTimeoutMs);
      try {
        current.child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
          if (error) retire(current, transportError('向屏幕 OCR 发送请求失败。', error));
        });
      } catch (cause) {
        retire(current, transportError('向屏幕 OCR 发送请求失败。', cause));
      }
    });
  }

  function request(payload) {
    const run = async () => {
      if (disposed) throw new Error('OCR 服务已关闭，请重新打开海斗教练。');
      for (let attempt = 0; attempt < 2; attempt++) {
        try { return await once(payload); }
        catch (error) {
          if (disposed || !error.ocrTransport || attempt === 1) throw error;
        }
      }
    };
    const next = serial.then(run);
    serial = next.catch(() => {});
    return next;
  }

  let titleSequence = 0;
  async function readTitles(payload) {
    const frame = ++titleSequence;
    const result = await request({ ...payload, titres: true, numero: frame });
    return { ...result, frame };
  }

  async function restart() {
    disposed = false;
    retire(session, transportError('手动重启屏幕 OCR 工作进程。'));
    serial = Promise.resolve();
    const fresh = start();
    const bootInfo = await fresh.boot;
    return { ok: true, info: bootInfo };
  }

  function getStatus() {
    return { running: Boolean(session && !session.dead), info };
  }

  function stop() {
    disposed = true;
    retire(session, new Error('OCR 服务已关闭，请重新打开海斗教练。'));
    info = null;
  }

  return {
    get info() { return info; },
    getStatus,
    warmup() { return start().boot; },
    restart,
    readScreen(region) {
      return request({
        x: Math.round(Number(region?.x) || 0), y: Math.round(Number(region?.y) || 0),
        largeur: Math.round(Number(region?.width) || Number(info?.largeur) || 0),
        hauteur: Math.round(Number(region?.height) || Number(info?.hauteur) || 0),
      });
    },
    readImage(imagePath, top = 0, bottom = 0) { return request({ fichier: imagePath, haut: top, bas: bottom }); },
    readGameWindow() { return readTitles({ fenetre: true }); },
    readTitleBoxes(frame, sheet) { return request({ numero: frame, feuille: sheet }); },
    readGameWindowBox(box) {
      return request({
        fenetre: true,
        boite: {
          x: Math.round(Number(box?.x) || 0),
          y: Math.round(Number(box?.y) || 0),
          largeur: Math.max(1, Math.round(Number(box?.width) || 1)),
          hauteur: Math.max(1, Math.round(Number(box?.height) || 1)),
          echelle: Number(box?.scale) || 3.0,
          inverser: Boolean(box?.invert),
        },
      });
    },
    readImageBox(imagePath, box) {
      return request({
        fichier: imagePath,
        haut: 0,
        bas: 0,
        boite: {
          x: Math.round(Number(box?.x) || 0),
          y: Math.round(Number(box?.y) || 0),
          largeur: Math.max(1, Math.round(Number(box?.width) || 1)),
          hauteur: Math.max(1, Math.round(Number(box?.height) || 1)),
          echelle: Number(box?.scale) || 3.0,
          inverser: Boolean(box?.invert),
        },
      });
    },
    readAugmentImage(imagePath) { return readTitles({ fichier: imagePath, haut: 0, bas: 0 }); },
    readGameChat() { return request({ fenetre: true, chat: true }); },
    readChatImage(imagePath) { return request({ fichier: imagePath, haut: 0, bas: 0, chat: true }); },
    stop,
  };
}

/**
 * Lightweight, separate PowerShell worker for sampling cursor & left-button clicks
 * in physical screen pixels without blocking the OCR pipeline.
 */
export function createCursorMonitor({ spawnImpl = spawn, timeoutMs = 1500 } = {}) {
  let current = null;
  let disposed = false;
  let sampling = null;

  function retire(worker, error) {
    if (!worker || worker.closed) return;
    worker.closed = true;
    if (current === worker) {
      current = null;
      sampling = null;
    }
    clearTimeout(worker.timer);
    worker.fail?.(error);
    worker.waiter?.reject(error);
    worker.waiter = null;
    try { worker.child.stdin.end(); } catch {}
    try { worker.child.kill(); } catch {}
  }

  function ensure() {
    if (disposed) throw new Error('cursor monitor disposed');
    if (current) return current;
    const child = spawnImpl(resolvePowerShellExe(spawnImpl), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-',
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const worker = { child, waiter:null, closed:false };
    current = worker;
    worker.ready = new Promise((resolve,reject) => { worker.boot = resolve; worker.fail = reject; });
    worker.timer = setTimeout(() => retire(worker, new Error('cursor monitor start timeout')), 10000);
    const failed = err => retire(worker, err);
    child.on('error', failed);
    child.once('exit', () => failed(new Error('cursor monitor exited')));
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    let buffer = '';
    child.stdout.on('data', chunk => {
      if (current !== worker) return;
      buffer += chunk.toString('utf8');
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0,end).trim();
        buffer = buffer.slice(end+1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.pret && worker.boot) {
          clearTimeout(worker.timer);
          worker.boot();
          worker.boot = worker.fail = null;
        } else if (worker.waiter) {
          clearTimeout(worker.timer);
          const waiter = worker.waiter;
          worker.waiter = null;
          const win = normalizeWindowRect(msg.win);
          if (msg.erreur) waiter.reject(new Error(msg.erreur));
          else waiter.resolve(win && Number.isFinite(msg.x) && Number.isFinite(msg.y)
            ? {x:msg.x, y:msg.y, edge:true, down:true, at:msg.at, window:win} : null);
        }
      }
    });
    try { writeBootstrap(child, CURSOR_SCRIPT, null, process.pid); } catch (err) { failed(err); }
    return worker;
  }

  async function warmup() { await ensure().ready; }
  async function read(begin) {
    const worker = ensure();
    await worker.ready;
    if (worker !== current || disposed) return null;
    return new Promise((resolve, reject) => {
      worker.waiter = { resolve, reject };
      worker.timer = setTimeout(() => retire(worker, new Error('cursor sample timeout')), timeoutMs);
      try { worker.child.stdin.write(begin ? 'begin\n' : 'next\n'); }
      catch (err) { retire(worker, err); }
    });
  }
  function sample({begin=false} = {}) {
    if (disposed || sampling) return Promise.resolve(null);
    // Lock BEFORE awaiting boot. Parallel startup requests used to overwrite
    // one another's pending timers and kill a newly started worker.
    const task = read(begin).finally(() => { if (sampling === task) sampling = null; });
    sampling = task;
    return task;
  }
  function stop() {
    disposed = true;
    retire(current, new Error('cursor monitor stopped'));
  }
  function restart() {
    stop();
    disposed = false;
  }
  return { warmup, sample, restart, stop };
}
