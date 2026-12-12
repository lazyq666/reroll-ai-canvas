@echo off
setlocal DisableDelayedExpansion
set "REROLL_ORIGIN=@REROLL_BASE_URL@"
set "REROLL_PACKAGE=%TEMP%\reroll-%RANDOM%-%RANDOM%.pyz"
py.exe -3 -c "import sys; sys.exit(sys.version_info < (3, 11))" 2>nul
if not errorlevel 1 (
    set "REROLL_PYTHON=py.exe -3"
    set "REROLL_INSTALL_PYTHON=py"
    goto download
)
python.exe -c "import sys; sys.exit(sys.version_info < (3, 11))" 2>nul
if not errorlevel 1 (
    set "REROLL_PYTHON=python.exe"
    set "REROLL_INSTALL_PYTHON=python"
    goto download
)
python3.exe -c "import sys; sys.exit(sys.version_info < (3, 11))" 2>nul
if not errorlevel 1 (
    set "REROLL_PYTHON=python3.exe"
    set "REROLL_INSTALL_PYTHON=python3"
    goto download
)
echo Reroll CLI requires Python 3.11 or newer on PATH. 1>&2
exit /b 1
:download
curl.exe --fail --silent --show-error --proto "=http,https" --output "%REROLL_PACKAGE%" -- "%REROLL_ORIGIN%/api/agent/installer/reroll.pyz"
if errorlevel 1 goto failed
%REROLL_PYTHON% -I "%REROLL_PACKAGE%" --install "%REROLL_ORIGIN%"
if errorlevel 1 goto failed
del "%REROLL_PACKAGE%" 2>nul
endlocal & set "PATH=%LOCALAPPDATA%\Reroll\bin;%PATH%"
exit /b 0
:failed
del "%REROLL_PACKAGE%" 2>nul
exit /b 1
