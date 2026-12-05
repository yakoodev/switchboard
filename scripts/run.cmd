@echo off
rem Цикл запуска switchboard: держит сервер живым (рестарт из админки = код 75, падение — тоже
rem перезапуск). Код 99 — порт уже занят другим экземпляром, выходим. Запускается скрыто через
rem start-hidden.vbs (Планировщик при входе в Windows, или tg-скрипты, если сервис лежит).
cd /d "%~dp0.."
:loop
node --disable-warning=ExperimentalWarning src\server.js >> "%USERPROFILE%\.claude\tg\switchboard.stdout.log" 2>&1
if %ERRORLEVEL%==99 exit /b 0
ping -n 3 127.0.0.1 >nul
goto loop
