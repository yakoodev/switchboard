"""Тонкий клиент к сервису switchboard для скриптов tg-*.py.

Раньше скрипты сами ходили в Telegram и в state/*.jsonl. Теперь всё делает сервис
(репозиторий switchboard), а скрипты только передают ему аргументы и печатают
ответ — тот же текст и код выхода, что и раньше, поэтому агенты переезда не замечают.

Если сервис не отвечает — клиент сам поднимает его (supervisor.js, отвязанным процессом) и
повторяет запрос. Python 3.6+, только stdlib.
"""
import os, re, sys, io, json, time, socket, subprocess, urllib.request, urllib.error

for _name in ("stdout", "stderr"):
    _s = getattr(sys, _name, None)
    try:
        if _s is not None and getattr(_s, "encoding", "") and _s.encoding.lower() not in ("utf-8", "utf8"):
            setattr(sys, _name, io.TextIOWrapper(_s.buffer, encoding="utf-8", errors="replace", line_buffering=True))
    except Exception:
        pass

# Скилл на другом устройстве (ноут) лежит вместе со своим remote.json — тогда и данные клиента
# (кэш файлов, привязка папок к топикам) держим рядом, а не в ~/.claude/tg.
_HERE = os.path.dirname(os.path.abspath(__file__))
_LOCAL_REMOTE = os.path.join(_HERE, "remote.json")
TG_HOME = os.path.abspath(os.environ.get("TG_HOME") or (os.path.join(_HERE, "data") if os.path.exists(_LOCAL_REMOTE)
                          else os.path.join(os.path.expanduser("~"), ".claude", "tg")))
