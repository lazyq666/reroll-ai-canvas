[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$ArtifactsDir
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$releases = @(Get-ChildItem -LiteralPath $ArtifactsDir -Directory -Filter 'electron-release-*')
if ($releases.Count -ne 1) { throw 'Expected one Electron Release directory' }
$nsis = @(Get-ChildItem -LiteralPath $releases[0].FullName -File -Filter '*.exe')
$msi = @(Get-ChildItem -LiteralPath $releases[0].FullName -File -Filter '*.msi')
if ($nsis.Count -ne 1 -or $msi.Count -ne 1) { throw 'Expected one fresh NSIS EXE and MSI' }

$verifier = Join-Path $PSScriptRoot 'build_desktop_backend.py'
$tempBase = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$temp = Join-Path $tempBase "reroll-install-$([guid]::NewGuid().ToString('N'))"
$nsisRoot = Join-Path $temp 'Reroll 安装 NSIS'
$msiRoot = Join-Path $temp 'Reroll 解包 MSI'
$uninstaller = Join-Path $nsisRoot 'Uninstall Reroll.exe'

function Test-InstalledRuntime([string]$Executable, [string]$Installer) {
    if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) { throw "Missing $Executable" }
    $runtime = Join-Path (Split-Path -LiteralPath $Executable) 'resources/backend-runtime'
    $bundledPython = Join-Path $runtime 'python/python.exe'
    if (-not (Test-Path -LiteralPath $bundledPython -PathType Leaf)) { throw "Missing $bundledPython" }
    Write-Host "Verifying $Installer backend at $runtime"
    # The verifier runs the app-local python.exe -s -B -P -m infinite_canvas, checks
    # /api/runtime/status and shuts down the exact child before releasing its temp state.
    python $verifier --verify-only --smoke-test --output $runtime
}

New-Item -ItemType Directory -Path $temp | Out-Null
try {
    # NSIS requires /D= to be unquoted and last, even when the path has spaces.
    $installed = Start-Process -FilePath $nsis[0].FullName -ArgumentList "/S /currentuser /D=$nsisRoot" -PassThru -Wait
    if ($installed.ExitCode -ne 0) { throw "NSIS install exited with $($installed.ExitCode)" }
    if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw "Missing $uninstaller" }
    Test-InstalledRuntime (Join-Path $nsisRoot 'Reroll.exe') 'NSIS'

    $msiArgs = '/a "{0}" /qn /norestart TARGETDIR="{1}"' -f $msi[0].FullName, $msiRoot
    $extracted = Start-Process -FilePath 'msiexec.exe' -ArgumentList $msiArgs -PassThru -Wait
    if ($extracted.ExitCode -ne 0) { throw "MSI extraction exited with $($extracted.ExitCode)" }
    $msiExe = @(Get-ChildItem -LiteralPath $msiRoot -Recurse -File -Filter 'Reroll.exe')
    if ($msiExe.Count -ne 1) { throw 'Expected one Reroll.exe in the MSI image' }
    Test-InstalledRuntime $msiExe[0].FullName 'MSI'
} finally {
    try {
        if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
            $removed = Start-Process -FilePath $uninstaller -ArgumentList '/S /currentuser' -PassThru -Wait
            if ($removed.ExitCode -ne 0) { throw "NSIS uninstall exited with $($removed.ExitCode)" }
        }
    } finally {
        Remove-Item -LiteralPath $temp -Recurse -Force
    }
}
