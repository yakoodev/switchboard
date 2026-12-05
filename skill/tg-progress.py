#!/usr/bin/env python3
"""Maintain ONE live-updating status message per topic (edited in place).

Usage:
  tg-progress.py --thread ID "Step 3/7: building…"   # creates or edits the status message
  tg-progress.py --thread ID --clear                 # forget it (next call starts fresh)
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    p = {"clear": "--clear" in argv}
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--thread":
            p["thread"] = argv[i + 1]; i += 2; continue
        if a != "--clear" and "text" not in p:
            p["text"] = a
        i += 1
    return C.run("/api/agent/progress", p)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
