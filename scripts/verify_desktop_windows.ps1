# Run only in a fresh GitHub-hosted Windows runner or Windows Sandbox.
# Optional: -VerifyUpgrade -LegacyArtifactsDir <0.1.0 pair> -NextArtifactsDir <same-day N+1 pair>
[CmdletBinding(DefaultParameterSetName = 'Smoke')]
param(
    [Parameter(Mandatory)][string]$ArtifactsDir,
    [Parameter(Mandatory, ParameterSetName = 'Upgrade')][switch]$VerifyUpgrade,
    [Parameter(Mandatory, ParameterSetName = 'Upgrade')][string]$LegacyArtifactsDir,
    [Parameter(Mandatory, ParameterSetName = 'Upgrade')][string]$NextArtifactsDir
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$hosted = $env:GITHUB_ACTIONS -eq 'true' -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted'
if ($env:OS -ne 'Windows_NT' -or (-not $hosted -and $env:USERNAME -ne 'WDAGUtilityAccount')) {
    throw 'Installer checks require a disposable GitHub-hosted Windows runner or Windows Sandbox'
}

function Get-RerollInstall {
    foreach ($root in 'HKCU:\Software', 'HKLM:\Software', 'HKCU:\Software\WOW6432Node', 'HKLM:\Software\WOW6432Node') {
        $key = "$root\Microsoft\Windows\CurrentVersion\Uninstall"
        if (Test-Path -LiteralPath $key) {
            Get-ItemProperty -Path "$key\*" | Where-Object { $_.DisplayName -match '^Reroll(\s|$)' }
        }
    }
}

$userData = Join-Path $env:LOCALAPPDATA 'com.reroll.canvas'
if (@(Get-RerollInstall).Count -or (Test-Path -LiteralPath $userData) -or
    (Test-Path -LiteralPath 'HKCU:\Software\faf977c3-fcdb-5cb1-9b71-44c908502ca3')) {
    throw 'Refusing to modify an existing Reroll installation or user profile'
}

function Get-InstallerPair([string]$Directory, [string]$Version) {
    $nsis = @(Get-ChildItem -LiteralPath $Directory -Recurse -File -Filter '*.exe')
    $msi = @(Get-ChildItem -LiteralPath $Directory -Recurse -File -Filter '*.msi')
    if ($nsis.Count -ne 1 -or $msi.Count -ne 1 -or $nsis[0].Name -cne "Reroll_${Version}_x64-setup.exe" -or
        $msi[0].Name -cne "Reroll_${Version}_x64.msi") {
        throw "Expected one matching NSIS EXE and MSI for $Version"
    }
    $mapped = if ($Version -eq '0.1.0') { $Version } else {
        python -c 'import sys; sys.path.insert(0, sys.argv[1]); from readiness_version import semver_mapped; print(semver_mapped(sys.argv[2]))' $PSScriptRoot $Version
    }
    if (-not $mapped) { throw "Invalid product version $Version" }
    $database = (New-Object -ComObject WindowsInstaller.Installer).OpenDatabase($msi[0].FullName, 0)
    $properties = @{}
    $view = $database.OpenView('SELECT `Property`, `Value` FROM `Property`')
    $view.Execute()
    while ($row = $view.Fetch()) { $properties[$row.StringData(1)] = $row.StringData(2) }
    $view.Close()
    if ($properties.UpgradeCode -ne '{4DE230FB-A001-5C88-A37C-7F2A4D189877}' -or
        $properties.ProductVersion -ne "$mapped.0" -or $properties.ProductCode -notmatch '^\{[0-9a-f-]{36}\}$') {
        throw "Wrong MSI identity or ProductVersion for $Version"
    }
    [pscustomobject]@{
        NSIS = $nsis[0].FullName; MSI = $msi[0].FullName; Version = $Version
        Mapped = $mapped; ProductCode = $properties.ProductCode
    }
}

$releases = @(Get-ChildItem -LiteralPath $ArtifactsDir -Directory -Filter 'electron-release-*')
if ($releases.Count -ne 1) { throw 'Expected one Electron Release directory' }
$value = (Get-Content -LiteralPath (Join-Path $PSScriptRoot '../VERSION') -Raw).TrimEnd([char[]]"`r`n")
$current = Get-InstallerPair $releases[0].FullName $value
if ($VerifyUpgrade) {
    $legacy = Get-InstallerPair $LegacyArtifactsDir '0.1.0'
    $parts = $value.Split('.')
    $nextVersion = ($parts[0..2] -join '.') + '.' + ([int]$parts[3] + 1)
    $next = Get-InstallerPair $NextArtifactsDir $nextVersion
}

$verifier = Join-Path $PSScriptRoot 'build_desktop_backend.py'
$metadata = Join-Path $PSScriptRoot 'desktop_release_manifest.py'
$tempBase = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$temp = Join-Path $tempBase "reroll-install-$([guid]::NewGuid().ToString('N'))"
$nsisRoot = Join-Path $temp 'Reroll 安装 NSIS'
$msiRoot = Join-Path $temp 'Reroll 解包 MSI'
$upgradeRoot = Join-Path $temp 'Reroll 升级 MSI'
$uninstaller = Join-Path $nsisRoot 'Uninstall Reroll.exe'

function Test-ExecutableVersion([string]$Executable, [string]$Version) {
    $info = (Get-Item -LiteralPath $Executable).VersionInfo
    # ProductVersion may be numerically normalized by resedit (e.g. 01 becomes 1).
    if ($Version -eq '0.1.0') {
        if ($info.FileVersion -notmatch '^0\.1\.0(\.0)?$' -or $info.ProductVersion -notmatch '^0\.1\.0(\.0)?$') {
            throw "Not the legacy executable: $Executable"
        }
    } elseif ($info.FileVersion -cne $Version -or [version]$info.ProductVersion -ne [version]$Version) {
        throw "Unexpected EXE versions for $Executable, expected $Version"
    }
}

function Test-InstalledRuntime([string]$Executable, [string]$Installer) {
    Test-ExecutableVersion $Executable $current.Version
    $runtime = Join-Path (Split-Path -LiteralPath $Executable) 'resources/backend-runtime'
    $bundledPython = Join-Path $runtime 'python/python.exe'
    if (-not (Test-Path -LiteralPath $bundledPython -PathType Leaf)) { throw "Missing $bundledPython" }
    Write-Host "Verifying $Installer backend at $runtime"
    python $metadata check-runtime --target x86_64-pc-windows-msvc --runtime $runtime
    if ($LASTEXITCODE) { throw "$Installer embedded metadata mismatch" }
    python $verifier --verify-only --smoke-test --output $runtime
    if ($LASTEXITCODE) { throw "$Installer backend smoke test failed" }
}

function Test-Registration($Pair, [string]$Channel, [string]$Root) {
    $records = @(Get-RerollInstall)
    $expectedKey = if ($Channel -eq 'NSIS') { 'faf977c3-fcdb-5cb1-9b71-44c908502ca3' } else { $Pair.ProductCode }
    if ($records.Count -ne 1 -or $records[0].PSChildName -ne $expectedKey -or
        $records[0].PSPath -notmatch 'HKEY_CURRENT_USER\\' -or
        ($records[0].DisplayVersion -ne $Pair.Mapped -and
            ($Channel -ne 'MSI' -or $records[0].DisplayVersion -ne "$($Pair.Mapped).0"))) {
        throw "Expected one current-user $Channel record for $($Pair.Mapped)"
    }
    Test-ExecutableVersion (Join-Path $Root 'Reroll.exe') $Pair.Version
}

function Invoke-Installer([string]$File, [string]$Arguments) {
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -Wait
    if ($process.ExitCode -ne 0) { throw "$File exited with $($process.ExitCode)" }
}

function Install-Nsis($Pair) {
    # NSIS requires /D= to be unquoted and last, even when the path has spaces.
    Invoke-Installer $Pair.NSIS "/S /currentuser /D=$nsisRoot"
    if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw "Missing $uninstaller" }
    Test-Registration $Pair 'NSIS' $nsisRoot
}

