#!/usr/bin/env python3
"""Make a "share" link for a whole folder (with subfolders) or for files — only when the owner asks.

Usage: tg-share.py --thread ID <folder or file> [more paths...] [--days N]
  The recipient opens the link without access to the panel: a list of files with previews,
  video in the player, every file downloadable, "download all" as one archive.
  The link lives 7 days by default (--days 1..30); at most 200 files.
  The link is posted in the topic with the "Forward" and "Revoke" buttons.
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C


def main(argv):
    p = {"paths": []}
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--thread":
            p["thread"] = argv[i + 1]; i += 2; continue
        if a == "--days":
            p["days"] = int(argv[i + 1]); i += 2; continue
        p["paths"].append(C.upload_path(a))
        i += 1
    if not p["paths"]:
        raise SystemExit("usage: tg-share.py <folder or file> [more...] [--thread ID] [--days N]")
    return C.run("/api/agent/share", p, timeout=90)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
