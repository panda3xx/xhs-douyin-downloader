@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 小红书无水印解析下载工具 (XHS Downloader)...
echo [提示] 使用网页界面期间请勿关闭此黑框窗口（最小化即可）！
echo.
node src\server.js --open
pause
