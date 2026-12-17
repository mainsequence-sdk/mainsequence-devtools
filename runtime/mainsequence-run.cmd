@echo off
rem Runs a MainSequence plugin's entry point on Windows, so nobody has to install Node.js first:
rem   mainsequence-run.cmd <entry.js> [args...]
rem mainsequence-run.ps1 gets Node.js 22+ or the plugin's program ready; cmd.exe then hands standard
rem input and output to the entry point unchanged, which Windows PowerShell does not. The exit code
rem is the entry point's, or 127 when nothing could be got ready (the reason is on stderr).
setlocal EnableExtensions DisableDelayedExpansion
if "%~1"=="" (
  echo MainSequence: usage: mainsequence-run.cmd ^<entry.js^> [args...] 1>&2
  exit /b 127
)
for %%I in ("%~dp0..") do set "MAINSEQUENCE_PLUGIN_ROOT=%%~fI"
set "MAINSEQUENCE_ENTRY=%~1"
set "MAINSEQUENCE_ENTRY=%MAINSEQUENCE_ENTRY:/=\%"
for %%I in ("%MAINSEQUENCE_ENTRY%") do set "MAINSEQUENCE_ENTRY_NAME=%%~nI"
set "MAINSEQUENCE_POWERSHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "MAINSEQUENCE_CHOICE_FILE=%TEMP%\mainsequence-run-%RANDOM%%RANDOM%%RANDOM%.txt"
rem Standard input is the entry point's: the preparation is given none.
"%MAINSEQUENCE_POWERSHELL%" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0mainsequence-run.ps1" --prepare "%MAINSEQUENCE_ENTRY%" <NUL >"%MAINSEQUENCE_CHOICE_FILE%"
set "MAINSEQUENCE_STATUS=%ERRORLEVEL%"
set "MAINSEQUENCE_CHOICE="
if exist "%MAINSEQUENCE_CHOICE_FILE%" set /p MAINSEQUENCE_CHOICE=<"%MAINSEQUENCE_CHOICE_FILE%"
del /q "%MAINSEQUENCE_CHOICE_FILE%" >NUL 2>&1
if not "%MAINSEQUENCE_STATUS%"=="0" exit /b 127
if not defined MAINSEQUENCE_CHOICE exit /b 127
set "MAINSEQUENCE_ARGS="
:collect
shift
if "%~1"=="" goto run
set MAINSEQUENCE_ARGS=%MAINSEQUENCE_ARGS% %1
goto collect
:run
if "%MAINSEQUENCE_CHOICE:~0,5%"=="node " goto node
rem A program holds every entry point of its plugin and runs the one named first.
"%MAINSEQUENCE_CHOICE:~8%" "%MAINSEQUENCE_ENTRY_NAME%"%MAINSEQUENCE_ARGS%
exit /b %ERRORLEVEL%
:node
"%MAINSEQUENCE_CHOICE:~5%" "%MAINSEQUENCE_ENTRY%"%MAINSEQUENCE_ARGS%
exit /b %ERRORLEVEL%
