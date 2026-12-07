# Builds dist\Leechio-Setup.exe
#   -PythonEmbedZip  python-3.12.x-embed-amd64.zip (python.org)
#   -FullPython      a normal Python 3.12 install, only used to run pip
#   -NodeExe         node.exe (the Windows x64 build)
#   -Iscc            path to Inno Setup's ISCC.exe
param(
  [Parameter(Mandatory)][string]$PythonEmbedZip,
  [Parameter(Mandatory)][string]$FullPython,
  [Parameter(Mandatory)][string]$NodeExe,
  [Parameter(Mandatory)][string]$Iscc,
  [string]$Work = (Join-Path $env:TEMP 'leechio-build')
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$stage = Join-Path $Work 'stage'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force $stage, "$stage\engine", "$stage\runtime\node", "$stage\runtime\python" | Out-Null

# the app itself (never the user's data, downloads or dev environment)
foreach ($f in 'package.json','README.md','LICENSE') { Copy-Item "$root\$f" $stage }
foreach ($d in 'src','web') { Copy-Item "$root\$d" "$stage\$d" -Recurse }
Copy-Item "$root\engine\engine.py" "$stage\engine"
Copy-Item "$PSScriptRoot\launch.vbs" $stage

# Node
Copy-Item $NodeExe "$stage\runtime\node\node.exe"

# Python + libtorrent
Expand-Archive $PythonEmbedZip "$stage\runtime\python" -Force
$pth = Get-ChildItem "$stage\runtime\python\python*._pth" | Select-Object -First 1
$zipName = [IO.Path]::GetFileNameWithoutExtension($pth.Name) + '.zip'
Set-Content $pth.FullName -Value @($zipName, '.', 'Lib\site-packages', 'import site') -Encoding ascii
& $FullPython -m pip install --disable-pip-version-check --no-warn-script-location --target "$stage\runtime\python\Lib\site-packages" libtorrent
if ($LASTEXITCODE) { throw 'pip failed' }
& "$stage\runtime\python\python.exe" -c "import libtorrent; print('libtorrent', libtorrent.__version__)"
if ($LASTEXITCODE) { throw 'bundled python cannot load libtorrent' }

& $Iscc "/DStage=$stage" "$PSScriptRoot\Leechio.iss"
if ($LASTEXITCODE) { throw 'ISCC failed' }
Get-Item "$root\dist\Leechio-Setup.exe" | Select-Object Name, @{n='MB';e={[math]::Round($_.Length/1MB,1)}}
