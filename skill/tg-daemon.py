#!/usr/bin/env python3
"""Совместимость: старого tg-daemon больше нет — getUpdates делает сервис switchboard.

Usage: tg-daemon.py [--run | --status | --stop]
  --run    : убедиться, что сервис запущен (поднять, если нет)
  --status : здоровье сервиса (как tg-service.py status)
  --stop   : сервис не останавливается отсюда — им пользуются все агенты; см. tg-service.py
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    mode = argv[1] if len(argv) > 1 else "--run"
    if mode == "--stop":
        print("tg-daemon больше не существует; сервис switchboard общий для всех агентов. "
              "Перезапуск: tg-service.py restart")
        return 0
    if mode == "--status":
        import subprocess
        return subprocess.call([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "tg-service.py"), "status"])
    ok = C.ensure_service()
    print("switchboard: %s" % ("ALIVE" if ok else "DOWN"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
