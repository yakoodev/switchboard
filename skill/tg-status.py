#!/usr/bin/env python3
"""Lifecycle summary for this session's topic: unread / pending(owed) / last activity.

Usage: tg-status.py --thread ID [--post]
  --post : also send the summary into the topic.
exits 10 if there is outstanding work (unread or pending) or a /stop request.
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    return C.run("/api/agent/status", {"thread": C.flag(argv, "--thread"), "post": "--post" in argv})


if __name__ == "__main__":
    sys.exit(main(sys.argv))