function Remove-TestNsis {
    if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
        Invoke-Installer $uninstaller '/S /currentuser'
    }
}

function Test-Upgrade([string]$Channel) {
    if (@(Get-RerollInstall).Count) { throw "Expected a clean profile before testing $Channel" }
    $sentinel = Join-Path $userData 'desktop-config.json'
    $token = @{upgradeTest = [guid]::NewGuid().ToString()} | ConvertTo-Json -Compress
    $msiArgs = '/i "{0}" /qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1 APPLICATIONFOLDER="{1}"'
    try {
        foreach ($pair in $legacy, $current, $next) {
            if ($Channel -eq 'NSIS') {
                Install-Nsis $pair
            } else {
                Invoke-Installer 'msiexec.exe' ($msiArgs -f $pair.MSI, $upgradeRoot)
                Test-Registration $pair 'MSI' $upgradeRoot
            }
            if ($pair.Version -eq '0.1.0') {
                New-Item -ItemType Directory -Path $userData -Force | Out-Null
                Set-Content -LiteralPath $sentinel -Value $token -NoNewline
            }
            if ((Get-Content -LiteralPath $sentinel -Raw) -cne $token) { throw "$Channel lost user data" }
        }
        if ($Channel -eq 'MSI') {
            foreach ($older in $current, $legacy) {
                $log = Join-Path $temp "downgrade-$($older.Version).log"
                $arguments = ($msiArgs -f $older.MSI, $upgradeRoot) + (' /l*v "{0}"' -f $log)
                $attempt = Start-Process -FilePath 'msiexec.exe' -ArgumentList $arguments -PassThru -Wait
                if ($attempt.ExitCode -ne 1638 -and ($attempt.ExitCode -ne 1603 -or
                    -not (Select-String -LiteralPath $log -Pattern 'WIX_DOWNGRADE_DETECTED|A newer version of' -Quiet))) {
                    throw "MSI downgrade was not explicitly rejected for $($older.Version)"
                }
                Test-Registration $next 'MSI' $upgradeRoot
                if ((Get-Content -LiteralPath $sentinel -Raw) -cne $token) { throw 'Downgrade lost user data' }
            }
        }
    } finally {
        if ($Channel -eq 'NSIS') {
            Remove-TestNsis
        } else {
            foreach ($record in Get-RerollInstall) {
                if ($record.PSChildName -in @($legacy.ProductCode, $current.ProductCode, $next.ProductCode)) {
                    Invoke-Installer 'msiexec.exe' "/x $($record.PSChildName) /qn /norestart"
                }
            }
        }
    }
}

