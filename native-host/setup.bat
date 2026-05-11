@echo off
REM EasyEDA AI Gateway -- Native Messaging Host setup (Windows)
REM
REM Usage:
REM   setup.bat <chrome-extension-id>
REM
REM This script:
REM   1. Resolves the absolute path to wrapper.mjs
REM   2. Creates the NMH manifest JSON
REM   3. Registers it in the Windows Registry for Chrome

SETLOCAL EnableDelayedExpansion

IF "%~1"=="" (
  echo Usage: setup.bat ^<chrome-extension-id^>
  echo.
  echo Find your extension ID in chrome://extensions ^(enable Developer mode^).
  exit /b 1
)

SET EXT_ID=%~1
SET SCRIPT_DIR=%~dp0
SET WRAPPER=%SCRIPT_DIR%wrapper.mjs

IF NOT EXIST "%WRAPPER%" (
  echo ERROR: wrapper.mjs not found at %WRAPPER%
  exit /b 1
)

REM Detect node
WHERE node >nul 2>&1
IF ERRORLEVEL 1 (
  echo ERROR: node not found. Please install Node.js 18+.
  exit /b 1
)

FOR /F "tokens=*" %%i IN ('where node') DO SET NODE_BIN=%%i

REM Write manifest to %TEMP%
SET MANIFEST=%TEMP%\easyeda_gateway_nm.json
(
  echo {
  echo   "name": "com.easyeda.ai_gateway",
  echo   "description": "EasyEDA AI Gateway Bridge Server",
  echo   "path": "%WRAPPER:\ =\\%",
  echo   "type": "stdio",
  echo   "allowed_origins": [
  echo     "chrome-extension://%EXT_ID%/"
  echo   ]
  echo }
) > "%MANIFEST%"

REM Register in Windows Registry
SET REG_KEY=HKCU\Software\Google\Chrome\NativeMessagingHosts\com.easyeda.ai_gateway
REG ADD "%REG_KEY%" /ve /t REG_SZ /d "%MANIFEST%" /f >nul

echo.
echo [OK] Native Messaging Host registered successfully!
echo      Registry key: %REG_KEY%
echo      Manifest:     %MANIFEST%
echo      Wrapper:      %WRAPPER%
echo.
echo Next steps:
echo   1. Fully close and reopen Chrome.
echo   2. Open the EasyEDA AI Gateway extension popup.
echo   3. The bridge server should start automatically (green indicator).
echo.
