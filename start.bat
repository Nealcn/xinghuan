@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo.
echo   AGENT 战术大屏 · 实时服务
echo   ----------------------------------------
where node >nul 2>nul || (echo   [错误] 没找到 node，请先安装 Node.js 18 以上版本 & pause & exit /b 1)
node server.js
echo.
echo   服务已停止。
pause
