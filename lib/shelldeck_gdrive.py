#!/usr/bin/env python3
# shelldeck_gdrive.py: mantém o Google Drive em uma pasta local sincronizada nos dois sentidos.
#
# Baseado no motor mako-gdrive (rclone bisync + serviço systemd de usuário).
# Arquivos gerenciados:
#   ~/.config/shelldeck/gdrive/settings.json  remote, pasta local, pastas mantidas offline, poll
#   ~/.config/shelldeck/gdrive/filters.txt    filtros rclone gerados a partir do settings.json
#   ~/.cache/shelldeck/gdrive/status.json     estado lido pelo ShellDeck (state, last_sync,
#                                             kept, online_only, downloading, error)
#
# Pastas ficam ou mantidas neste computador ("kept") ou apenas online ("online_only").
# Uma pasta apenas online é um placeholder vazio local excluído pelos filtros do bisync.
# Google Docs, Sheets e Slides chegam como arquivos .link.html leves que abrem no navegador.
#
# Uso: shelldeck_gdrive.py COMMAND [ARGS]
#   setup                autentica no navegador (se necessário), sincroniza e inicia o serviço
#   reconnect            refaz o login OAuth no navegador (quando o token expira ou troca conta)
#   daemon               serviço em segundo plano (Gio.FileMonitor + intervalo de poll)
#   sync                 sincroniza agora (acorda o serviço, ou executa diretamente)
#   status               imprime status.json enriquecido com rclone_installed e connected
#   keep PATH...         mantém estas pastas disponíveis offline neste computador
#   online-only PATH...  libera espaço local após enviar alterações com segurança ao Drive
#   url PATH             imprime o link web do Google Drive para PATH
#   open PATH            abre PATH em drive.google.com
#   share PATH           gera/imprime link compartilhável do Drive para PATH
#   set-folder PATH      define a pasta local de sincronização
#   set-remote NAME      define o nome do remote rclone
#   set-poll SECONDS     define o intervalo de verificação em segundos
#   disconnect           para e desativa o serviço (arquivos locais permanecem intactos)
#
# SPDX-License-Identifier: GPL-3.0-or-later

import fcntl
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote, unquote

CONFIG_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "shelldeck", "gdrive")
CACHE_DIR = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "shelldeck", "gdrive")
SETTINGS = os.path.join(CONFIG_DIR, "settings.json")
FILTERS = os.path.join(CONFIG_DIR, "filters.txt")
STATUS = os.path.join(CACHE_DIR, "status.json")
PIDFILE = os.path.join(CACHE_DIR, "daemon.pid")
LOCKFILE = os.path.join(CACHE_DIR, "sync.lock")
SETUP_LOCKFILE = os.path.join(CACHE_DIR, "setup.lock")
LOG = os.path.join(CACHE_DIR, "sync.log")
WORKDIR = os.path.join(CACHE_DIR, "bisync")
UNIT = "shelldeck-gdrive.service"
BOOKMARKS = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "gtk-3.0", "bookmarks")
ICON_NAME = "shelldeck-google-drive-symbolic"
ICON_SRC = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "assets", "google-drive-symbolic.svg")
ICON_DST = os.path.expanduser("~/.local/share/icons/hicolor/symbolic/places/%s.svg" % ICON_NAME)

DEFAULT_POLL_SECONDS = 120   # frequência de verificação no Drive
SETTLE_SECONDS = 8           # tempo de espera após alteração local antes de sincronizar
RETRY_SECONDS = 60           # intervalo de nova tentativa após erro ou offline

DEFAULTS = {
    "remote": "gdrive",
    "folder": os.path.expanduser("~/Google Drive"),
    "kept": [],
    "poll_seconds": DEFAULT_POLL_SECONDS,
}


# --------------------------------------------------------------- básicos


def die(message, code=1):
    print("shelldeck-gdrive: " + message, file=sys.stderr)
    sys.exit(code)


def find_rclone():
    found = shutil.which("rclone")
    if found:
        return found
    for candidate in (os.path.expanduser("~/.local/bin/rclone"), "/usr/local/bin/rclone", "/usr/bin/rclone"):
        if os.access(candidate, os.X_OK):
            return candidate
    return None