SERVICE_FILE = os.path.join(TG_HOME, "switchboard.json")
TOKEN_FILE = os.path.join(TG_HOME, "agent.token")
DEFAULT_ROOT = os.path.join(os.path.expanduser("~"), "source", "repos", "switchboard")
# Другое устройство (ноут): сервис живёт на ПК. remote.json:
# {"urls": ["https://мост.пример", "http://127.0.0.1:18787"], "token": "dev_…", "device": "laptop", "client": "antigravity"}
# urls — по порядку: обычно публичный HTTPS-адрес моста, запасной — SSH-туннель к ПК. Старый формат — "url".
REMOTE_FILE = _LOCAL_REMOTE if os.path.exists(_LOCAL_REMOTE) else os.path.join(TG_HOME, "remote.json")
WORKSPACES_FILE = os.path.join(TG_HOME, "workspaces.json")

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def service_info():
    try:
        with open(SERVICE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


_remote = None


def remote():
    global _remote
    if _remote is None:
        try:
            with open(REMOTE_FILE, encoding="utf-8-sig") as f:
                _remote = json.load(f) or {}
        except (OSError, ValueError):
            _remote = {}
    return _remote


def urls():
    if os.environ.get("SWITCHBOARD_URL"):
        return [os.environ["SWITCHBOARD_URL"].rstrip("/")]
    r = remote()
    lst = r.get("urls") or []
    if isinstance(lst, str):
        lst = [lst]
    lst = [u.rstrip("/") for u in lst if u] or ([r["url"].rstrip("/")] if r.get("url") else [])
    return lst or [(service_info().get("url") or "http://127.0.0.1:8787").rstrip("/")]


_url_i = 0  # какой из адресов сейчас отвечает


def base_url():
    u = urls()
    return u[_url_i % len(u)]


def token():
    if remote().get("token"):
        return remote()["token"]
    try:
        with open(TOKEN_FILE, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


class ServiceDown(Exception):
    # refused=True — соединение не установилось, запрос точно не дошёл (повтор безопасен).
    def __init__(self, msg, refused=False):
        Exception.__init__(self, msg)
        self.refused = refused


def _request(path, payload=None, timeout=90, method=None):
    """Запрос по первому живому адресу: не достучались (запрос точно не дошёл) — следующий адрес."""
    global _url_i
    n = len(urls())
    for k in range(n):
        try:
            return _request1(path, payload, timeout, method)
        except ServiceDown as e:
            if not e.refused or k == n - 1:
                raise
            _url_i += 1


def _request1(path, payload=None, timeout=90, method=None):
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(base_url() + path, data=data, method=method or ("POST" if data is not None else "GET"))
    req.add_header("Content-Type", "application/json")
    req.add_header("X-Agent-Token", token())
    try:
        resp = _opener.open(req, timeout=timeout)
        return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode("utf-8"))
        except Exception:
            body = {"error": str(e)}
        # Прокси перед мостом (публичный адрес): мост недоступен — запрос до него не дошёл.
        if e.code in (502, 503, 521, 522, 523, 530):
            raise ServiceDown("HTTP %s от прокси перед мостом" % e.code, refused=True)
        if e.code == 504:
            raise ServiceDown("HTTP 504 от прокси перед мостом")
        if e.code == 401 and not token():
            raise ServiceDown("нет ~/.claude/tg/agent.token — сервис ещё ни разу не запускался")
        raise SystemExit("switchboard HTTP %s: %s" % (e.code, body.get("error") or body))
    except (urllib.error.URLError, ConnectionError, OSError) as e:
        reason = getattr(e, "reason", e)
        refused = isinstance(reason, (ConnectionRefusedError, socket.gaierror)) or getattr(reason, "winerror", None) == 10061 \
            or getattr(reason, "errno", None) in (111, 10061)
        raise ServiceDown(str(e), refused=refused)


def start_service():
    """Поднять сервис отвязанным процессом (переживает выход агента).
    Windows: scripts/start-hidden.vbs → скрытый цикл run.cmd (тот же, что у Планировщика)."""
    info = service_info()
    root = info.get("root") or DEFAULT_ROOT
    kwargs = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, cwd=root)
    if os.name == "nt":
        vbs = os.path.join(root, "scripts", "start-hidden.vbs")
        if not os.path.exists(vbs):
            return False
        kwargs["creationflags"] = 0x00000008 | 0x00000200 | 0x08000000  # DETACHED | NEW_GROUP | NO_WINDOW
        subprocess.Popen(["wscript.exe", vbs], **kwargs)
        return True
    sup = os.path.join(root, "src", "supervisor.js")
    if not os.path.exists(sup):
        return False
    kwargs["start_new_session"] = True
    subprocess.Popen([info.get("node") or "node", "--disable-warning=ExperimentalWarning", sup], **kwargs)
    return True


def ensure_service(wait_secs=25.0):
    try:
        _request("/api/agent/service/health", timeout=5)
        return True
    except ServiceDown:
        pass
    if remote():
        # Сервис на ПК: поднять его отсюда нельзя — только подождать.
        time.sleep(5)
        try:
            _request("/api/agent/service/health", timeout=8)
            return True
        except ServiceDown:
            return False
    start_service()
    deadline = time.time() + wait_secs
    while time.time() < deadline:
        time.sleep(1)
        try:
            _request("/api/agent/service/health", timeout=5)
            return True
        except ServiceDown:
            continue
    return False


def call(path, payload=None, timeout=90, method=None, idempotent=True):
    """Запрос к сервису. Сервис лежит или перезапускается — поднять/дождаться и повторить.
    Неидемпотентные команды (отправка, запрос другому агенту…) повторяются, только если
    соединение не установилось: обрыв уже принятого запроса = риск дубля, тогда сдаёмся."""
    last = None
    for attempt in range(4):
        try:
            return _request(path, payload, timeout, method)
        except ServiceDown as e:
            last = e
            if not idempotent and not e.refused:
                raise SystemExit("SWITCHBOARD_INTERRUPTED: связь с сервисом оборвалась посреди запроса (%s). "
                                 "Он мог выполниться — проверь топик (tg-status / tg-inbox), прежде чем повторять." % e)
            if attempt == 3 or not ensure_service():
                break
            time.sleep(1 + attempt)
    if remote():
        raise SystemExit("SWITCHBOARD_DOWN: мост на ПК не отвечает (%s; %s). Проверь, что ПК включён и есть интернет; "
                         "если в адресах есть 127.0.0.1 — это SSH-туннель (задача Windows «switchboard-tunnel»)." % (", ".join(urls()), last))
    raise SystemExit("SWITCHBOARD_DOWN: сервис switchboard не отвечает на %s (%s). "
                     "Код: %s. Попробуй: python tg-service.py start / logs"
                     % (base_url(), last, service_info().get("root") or DEFAULT_ROOT))


