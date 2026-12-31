@echo off
setlocal DisableDelayedExpansion
if not "%~2"=="" (
  echo Usage: start-chat.cmd "project directory"
  exit /b 2
)
if "%~1"=="" goto :prompt_workspace
set "projectDir=%~f1"
pushd "%~dp0" || exit /b 1
node --experimental-strip-types scripts/launch-workbench.mjs "%projectDir%\."
goto :finish

:prompt_workspace
pushd "%~dp0" || exit /b 1
node --experimental-strip-types scripts/launch-workbench.mjs

:finish
set "workbenchStatus=%errorlevel%"
popd
if not "%workbenchStatus%"=="0" pause
exit /b %workbenchStatus%
