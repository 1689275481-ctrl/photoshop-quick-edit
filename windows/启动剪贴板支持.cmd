@echo off
chcp 65001 >nul
setlocal

set "BRIDGE=%~dp0clipboard-bridge.ps1"
if not exist "%BRIDGE%" goto missing_bridge

netstat -ano | find "17843" >nul
if not errorlevel 1 goto bridge_ready

start "" /min powershell.exe -NoProfile -STA -File "%BRIDGE%"
timeout /t 2 /nobreak >nul
netstat -ano | find "17843" >nul
if errorlevel 1 goto bridge_failed

:bridge_ready
echo 快捷改图的本机剪贴板支持已启动。现在可以在 Photoshop 中使用“贴图”或 Ctrl+V。
pause
exit /b 0

:missing_bridge
echo 找不到 clipboard-bridge.ps1，请先解压完整的快捷改图分发包。
pause
exit /b 1

:bridge_failed
echo 本机剪贴板支持启动失败，请检查 Windows 是否允许运行 PowerShell 脚本。
pause
exit /b 1
