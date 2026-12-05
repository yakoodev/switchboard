#!/usr/bin/env python3
"""Block until a new message arrives in this session's topic, then exit (waking the agent).

Пока скрипт ждёт, сервис видит, что агент «слушает» топик. Если агент закончил ход и не
перевзвёл ожидание, в веб-панели у топика появляется «▶ Запустить».
Также просыпается на /stop из группы или веба.

Usage: tg-wait.py --thread ID [max_minutes]
  prints  TG_MESSAGE_ARRIVED new=<seq> thread=<id>   and exits 0 on a new message
  prints  TG_WAIT_TIMEOUT thread=<id>                and exits 2 on timeout
"""
import os, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    thread = C.flag(argv, "--thread")
    max_min = 25.0
    for a in argv[1:]:
        try:
            max_min = float(a)
        except ValueError:
            pass
    deadline = time.time() + max_min * 60
    fails = 0
    while time.time() < deadline:
        chunk = max(1, min(50, int(deadline - time.time())))
        try:
            r = C.call("/api/agent/wait", C.identity({"thread": thread, "chunk": chunk, "stop_wake": True}),
                       timeout=chunk + 30)
        except SystemExit as e:
            # Сервис лёг и не поднялся — не висим молча.
            fails += 1
            if fails >= 3:
                print("TG_WAIT_NODAEMON thread=%s (%s)" % (thread or "", e))
                return 3
            time.sleep(5)
            continue
        fails = 0
        if r.get("code", 0) != 0:
            sys.stderr.write(r.get("out", "") + "\n")
            return r.get("code")
        thread = thread or r.get("thread")
        if r.get("state") == "arrived":
            print(r.get("out"))
            return 0
    print("TG_WAIT_TIMEOUT thread=%s (relaunch tg-wait)" % (thread or ""))
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