def rclone_path():
    found = find_rclone()
    if found:
        return found
    die("rclone não está instalado (instale com: sudo dnf install rclone)", 3)


def load_settings():
    settings = dict(DEFAULTS)
    try:
        with open(SETTINGS) as f:
            settings.update(json.load(f))
    except (FileNotFoundError, ValueError):
        pass
    settings["folder"] = os.path.expanduser(settings.get("folder") or DEFAULTS["folder"])
    settings["remote"] = (settings.get("remote") or DEFAULTS["remote"]).strip() or "gdrive"
    settings["kept"] = sorted(set(clean_rel(p) for p in settings.get("kept", []) if clean_rel(p)))
    try:
        poll = int(settings.get("poll_seconds", DEFAULT_POLL_SECONDS))
    except (TypeError, ValueError):
        poll = DEFAULT_POLL_SECONDS
    settings["poll_seconds"] = max(30, min(3600, poll))
    return settings


def write_atomic(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp-")
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(tmp, path)


def save_settings(settings):
    write_atomic(SETTINGS, json.dumps(settings, indent=2) + "\n")


def clean_rel(path):
    return "/".join(part for part in path.split("/") if part not in ("", "."))


def remote_path(settings, rel=""):
    rel = clean_rel(rel)
    return settings["remote"] + ":" + rel


def rel_of(settings, path):
    """Caminho relativo ao Drive a partir de um caminho local (ou já relativo)."""
    folder = os.path.realpath(settings["folder"])
    full = os.path.realpath(os.path.expanduser(path))
    if full == folder:
        return ""
    if full.startswith(folder + os.sep):
        return clean_rel(full[len(folder) + 1:])
    if not os.path.isabs(path):
        return clean_rel(path)
    die("%s não está dentro de %s" % (path, settings["folder"]), 2)


def rclone(settings, *args, check=True, capture=True):
    cmd = [rclone_path(), *args]
    result = subprocess.run(cmd, capture_output=capture, text=True)
    if check and result.returncode != 0:
        message = (result.stderr or "").strip().splitlines()
        die(message[-1] if message else "rclone falhou", 4)
    return result


def remote_configured(settings):
    rc = find_rclone()
    if not rc:
        return False
    result = subprocess.run([rc, "listremotes"], capture_output=True, text=True)
    return (settings["remote"] + ":") in result.stdout.split()


# --------------------------------------------------------------- status


def read_status():
    try:
        with open(STATUS) as f:
            return json.load(f)
    except (FileNotFoundError, ValueError):
        return {}


def full_status():
    settings = load_settings()
    st = read_status()
    rc = find_rclone()
    configured = remote_configured(settings) if rc else False
    pid = daemon_pid()
    st.setdefault("state", "setup" if not configured else ("idle" if pid else "stopped"))
    st.setdefault("message", "")
    st["folder"] = settings["folder"]
    st["remote"] = settings["remote"]
    st["kept"] = settings["kept"]
    st["poll_seconds"] = settings["poll_seconds"]
    st.setdefault("online_only", [])
    st.setdefault("downloading", [])
    st["rclone_installed"] = bool(rc)
    st["remote_configured"] = bool(configured)
    st["daemon_running"] = bool(pid)
    st["nautilus_pinned"] = nautilus_is_pinned(settings["folder"])
    st["log_path"] = LOG
    if st.get("auth_expired") is None:
        st["auth_expired"] = False
        if st.get("state") == "error" and os.path.isfile(LOG):
            try:
                size = os.path.getsize(LOG)
                tail = read_log_since(max(0, size - 4096))
                if not is_offline_error(tail) and is_auth_error(tail):
                    st["auth_expired"] = True
                    st["message"] = "Sessão do Google expirada — clique em Reconectar conta"
            except OSError:
                pass
    return st


# ------------------------------------------------------ Nautilus sidebar


def _folder_uri(folder):
    return "file://" + quote(os.path.realpath(os.path.expanduser(folder)), safe="/")


def _install_symbolic_icon():
    if not os.path.isfile(ICON_SRC):
        return False
    os.makedirs(os.path.dirname(ICON_DST), exist_ok=True)
    shutil.copy2(ICON_SRC, ICON_DST)
    hicolor = os.path.expanduser("~/.local/share/icons/hicolor")
    cache_tool = shutil.which("gtk-update-icon-cache") or shutil.which("gtk4-update-icon-cache")
    if cache_tool:
        subprocess.run([cache_tool, "-f", "-t", hicolor], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    return True


def _apply_folder_icon(folder):
    os.makedirs(folder, exist_ok=True)
    _install_symbolic_icon()
    gio = shutil.which("gio")
    if gio:
        subprocess.run([gio, "set", "-t", "string", folder, "metadata::custom-icon-name", ICON_NAME],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)


def _read_bookmarks():
    try:
        with open(BOOKMARKS) as f:
            return f.read().splitlines()
    except FileNotFoundError:
        return []


def nautilus_is_pinned(folder):
    target = os.path.realpath(os.path.expanduser(folder))
    for line in _read_bookmarks():
        uri = (line.strip().split(" ", 1)[0]) if line.strip() else ""
        if uri.startswith("file://"):
            p = os.path.realpath(unquote(uri[7:]))
            if p == target:
                return True
    return False


def nautilus_pin(folder, label="Google Drive"):
    folder = os.path.expanduser(folder)
    _apply_folder_icon(folder)
    uri = _folder_uri(folder)
    target = os.path.realpath(folder)
    lines = _read_bookmarks()
    out = []
    replaced = False
    for line in lines:
        cur_uri = (line.strip().split(" ", 1)[0]) if line.strip() else ""
        if cur_uri.startswith("file://") and os.path.realpath(unquote(cur_uri[7:])) == target:
            if not replaced:
                out.append("%s %s" % (uri, label))
                replaced = True
            continue
        out.append(line)
    if not replaced:
        out.append("%s %s" % (uri, label))
    write_atomic(BOOKMARKS, "\n".join(out) + "\n")


def nautilus_unpin(folder):
    target = os.path.realpath(os.path.expanduser(folder))
    lines = _read_bookmarks()
    out = []
    for line in lines:
        cur_uri = (line.strip().split(" ", 1)[0]) if line.strip() else ""
        if cur_uri.startswith("file://") and os.path.realpath(unquote(cur_uri[7:])) == target:
            continue
        out.append(line)
    write_atomic(BOOKMARKS, ("\n".join(out) + "\n") if out else "")


def write_status(settings, state, message="", **extra):
    status = read_status()
    status.update({
        "state": state,          # setup, idle, syncing, offline, error, stopped
        "message": message,
        "folder": settings["folder"],
        "remote": settings["remote"],
        "kept": settings["kept"],
        "poll_seconds": settings["poll_seconds"],
        "online_only": status.get("online_only", []),
        "updated": int(time.time()),
    })
    status.update(extra)
    write_atomic(STATUS, json.dumps(status, indent=2) + "\n")


# ------------------------------------------------------ kept e filtros


def ancestors(rel):
    parts = rel.split("/")
    return ["/".join(parts[:i]) for i in range(len(parts))]  # "" primeiro


def escape_glob(path):
    out = []
    for ch in path:
        if ch in "*?[]{}\\":
            out.append("\\" + ch)
        else:
            out.append(ch)
    return "".join(out)


def make_filters(settings):
    """Arquivos na raiz são sempre mantidos; cada pasta 'kept' com todo seu conteúdo
    e os arquivos soltos nas pastas intermediárias até ela."""
    lines = [
        "# Gerado por shelldeck_gdrive.py a partir de settings.json; edições são sobrescritas.",
        "- .Trash-*/**",
        "- .~lock.*#",
        "- *.part",
        "- .goutputstream-*",
    ]
    containers = set()
    for kept in settings["kept"]:
        containers.update(ancestors(kept))
    for container in sorted(containers):
        lines.append("+ /%s*" % (escape_glob(container) + "/" if container else ""))
    for kept in settings["kept"]:
        lines.append("+ /%s/**" % escape_glob(kept))
    if not settings["kept"]:
        lines.append("+ /*")
    lines.append("- **")
    text = "\n".join(lines) + "\n"
    try:
        with open(FILTERS) as f:
            if f.read() == text:
                return False
    except FileNotFoundError:
        pass
    write_atomic(FILTERS, text)
    return True


def is_kept(settings, rel):
    for kept in settings["kept"]:
        if rel == kept or rel.startswith(kept + "/"):
            return True
    return False


def refresh_placeholders(settings):
    """Cria pastas locais vazias (placeholders) para pastas do Drive que estão apenas online."""
    folder = settings["folder"]
    containers = {""}
    for kept in settings["kept"]:
        containers.update(ancestors(kept))
    online = []
    for container in sorted(containers):
        result = rclone(settings, "lsf", "--dirs-only", remote_path(settings, container), check=False)
        if result.returncode != 0:
            continue
        for line in result.stdout.splitlines():
            name = line.rstrip("/")
            if not name:
                continue
            rel = clean_rel(container + "/" + name)
            if is_kept(settings, rel) or rel in containers:
                continue
            online.append(rel)
            os.makedirs(os.path.join(folder, rel), exist_ok=True)
    status = read_status()
    status["online_only"] = sorted(online)
    write_atomic(STATUS, json.dumps(status, indent=2) + "\n")
    return online


# --------------------------------------------------------------- sincronização


def bisync_args(settings, resync=False):
    args = [
        "bisync", remote_path(settings), settings["folder"],
        "--workdir", WORKDIR,
        "--filters-file", FILTERS,
        "--create-empty-src-dirs",
        "--compare", "size,modtime",
        "--conflict-resolve", "newer",
        "--conflict-loser", "num",
        "--resilient", "--recover",
        "--max-lock", "2m",
        "--drive-export-formats", "link.html",
        "--drive-skip-shortcuts",
        "--log-file", LOG, "--log-level", "INFO",
        "--stats", "0",
    ]
    if resync:
        args += ["--resync", "--resync-mode", "newer"]
    return args


OFFLINE_HINTS = ("no such host", "dial tcp", "network is unreachable", "connection refused",
                 "i/o timeout", "tls handshake timeout", "temporary failure in name resolution")

AUTH_ERROR_HINTS = (
    "invalid_grant",
    "token has been expired or revoked",
    "token expired",
    "unauthorized_client",
    "invalid_client",
)


def read_log_since(offset):
    try:
        with open(LOG, "r", errors="replace") as f:
            f.seek(0, os.SEEK_END)
            end = f.tell()
            if end <= offset:
                return ""
            start = max(offset, end - 65536)
            f.seek(start)
            return f.read(65536)
    except OSError:
        return ""


def is_offline_error(text):
    low = (text or "").lower()
    return any(h in low for h in OFFLINE_HINTS)


def is_auth_error(text):
    low = (text or "").lower()
    return any(h in low for h in AUTH_ERROR_HINTS)


def needs_resync(stderr):
    text = (stderr or "").lower()
    return "--resync" in text or "must run --resync" in text or "cannot find prior" in text


def last_error(stderr):
    lines = [l for l in (stderr or "").splitlines() if "CRITICAL" in l or "ERROR" in l or "NOTICE" in l or "Failed" in l]
    if not lines:
        lines = (stderr or "").strip().splitlines()
    line = lines[-1] if lines else "Falha na sincronização"
    return line.split(": ", 1)[-1][:300] if ("ERROR" in line or "CRITICAL" in line) else line[:300]


def sync_once(settings, resync=False):
    """Executa um ciclo de rclone bisync sob lock exclusivo. Retorna o estado final."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    os.makedirs(settings["folder"], exist_ok=True)
    with open(LOCKFILE, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        settings = load_settings()
        if make_filters(settings):
            resync = True     # bisync exige --resync quando os filtros mudam
        if not os.path.isdir(WORKDIR) or not any(n.endswith(".lst") for n in os.listdir(WORKDIR)):
            resync = True
        log_pos = os.path.getsize(LOG) if os.path.isfile(LOG) else 0
        write_status(settings, "syncing", "Sincronizando…", auth_expired=False)
        result = rclone(settings, *bisync_args(settings, resync), check=False)
        diag = (result.stderr or "") + "\n" + read_log_since(log_pos)
        if result.returncode != 0 and not resync and needs_resync(diag):
            log_pos = os.path.getsize(LOG) if os.path.isfile(LOG) else 0
            result = rclone(settings, *bisync_args(settings, True), check=False)
            diag = (result.stderr or "") + "\n" + read_log_since(log_pos)
        try:
            refresh_placeholders(settings)
        except SystemExit:
            pass
        if result.returncode == 0:
            write_status(settings, "idle", "", last_sync=int(time.time()), downloading=[], auth_expired=False)
            return "idle"
        if is_offline_error(diag):
            write_status(settings, "offline", last_error(diag), auth_expired=False)
            return "offline"
        if is_auth_error(diag):
            write_status(settings, "error", "Sessão do Google expirada — clique em Reconectar conta", auth_expired=True)
            return "error"
        write_status(settings, "error", last_error(diag), auth_expired=False)
        return "error"


# ---------------------------------------------------------------- daemon


class Watcher:
    """Detecção leve de alterações locais via Gio.FileMonitor nas pastas mantidas offline."""

    def __init__(self, settings, on_change):
        from gi.repository import Gio
        self.Gio = Gio
        self.settings = settings
        self.on_change = on_change
        self.monitors = {}

    def rescan(self):
        folder = self.settings["folder"]
        status = read_status()
        skip = set(status.get("online_only", []))
        wanted = set()
        for root, dirs, _files in os.walk(folder):
            rel = clean_rel(os.path.relpath(root, folder)) if root != folder else ""
            dirs[:] = [d for d in dirs if clean_rel(rel + "/" + d) not in skip and not d.startswith(".Trash-")]
            wanted.add(root)
        for path in list(self.monitors):
            if path not in wanted:
                self.monitors.pop(path).cancel()
        for path in wanted:
            if path in self.monitors:
                continue
            try:
                monitor = self.Gio.File.new_for_path(path).monitor_directory(
                    self.Gio.FileMonitorFlags.WATCH_MOVES, None)
            except Exception:
                continue
            monitor.connect("changed", self.changed)
            self.monitors[path] = monitor

    def changed(self, _monitor, file, _other, event):
        E = self.Gio.FileMonitorEvent
        if event in (E.ATTRIBUTE_CHANGED, E.PRE_UNMOUNT, E.UNMOUNTED):
            return
        name = file.get_basename() or ""
        if name.startswith(".goutputstream-") or name.endswith(".part") or name.startswith(".~lock."):
            return
        self.on_change()


def daemon():
    import warnings
    warnings.filterwarnings("ignore", category=DeprecationWarning)
    from gi.repository import GLib

    settings = load_settings()
    if not remote_configured(settings):
        write_status(settings, "setup", "Não conectado")
        die("remote %s: não está configurado; execute setup primeiro" % settings["remote"], 5)
    os.makedirs(CACHE_DIR, exist_ok=True)
    write_atomic(PIDFILE, str(os.getpid()))

    loop = GLib.MainLoop()
    state = {"timer": 0, "syncing": False, "again": False}

    def schedule(seconds):
        if state["timer"]:
            GLib.source_remove(state["timer"])
        state["timer"] = GLib.timeout_add_seconds(seconds, run)

    def run():
        state["timer"] = 0
        state["syncing"] = True
        state["again"] = False
        current = load_settings()
        watcher.settings = current
        ended = sync_once(current)
        watcher.rescan()
        state["syncing"] = False
        while GLib.MainContext.default().iteration(False):
            pass
        state["again"] = False
        poll = current.get("poll_seconds", DEFAULT_POLL_SECONDS)
        schedule(RETRY_SECONDS if ended in ("offline", "error") else poll)
        return False

    def local_change():
        if state["syncing"]:
            state["again"] = True
            return
        schedule(SETTLE_SECONDS)

    def sync_now():
        schedule(1)
        return True

    watcher = Watcher(settings, local_change)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR1, sync_now)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, lambda: (loop.quit(), False)[1])
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, lambda: (loop.quit(), False)[1])
    schedule(1)
    try:
        loop.run()
    finally:
        write_status(load_settings(), "stopped", "")
        try:
            os.unlink(PIDFILE)
        except FileNotFoundError:
            pass


def daemon_pid():
    try:
        with open(PIDFILE) as f:
            pid = int(f.read().strip())
        os.kill(pid, 0)
        return pid
    except (FileNotFoundError, ValueError, ProcessLookupError, PermissionError):
        return None


def poke():
    """Solicita ao serviço que sincronize agora; retorna False se não estiver rodando."""
    pid = daemon_pid()
    if pid is None:
        return False
    os.kill(pid, signal.SIGUSR1)
    return True


# ---------------------------------------------------------------- setup


UNIT_TEXT = """[Unit]
Description=ShellDeck Google Drive sync
After=network-online.target

[Service]
ExecStart=/usr/bin/python3 %s daemon
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
"""


def install_service():
    unit_dir = os.path.expanduser("~/.config/systemd/user")
    os.makedirs(unit_dir, exist_ok=True)
    me = os.path.realpath(sys.argv[0])
    write_atomic(os.path.join(unit_dir, UNIT), UNIT_TEXT % me)
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=False)
    subprocess.run(["systemctl", "--user", "enable", "--now", UNIT], check=False)
    subprocess.run(["systemctl", "--user", "restart", UNIT], check=False)


def _terminate_proc(proc):
    try:
        proc.terminate()
        proc.wait(timeout=3)
    except Exception:
        try:
            proc.kill()
            proc.wait(timeout=2)
        except Exception:
            pass


def _run_oauth_cmd(cmd, timeout=300):
    """Executa comando OAuth do rclone encerrando o filho caso o helper receba SIGTERM/SIGINT."""
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def _on_term(_sig, _frame):
        _terminate_proc(proc)
        sys.exit(143)

    prev_term = signal.signal(signal.SIGTERM, _on_term)
    prev_int = signal.signal(signal.SIGINT, _on_term)
    try:
        out, err = proc.communicate(timeout=timeout)
        return proc.returncode, out, err
    except subprocess.TimeoutExpired:
        _terminate_proc(proc)
        raise
    finally:
        signal.signal(signal.SIGTERM, prev_term)
        signal.signal(signal.SIGINT, prev_int)


def setup(force_reconnect=False):
    os.makedirs(CACHE_DIR, exist_ok=True)
    lock_f = open(SETUP_LOCKFILE, "w")
    try:
        fcntl.flock(lock_f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock_f.close()
        die("login no Google já está em andamento no navegador", 7)

    settings = load_settings()
    save_settings(settings)
    prev_status = read_status()
    prev_state = prev_status.get("state", "stopped")
    prev_auth_expired = bool(prev_status.get("auth_expired", False))
    was_active = daemon_pid() is not None
    had_remote = remote_configured(settings)
    succeeded = False

    try:
        if force_reconnect and had_remote:
            if was_active:
                subprocess.run(["systemctl", "--user", "stop", UNIT], check=False)
            write_status(settings, "syncing", "Aguardando novo login do Google no navegador…", auth_expired=prev_auth_expired)
            try:
                rc, _out, _err = _run_oauth_cmd(
                    [rclone_path(), "config", "update", settings["remote"], "config_refresh_token=true"],
                    timeout=300,
                )
            except subprocess.TimeoutExpired:
                write_status(settings, prev_state if prev_state in ("error", "stopped", "idle") else "error",
                             "Tempo esgotado no login do Google", auth_expired=prev_auth_expired)
                die("tempo esgotado aguardando login no Google", 6)
            if rc != 0:
                write_status(settings, prev_state if prev_state in ("error", "stopped", "idle") else "error",
                             "Reconexão não concluída", auth_expired=prev_auth_expired)
                die("login no Google não foi concluído", 6)
        elif not had_remote:
            write_status(settings, "setup", "Aguardando login do Google no navegador…", auth_expired=False)
            try:
                rc, _out, _err = _run_oauth_cmd(
                    [rclone_path(), "config", "create", settings["remote"], "drive", "scope=drive"],
                    timeout=300,
                )
            except subprocess.TimeoutExpired:
                write_status(settings, "setup", "Tempo esgotado no login do Google", auth_expired=False)
                die("tempo esgotado aguardando login no Google", 6)
            if rc != 0 or not remote_configured(settings):
                write_status(settings, "setup", "Login não concluído", auth_expired=False)
                die("login no Google não foi concluído", 6)

        write_status(settings, "syncing", "Lendo pastas do seu Google Drive…", auth_expired=False)
        os.makedirs(settings["folder"], exist_ok=True)
        nautilus_pin(settings["folder"])
        make_filters(settings)
        try:
            refresh_placeholders(settings)
        except SystemExit:
            pass
        install_service()
        succeeded = True
        print(settings["folder"])
    finally:
        if not succeeded and was_active and remote_configured(settings):
            subprocess.run(["systemctl", "--user", "start", UNIT], check=False)
        try:
            fcntl.flock(lock_f, fcntl.LOCK_UN)
            lock_f.close()
        except OSError:
            pass


def disconnect():
    subprocess.run(["systemctl", "--user", "disable", "--now", UNIT], check=False)
    write_status(load_settings(), "stopped", "")


# ------------------------------------------------- keep e online-only


def keep(paths):
    settings = load_settings()
    rels = [rel_of(settings, p) for p in paths]
    for rel in rels:
        if rel == "":
            die("a pasta raiz do Drive é sempre mantida", 2)
        settings["kept"] = [k for k in settings["kept"] if not k.startswith(rel + "/")]
        if not is_kept(settings, rel):
            settings["kept"].append(rel)
    settings["kept"] = sorted(set(settings["kept"]))
    save_settings(settings)
    status = read_status()
    status["online_only"] = [o for o in status.get("online_only", [])
                             if not any(o == r or o.startswith(r + "/") for r in rels)]
    status["downloading"] = rels
    write_atomic(STATUS, json.dumps(status, indent=2) + "\n")
    if not poke():
        sync_once(settings)


def siblings_kept(settings, kept, removed):
    """Ao tornar REMOVED apenas online dentro de KEPT, mantém as pastas irmãs."""
    out = []
    below = removed[len(kept) + 1:].split("/")
    base = kept
    for part in below:
        result = rclone(settings, "lsf", "--dirs-only", remote_path(settings, base), check=False)
        for line in result.stdout.splitlines():
            name = line.rstrip("/")
            if name and name != part:
                out.append(base + "/" + name)
        base = base + "/" + part
    return out


def filters_local_only():
    path = os.path.join(CACHE_DIR, "upload-filters.txt")
    write_atomic(path, "- .Trash-*/**\n- .~lock.*#\n- *.part\n- .goutputstream-*\n- *.link.html\n")
    return path


def online_only(paths):
    settings = load_settings()
    rels = [rel_of(settings, p) for p in paths]
    os.makedirs(CACHE_DIR, exist_ok=True)
    with open(LOCKFILE, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for rel in rels:
            if rel == "":
                die("a pasta raiz do Drive é sempre mantida", 2)
            if not is_kept(settings, rel) and not any(k.startswith(rel + "/") for k in settings["kept"]):
                continue
            local = os.path.join(settings["folder"], rel)
            if os.path.isdir(local):
                write_status(settings, "syncing", "Enviando “%s” antes de liberar espaço…" % rel)
                result = rclone(settings, "copy", local, remote_path(settings, rel), "--update",
                                "--filter-from", filters_local_only(), "--drive-skip-gdocs", check=False)
                if result.returncode != 0:
                    write_status(settings, "error", last_error(result.stderr))
                    die("não foi possível enviar %s antes: %s" % (rel, last_error(result.stderr)), 4)
                check = rclone(settings, "check", local, remote_path(settings, rel), "--one-way",
                               "--size-only", "--filter-from", filters_local_only(),
                               "--drive-skip-gdocs", check=False)
                if check.returncode != 0:
                    write_status(settings, "error", "Alguns arquivos diferem do Drive; mantidos localmente")
                    die("%s tem arquivos diferentes do Drive; nada foi removido. Sincronize primeiro." % rel, 4)
            new_kept = []
            for k in settings["kept"]:
                if k == rel or k.startswith(rel + "/"):
                    continue
                if rel.startswith(k + "/"):
                    new_kept.extend(siblings_kept(settings, k, rel))
                    continue
                new_kept.append(k)
            settings["kept"] = sorted(set(new_kept))
            save_settings(settings)
            if os.path.isdir(local):
                shutil.rmtree(local)
            os.makedirs(local, exist_ok=True)
        make_filters(settings)
    sync_once(settings, resync=True)
    poke()


# ------------------------------------------------------------ links web


def file_id(settings, rel):
    result = rclone(settings, "lsjson", "--stat", "--no-mimetype", remote_path(settings, rel))
    item = json.loads(result.stdout)
    return item.get("ID"), item.get("IsDir", False)


def link_from_html(path):
    with open(path, errors="replace") as f:
        match = re.search(r'(https://docs\.google\.com/[^"\'<> ]+)', f.read())
    return match.group(1) if match else None


def url(path):
    settings = load_settings()
    rel = rel_of(settings, path)
    if rel == "":
        return "https://drive.google.com/drive/my-drive"
    local = os.path.join(settings["folder"], rel)
    if rel.endswith(".link.html") and os.path.isfile(local):
        link = link_from_html(local)
        if link:
            return link
    fid, is_dir = file_id(settings, rel)
    if not fid:
        die("%s ainda não está no Drive" % rel, 4)
    if is_dir:
        return "https://drive.google.com/drive/folders/" + fid
    return "https://drive.google.com/file/d/%s/view" % fid


def share(path):
    settings = load_settings()
    rel = rel_of(settings, path)
    result = rclone(settings, "link", remote_path(settings, rel))
    return result.stdout.strip()


# ------------------------------------------------------------------ main


def main():
    if len(sys.argv) < 2:
        die("uso: shelldeck_gdrive.py setup|reconnect|daemon|sync|status|keep|online-only|url|open|share|set-folder|set-remote|set-poll|disconnect", 2)
    command, args = sys.argv[1], [a for a in sys.argv[2:] if a != "--"]
    if command == "setup":
        setup(force_reconnect=False)
    elif command == "reconnect":
        setup(force_reconnect=True)
    elif command == "daemon":
        daemon()
    elif command == "sync":
        if not poke():
            state = sync_once(load_settings())
            sys.exit(0 if state == "idle" else 1)
    elif command == "status":
        print(json.dumps(full_status(), indent=2))
    elif command == "keep":
        keep(args)
    elif command == "online-only":
        online_only(args)
    elif command == "url":
        print(url(args[0] if args else ""))
    elif command == "open":
        subprocess.Popen(["xdg-open", url(args[0] if args else "")])
    elif command == "share":
        print(share(args[0] if args else ""))
    elif command == "set-folder":
        if not args:
            die("informe o caminho da pasta", 2)
        settings = load_settings()
        old_folder = settings["folder"]
        was_pinned = nautilus_is_pinned(old_folder)
        settings["folder"] = os.path.expanduser(args[0])
        save_settings(settings)
        if was_pinned:
            nautilus_unpin(old_folder)
            nautilus_pin(settings["folder"])
        write_status(settings, read_status().get("state", "setup"), read_status().get("message", ""))
    elif command == "nautilus-pin":
        nautilus_pin(load_settings()["folder"])
    elif command == "nautilus-unpin":
        nautilus_unpin(load_settings()["folder"])
    elif command == "set-remote":
        if not args:
            die("informe o nome do remote", 2)
        settings = load_settings()
        settings["remote"] = args[0].strip().rstrip(":") or "gdrive"
        save_settings(settings)
        write_status(settings, read_status().get("state", "setup"), read_status().get("message", ""))
    elif command == "set-poll":
        if not args:
            die("informe o intervalo em segundos", 2)
        settings = load_settings()
        settings["poll_seconds"] = max(30, min(3600, int(args[0])))
        save_settings(settings)
    elif command == "disconnect":
        disconnect()
    else:
        die("comando desconhecido: " + command, 2)


if __name__ == "__main__":
    main()
