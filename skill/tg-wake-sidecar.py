#!/usr/bin/env python3
"""Сайдкар Antigravity на другом устройстве: будит агентов этого устройства по сообщениям из тг.

Antigravity держит его запущенным (~/.gemini/config/sidecars/switchboard-wake/sidecar.json) и
кладёт в PATH `agentapi`. Скрипт ждёт у моста на ПК заявки на побудку агентов своего устройства
и передаёт каждую в разговор агента: agentapi send-message <id разговора> <текст>.

Usage: tg-wake-sidecar.py          (работает вечно; лог — в stdout, его пишет Antigravity)
       tg-wake-sidecar.py --check  (есть ли agentapi и связь с мостом)
"""
import os, sys, time, shutil, subprocess

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def log(msg):
    sys.stdout.write("[%s] %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg))
    sys.stdout.flush()


def agentapi():
    return shutil.which("agentapi") or shutil.which("agentapi.exe") or shutil.which("agentapi.cmd")


def deliver(exe, w):
    try:
        p = subprocess.run([exe, "send-message", str(w["conv"]), w["prompt"]], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120,
                           creationflags=0x08000000 if os.name == "nt" else 0)
    except Exception as e:
        return "error: agentapi не запустился: %s" % e
    out = (p.stdout or b"").decode("utf-8", "replace").strip() + " " + (p.stderr or b"").decode("utf-8", "replace").strip()
    out = " ".join(out.split())[:300]
    return ("delivered" + (": " + out if out else "")) if p.returncode == 0 else "error: agentapi код %s: %s" % (p.returncode, out or "—")


def main(argv):
    exe = agentapi()
    if "--check" in argv:
        print("agentapi:", exe or "НЕ НАЙДЕН (он есть только внутри сайдкара Antigravity)")
        try:
            print("мост:", C._request("/api/agent/service/health", timeout=10))
        except Exception as e:
            print("мост: нет связи —", e)
        return 0
    if not C.remote():
        raise SystemExit("нет remote.json рядом со скриптом — это сайдкар для другого устройства")
    log("старт: устройство %s, мост %s, agentapi %s" % (C.remote().get("device"), C.base_url(), exe or "НЕ НАЙДЕН"))
    down = 0
    mtime = _mtime()
    while True:
        # Переустановка поменяла remote.json (адреса моста, ключ) — перечитываем без перезапуска.
        if _mtime() != mtime:
            mtime = _mtime()
            C._remote = None
            C._url_i = 0
            log("remote.json изменился: мост %s" % ", ".join(C.urls()))
        try:
            r = C._request("/api/agent/device/wait", {"chunk": 50}, timeout=80)
            if down:
                log("мост снова на связи")
            down = 0
        except C.ServiceDown as e:
            down += 1
            if down in (1, 10) or down % 60 == 0:
                log("мост не отвечает (%s) — ПК выключен, нет сети или туннель; жду" % e)
            time.sleep(15)
            continue
        except SystemExit as e:  # HTTP-ошибка (ключ отозван и т.п.)
            log(str(e))
            time.sleep(60)
            continue
        for w in r.get("wakes") or []:
            exe = exe or agentapi()
            result = deliver(exe, w) if exe else "error: agentapi не найден в PATH сайдкара"
            log("заявка #%s → разговор %s: %s" % (w.get("id"), w.get("conv"), result))
            try:
                C._request("/api/agent/device/report", {"id": w.get("id"), "result": result}, timeout=20)
            except Exception as e:
                log("не отчитался по #%s: %s" % (w.get("id"), e))


def _mtime():
    try:
        return os.path.getmtime(C.REMOTE_FILE)
    except OSError:
        return None


if __name__ == "__main__":
    sys.exit(main(sys.argv))
