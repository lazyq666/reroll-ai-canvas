& {
    $ErrorActionPreference = 'Stop'
    $RerollUrl = '@REROLL_BASE_URL@'
    $Launcher = $null
    $LauncherArgs = @()
    foreach ($Candidate in @('py.exe', 'python.exe', 'python3.exe')) {
        if (-not (Get-Command $Candidate -ErrorAction SilentlyContinue)) { continue }
        $Prefix = @()
        if ($Candidate -eq 'py.exe') { $Prefix = @('-3') }
        try {
            & $Candidate @Prefix -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>$null
        } catch { continue }
        if ($LASTEXITCODE -eq 0) { $Launcher = $Candidate; $LauncherArgs = $Prefix; break }
    }
    if (-not $Launcher) { throw 'Reroll CLI requires Python 3.11 or newer on PATH.' }
    $Package = Join-Path ([IO.Path]::GetTempPath()) ('reroll-' + [Guid]::NewGuid().ToString('N') + '.pyz')
    try {
        Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri "$RerollUrl/api/agent/installer/reroll.pyz" -OutFile $Package
        $PreviousInstallerPython = $env:REROLL_INSTALL_PYTHON
        try {
            $env:REROLL_INSTALL_PYTHON = [IO.Path]::GetFileNameWithoutExtension($Launcher)
            & $Launcher @LauncherArgs -I $Package --install $RerollUrl
        } finally {
            $env:REROLL_INSTALL_PYTHON = $PreviousInstallerPython
        }
        if ($LASTEXITCODE -ne 0) { throw 'Reroll CLI installation failed.' }
        $Bin = Join-Path $env:LOCALAPPDATA 'Reroll\bin'
        if (($env:Path -split ';') -notcontains $Bin) { $env:Path = "$Bin;$env:Path" }
    } finally {
        Remove-Item -LiteralPath $Package -ErrorAction SilentlyContinue
    }
}
