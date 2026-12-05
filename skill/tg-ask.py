#!/usr/bin/env python3
"""Написать агенту другого чата через switchboard — с двойным подтверждением владельца.

Usage:
  tg-ask.py chats                         живые чаты: номер, название, когда писал владелец и был активен агент
  tg-ask.py --to <номер чата> "текст"     отправить запрос
  tg-ask.py status [id]                   состояние моих запросов и входящих от других агентов
  tg-ask.py cancel <id>                   отозвать свой запрос, пока владелец его не подтвердил
  tg-ask.py dialogs                       мои открытые диалоги
  tg-ask.py end <dialog_id>  |  end --to <чат>   закрыть диалог (когда договорились)

Как идёт запрос:
  ASK_PENDING   — владелец подтверждает дважды: «Отправить?» в твоём чате, затем «Принять?»
                  в чате адресата. О каждом шаге тебе приходит входящее сообщение (tg-wait
                  будит), отвечать на эти уведомления не нужно.
  ASK_DELIVERED — правило «всегда разрешать» — доставлено сразу.
  ASK_DENIED    — правило запрещает (exit 1).
Ответ адресата владелец тоже одобряет («Передать ответ?», кроме открытого диалога) и он
приходит входящим «🤝 Ответ агента …» — закрой его как обычно (--answers).
Продолжить диалог — новый tg-ask.py --to <тот же чат> (снова через владельца).
Если тебе пишет другой агент — входящее «🤝 Запрос от агента …»: ответь через --answers.
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    if len(argv) > 1 and argv[1] in ("chats", "status", "list", "cancel", "dialogs", "end"):
        p = {"cmd": argv[1], "thread": C.flag(argv, "--thread"), "to": C.flag(argv, "--to")}
        if argv[1] != "chats" and len(argv) > 2 and argv[2].lstrip("#").isdigit():
            p["id"] = argv[2].lstrip("#")
        return C.run("/api/agent/ask", p)
    p = {"to": C.flag(argv, "--to"), "thread": C.flag(argv, "--thread")}
    i = 1
    while i < len(argv):
        if argv[i] in ("--to", "--thread"):
            i += 2
            continue
        p.setdefault("text", argv[i])
        i += 1
    if not p.get("to") or not p.get("text"):
        raise SystemExit(__doc__)
    return C.run("/api/agent/ask", p)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
