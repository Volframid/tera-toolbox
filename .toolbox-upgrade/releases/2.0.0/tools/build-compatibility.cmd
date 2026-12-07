@echo off
setlocal
if "%~1"=="" goto usage
if "%~2"=="" goto usage
where cl.exe >nul 2>nul
if errorlevel 1 goto usage
set "TB_HEADERS=%~f1"
set "TB_OUT=%~f2"
set "TB_ROOT=%~dp0.."
if not exist "%TB_HEADERS%\include\node\node_api.h" goto usage
if not exist "%TB_HEADERS%\x64\node.lib" goto usage
if exist "%TB_OUT%" (
  dir /b /a "%TB_OUT%" | findstr . >nul
  if not errorlevel 1 (
    echo Output directory must be empty.
    exit /b 1
  )
) else (
  mkdir "%TB_OUT%"
  if errorlevel 1 exit /b 1
)
cl /nologo /c /O2 /MT /GS /guard:cf /W4 /EHsc /std:c++20 /DNAPI_VERSION=3 /DWIN32_LEAN_AND_MEAN /DNOMINMAX /D_WIN32_WINNT=0x0A00 /I"%TB_HEADERS%\include\node" /Fo"%TB_OUT%\scanner.obj" "%TB_ROOT%\native\scanner.cpp"
if errorlevel 1 exit /b 1
cl /nologo /c /O2 /MT /GS /guard:cf /W4 /EHsc /std:c++17 /DNAPI_VERSION=3 /I"%TB_HEADERS%\include\node" /Fo"%TB_OUT%\crypto-cpu.obj" "%TB_ROOT%\native\crypto-cpu.cpp"
if errorlevel 1 exit /b 1
cl /nologo /c /O2 /MT /GS /guard:cf /W4 /DHOST_BINARY=\"node.exe\" /Fo"%TB_OUT%\delay.obj" "%TB_ROOT%\tools\native\win-delay-load-hook.cpp"
if errorlevel 1 exit /b 1
link /nologo /DLL /OPT:REF /OPT:ICF /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /MACHINE:X64 /DELAYLOAD:node.exe /OUT:"%TB_OUT%\scanner_150.node" "%TB_OUT%\scanner.obj" "%TB_OUT%\delay.obj" "%TB_HEADERS%\x64\node.lib" kernel32.lib user32.lib advapi32.lib delayimp.lib
if errorlevel 1 exit /b 1
link /nologo /DLL /OPT:REF /OPT:ICF /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /MACHINE:X64 /DELAYLOAD:node.exe /OUT:"%TB_OUT%\tera_crypto_cpu.node" "%TB_OUT%\crypto-cpu.obj" "%TB_OUT%\delay.obj" "%TB_HEADERS%\x64\node.lib" kernel32.lib delayimp.lib
if errorlevel 1 exit /b 1
call :cipher generic ""
if errorlevel 1 exit /b 1
call :cipher fast /arch:AVX2
if errorlevel 1 exit /b 1
echo Built development compatibility artifacts. Verify them before updating any integrity pins.
exit /b 0

:cipher
cl /nologo /c /Ox /Ob2 /Oi /Ot /GL %~2 /MT /GS /Gy /GR- /Zc:wchar_t /Zc:forScope /Zc:inline /Zc:__cplusplus /std:c++20 /TP /W3 /wd4351 /wd4355 /wd4800 /wd4251 /wd4275 /wd4244 /wd4267 /I"%TB_HEADERS%\include\node" /DNODE_GYP_MODULE_NAME=tera_network_crypto /DUSING_UV_SHARED=1 /DUSING_V8_SHARED=1 /DV8_DEPRECATION_WARNINGS=1 /D_FILE_OFFSET_BITS=64 /DELECTRON_ENSURE_CONFIG_GYPI /DUSING_ELECTRON_CONFIG_GYPI /DV8_ENABLE_WEBASSEMBLY /DV8_COMPRESS_POINTERS /DV8_COMPRESS_POINTERS_IN_MULTIPLE_CAGES /DV8_31BIT_SMIS_ON_64BIT_ARCH /DV8_ENABLE_SANDBOX /DV8_EXTERNAL_CODE_SPACE /DWIN32 /D_CRT_SECURE_NO_DEPRECATE /D_CRT_NONSTDC_NO_DEPRECATE /D_HAS_EXCEPTIONS=0 /DNOMINMAX /DBUILDING_NODE_EXTENSION /DHOST_BINARY=\"node.exe\" /D_WINDLL /Fo"%TB_OUT%\crypto-%~1.obj" "%TB_ROOT%\native\crypto-%~1.cpp"
if errorlevel 1 exit /b 1
link /nologo /DLL /LTCG /OPT:REF /OPT:ICF /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /MACHINE:X64 /INCREMENTAL:NO /DELAYLOAD:node.exe /OUT:"%TB_OUT%\tera_network_crypto_150_%~1.node" "%TB_OUT%\crypto-%~1.obj" "%TB_OUT%\delay.obj" "%TB_HEADERS%\x64\node.lib" kernel32.lib user32.lib advapi32.lib delayimp.lib
exit /b %errorlevel%

:usage
echo Use an existing x64 MSVC Native Tools prompt:
echo build-compatibility.cmd "Electron 45.6.1 headers directory" "empty output directory"
exit /b 1
