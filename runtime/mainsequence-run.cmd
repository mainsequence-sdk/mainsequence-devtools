@echo off
rem Runs a MainSequence plugin's entry point on Windows, so nobody has to install Node.js first:
rem   mainsequence-run.cmd <entry.js> [args...]
rem The plugin is the folder above this script's. What runs, in the order mainsequence-run.sh follows:
rem MAINSEQUENCE_NODE ("program" skips to the program); a Node.js 22 or newer on PATH, in Program
rem Files, nvm-windows, Volta or Scoop; the plugin's program for this version and machine once it is
rem downloaded. Only when none of those is there does mainsequence-run.ps1 run: it looks further,
rem downloads the program, or says what is missing. Windows PowerShell takes seconds to start and
rem cmd.exe does not, and cmd.exe hands standard input and output to the entry point unchanged.
rem The exit code is the entry point's, or 127 when nothing could be got ready (the reason is on stderr).
rem No parenthesized blocks: a path such as "C:\Program Files (x86)" would end one early.
setlocal EnableExtensions DisableDelayedExpansion
if "%~1"=="" goto usage
rem This script's folder, read before shift: shift moves %0 too.
set "ms_here=%~dp0"
for %%I in ("%~dp0..") do set "ms_root=%%~fI"
set "ms_entry=%~1"
set "ms_entry=%ms_entry:/=\%"
for %%I in ("%ms_entry%") do set "ms_name=%%~nI"
set "ms_args="
:collect
shift
if "%~1"=="" goto choose
set ms_args=%ms_args% %1
goto collect

:choose
set "ms_check=process.exit(Number(process.versions.node.split('.')[0])>=22?0:1)"
if /i "%MAINSEQUENCE_NODE%"=="program" goto program
if defined MAINSEQUENCE_NODE goto given
set "ms_found="
for %%N in (node.exe) do set "ms_found=%%~$PATH:N"
call :try "%ms_found%"
if not errorlevel 1 goto node
call :try "%ProgramFiles%\nodejs\node.exe"
if not errorlevel 1 goto node
call :try "%ProgramFiles(x86)%\nodejs\node.exe"
if not errorlevel 1 goto node
call :try "%NVM_SYMLINK%\node.exe"
if not errorlevel 1 goto node
call :try "%LOCALAPPDATA%\Volta\bin\node.exe"
if not errorlevel 1 goto node
call :try "%USERPROFILE%\scoop\apps\nodejs\current\node.exe"
if not errorlevel 1 goto node
call :try "%USERPROFILE%\scoop\apps\nodejs-lts\current\node.exe"
if not errorlevel 1 goto node

rem The program, when it is downloaded already; anything else is for mainsequence-run.ps1.
:program
if not defined APPDATA goto prepare
if not exist "%ms_here%program.txt" goto prepare
set "ms_program_name="
set "ms_program_version="
for /f "usebackq tokens=1,2" %%A in ("%ms_here%program.txt") do if "%%A"=="name" if not defined ms_program_name set "ms_program_name=%%B"
for /f "usebackq tokens=1,2" %%A in ("%ms_here%program.txt") do if "%%A"=="version" if not defined ms_program_version set "ms_program_version=%%B"
if not defined ms_program_name goto prepare
if not defined ms_program_version goto prepare
set "ms_arch=%PROCESSOR_ARCHITECTURE%"
if defined PROCESSOR_ARCHITEW6432 set "ms_arch=%PROCESSOR_ARCHITEW6432%"
set "ms_platform="
if /i "%ms_arch%"=="AMD64" set "ms_platform=win32-x64"
if /i "%ms_arch%"=="ARM64" set "ms_platform=win32-arm64"
if not defined ms_platform goto prepare
set "ms_folder=%APPDATA%\MainSequenceCLI\programs\%ms_program_name%-v%ms_program_version%-%ms_platform%"
set "ms_program=%ms_folder%\%ms_program_name%.exe"
if not exist "%ms_program%" goto prepare
rem Marks the program as in use, so the launcher of another plugin version keeps it for two weeks.
del /f /q "%ms_folder%\.used" >NUL 2>&1
type NUL >"%ms_folder%\.used" 2>NUL
goto program_run

:given
call :try "%MAINSEQUENCE_NODE%"
if not errorlevel 1 goto node
rem mainsequence-run.ps1 says why this Node.js is refused.

rem mainsequence-run.ps1 writes its choice into a folder this launcher makes for itself. cmd.exe seeds RANDOM
rem from the clock's second, so launchers started in the same second (Codex's MCP server and a prompt hook on
rem a first start) draw the same names: mkdir fails where the folder is already there, and the launcher draws
rem again, so no two of them share one. A shared file failed all but one with "The process cannot access the
rem file because it is being used by another process".
:prepare
set "ms_tries=0"
:claim
set /a ms_tries+=1
if %ms_tries% GTR 100 goto no_temp
set "ms_work=%TEMP%\mainsequence-run-%RANDOM%%RANDOM%%RANDOM%"
mkdir "%ms_work%" >NUL 2>&1 || goto claim
rem Standard input is the entry point's: the preparation is given none.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%ms_here%mainsequence-run.ps1" --prepare "%ms_entry%" <NUL >"%ms_work%\choice.txt"
set "ms_status=%ERRORLEVEL%"
set "ms_choice="
if exist "%ms_work%\choice.txt" set /p ms_choice=<"%ms_work%\choice.txt"
rmdir /s /q "%ms_work%" >NUL 2>&1
if not "%ms_status%"=="0" exit /b 127
if not defined ms_choice exit /b 127
set "ms_node=%ms_choice:~5%"
if "%ms_choice:~0,5%"=="node " goto node
set "ms_program=%ms_choice:~8%"

rem A program holds every entry point of its plugin and runs the one named first. The plugin's
rem folder is set as this script's variables are dropped, on the line that runs the entry point.
:program_run
endlocal & set "MAINSEQUENCE_PLUGIN_ROOT=%ms_root%" & "%ms_program%" "%ms_name%"%ms_args%
exit /b %ERRORLEVEL%

:node
endlocal & set "MAINSEQUENCE_PLUGIN_ROOT=%ms_root%" & "%ms_node%" "%ms_entry%"%ms_args%
exit /b %ERRORLEVEL%

rem Sets ms_node and exits 0 when the file is a Node.js 22 or newer that runs here. A path built
rem from a variable that is not set starts with "\" and is skipped.
:try
set "ms_node=%~1"
if "%~1"=="" exit /b 1
if "%ms_node:~0,1%"=="\" exit /b 1
if not exist "%~1" exit /b 1
"%~1" -e "%ms_check%" <NUL >NUL 2>&1
exit /b

:no_temp
echo MainSequence: could not make a folder in TEMP to get MainSequence ready. 1>&2
exit /b 127

:usage
echo MainSequence: usage: mainsequence-run.cmd ^<entry.js^> [args...] 1>&2
exit /b 127
