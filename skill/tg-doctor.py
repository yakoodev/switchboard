#!/usr/bin/env python3
"""Diagnose the whole setup in one shot (теперь — через сервис switchboard).

Usage: tg-doctor.py
exits 0 if no FAIL, else 1.
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    print("== tg-doctor (switchboard) ==")
    if not C.ensure_service():
        print("❌ сервис switchboard не отвечает на %s и не поднялся" % C.base_url())
        print("   код: %s · запуск вручную: node src/supervisor.js" % (C.service_info().get("root") or C.DEFAULT_ROOT))
        return 1
    print("✅ сервис switchboard отвечает на %s" % C.base_url())
    sys.argv = ["tg-service.py", "doctor"]
    import importlib.util
    spec = importlib.util.spec_from_file_location("tgservice", os.path.join(os.path.dirname(os.path.abspath(__file__)), "tg-service.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.main(["tg-service.py", "doctor"])


if __name__ == "__main__":
    sys.exit(main(sys.argv))
