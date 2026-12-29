param([switch]$Update)
$ErrorActionPreference='Stop'
$electronDist=Join-Path $PSScriptRoot 'node_modules\electron\dist'
if(!(Test-Path -LiteralPath (Join-Path $electronDist 'electron.exe'))){throw 'Нужна установленная Windows-версия Electron. Выполни npm install.'}
$destination=Join-Path $PSScriptRoot 'dist\windows'
$application=Join-Path $destination 'resources\app'
$exeName='TwinCell Codex.exe'
$exePath=Join-Path $destination $exeName
if(Test-Path -LiteralPath $destination){
  if(!$Update){throw 'Папка сборки уже существует; передай -Update для обновления исходников.'}
  $oldExe=Join-Path $destination 'Codex Limits.exe'
  if((Test-Path -LiteralPath $oldExe)-and !(Test-Path -LiteralPath $exePath)){
    Rename-Item -LiteralPath $oldExe -NewName $exeName
  }elseif(Test-Path -LiteralPath $oldExe){
    Remove-Item -LiteralPath $oldExe -Force
  }
  if(!(Test-Path -LiteralPath $exePath)){
    Copy-Item -LiteralPath (Join-Path $electronDist 'electron.exe') -Destination $exePath -Force
  }
}else{
  New-Item -ItemType Directory -Path $destination -Force|Out-Null
  Get-ChildItem -LiteralPath $electronDist|ForEach-Object {Copy-Item -LiteralPath $_.FullName -Destination $destination -Recurse}
  Rename-Item -LiteralPath (Join-Path $destination 'electron.exe') -NewName $exeName
}
New-Item -ItemType Directory -Path $application -Force|Out-Null
if(Test-Path -LiteralPath (Join-Path $application 'src')){Remove-Item -LiteralPath (Join-Path $application 'src') -Recurse -Force}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'src') -Destination $application -Recurse
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Destination $application -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'README.md') -Destination $application -Force
Write-Output $exePath
