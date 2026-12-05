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


def _q(s):
    return '"%s"' % s  # всегда в кавычках: в Git Bash без них обратные слэши пути пропадут


def remote_main(cmd, argv):
    """Диспетчер на другом устройстве: будит сессии Claude app ЭТОГО устройства по заявкам моста."""
    py = "%s %s" % (_q(sys.executable), _q(os.path.abspath(__file__)))
    if cmd == "alive":
        r = C.call("/api/agent/device/alive", {"kind": "claude"}, timeout=20)
        print("DISPATCHER_ALIVE" if r.get("alive") else "DISPATCHER_NEEDED")
        return 0
    if cmd == "report":
        r = C.call("/api/agent/device/report", {"id": C.flag(argv, "--id"), "result": C.flag(argv, "--result", "")}, timeout=20)
        print("REPORTED" if r.get("ok") else "REPORT_IGNORED (заявка уже закрыта или чужая)")
        return 0
    max_min = 600.0
    for a in argv[2:]:
        try:
            max_min = float(a)
        except ValueError:
            pass
    deadline = time.time() + max_min * 60
    while time.time() < deadline:
        chunk = max(1, min(50, int(deadline - time.time())))
        try:
            r = C._request("/api/agent/device/wait", {"chunk": chunk, "kind": "claude"}, timeout=chunk + 30)
        except C.ServiceDown as e:
            sys.stderr.write("мост не отвечает (%s); жду\n" % e)
            time.sleep(15)
            continue
        wakes = r.get("wakes") or []
        if not wakes:
            continue
        n = 0
        out = ["WAKE_REQUESTS %d" % len(wakes), "=== ACTION REQUIRED NOW — do every step in order, one command per step ===", ""]
        for w in wakes:
            out.append("WAKE id=%s session_id=%s thread=%s" % (w.get("id"), w.get("conv"), w.get("thread")))
            out.append("MESSAGE: %s" % w.get("prompt"))
            n += 1
            out.append('STEP %d: SendMessage to="%s" with exactly the MESSAGE text above (ToolSearch "select:SendMessage" if the tool is deferred).' % (n, w.get("conv")))
            n += 1
            out.append('STEP %d: in the FOREGROUND run: %s report --id %s --result "<delivered|queued|error: reason — what SendMessage returned>"' % (n, py, w.get("id")))
            out.append("")
        out.append("LAST STEP: re-arm in the BACKGROUND (run_in_background: true), as its own separate command: %s wait" % py)
        out.append("Never put report and wait into one command. Never end your turn before the last step.")
        print("\n".join(out))
        return 0
    print("DISPATCH_WAIT_TIMEOUT (relaunch tg-dispatch.py wait)")
    return 2


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "wait"
    if C.remote():
        return remote_main(cmd, argv)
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
