#!/usr/bin/env python3
"""Диспетчер «▶ Запустить» (используется скиллом /tg-dispatcher).

Usage:
  tg-dispatch.py alive
      Нужен ли диспетчер: DISPATCHER_ALIVE (уже работает другой — ничего не делать) или
      DISPATCHER_NEEDED. Без побочных эффектов.
  tg-dispatch.py wait [max_minutes]
      Ждёт заявки «разбуди агента». Пока ждёт — сервис считает диспетчер на связи.
      Печатает WAKE_REQUESTS N и блоки:
         WAKE id=<id> session_id=<local_…> thread=<id> title="…"
         MESSAGE: <текст, который надо отправить этой сессии>
      и выходит 0. По таймауту печатает DISPATCH_WAIT_TIMEOUT и выходит 2.
  tg-dispatch.py report --id <id> --result "delivered|queued|error: …"
      Сообщить сервису, чем кончилась отправка.
"""
import os, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "wait"
    if cmd == "alive":
        # Запуск по расписанию: DISPATCHER_ALIVE → диспетчер уже есть, сразу закончить.
        return C.run("/api/agent/dispatch/alive", {})
    if cmd == "report":
        return C.run("/api/agent/dispatch/report", {"id": C.flag(argv, "--id"), "result": C.flag(argv, "--result", "")})
    max_min = 600.0
    for a in argv[2:]:
        try:
            max_min = float(a)
        except ValueError:
            pass
    deadline = time.time() + max_min * 60
    while time.time() < deadline:
        chunk = max(1, min(50, int(deadline - time.time())))
        r = C.call("/api/agent/dispatch/wait", C.identity({"chunk": chunk}), timeout=chunk + 30)
        if r.get("code", 0) != 0:
            sys.stderr.write(r.get("out", "") + "\n")
            return r.get("code")
        if r.get("state") == "arrived":
            print(r.get("out"))
            return 0
    print("DISPATCH_WAIT_TIMEOUT (relaunch tg-dispatch.py wait)")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
