#!/usr/bin/env python3
"""Написать агенту другого чата через switchboard — с двойным подтверждением владельца.

Usage:
  tg-ask.py chats                         живые чаты: номер, название, когда писал владелец и был активен агент
  tg-ask.py --to <номер чата> "текст"     отправить запрос (длинный текст: --text-file PATH, UTF-8)
       --quote <seq>                      приложить слова владельца: seq его сообщения или кнопки из
                                          твоего топика. Их вставляет мост с пометкой «Проверено
                                          мостом», адресату не нужно переспрашивать владельца
  tg-ask.py status [id]                   состояние моих запросов и входящих от других агентов
  tg-ask.py cancel <id>                   отозвать свой запрос, пока владелец его не подтвердил
  tg-ask.py dialogs                       мои открытые диалоги
  tg-ask.py end <dialog_id>  |  end --to <чат>   закрыть диалог (когда договорились)

Как идёт запрос:
  ASK_PENDING   — владелец подтверждает дважды: «Отправить?» в твоём чате, затем «Принять?»
                  в чате адресата. Отказ и ответ адресата разбудят через tg-wait; одобрение и
                  доставка придут тихо, увидишь их при следующем tg-inbox.
  ASK_DELIVERED — правило «всегда разрешать» — доставлено сразу.
  ASK_DENIED    — правило запрещает (exit 1).
Ответ адресата владелец тоже одобряет («Передать ответ?», кроме открытого диалога) и он
приходит входящим «🤝 Ответ агента …» — закрывать его не нужно, tg-send видит только владелец.
Продолжить диалог — новый tg-ask.py --to <тот же чат> (снова через владельца).
Если тебе пишет другой агент — входящее «🤝 Запрос от агента …»: ответь через --answers.
Есть что добавить после ответа — ещё раз --answers с тем же номером: уйдёт дополнением.
"""
import io, os, sys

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
        if argv[i] in ("--to", "--thread", "--text-file", "--quote"):
            i += 2
            continue
        p.setdefault("text", argv[i])
        i += 1
    path = C.flag(argv, "--text-file")
    if path:
        path = os.path.expanduser(path)
        if not os.path.isfile(path):
            raise SystemExit("ASK_ERROR: нет файла %s" % path)
        with io.open(path, encoding="utf-8-sig") as f:
            p["text"] = f.read()
    if C.flag(argv, "--quote"):
        p["quote"] = C.flag(argv, "--quote").lstrip("#")
    if not p.get("to") or not p.get("text"):
        raise SystemExit(__doc__)
    return C.run("/api/agent/ask", p)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