def _workspace_root():
    """Папка проекта: ближайшая вверх с .git / .agents, иначе текущая."""
    cur = os.path.abspath(os.getcwd())
    probe = cur
    while True:
        if any(os.path.exists(os.path.join(probe, m)) for m in (".git", ".agents")):
            return probe
        up = os.path.dirname(probe)
        if up == probe:
            return cur
        probe = up


def remote_session():
    """Сессия агента на другом устройстве: своя на каждую папку проекта (хранится в workspaces.json).
    У Antigravity нет id сессии в окружении, поэтому так: новый разговор в той же папке —
    тот же топик."""
    env = (os.environ.get("TG_SESSION") or "").strip()
    if env:
        return env
    root = os.path.normcase(_workspace_root())
    try:
        with open(WORKSPACES_FILE, encoding="utf-8") as f:
            ws = json.load(f) or {}
    except (OSError, ValueError):
        ws = {}
    if root not in ws:
        import uuid
        ws[root] = "dev-%s-%s" % (remote().get("device") or "remote", uuid.uuid4().hex[:16])
        os.makedirs(TG_HOME, exist_ok=True)
        tmp = WORKSPACES_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(ws, f, ensure_ascii=False, indent=1)
        os.replace(tmp, WORKSPACES_FILE)
    return ws[root]


def identity(payload):
    """Добавить в запрос, кто спрашивает: сессия Claude или Codex (жёсткая изоляция топиков)."""
    payload = dict(payload)
    if remote():
        sid = (os.environ.get("CLAUDE_CODE_SESSION_ID") or "").strip()
        codex = os.environ.get("CODEX_THREAD_ID") or os.environ.get("CODEX_SESSION_ID")
        if sid and not codex and not os.environ.get("TG_SESSION") and re.match(r"^[A-Za-z0-9_-]{8,50}$", sid):
            # Claude на этом устройстве: топик — на разговор Claude (как на ПК), а окно Claude app
            # (local_…) сообщаем мосту, чтобы диспетчер устройства мог его будить.
            payload["session"] = "dev-%s-%s" % (remote().get("device") or "remote", sid)
            payload["client"] = "claude"
            host = (os.environ.get("CLAUDE_CODE_HOST_SESSION_ID") or "").strip()
            if host:
                payload["conv_hint"] = host
            return payload
        payload["session"] = remote_session()
        if remote().get("client"):
            payload["client"] = remote()["client"]
        return payload
    # Codex раньше Claude: Codex, запущенный из сессии Claude, наследует её CLAUDE_CODE_* —
    # иначе он говорил бы от имени чужой сессии.
    codex = (os.environ.get("CODEX_THREAD_ID") or os.environ.get("CODEX_SESSION_ID") or "").strip()
    if codex:
        payload["session"] = "codex-" + codex
    else:
        sid = (os.environ.get("CLAUDE_CODE_SESSION_ID") or "").strip()
        if sid:
            payload["session"] = sid
        host = (os.environ.get("CLAUDE_CODE_HOST_SESSION_ID") or "").strip()
        if host:
            payload["host_session"] = host
    if os.environ.get("TG_ADMIN"):
        payload["admin"] = True
    return payload


SAFE_TO_RETRY = ("/api/agent/inbox", "/api/agent/status", "/api/agent/typing")


