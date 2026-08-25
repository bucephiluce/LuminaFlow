@echo off
chcp 65001 >nul
title LuminaFlow
cd /d "%~dp0"

if not exist node_modules (
    echo 首次运行，正在安装依赖，请稍候...
    call npm install
    if errorlevel 1 (
        echo 依赖安装失败，请检查网络后重试。
        pause
        exit /b 1
    )
)

echo 正在启动 LuminaFlow ...
echo 浏览器将自动打开 http://localhost:3000
echo 关闭本窗口即可停止服务。
start "" cmd /c "timeout /t 5 /nobreak >nul & start """" http://localhost:3000"
call npm run dev
pause
