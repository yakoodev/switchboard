# tg — Telegram-режим для агентов Claude

Скрипты в этой папке — тонкие клиенты сервиса **switchboard**
(`{SWITCHBOARD}`). Как ими пользоваться — в `SKILL.md`.

- Сервис сам поднимается при первом вызове любого скрипта.
- Диагностика: `python tg-service.py status` / `doctor` / `logs`.
- Секреты и чат по-прежнему в `~/.claude/tg/config.env` (первичная настройка — `tg-setup.py`).
- Старая версия скилла (файловый спул + tg-daemon) лежит в `legacy/`.

Эти файлы ставятся из репозитория командой `node scripts/install-skill.js` — правь их там.
