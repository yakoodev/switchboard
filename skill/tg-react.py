#!/usr/bin/env python3
"""Set or clear the bot's emoji reaction on a message in a topic.

Usage: tg-react.py <emoji> --thread ID [--mid MID] [--clear] [--big]
  --mid : target message id; defaults to the topic's last user message.
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    p = {"clear": "--clear" in argv, "big": "--big" in argv}
    i = 1
    while i < len(argv):
        a = argv[i]
        if a in ("--thread", "--mid"):
            p[a[2:]] = argv[i + 1]; i += 2; continue
        if a not in ("--clear", "--big") and "emoji" not in p:
            p["emoji"] = a
        i += 1
    return C.run("/api/agent/react", p)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