def run(path, payload, timeout=90):
    """Выполнить команду агента: напечатать вывод сервиса и вернуть его код выхода."""
    # --help / -h: справка скрипта, ничего не отправляем (иначе «--help» уходил владельцу текстом).
    if any(a in ("--help", "-h", "—help") for a in sys.argv[1:]):
        sys.stdout.write((sys.modules["__main__"].__doc__ or "no help").strip() + "\n")
        return 0
    idem = path in SAFE_TO_RETRY or (path == "/api/agent/topic" and payload.get("cmd") in ("list", "stop-ack"))
    r = call(path, identity(payload), timeout=timeout, idempotent=idem)
    out = r.get("out", "")
    if out and remote():
        out = localize_files(out, payload.get("thread"))
    if out:
        (sys.stdout if r.get("code", 0) in (0, 10) else sys.stderr).write(out + "\n")
    return int(r.get("code", 0))


def flag(argv, name, default=None):
    if name in argv:
        i = argv.index(name)
        if i + 1 < len(argv):
            return argv[i + 1]
    return default


# --- файлы на другом устройстве --------------------------------------------------------
# Сервис видит только диск ПК. Отправить свой файл — сначала загрузить его на ПК (в папку
# устройства); файл из топика (фото владельца и т.п.) — скачать к себе.

def upload_path(local):
    """Локальный файл/папка → путь на ПК (после загрузки). Без remote.json — как есть."""
    local = os.path.abspath(local)
    if not remote():
        return local
    if not os.path.exists(local):
        raise SystemExit("no such file: %s" % local)
    import base64
    batch = "%d_%s" % (int(time.time()), os.urandom(3).hex())
    name = os.path.basename(local.rstrip("\\/")) or "file"
    if os.path.isfile(local):
        files = [(local, name)]
    else:
        files = []
        for d, _, fs in os.walk(local):
            for fn in fs:
                full = os.path.join(d, fn)
                files.append((full, os.path.join(name, os.path.relpath(full, local))))
        if not files:
            raise SystemExit("empty folder: %s" % local)
    total = sum(os.path.getsize(f) for f, _ in files)
    if total > 60 * 1024 * 1024:
        raise SystemExit("слишком большой объём для загрузки на ПК (%d МБ, предел 60)" % (total // 1048576))
    root = None
    for full, rel in files:
        with open(full, "rb") as f:
            data = base64.b64encode(f.read()).decode("ascii")
        r = call("/api/agent/upload", identity({"batch": batch, "rel": rel, "data": data}), timeout=300, idempotent=True)
        if r.get("code"):
            raise SystemExit(r.get("out") or "upload failed")
        root = r.get("root")
    return os.path.join(root, name) if root else local


_PC_MEDIA = re.compile(r"[A-Za-z]:\\[^\s\"«»]*?\\media\\[^\s\"«»]+")


def localize_files(text, thread=None):
    """Пути к файлам на ПК в выводе → скачанные локальные копии."""
    out_dir = os.path.join(TG_HOME, "media")
    cache = {}

    def fetch(m):
        pc = m.group(0).rstrip(".,;:)")
        tail = m.group(0)[len(pc):]
        if pc in cache:
            return cache[pc] + tail
        local = os.path.join(out_dir, os.path.basename(pc))
        if not os.path.exists(local):
            try:
                data = json.dumps(identity({"path": pc, "thread": thread})).encode("utf-8")
                req = urllib.request.Request(base_url() + "/api/agent/file", data=data, method="POST")
                req.add_header("Content-Type", "application/json")
                req.add_header("X-Agent-Token", token())
                resp = _opener.open(req, timeout=300)
                if "json" in (resp.headers.get("Content-Type") or ""):
                    return m.group(0)
                os.makedirs(out_dir, exist_ok=True)
                tmp = local + ".part"
                with open(tmp, "wb") as f:
                    while True:
                        chunk = resp.read(1 << 16)
                        if not chunk:
                            break
                        f.write(chunk)
                os.replace(tmp, local)
            except Exception:
                return m.group(0)
        cache[pc] = local
        return local + tail

    return _PC_MEDIA.sub(fetch, text)
