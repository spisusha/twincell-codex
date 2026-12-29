$ErrorActionPreference='Stop'
$electron=Join-Path $PSScriptRoot 'node_modules\electron\dist\electron.exe'
if(!(Test-Path -LiteralPath $electron)){throw 'Сначала выполните npm.cmd install из папки проекта.'}
Start-Process -FilePath $electron -ArgumentList ('"'+$PSScriptRoot+'"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
