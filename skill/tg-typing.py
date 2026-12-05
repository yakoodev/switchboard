#!/usr/bin/env python3
"""Show a chat action ("typing…") in a topic; --for keeps it alive by re-sending every 4s.

Usage: tg-typing.py --thread ID [--action typing] [--for SECONDS]
"""
import os, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    thread = C.flag(argv, "--thread")
    action = C.flag(argv, "--action", "typing")
    secs = float(C.flag(argv, "--for", "0"))
    deadline = time.time() + secs
    while True:
        r = C.call("/api/agent/typing", C.identity({"thread": thread, "action": action}), timeout=30)
        if r.get("code", 0) != 0:
            sys.stderr.write(r.get("out", "") + "\n")
            return r.get("code")
        if r.get("out", "ok") != "ok":
            print(r.get("out"))
        if secs <= 0 or time.time() >= deadline:
            break
        time.sleep(4)
    print("typing(%s) done thread=%s (%ss)" % (action, thread or "", secs))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