New-Item -ItemType Directory -Path $temp | Out-Null
try {
    try {
        Install-Nsis $current
        Test-InstalledRuntime (Join-Path $nsisRoot 'Reroll.exe') 'NSIS'

        Invoke-Installer 'msiexec.exe' ('/a "{0}" /qn /norestart TARGETDIR="{1}"' -f $current.MSI, $msiRoot)
        $msiExe = @(Get-ChildItem -LiteralPath $msiRoot -Recurse -File -Filter 'Reroll.exe')
        if ($msiExe.Count -ne 1) { throw 'Expected one Reroll.exe in the MSI image' }
        Test-InstalledRuntime $msiExe[0].FullName 'MSI'
    } finally {
        Remove-TestNsis
    }
    if ($VerifyUpgrade) {
        Test-Upgrade 'NSIS'
        Test-Upgrade 'MSI'
    }
    if (@(Get-RerollInstall).Count) { throw 'A test installation remains registered' }
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force
    if ($VerifyUpgrade -and (Test-Path -LiteralPath $userData)) {
        $sentinel = Join-Path $userData 'desktop-config.json'
        if (Test-Path -LiteralPath $sentinel) { Remove-Item -LiteralPath $sentinel }
        if (-not (Get-ChildItem -LiteralPath $userData -Force)) { Remove-Item -LiteralPath $userData }
    }
}
