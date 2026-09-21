@echo off
chcp 65001 >nul
title LuminaFlow
cd /d "%~dp0"

if not exist node_modules (
    echo 首次运行，正在安装依赖，请稍候...
    call pnpm install
    if errorlevel 1 (
        echo 依赖安装失败，请检查网络后重试。
        pause
        exit /b 1
    )
)

if not exist .env (
    echo 未找到 .env 配置文件！
    echo 请先复制 .env.example 为 .env 并填写真实配置（或运行 pnpm migrate:env 从旧 JSON 配置迁移）。
    pause
    exit /b 1
)

echo 正在启动 LuminaFlow（web + api + worker）...
echo 浏览器将自动打开 http://localhost:3000
echo 关闭本窗口即可停止服务。
start "" cmd /c "timeout /t 8 /nobreak >nul & start """" http://localhost:3000"
call pnpm dev
pause
