#!/usr/bin/env python3
"""Send a message into a forum topic.

  * progress update (no --answers): just posts text into the topic.
  * answer (--answers SEQ[,SEQ]): threads the reply to those inbound messages, marks each
    answered (status bubble → ✅, 👌 on the user's message).

Usage: tg-send.py --thread ID "text" [--answers SEQ[,SEQ...]] [--plain|--html] [--no-reply]
                  [--file] [--buttons "Да|Нет|Стоп"]

Если Telegram временно недоступен, сообщение остаётся в очереди сервиса и уйдёт само
(в выводе будет «queued»).
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C

FLAGS = {"--html": "html", "--md": "md", "--plain": "plain", "--no-reply": "no_reply", "--file": "as_file"}


def main(argv):
    p = {"answers": []}
    text = None
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--thread":
            p["thread"] = argv[i + 1]; i += 2; continue
        if a == "--answers":
            p["answers"] += [int(t) for t in argv[i + 1].replace(",", " ").split()]
            i += 2; continue
        if a in FLAGS:
            p[FLAGS[a]] = True; i += 1; continue
        if a == "--buttons":
            p["buttons"] = [b.strip() for b in argv[i + 1].split("|") if b.strip()]
            i += 2; continue
        if text is None:
            text = a
        i += 1
    if text is None:
        raise SystemExit('usage: tg-send.py "text" [--thread ID] [--answers SEQ[,SEQ]] '
                         '[--html|--md] [--file] [--buttons "Да|Нет|Стоп"]')
    p["text"] = text
    return C.run("/api/agent/send", p, timeout=150)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
