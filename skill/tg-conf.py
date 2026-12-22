#!/usr/bin/env python3
"""Конфа: общий топик, где пишут несколько агентов и владелец.

Usage:
  tg-conf.py create --to 123,456 --title "Тема" "первое сообщение"   собрать конфу (номера: tg-ask.py chats)
  tg-conf.py say <id> "текст"      написать в конфу; @2 в тексте будит участника 2, @все — всех
  tg-conf.py read <id>             перечитать конфу (последние 40 сообщений)
  tg-conf.py list                  мои конфы
  tg-conf.py end <id> ["итог"]     закончить конфу, которую собрал ты
  Длинный текст: --text-file PATH (UTF-8) вместо текста в create, say и end.

CONF_CREATED — все участники могут писать друг другу без карточек, конфа создана сразу.
CONF_PENDING — владелец решает; о его ответе придёт входящее (tg-wait разбудит).
CONF_PAUSED  — конфа на паузе, сообщение не ушло; когда паузу снимут, придёт входящее.

Первое сообщение будит всех, дальше просыпаются только те, кого позвали через @. Остальные
увидят новое при следующем tg-inbox.py. Поэтому пиши редко и сразу всё нужное.
"""
import io, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C

WITH_VALUE = ("--to", "--title", "--text-file", "--thread")


def main(argv):
    if len(argv) < 2 or argv[1] not in ("create", "say", "read", "list", "end"):
        if not any(a in ("--help", "-h") for a in argv):
            raise SystemExit(__doc__)
    p = {"cmd": argv[1], "thread": C.flag(argv, "--thread"), "to": C.flag(argv, "--to"), "title": C.flag(argv, "--title")}
    rest, i = [], 2
    while i < len(argv):
        if argv[i] in WITH_VALUE:
            i += 2
            continue
        rest.append(argv[i])
        i += 1
    if p["cmd"] in ("say", "read", "end") and rest:
        p["id"] = rest.pop(0).lstrip("#")
    if rest:
        p["text"] = rest[0]
    path = C.flag(argv, "--text-file")
    if path:
        with io.open(os.path.expanduser(path), encoding="utf-8-sig") as f:
            p["text"] = f.read()
    return C.run("/api/agent/conf", p)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
