#!/usr/bin/env python3
"""Управление сервисом switchboard — для агентов, которым надо разобраться, почему
телеграм-мост ведёт себя странно, и починить его.

Usage:
  tg-service.py status            здоровье: поллер, очередь исходящих, маршрут до TG, диспетчер
  tg-service.py logs [N] [--errors]   последние N строк лога (по умолчанию 80)
  tg-service.py doctor            полная диагностика (бот, чат, права, маршруты, поллер…)
  tg-service.py routes            маршруты до Telegram (прокси/туннель/напрямую) и их здоровье
  tg-service.py outbox            что застряло в исходящей очереди
  tg-service.py retry             повторить застрявшие отправки прямо сейчас
  tg-service.py restart           перезапустить сервис (через супервизор, ~2 с)
  tg-service.py start             поднять сервис, если он не запущен
  tg-service.py where             где код, база, логи, конфиг
  tg-service.py usage < plan.json сохранить лимиты плана (JSON ответа get_usage со stdin)

Код сервиса — репозиторий switchboard (где он: `tg-service.py where`). Поменял код → `tg-service.py restart`.
"""
import os, sys, json, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def ago(ts):
    if not ts:
        return "—"
    d = int(time.time() - ts)
    return "%ds назад" % d if d < 120 else "%dм назад" % (d // 60)


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "status"
    if cmd == "usage":
        raw = sys.stdin.buffer.read().decode("utf-8", "replace")
        r = C.call("/api/agent/usage", C.identity({"plan": raw}), timeout=15)
        print(r.get("out", ""))
        return int(r.get("code", 0))
    if cmd == "where":
        info = C.service_info()
        root = info.get("root") or C.DEFAULT_ROOT
        print("код:      %s" % root)
        print("url:      %s" % C.base_url())
        print("база:     %s" % os.path.join(C.TG_HOME, "switchboard.db"))
        print("лог:      %s" % os.path.join(C.TG_HOME, "switchboard.log"))
        print("stdout:   %s" % os.path.join(C.TG_HOME, "switchboard.stdout.log"))
        print("конфиг:   %s (TG_TOKEN, TG_SUPERGROUP_ID, TG_PROXY…)" % os.path.join(C.TG_HOME, "config.env"))
        print("пароль веба (первый запуск): %s" % os.path.join(C.TG_HOME, "admin-password.txt"))
        return 0
    if cmd == "start":
        ok = C.ensure_service()
        print("switchboard: %s" % ("работает" if ok else "НЕ поднялся — смотри tg-service.py where / stdout-лог"))
        return 0 if ok else 1
    if cmd == "status":
        h = C.call("/api/agent/service/health", timeout=15)
        p = h.get("poller", {})
        ob = h.get("outbox", {})
        d = h.get("dispatcher", {})
        print("switchboard %s pid=%s uptime=%ss" % (h.get("version"), h.get("pid"), h.get("uptime")))
        print("поллер: %s, последний ok %s%s" % ("работает" if p.get("running") else "ОСТАНОВЛЕН", ago(p.get("lastOk")),
                                               (" · ошибка: %s" % p["lastError"]) if p.get("lastError") else ""))
        print("маршрут до Telegram: %s" % (h.get("route") or "—"))
        print("исходящая очередь: %s ждут, %s не доставлено за сутки" % (ob.get("pending"), ob.get("failed24h")))
        print("диспетчер (▶ Запустить): %s" % ("на связи" if d.get("online") else "не на связи"))
        print("туннель: %s" % h.get("tunnel"))
        return 0
    if cmd == "logs":
        n = 80
        for a in argv[2:]:
            if a.isdigit():
                n = int(a)
        level = "&level=error" if "--errors" in argv else ""
        r = C.call("/api/agent/service/logs?n=%d%s" % (n, level), timeout=15)
        for l in r.get("logs", []):
            print("[%s] %-5s %s" % (time.strftime("%H:%M:%S", time.localtime(l["ts"])), l["level"].upper(), l["msg"]))
        return 0
    if cmd == "doctor":
        r = C.call("/api/agent/service/doctor", timeout=120)
        bad = 0
        for c in r.get("checks", []):
            mark = {"pass": "✅", "warn": "⚠️ ", "fail": "❌"}.get(c["level"], "  ")
            bad += c["level"] == "fail"
            print("%s %s" % (mark, c["msg"]))
        print("\n%s" % ("ALL GOOD ✅" if not bad else "%d problem(s) ❌" % bad))
        return 1 if bad else 0
    if cmd == "routes":
        r = C.call("/api/agent/service/routes", timeout=15)
        print("активный: %s" % r.get("active"))
        for x in r.get("routes", []):
            st = "ok %sмс" % x.get("latency") if x.get("ok") else ("ошибка: %s" % x.get("error") if x.get("ok") is False else "не проверялся")
            print("  %s %-28s %s  %s" % ("●" if x.get("enabled", True) else "○", x.get("label"), x.get("url") or "(напрямую)", st))
        return 0
    if cmd == "outbox":
        r = C.call("/api/agent/service/outbox", timeout=15)
        print(json.dumps(r.get("stats"), ensure_ascii=False))
        for j in r.get("pending", []):
            print("  #%s thread=%s %s попыток=%s ошибка=%s" % (j["id"], j["thread"], j["method"], j["attempts"], j.get("last_error")))
        return 0
    if cmd == "retry":
        C.call("/api/agent/service/retry", {}, timeout=15)
        print("повторяю застрявшие отправки")
        return 0
    if cmd == "restart":
        try:
            C.call("/api/agent/service/restart", {}, timeout=10)
        except SystemExit:
            pass
        time.sleep(3)
        ok = C.ensure_service()
        print("перезапущен" if ok else "не поднялся — смотри tg-service.py where (stdout-лог)")
        return 0 if ok else 1
    raise SystemExit(__doc__)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
