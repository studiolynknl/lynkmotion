@echo off
rem lynk: the Lynk Motion command line and MCP server, using the tools bundled with the app.
setlocal
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0..\..\Lynk Motion.exe" "%~dp0..\app\dist\cli.mjs" %*
exit /b %ERRORLEVEL%
