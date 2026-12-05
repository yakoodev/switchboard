#!/usr/bin/env python3
"""Manage forum topics in the configured supergroup. Each /tg conversation owns one topic.

Usage:
  tg-topic.py create --name "repo: task" [--cwd PATH]   -> prints THREAD_ID=<id>
  tg-topic.py close  --thread ID
  tg-topic.py reopen --thread ID
  tg-topic.py rename --thread ID --name "new name"
  tg-topic.py status --thread ID --state working|waiting|blocked|done   (dashboard prefix)
  tg-topic.py stop-ack --thread ID    (clear a /stop request after wrapping up)
  tg-topic.py list
  tg-topic.py conv <conversation id>   (Antigravity on another device: lets the bridge wake you)

(Тонкий клиент сервиса switchboard — поведение и вывод прежние.)
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    if len(argv) < 2:
        raise SystemExit(__doc__)
    payload = {"cmd": argv[1], "thread": C.flag(argv, "--thread"), "name": C.flag(argv, "--name"),
               "state": C.flag(argv, "--state"), "cwd": C.flag(argv, "--cwd", os.getcwd())}
    if argv[1] == "conv":
        payload["conv"] = C.flag(argv, "--conv") or (argv[2] if len(argv) > 2 and not argv[2].startswith("--") else None)
    return C.run("/api/agent/topic", payload)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
