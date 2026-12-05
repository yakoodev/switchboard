#!/usr/bin/env python3
"""Upload a photo / document / animation / video into a forum topic.

Usage: tg-photo.py --thread ID <path> [caption | --caption TEXT] [--doc] [--html] [--answers SEQ[,SEQ]] [--no-reply]
  --doc : send as a document (no recompression) instead of a photo.
  .gif → animation, .mp4/.mov → playable video (≤50 MB for bots).
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C

FLAGS = {"--doc": "as_doc", "--html": "html", "--md": "md", "--plain": "plain", "--no-reply": "no_reply"}


def main(argv):
    p = {"answers": []}
    path = None
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--thread":
            p["thread"] = argv[i + 1]; i += 2; continue
        if a in FLAGS:
            p[FLAGS[a]] = True; i += 1; continue
        if a == "--answers":
            p["answers"] += [int(t) for t in argv[i + 1].replace(",", " ").split()]
            i += 2; continue
        if a == "--caption":
            p["caption"] = argv[i + 1]; i += 2; continue
        if path is None:
            path = a
        elif "caption" not in p:
            p["caption"] = a
        i += 1
    if path is None:
        raise SystemExit("usage: tg-photo.py <path> [caption] [--thread ID] [--doc] [--html]")
    p["path"] = C.upload_path(path)
    return C.run("/api/agent/photo", p, timeout=200)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
