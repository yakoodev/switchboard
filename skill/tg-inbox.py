#!/usr/bin/env python3
"""Render pending messages for this session's topic and mark them read (status bubble →
✍️ читаю). Always re-lists owed replies (read but not answered).

Usage: tg-inbox.py --thread ID [--peek] [--seq N]
  --peek  : render without marking read / advancing the cursor.
  --seq N : show message seq=N of your topic in full again (the owed list only shows a cut preview).
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    seq = C.flag(argv, "--seq")
    return C.run("/api/agent/inbox", {"thread": C.flag(argv, "--thread"), "peek": "--peek" in argv,
                                      "seq": int(seq) if seq else None})


if __name__ == "__main__":
    sys.exit(main(sys.argv))
