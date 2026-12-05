#!/usr/bin/env python3
"""Send a message into a forum topic.

  * progress update (no --answers): just posts text into the topic.
  * answer (--answers SEQ[,SEQ]): threads the reply to those inbound messages, marks each
    answered (status bubble → ✅, 👌 on the user's message).

Usage: tg-send.py --thread ID "text" [--answers SEQ[,SEQ...]] [--plain|--html] [--no-reply]
                  [--file] [--buttons "Да|Нет|Стоп"]
       tg-send.py --text-file PATH [...]   — текст сообщения из файла (UTF-8), не вложением

  --file   — сам ТЕКСТ уходит вложением message.txt (для длинных логов/диффов). Если вместо
             текста передан путь к существующему файлу: короткий .txt/.md уходит текстом,
             остальное — этим файлом (как tg-photo.py --doc). Путь к несуществующему файлу — ошибка.
  Отправить файл: tg-photo.py <путь> [--doc].

Если Telegram временно недоступен, сообщение остаётся в очереди сервиса и уйдёт само
(в выводе будет «queued»).
"""
import os, re, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sbclient as C

FLAGS = {"--html": "html", "--md": "md", "--plain": "plain", "--no-reply": "no_reply", "--file": "as_file"}
TEXT_EXT = (".txt", ".md")
TEXT_MAX = 3500
# Одна строка, похожая на путь к файлу: C:\…, C:/…, /…, ~/…, .\… — и с расширением.
PATH_RE = re.compile(r'^(?:[A-Za-z]:[\\/]|[\\/]|~[\\/]|\.{1,2}[\\/])[^\r\n<>|"*?]*\.[A-Za-z0-9]{1,8}$')


def read_text(path):
    with open(path, encoding="utf-8-sig", errors="replace") as f:
        return f.read()


def main(argv):
    p = {"answers": []}
    text = None
    text_file = None
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--thread":
            p["thread"] = argv[i + 1]; i += 2; continue
        if a == "--answers":
            p["answers"] += [int(t) for t in argv[i + 1].replace(",", " ").split()]
            i += 2; continue
        if a in FLAGS:
            p[FLAGS[a]] = True; i += 1; continue
        if a == "--buttons":
            p["buttons"] = [b.strip() for b in argv[i + 1].split("|") if b.strip()]
            i += 2; continue
        if a == "--text-file":
            text_file = argv[i + 1]; i += 2; continue
        if text is None:
            text = a
        i += 1
    if text_file:
        if not os.path.isfile(os.path.expanduser(text_file)):
            raise SystemExit("send failed: нет файла %s" % text_file)
        text = read_text(os.path.expanduser(text_file))
    if text is None:
        raise SystemExit('usage: tg-send.py "text" [--thread ID] [--answers SEQ[,SEQ]] '
                         '[--html|--md] [--file] [--text-file PATH] [--buttons "Да|Нет|Стоп"]')

    # --file с путём вместо текста: раньше уходил message.txt с самим путём внутри.
    cand = text.strip().strip('"').strip("'")
    if p.get("as_file") and PATH_RE.match(cand):
        path = os.path.expanduser(cand)
        if not os.path.isfile(path):
            raise SystemExit("send failed: файла %s нет. --file шлёт вложением сам ТЕКСТ; текст из файла — "
                             "--text-file <путь>, отправить файл — tg-photo.py <путь> --doc" % cand)
        if path.lower().endswith(TEXT_EXT) and os.path.getsize(path) <= TEXT_MAX * 4:
            body = read_text(path)
            if len(body) <= TEXT_MAX and body.strip():
                p.pop("as_file")
                p["text"] = body
                return C.run("/api/agent/send", p, timeout=150)
        q = {k: p[k] for k in ("thread", "answers", "no_reply") if k in p}
        q["as_doc"] = True
        q["path"] = C.upload_path(path)
        return C.run("/api/agent/photo", q, timeout=200)
    p["text"] = text
    return C.run("/api/agent/send", p, timeout=150)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
