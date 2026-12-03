# Avatar Motion Lab - Windows setup (PowerShell). Run from anywhere:  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)

function Need($cmd, $hint) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "'$cmd' not found. $hint" }
}
Need node   'Install Node.js 20+ (LTS) from https://nodejs.org/'
Need npm    'Install Node.js 20+ (LTS) from https://nodejs.org/'
Need python 'Install 64-bit Python 3.10+ from https://www.python.org/ (tick "Add python.exe to PATH")'
Need git    'Install Git for Windows from https://git-scm.com/'

python -c "import struct,sys; sys.exit(0 if (struct.calcsize('P')==8 and sys.version_info>=(3,10)) else 1)"
if ($LASTEXITCODE -ne 0) { throw 'Python must be 64-bit and version 3.10 or newer (MocapApi.dll is 64-bit).' }

Write-Host '== Python virtual environment + bridge dependencies =='
if (-not (Test-Path '.venv')) { python -m venv .venv }
& .\.venv\Scripts\python.exe -m pip install --quiet --upgrade pip
& .\.venv\Scripts\python.exe -m pip install --quiet -r bridge\requirements.txt

Write-Host '== npm dependencies =='
npm install

Write-Host '== Noitom MocapApi SDK (NOT part of this repository: no license/redistribution terms found) =='
if (-not (Test-Path 'vendor\MocapApi')) {
  git clone --depth 1 https://github.com/pnmocap/MocapApi vendor\MocapApi
} else {
  Write-Host 'vendor\MocapApi already present (delete the folder to re-clone).'
}
$dll = 'vendor\MocapApi\demo\demo-py\MocapApi\mocap_api\lib\amd64\MocapApi.dll'
if (Test-Path $dll) { Write-Host "OK: found $dll" } else { Write-Warning "MocapApi.dll not found at $dll - the SDK layout may have changed. See README." }

Write-Host ''
Write-Host 'Setup finished. Start with:  npm start        (real Axis Studio data)'
Write-Host '                             npm run start:sim (synthetic test data, no hardware needed)'
