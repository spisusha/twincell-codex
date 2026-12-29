param([switch]$NoLaunch)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

Write-Host '=== TwinCell Codex - Установка и обновление для Windows ==='

# 1. Check Node.js & npm
$node = Get-Command node -ErrorAction SilentlyContinue
$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $node -or -not $npm) {
  Write-Host 'Node.js не найден. Установи Node.js LTS командой:' -ForegroundColor Yellow
  Write-Host '  winget install OpenJS.NodeJS.LTS'
  Write-Host 'После установки перезапусти терминал и снова запусти Install-Windows.ps1'
  exit 1
}

# 2. Stop running app cleanly before updating files
foreach ($procName in @('TwinCell Codex', 'Codex Limits')) {
  $running = Get-Process -Name $procName -ErrorAction SilentlyContinue
  if ($running) {
    Write-Host "Закрываю запущенный $procName..."
    $running | Stop-Process -Force
    Start-Sleep -Milliseconds 700
  }
}

# 3. Install Electron dependency if missing
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules\electron\dist\electron.exe'))) {
  Write-Host 'Устанавливаю зависимости (Electron)...'
  & $npm.Source install
  if ($LASTEXITCODE -ne 0) { throw 'npm install завершился с ошибкой.' }
}

# 4. Build or update dist\windows\TwinCell Codex.exe
$distDir = Join-Path $PSScriptRoot 'dist\windows'
if (Test-Path -LiteralPath $distDir) {
  $exe = & (Join-Path $PSScriptRoot 'Build-Local.ps1') -Update
} else {
  $exe = & (Join-Path $PSScriptRoot 'Build-Local.ps1')
}
if ($LASTEXITCODE -ne 0) { throw 'Сборка TwinCell Codex не удалась.' }
$exePath = ($exe | Select-Object -Last 1).ToString().Trim()

# 5. Check whether Codex CLI is already installed; auto-install if missing
$codexFound = $null
$codexCmd = Get-Command codex.cmd -ErrorAction SilentlyContinue
if (-not $codexCmd) { $codexCmd = Get-Command codex -ErrorAction SilentlyContinue }
if ($codexCmd) { $codexFound = $codexCmd.Source }
elseif (Test-Path -LiteralPath (Join-Path $env:APPDATA 'npm\codex.cmd')) {
  $codexFound = Join-Path $env:APPDATA 'npm\codex.cmd'
}
elseif (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs\Codex\resources\codex.exe')) {
  $codexFound = Join-Path $env:LOCALAPPDATA 'Programs\Codex\resources\codex.exe'
}

if ($codexFound) {
  Write-Host "Найден установленный Codex: $codexFound (повторная загрузка не требуется)."
} else {
  Write-Host 'Codex CLI не найден - устанавливаю официальный @openai/codex автоматически...'
  & $npm.Source install -g @openai/codex
  if ($LASTEXITCODE -ne 0) {
    Write-Host 'Не удалось автоматически установить @openai/codex. При необходимости выполни вручную: npm install -g @openai/codex' -ForegroundColor Yellow
  } else {
    Write-Host 'Официальный Codex CLI установлен и готов к работе.'
  }
}

# 6. Create/update Desktop shortcut with TwinCell icon, clean legacy shortcut, and refresh Desktop shell
$desktop = [Environment]::GetFolderPath('Desktop')
$oldShortcut = Join-Path $desktop 'Лимиты Codex (новое).lnk'
if (Test-Path -LiteralPath $oldShortcut) { Remove-Item -LiteralPath $oldShortcut -Force -ErrorAction SilentlyContinue }
$shortcutPath = Join-Path $desktop 'TwinCell Codex.lnk'
$wsh = New-Object -ComObject WScript.Shell
$sc = $wsh.CreateShortcut($shortcutPath)
$sc.TargetPath = $exePath
$sc.WorkingDirectory = Split-Path -Parent $exePath
$sc.IconLocation = (Join-Path $PSScriptRoot 'dist\windows\resources\app\src\icon.ico') + ',0'
$sc.Description = 'TwinCell Codex - монитор лимитов и автопереключатель аккаунтов Codex'
$sc.Save()
Write-Host "Ярлык создан: $shortcutPath"

# Refresh Windows Desktop icons immediately so no stale ghost shortcut remains
try {
  Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ShellRefresh { [DllImport("shell32.dll")] public static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2); }' -ErrorAction SilentlyContinue
  [ShellRefresh]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
} catch {}

# 7. Clean stale autostart entry if it pointed to old Codex Limits.exe
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (Test-Path $runKey) {
  $props = (Get-ItemProperty -Path $runKey).PSObject.Properties
  foreach ($p in $props) {
    if ($p.Value -is [string] -and $p.Value -match 'Codex Limits\.exe') {
      Remove-ItemProperty -Path $runKey -Name $p.Name -ErrorAction SilentlyContinue
    }
  }
}

Write-Host "Готово: $exePath"
if (-not $NoLaunch) {
  Start-Process -FilePath 'explorer.exe' -ArgumentList "`"$exePath`""
  Write-Host 'TwinCell Codex запущен.'
}
