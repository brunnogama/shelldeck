#!/usr/bin/env python3
# shelldeck_drop.py: transferência rápida de arquivos e pastas entre PCs Fedora na rede local (LAN).
#
# Recursos:
# - Descoberta automática zero-config: UDP Multicast (224.0.0.167) + Broadcast + Avahi/mDNS (_shelldeck-drop._tcp)
# - Transferência streaming HTTP/1.1 em chunks de 256 KB (qualquer tipo de arquivo e pastas inteiras)
# - Verificação SHA-256 em tempo real, renomeação segura sem sobrescrever arquivos existentes
# - Aceite automático (ideal entre seus próprios PCs) ou confirmação interativa no applet
# - Integração dupla com o Nautilus:
#     1) Extensão nautilus-python (menu direto no clique direito: "Enviar para (ShellDeck) ▸ <PC>")
#     2) Scripts nativos do Nautilus (~/.local/share/nautilus/scripts/Enviar para/) — funciona sem pacotes extras
# - Seletor visual GTK4/Libadwaita para escolher máquina ou digitar IP manualmente
#
# Uso: shelldeck_drop.py COMMAND [ARGS]
#   daemon                       inicia o servidor LAN + descoberta em segundo plano
#   setup                        instala serviço systemd de usuário + integração Nautilus e inicia
#   stop                         para o serviço
#   status                       imprime status.json enriquecido
#   discover                     força varredura imediata na rede
#   send TARGET PATH...          envia arquivos/pastas para peer_id, nome ou IP[:porta]
#   pick PATH...                 abre seletor GTK4/Adwaita (ou envia direto se --auto e 1 PC)
#   accept TRANSFER_ID [always]  aceita transferência pendente (opcional: confiar sempre)
#   decline TRANSFER_ID          recusa transferência pendente
#   cancel TRANSFER_ID           cancela transferência em andamento
#   set-name NAME                define nome visível deste computador na rede
#   set-save-dir PATH            define pasta de destino dos arquivos recebidos
#   set-auto-accept true|false   ativa/desativa aceite automático
#   install-nautilus             instala/atualiza extensão nautilus-python + scripts Nautilus
#   uninstall-nautilus           remove integração Nautilus
#   clear-recent                 limpa histórico recente de transferências
#
# SPDX-License-Identifier: GPL-3.0-or-later

import hashlib
import http.client
import http.server
import json
import os
import queue
import re
import secrets
import shlex
import shutil
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid

CONFIG_DIR = os.path.join(
    os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"),
    "shelldeck",
    "drop",
)
CACHE_DIR = os.path.join(
    os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"),
    "shelldeck",
    "drop",
)
SETTINGS_PATH = os.path.join(CONFIG_DIR, "settings.json")
STATUS_PATH = os.path.join(CACHE_DIR, "status.json")
PID_PATH = os.path.join(CACHE_DIR, "daemon.pid")
TOKEN_PATH = os.path.join(CACHE_DIR, "control.token")
LOG_PATH = os.path.join(CACHE_DIR, "drop.log")
UNIT_NAME = "shelldeck-drop.service"

DEFAULT_PORT = 53318
MULTICAST_GROUP = "224.0.0.167"
AVAHI_TYPE = "_shelldeck-drop._tcp"
CHUNK_SIZE = 256 * 1024
PEER_TTL_SEC = 28.0
ANNOUNCE_INTERVAL_SEC = 6.0

NAUTILUS_SCRIPTS_DIR = os.path.expanduser("~/.local/share/nautilus/scripts/Enviar para")
NAUTILUS_PY_EXT_DIR = os.path.expanduser("~/.local/share/nautilus-python/extensions")
NAUTILUS_PY_EXT_PATH = os.path.join(NAUTILUS_PY_EXT_DIR, "shelldeck_drop_nautilus.py")


def default_save_dir():
    dl = os.path.expanduser("~/Downloads")
    try:
        r = subprocess.run(
            ["xdg-user-dir", "DOWNLOAD"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        if r.returncode == 0 and r.stdout.strip():
            dl = r.stdout.strip()
    except Exception:
        pass
    return os.path.join(dl, "ShellDeck Drop")


def detect_os_label():
    try:
        with open("/etc/os-release") as f:
            for line in f:
                if line.startswith("PRETTY_NAME="):
                    return line.split("=", 1)[1].strip().strip('"')
    except Exception:
        pass
    return "Fedora Linux"


def default_device_name():
    host = socket.gethostname().split(".")[0].strip()
    return host or "Fedora"


def write_atomic(path, text, mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def log(msg):
    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
        ts = time.strftime("%Y-%m-%d %H:%M:%S")
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(f"[{ts}] {msg}\n")
    except Exception:
        pass


def load_settings():
    os.makedirs(CONFIG_DIR, exist_ok=True)
    data = {}
    try:
        with open(SETTINGS_PATH, encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        data = {}

    changed = False
    if not data.get("device_id"):
        data["device_id"] = uuid.uuid4().hex[:16]
        changed = True
    if not data.get("device_name"):
        data["device_name"] = default_device_name()
        changed = True
    if not isinstance(data.get("port"), int) or not (1024 <= data["port"] <= 65535):
        data["port"] = DEFAULT_PORT
        changed = True
    if not data.get("save_dir"):
        data["save_dir"] = default_save_dir()
        changed = True
    if "auto_accept" not in data:
        data["auto_accept"] = False
        changed = True
    if not data.get("security_v2_migrated"):
        data["auto_accept"] = False
        data["security_v2_migrated"] = True
        changed = True
    if not isinstance(data.get("trusted_ids"), list):
        data["trusted_ids"] = []
        changed = True
    if "nautilus_scripts" not in data:
        data["nautilus_scripts"] = True
        changed = True

    if changed:
        save_settings(data)
    return data


def save_settings(settings):
    write_atomic(SETTINGS_PATH, json.dumps(settings, indent=2, ensure_ascii=False))


def get_local_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("10.255.255.255", 1))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                ips.add(ip)
        finally:
            s.close()
    except Exception:
        pass
    try:
        r = subprocess.run(
            ["hostname", "-I"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        if r.returncode == 0:
            for tok in r.stdout.split():
                if "." in tok and not tok.startswith("127.") and not tok.startswith("169.254."):
                    ips.add(tok)
    except Exception:
        pass
    return sorted(ips)


def daemon_pid():
    try:
        with open(PID_PATH, encoding="utf-8") as f:
            pid = int(f.read().strip())
        os.kill(pid, 0)
        return pid
    except Exception:
        return None


def read_control_token():
    try:
        with open(TOKEN_PATH, encoding="utf-8") as f:
            return f.read().strip()
    except Exception:
        return ""


def sanitize_filename(name):
    name = (name or "").replace("\\", "/").strip("/")
    parts = []
    for part in name.split("/"):
        if part in ("", ".", ".."):
            continue
        clean = re.sub(r"[\x00-\x1f\x7f]", "_", part).strip()
        if clean and clean not in (".", ".."):
            parts.append(clean)
    return "/".join(parts) or "arquivo"


def unique_dest_path(base_dir, rel_path):
    """Retorna caminho de destino seguro sem sobrescrever arquivos existentes."""
    safe_rel = sanitize_filename(rel_path)
    full = os.path.normpath(os.path.join(base_dir, safe_rel))
    base_norm = os.path.normpath(base_dir)
    if not (full == base_norm or full.startswith(base_norm + os.sep)):
        full = os.path.join(base_norm, os.path.basename(safe_rel) or "arquivo")

    if not os.path.exists(full):
        return full

    stem, ext = os.path.splitext(full)
    # Preserva extensões duplas como .tar.gz
    for double_ext in (".tar.gz", ".tar.xz", ".tar.bz2", ".tar.zst"):
        if full.lower().endswith(double_ext):
            stem = full[: -len(double_ext)]
            ext = full[-len(double_ext) :]
            break

    idx = 1
    while True:
        cand = f"{stem} ({idx}){ext}"
        if not os.path.exists(cand):
            return cand
        idx += 1


def fmt_size(b):
    if b < 1024:
        return f"{b} B"
    if b < 1024 * 1024:
        return f"{b / 1024:.1f} KB"
    if b < 1024 * 1024 * 1024:
        return f"{b / (1024 * 1024):.1f} MB"
    return f"{b / (1024 * 1024 * 1024):.2f} GB"


def notify_desktop(title, body):
    if shutil.which("notify-send"):
        try:
            subprocess.Popen(
                ["notify-send", "-a", "ShellDeck Drop", "-i", "network-transmit-receive-symbolic", title, body],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception:
            pass


def collect_files_for_send(paths):
    """Expande arquivos e pastas preservando caminhos relativos."""
    items = []  # list of (abs_path, rel_path, size, is_dir)
    total_bytes = 0
    seen_roots = {}

    for raw in paths:
        p = os.path.abspath(os.path.expanduser(raw))
        if not os.path.exists(p):
            continue
        base_name = os.path.basename(p.rstrip(os.sep)) or "item"
        if base_name in seen_roots:
            seen_roots[base_name] += 1
            stem, ext = os.path.splitext(base_name)
            root_rel = f"{stem} ({seen_roots[base_name]}){ext}"
        else:
            seen_roots[base_name] = 0
            root_rel = base_name

        if os.path.islink(p):
            continue
        if os.path.isfile(p):
            sz = os.path.getsize(p)
            items.append((p, root_rel, sz, False))
            total_bytes += sz
        elif os.path.isdir(p):
            has_any = False
            for dirpath, dirnames, filenames in os.walk(p, followlinks=False):
                dirnames[:] = [d for d in dirnames if not os.path.islink(os.path.join(dirpath, d))]
                rel_dir = os.path.relpath(dirpath, p)
                prefix = root_rel if rel_dir == "." else os.path.join(root_rel, rel_dir)
                if not filenames and not dirnames:
                    items.append((dirpath, prefix.replace(os.sep, "/"), 0, True))
                    has_any = True
                for fn in filenames:
                    fp = os.path.join(dirpath, fn)
                    if os.path.islink(fp) or not os.path.isfile(fp):
                        continue
                    try:
                        sz = os.path.getsize(fp)
                    except OSError:
                        continue
                    rel = os.path.join(prefix, fn).replace(os.sep, "/")
                    items.append((fp, rel, sz, False))
                    total_bytes += sz
                    has_any = True
            if not has_any:
                items.append((p, root_rel, 0, True))

    return items, total_bytes


# --------------------------------------------------------------- Nautilus Integration


NAUTILUS_PY_EXTENSION_CODE = '''# Extensão Nautilus do ShellDeck LAN Drop (menu de contexto "Enviar para")
# Gerada automaticamente por shelldeck_drop.py — não edite manualmente.
import json
import os
import subprocess
import time
from urllib.parse import unquote, urlparse

from gi.repository import GObject, Nautilus

HELPER = %(helper_path)r
STATUS_PATH = os.path.expanduser("~/.cache/shelldeck/drop/status.json")


def _extract_paths(files):
    paths = []
    for f in files or []:
        try:
            if f.get_uri_scheme() != "file":
                continue
            loc = f.get_location()
            p = loc.get_path() if loc else None
            if not p:
                p = unquote(urlparse(f.get_uri()).path)
            if p and os.path.exists(p):
                paths.append(p)
        except Exception:
            pass
    return paths


def _read_peers():
    try:
        with open(STATUS_PATH, encoding="utf-8") as fp:
            st = json.load(fp)
        now = time.time()
        peers = []
        for p in st.get("peers", []):
            if now - p.get("last_seen", 0) <= 60:
                peers.append(p)
        return peers
    except Exception:
        return []


def _spawn(args):
    try:
        subprocess.Popen(
            ["python3", HELPER] + args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except Exception:
        pass


class ShellDeckDropExtension(GObject.GObject, Nautilus.MenuProvider):
    def get_file_items(self, *args):
        files = args[-1] if args else []
        paths = _extract_paths(files)
        if not paths:
            return []

        top = Nautilus.MenuItem(
            name="ShellDeckDrop::SendTo",
            label="Enviar para outro PC",
            tip="Enviar arquivos selecionados via ShellDeck LAN Drop",
            icon="network-transmit-receive-symbolic",
        )
        submenu = Nautilus.Menu()
        top.set_submenu(submenu)

        peers = _read_peers()
        if peers:
            for peer in peers:
                pid = peer.get("id") or peer.get("ip")
                name = peer.get("name") or peer.get("ip")
                ip = peer.get("ip") or ""
                item = Nautilus.MenuItem(
                    name=f"ShellDeckDrop::Peer::{pid}",
                    label=f"{name} ({ip})" if ip else name,
                    tip=f"Enviar diretamente para {name}",
                    icon="computer-symbolic",
                )
                item.connect("activate", self._on_send_peer, pid, paths)
                submenu.append_item(item)
        else:
            empty = Nautilus.MenuItem(
                name="ShellDeckDrop::NoPeers",
                label="Nenhuma máquina detectada agora…",
                tip="Clique para buscar ou digitar o IP",
                icon="system-search-symbolic",
            )
            empty.connect("activate", self._on_pick, paths)
            submenu.append_item(empty)

        picker = Nautilus.MenuItem(
            name="ShellDeckDrop::Pick",
            label="Escolher máquina ou IP…",
            tip="Abrir janela de envio do ShellDeck Drop",
            icon="send-to-symbolic",
        )
        picker.connect("activate", self._on_pick, paths)
        submenu.append_item(picker)
        return [top]

    def _on_send_peer(self, _item, target, paths):
        _spawn(["send", target] + paths)

    def _on_pick(self, _item, paths):
        _spawn(["pick"] + paths)
'''


def _safe_script_filename(name):
    clean = re.sub(r"[/\\\x00-\x1f\x7f]+", "-", (name or "PC")).strip(" .")
    return clean[:48] or "PC"


def _is_shelldeck_script(fpath):
    try:
        if not os.path.isfile(fpath):
            return False
        with open(fpath, encoding="utf-8", errors="ignore") as f:
            head = f.read(1024)
        return (
            "# shelldeck-landrop-managed" in head
            or ("shelldeck_drop.py" in head and "NAUTILUS_SCRIPT_SELECTED_FILE_PATHS" in head)
        )
    except OSError:
        return False


def _cleanup_shelldeck_scripts(keep=None):
    keep = keep or set()
    if not os.path.isdir(NAUTILUS_SCRIPTS_DIR):
        return
    for existing in os.listdir(NAUTILUS_SCRIPTS_DIR):
        if existing in keep:
            continue
        fpath = os.path.join(NAUTILUS_SCRIPTS_DIR, existing)
        if _is_shelldeck_script(fpath):
            try:
                os.unlink(fpath)
            except OSError:
                pass
    if not keep:
        try:
            os.rmdir(NAUTILUS_SCRIPTS_DIR)
        except OSError:
            pass


def sync_nautilus_scripts(peers, enabled=True):
    helper = os.path.realpath(__file__)
    if not enabled:
        _cleanup_shelldeck_scripts()
        return

    try:
        os.makedirs(NAUTILUS_SCRIPTS_DIR, exist_ok=True)
        desired = {}

        # Script padrão: envia direto se 1 PC ou abre seletor GTK4
        q_helper = shlex.quote(helper)
        marker = "# shelldeck-landrop-managed"
        picker_name = "Escolher máquina (ShellDeck)"
        desired[picker_name] = (
            "#!/usr/bin/env bash\n"
            f"{marker}\n"
            "set -eu\n"
            'mapfile -t FILES <<< "${NAUTILUS_SCRIPT_SELECTED_FILE_PATHS:-}"\n'
            'ARGS=()\n'
            'for f in "${FILES[@]}"; do [ -n "$f" ] && ARGS+=("$f"); done\n'
            '[ "${#ARGS[@]}" -gt 0 ] || exit 0\n'
            f'exec python3 {q_helper} pick "${{ARGS[@]}}"\n'
        )

        for peer in peers:
            pid = str(peer.get("id") or "")
            if not re.fullmatch(r"[0-9a-f]{16}", pid):
                continue
            pname = _safe_script_filename(peer.get("name") or peer.get("ip"))
            ip = peer.get("ip", "")
            label = f"{pname} ({ip})" if ip else pname
            q_pid = shlex.quote(pid)
            desired[label] = (
                "#!/usr/bin/env bash\n"
                f"{marker}\n"
                "set -eu\n"
                'mapfile -t FILES <<< "${NAUTILUS_SCRIPT_SELECTED_FILE_PATHS:-}"\n'
                'ARGS=()\n'
                'for f in "${FILES[@]}"; do [ -n "$f" ] && ARGS+=("$f"); done\n'
                '[ "${#ARGS[@]}" -gt 0 ] || exit 0\n'
                f'exec python3 {q_helper} send {q_pid} "${{ARGS[@]}}"\n'
            )

        # Remove apenas scripts gerenciados ou legados do ShellDeck de peers que saíram
        _cleanup_shelldeck_scripts(keep=set(desired.keys()))

        for fname, content in desired.items():
            fpath = os.path.join(NAUTILUS_SCRIPTS_DIR, fname)
            need_write = True
            if os.path.exists(fpath):
                try:
                    with open(fpath, encoding="utf-8") as f:
                        if f.read() == content:
                            need_write = False
                except Exception:
                    pass
            if need_write:
                write_atomic(fpath, content, mode=0o755)
    except Exception as e:
        log(f"sync_nautilus_scripts error: {e}")


def install_nautilus_integration(peers=None, scripts_enabled=True):
    helper = os.path.realpath(__file__)
    try:
        os.makedirs(NAUTILUS_PY_EXT_DIR, exist_ok=True)
        code = NAUTILUS_PY_EXTENSION_CODE % {"helper_path": helper}
        write_atomic(NAUTILUS_PY_EXT_PATH, code, mode=0o644)
    except Exception as e:
        log(f"install nautilus-python ext error: {e}")
    sync_nautilus_scripts(peers or [], enabled=scripts_enabled)


def uninstall_nautilus_integration():
    try:
        if os.path.exists(NAUTILUS_PY_EXT_PATH):
            os.unlink(NAUTILUS_PY_EXT_PATH)
    except OSError:
        pass
    _cleanup_shelldeck_scripts()


def nautilus_python_installed():
    for base in ("/usr/lib64/nautilus/extensions-4", "/usr/lib/nautilus/extensions-4"):
        if os.path.exists(os.path.join(base, "libnautilus-python.so")):
            return True
    return False


# --------------------------------------------------------------- Daemon Core


class ThreadingHTTPServerV4(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class DropDaemon:
    def __init__(self):
        self.settings = load_settings()
        self.os_label = detect_os_label()
        self.control_token = secrets.token_hex(16)
        self.lock = threading.RLock()
        self.stop_event = threading.Event()

        self.peers = {}  # peer_id -> {id, name, ip, port, os, last_seen, source}
        self.active = {}  # transfer_id -> dict
        self.pending = {}  # transfer_id -> {info, event, decision}
        self.tokens = {}  # transfer_id -> {token, root_dir_map, total_bytes, done_bytes, start_ts, ...}
        self.cancel_flags = set()  # transfer_id
        self.recent = []  # last 15 completed transfers
        self._last_status_write = 0.0
        self._last_nautilus_peer_sig = None

        self.udp_sock = None
        self.http_server = None
        self.avahi_pub_proc = None

    def _peer_list_locked(self):
        now = time.time()
        expired = [k for k, v in self.peers.items() if now - v.get("last_seen", 0) > PEER_TTL_SEC]
        for k in expired:
            del self.peers[k]
        return sorted(self.peers.values(), key=lambda p: (p.get("name") or "").lower())

    def write_status(self, force=False):
        now = time.time()
        if not force and (now - self._last_status_write) < 0.12:
            return
        with self.lock:
            self._last_status_write = now
            peers = self._peer_list_locked()
            pending_list = []
            for tid, entry in self.pending.items():
                info = entry["info"]
                pending_list.append({
                    "id": tid,
                    "from_id": info.get("from_id", ""),
                    "from_name": info.get("from_name", "Computador"),
                    "from_ip": info.get("from_ip", ""),
                    "file_count": len(info.get("files", [])),
                    "first_name": (info.get("files") or [{}])[0].get("rel_path", "Arquivo"),
                    "total_bytes": info.get("total_bytes", 0),
                    "created_at": entry.get("created_at", now),
                })

            payload = {
                "running": not self.stop_event.is_set(),
                "pid": os.getpid(),
                "device_id": self.settings["device_id"],
                "device_name": self.settings["device_name"],
                "port": self.settings["port"],
                "save_dir": self.settings["save_dir"],
                "auto_accept": bool(self.settings.get("auto_accept", True)),
                "nautilus_scripts": bool(self.settings.get("nautilus_scripts", True)),
                "nautilus_python": nautilus_python_installed(),
                "local_ips": get_local_ips(),
                "peers": peers,
                "active": list(self.active.values()),
                "pending": pending_list,
                "recent": self.recent[:15],
                "updated_at": now,
            }

            peer_sig = tuple((p["id"], p["name"], p["ip"]) for p in peers)
            if peer_sig != self._last_nautilus_peer_sig:
                self._last_nautilus_peer_sig = peer_sig
                threading.Thread(
                    target=sync_nautilus_scripts,
                    args=(list(peers), bool(self.settings.get("nautilus_scripts", True))),
                    daemon=True,
                ).start()

        try:
            write_atomic(STATUS_PATH, json.dumps(payload, ensure_ascii=False))
        except Exception as e:
            log(f"write_status error: {e}")

    def reload_settings(self):
        with self.lock:
            self.settings = load_settings()
            self._last_nautilus_peer_sig = None
        self.write_status(force=True)
        self.send_udp_beacon("HELLO")

    def register_peer(self, peer_id, name, ip, port, os_name="Fedora", source="udp"):
        if not peer_id or peer_id == self.settings["device_id"]:
            return
        if not ip or ip.startswith("127."):
            return
        changed = False
        with self.lock:
            prev = self.peers.get(peer_id)
            now = time.time()
            # Proteção contra spoofing: não permite que outro IP sequestre um peer_id ativo
            if prev and prev["ip"] != ip and (now - prev.get("last_seen", 0)) < 60.0:
                log(f"Ignorando beacon conflitante para peer {peer_id}: IP {ip} != {prev['ip']}")
                return
            entry = {
                "id": peer_id,
                "name": name or ip,
                "ip": ip,
                "port": int(port or DEFAULT_PORT),
                "os": os_name or "Fedora",
                "last_seen": now,
                "source": source,
            }
            if not prev or prev["ip"] != entry["ip"] or prev["name"] != entry["name"] or prev["port"] != entry["port"]:
                changed = True
            self.peers[peer_id] = entry
        if changed:
            log(f"Peer detectado: {name} ({ip}:{port}) via {source}")
            self.write_status(force=True)

    # ---------------- UDP Multicast + Broadcast Discovery ----------------

    def _setup_udp(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if hasattr(socket, "SO_REUSEPORT"):
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            except OSError:
                pass
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        except OSError:
            pass
        sock.bind(("", self.settings["port"]))
        try:
            mreq = struct.pack("4sl", socket.inet_aton(MULTICAST_GROUP), socket.INADDR_ANY)
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
        except OSError as e:
            log(f"multicast join warning: {e}")
        sock.settimeout(1.5)
        self.udp_sock = sock

    def send_udp_beacon(self, msg_type="HELLO", target_addr=None):
        if not self.udp_sock:
            return
        packet = json.dumps({
            "v": 1,
            "type": msg_type,
            "id": self.settings["device_id"],
            "name": self.settings["device_name"],
            "port": self.settings["port"],
            "os": self.os_label,
        }).encode("utf-8")
        port = self.settings["port"]
        targets = [target_addr] if target_addr else [
            (MULTICAST_GROUP, port),
            ("255.255.255.255", port),
        ]
        for addr in targets:
            try:
                self.udp_sock.sendto(packet, addr)
            except OSError:
                pass

    def _udp_listener_loop(self):
        while not self.stop_event.is_set():
            try:
                data, addr = self.udp_sock.recvfrom(4096)
            except socket.timeout:
                continue
            except OSError:
                if self.stop_event.is_set():
                    break
                time.sleep(0.5)
                continue

            try:
                msg = json.loads(data.decode("utf-8", errors="replace"))
            except Exception:
                continue
            if not isinstance(msg, dict) or msg.get("v") != 1:
                continue
            pid = str(msg.get("id") or "")
            if not re.fullmatch(r"[0-9a-f]{16}", pid) or pid == self.settings["device_id"]:
                continue

            try:
                peer_port = int(msg.get("port") or self.settings["port"])
            except (ValueError, TypeError, OverflowError):
                continue
            if not (1024 <= peer_port <= 65535):
                continue

            mtype = msg.get("type")
            if mtype in ("HELLO", "PING"):
                self.register_peer(
                    pid,
                    str(msg.get("name") or addr[0])[:64],
                    addr[0],
                    peer_port,
                    str(msg.get("os") or "Fedora")[:32],
                    source="udp",
                )
                if mtype == "PING":
                    self.send_udp_beacon("HELLO", (addr[0], peer_port))

    def _announce_loop(self):
        self.send_udp_beacon("PING")
        last_avahi = 0.0
        while not self.stop_event.wait(ANNOUNCE_INTERVAL_SEC):
            self.send_udp_beacon("HELLO")
            now = time.time()
            if now - last_avahi >= 18.0:
                last_avahi = now
                self.browse_avahi_once()
            # Limpa transferências de recebimento abandonadas/travadas (> 120s sem progresso)
            reaped = False
            with self.lock:
                stale = [
                    tid for tid, m in self.tokens.items()
                    if (now - m.get("last_ts", m.get("start_ts", now))) > 120.0
                ]
                for tid in stale:
                    self.tokens.pop(tid, None)
                    self.active.pop(tid, None)
                    self.cancel_flags.discard(tid)
                    reaped = True
            self.write_status(force=reaped)

    # ---------------- Avahi / mDNS Complementary Discovery ----------------

    def _start_avahi_publish(self):
        if not shutil.which("avahi-publish-service"):
            return
        try:
            self.avahi_pub_proc = subprocess.Popen(
                [
                    "avahi-publish-service",
                    self.settings["device_name"],
                    AVAHI_TYPE,
                    str(self.settings["port"]),
                    f"id={self.settings['device_id']}",
                    f"os={self.os_label}",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception as e:
            log(f"avahi-publish error: {e}")

    def browse_avahi_once(self):
        if not shutil.which("avahi-browse"):
            return
        try:
            r = subprocess.run(
                ["avahi-browse", "-r", "-t", "-p", AVAHI_TYPE],
                capture_output=True,
                text=True,
                timeout=4,
                check=False,
            )
            if r.returncode != 0:
                return
            for line in r.stdout.splitlines():
                if not line.startswith("=;"):
                    continue
                cols = line.split(";")
                if len(cols) < 10:
                    continue
                proto = cols[2]
                if proto != "IPv4":
                    continue
                svc_name = cols[3].replace("\\032", " ")
                ip = cols[7]
                port = int(cols[8] or self.settings["port"])
                txt = cols[9]
                pid = ""
                os_name = "Fedora"
                for tok in re.findall(r'"([^"]+)"', txt):
                    if tok.startswith("id="):
                        pid = tok[3:]
                    elif tok.startswith("os="):
                        os_name = tok[3:]
                if pid and pid != self.settings["device_id"]:
                    self.register_peer(pid, svc_name, ip, port, os_name, source="avahi")
        except Exception:
            pass

    def trigger_discover(self):
        self.send_udp_beacon("PING")
        threading.Thread(target=self.browse_avahi_once, daemon=True).start()

    # ---------------- Transfer State Helpers ----------------

    def add_recent(self, record):
        with self.lock:
            self.recent.insert(0, record)
            self.recent = self.recent[:15]
        self.write_status(force=True)

    def resolve_pending(self, transfer_id, accept, trust_always=False):
        with self.lock:
            entry = self.pending.get(transfer_id)
            if not entry:
                return False
            entry["decision"] = bool(accept)
            if accept and trust_always:
                fid = entry["info"].get("from_id")
                fip = entry["info"].get("from_ip")
                trust_key = f"{fid}@{fip}" if (fid and fip) else None
                if trust_key and trust_key not in self.settings["trusted_ids"]:
                    self.settings["trusted_ids"].append(trust_key)
                    save_settings(self.settings)
            entry["event"].set()
            return True

    def cancel_transfer(self, transfer_id):
        with self.lock:
            self.cancel_flags.add(transfer_id)
            if transfer_id in self.pending:
                self.pending[transfer_id]["decision"] = False
                self.pending[transfer_id]["event"].set()
            self.tokens.pop(transfer_id, None)
            self.active.pop(transfer_id, None)
        self.write_status(force=True)

    # ---------------- Outgoing Sender (runs in background thread) ----------------

    def resolve_peer(self, target):
        t = (target or "").strip()
        if not t:
            return None
        with self.lock:
            if t in self.peers:
                return dict(self.peers[t])
            for p in self.peers.values():
                if p["name"].lower() == t.lower() or p["ip"] == t:
                    return dict(p)
        # Aceita IP ou hostname direto (ex.: 192.168.1.50 ou 192.168.1.50:53318)
        host = t
        port = self.settings["port"]
        if ":" in t and not t.startswith("["):
            h, p_str = t.rsplit(":", 1)
            if p_str.isdigit():
                host, port = h, int(p_str)
        return {"id": host, "name": host, "ip": host, "port": port, "os": "Fedora"}

    def start_send_async(self, target, paths):
        peer = self.resolve_peer(target)
        if not peer:
            return {"ok": False, "error": f"Máquina não encontrada: {target}"}
        items, total_bytes = collect_files_for_send(paths)
        if not items:
            return {"ok": False, "error": "Nenhum arquivo válido selecionado."}

        tid = uuid.uuid4().hex[:12]
        t = threading.Thread(
            target=self._send_worker,
            args=(tid, peer, items, total_bytes),
            daemon=True,
        )
        t.start()
        return {"ok": True, "transfer_id": tid, "peer": peer["name"], "count": len(items)}

    def _send_worker(self, tid, peer, items, total_bytes):
        start_ts = time.time()
        first_name = items[0][1].split("/")[0]
        label = first_name if len(items) == 1 else f"{first_name} (+{len(items) - 1})"

        with self.lock:
            self.active[tid] = {
                "id": tid,
                "direction": "send",
                "peer_name": peer["name"],
                "peer_ip": peer["ip"],
                "label": label,
                "file_count": len(items),
                "done_bytes": 0,
                "total_bytes": total_bytes,
                "speed_bps": 0,
                "state": "offering",
            }
        self.write_status(force=True)

        conn = None
        try:
            # 1) Offer
            offer_payload = json.dumps({
                "transfer_id": tid,
                "from_id": self.settings["device_id"],
                "from_name": self.settings["device_name"],
                "files": [
                    {"rel_path": rel, "size": sz, "is_dir": is_dir}
                    for (_abs, rel, sz, is_dir) in items
                ],
                "total_bytes": total_bytes,
            }).encode("utf-8")

            conn = http.client.HTTPConnection(peer["ip"], peer["port"], timeout=65)
            conn.request(
                "POST",
                "/api/offer",
                body=offer_payload,
                headers={"Content-Type": "application/json", "Content-Length": str(len(offer_payload))},
            )
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8", errors="replace")
            conn.close()
            conn = None

            if resp.status != 200:
                raise RuntimeError(f"Destino rejeitou a oferta (HTTP {resp.status})")
            offer_res = json.loads(raw or "{}")
            if not offer_res.get("accepted"):
                raise RuntimeError(offer_res.get("reason") or "Transferência recusada no destino")
            token = offer_res["token"]

            with self.lock:
                if tid in self.active:
                    self.active[tid]["state"] = "transferring"
            self.write_status(force=True)

            # 2) Upload cada arquivo em streaming
            sent_total = 0
            for abs_path, rel_path, sz, is_dir in items:
                if tid in self.cancel_flags:
                    raise RuntimeError("Transferência cancelada")

                enc_rel = urllib.parse.quote(rel_path, safe="")
                if is_dir:
                    conn = http.client.HTTPConnection(peer["ip"], peer["port"], timeout=30)
                    conn.request(
                        "PUT",
                        "/api/upload",
                        body=b"",
                        headers={
                            "X-Transfer-Id": tid,
                            "X-Token": token,
                            "X-Rel-Path": enc_rel,
                            "X-File-Size": "0",
                            "X-Is-Dir": "1",
                            "Content-Length": "0",
                        },
                    )
                    r = conn.getresponse()
                    r.read()
                    conn.close()
                    conn = None
                    if r.status != 200:
                        raise RuntimeError(f"Erro ao criar pasta {rel_path}")
                    continue

                # Calcula SHA-256 ou envia em streaming? Enviamos streaming e mandamos SHA no trailer?
                # Mais simples e 100% compatível com HTTP/1.1 sem trailer: pré-calcula SHA rápido para arquivos <= 256MB,
                # ou envia sem pré-leitura para arquivos gigantes (economiza I/O duplo em ISOs multi-GB).
                sha_hex = ""
                if sz <= 256 * 1024 * 1024:
                    h = hashlib.sha256()
                    with open(abs_path, "rb") as f:
                        while True:
                            b = f.read(CHUNK_SIZE)
                            if not b:
                                break
                            h.update(b)
                    sha_hex = h.hexdigest()

                conn = http.client.HTTPConnection(peer["ip"], peer["port"], timeout=60)
                conn.putrequest("PUT", "/api/upload")
                conn.putheader("X-Transfer-Id", tid)
                conn.putheader("X-Token", token)
                conn.putheader("X-Rel-Path", enc_rel)
                conn.putheader("X-File-Size", str(sz))
                if sha_hex:
                    conn.putheader("X-Sha256", sha_hex)
                conn.putheader("Content-Length", str(sz))
                conn.endheaders()

                with open(abs_path, "rb") as f:
                    while True:
                        if tid in self.cancel_flags:
                            raise RuntimeError("Transferência cancelada")
                        chunk = f.read(CHUNK_SIZE)
                        if not chunk:
                            break
                        conn.send(chunk)
                        sent_total += len(chunk)
                        elapsed = max(0.05, time.time() - start_ts)
                        with self.lock:
                            if tid in self.active:
                                self.active[tid]["done_bytes"] = sent_total
                                self.active[tid]["speed_bps"] = int(sent_total / elapsed)
                        self.write_status(force=False)

                r = conn.getresponse()
                err_body = r.read().decode("utf-8", errors="replace")
                conn.close()
                conn = None
                if r.status != 200:
                    raise RuntimeError(f"Falha ao enviar {rel_path}: {err_body or r.status}")

            # 3) Finish
            conn = http.client.HTTPConnection(peer["ip"], peer["port"], timeout=15)
            fin = json.dumps({"transfer_id": tid, "token": token}).encode("utf-8")
            conn.request(
                "POST",
                "/api/finish",
                body=fin,
                headers={"Content-Type": "application/json", "Content-Length": str(len(fin))},
            )
            r = conn.getresponse()
            r.read()
            conn.close()
            conn = None

            self.add_recent({
                "id": tid,
                "direction": "send",
                "peer_name": peer["name"],
                "label": label,
                "file_count": len(items),
                "total_bytes": total_bytes,
                "status": "ok",
                "timestamp": time.time(),
            })
            notify_desktop(
                f"Enviado para {peer['name']}",
                f"{label} ({fmt_size(total_bytes)})",
            )
        except Exception as e:
            if conn:
                try:
                    conn.close()
                except Exception:
                    pass
            cancelled = tid in self.cancel_flags
            msg = "Cancelado" if cancelled else str(e)
            log(f"send error ({tid}): {msg}")
            self.add_recent({
                "id": tid,
                "direction": "send",
                "peer_name": peer["name"],
                "label": label,
                "file_count": len(items),
                "total_bytes": total_bytes,
                "status": "cancelled" if cancelled else "error",
                "error": msg,
                "timestamp": time.time(),
            })
            if not cancelled:
                notify_desktop(f"Falha ao enviar para {peer['name']}", msg)
        finally:
            with self.lock:
                self.active.pop(tid, None)
                self.cancel_flags.discard(tid)
            self.write_status(force=True)

    # ---------------- HTTP Server Handler ----------------

    def _make_handler(self):
        daemon = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def setup(self):
                super().setup()
                try:
                    self.connection.settimeout(30.0)
                except OSError:
                    pass

            def log_message(self, _fmt, *_args):
                return

            def _send_json(self, code, obj, close=False):
                raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                if close or code >= 400:
                    self.close_connection = True
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                if self.close_connection:
                    self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)

            def _read_json(self):
                try:
                    cl = int(self.headers.get("Content-Length") or 0)
                except (ValueError, TypeError):
                    return {}
                if cl <= 0 or cl > 10 * 1024 * 1024:
                    return {}
                raw = self.rfile.read(cl)
                try:
                    data = json.loads(raw.decode("utf-8", errors="replace"))
                    return data if isinstance(data, dict) else {}
                except Exception:
                    return {}

            def _reject_browser_origin(self):
                if self.headers.get("Origin"):
                    self._send_json(403, {"error": "origin forbidden"}, close=True)
                    return True
                return False

            def _check_local_control(self):
                if self._reject_browser_origin():
                    return False
                if self.client_address[0] not in ("127.0.0.1", "::1"):
                    self._send_json(403, {"error": "forbidden"}, close=True)
                    return False
                host = (self.headers.get("Host") or "").split(":")[0].lower()
                if host and host not in ("127.0.0.1", "localhost", "[::1]"):
                    self._send_json(403, {"error": "invalid host"}, close=True)
                    return False
                if not secrets.compare_digest(self.headers.get("X-Local-Token") or "", daemon.control_token):
                    self._send_json(403, {"error": "invalid token"}, close=True)
                    return False
                return True

            def do_GET(self):
                if self._reject_browser_origin():
                    return
                if self.path == "/api/info":
                    self._send_json(200, {
                        "v": 1,
                        "id": daemon.settings["device_id"],
                        "name": daemon.settings["device_name"],
                        "port": daemon.settings["port"],
                        "os": daemon.os_label,
                    })
                    return
                self._send_json(404, {"error": "not found"})

            def do_POST(self):
                if self._reject_browser_origin():
                    return
                if self.path == "/api/offer":
                    self._handle_offer()
                elif self.path == "/api/finish":
                    self._handle_finish()
                elif self.path == "/local/control":
                    self._handle_local_control()
                else:
                    self._send_json(404, {"error": "not found"})

            def do_PUT(self):
                if self._reject_browser_origin():
                    return
                if self.path == "/api/upload":
                    self._handle_upload()
                else:
                    self._send_json(404, {"error": "not found"})

            def _handle_local_control(self):
                if not self._check_local_control():
                    return
                body = self._read_json()
                cmd = body.get("cmd")
                if cmd == "discover":
                    daemon.trigger_discover()
                    self._send_json(200, {"ok": True})
                elif cmd == "reload":
                    daemon.reload_settings()
                    self._send_json(200, {"ok": True})
                elif cmd == "send":
                    res = daemon.start_send_async(body.get("target"), body.get("paths") or [])
                    self._send_json(200 if res.get("ok") else 400, res)
                elif cmd == "accept":
                    ok = daemon.resolve_pending(body.get("id"), True, bool(body.get("always")))
                    self._send_json(200, {"ok": ok})
                elif cmd == "decline":
                    ok = daemon.resolve_pending(body.get("id"), False)
                    self._send_json(200, {"ok": ok})
                elif cmd == "cancel":
                    daemon.cancel_transfer(body.get("id"))
                    self._send_json(200, {"ok": True})
                elif cmd == "clear_recent":
                    with daemon.lock:
                        daemon.recent.clear()
                    daemon.write_status(force=True)
                    self._send_json(200, {"ok": True})
                else:
                    self._send_json(400, {"error": "unknown cmd"})

            def _handle_offer(self):
                body = self._read_json()
                tid = str(body.get("transfer_id") or uuid.uuid4().hex[:12])[:64]
                from_id = str(body.get("from_id") or "")
                from_ip = self.client_address[0]
                from_name = str(body.get("from_name") or from_ip)[:64]
                raw_files = body.get("files")
                if not isinstance(raw_files, list) or not raw_files or len(raw_files) > 10000:
                    self._send_json(400, {"accepted": False, "reason": "Oferta inválida"}, close=True)
                    return

                files = []
                allowed_files = {}
                total_bytes = 0
                for item in raw_files:
                    if not isinstance(item, dict):
                        continue
                    rel = str(item.get("rel_path") or "").strip().lstrip("/")
                    if not rel or ".." in rel.split("/"):
                        continue
                    try:
                        sz = max(0, int(item.get("size") or 0))
                    except (ValueError, TypeError):
                        sz = 0
                    total_bytes += sz
                    files.append({"rel_path": rel, "size": sz, "is_dir": bool(item.get("is_dir"))})
                    allowed_files[rel] = {"size": sz, "is_dir": bool(item.get("is_dir")), "received": False, "in_progress": False}

                if not files or total_bytes > 50 * 1024 * 1024 * 1024:
                    self._send_json(400, {"accepted": False, "reason": "Oferta inválida ou grande demais"}, close=True)
                    return

                save_dir_check = daemon.settings["save_dir"]
                try:
                    os.makedirs(save_dir_check, exist_ok=True)
                    free_bytes = shutil.disk_usage(save_dir_check).free
                    if total_bytes > 0 and free_bytes < total_bytes + 100 * 1024 * 1024:
                        self._send_json(507, {"accepted": False, "reason": "Espaço em disco insuficiente"}, close=True)
                        return
                except OSError:
                    pass

                if re.fullmatch(r"[0-9a-f]{16}", from_id):
                    daemon.register_peer(from_id, from_name, from_ip, daemon.settings["port"], "Fedora", "offer")

                trust_key = f"{from_id}@{from_ip}" if re.fullmatch(r"[0-9a-f]{16}", from_id) else None
                trusted = bool(trust_key and trust_key in daemon.settings.get("trusted_ids", []))
                auto = bool(daemon.settings.get("auto_accept", False)) or trusted

                token = secrets.token_hex(16)
                first_name = (files[0].get("rel_path") if files else "Arquivo").split("/")[0]
                label = first_name if len(files) <= 1 else f"{first_name} (+{len(files) - 1})"
                save_dir = daemon.settings["save_dir"]
                os.makedirs(save_dir, exist_ok=True)

                def _make_token_entry():
                    now_ts = time.time()
                    return {
                        "token": token,
                        "from_name": from_name,
                        "from_ip": from_ip,
                        "label": label,
                        "file_count": len(files),
                        "received_count": 0,
                        "allowed_files": allowed_files,
                        "reserved_bytes": 0,
                        "total_bytes": total_bytes,
                        "done_bytes": 0,
                        "start_ts": now_ts,
                        "last_ts": now_ts,
                        "save_dir": save_dir,
                        "saved_paths": [],
                    }

                def _make_active_entry():
                    return {
                        "id": tid,
                        "direction": "receive",
                        "peer_name": from_name,
                        "peer_ip": from_ip,
                        "label": label,
                        "file_count": len(files),
                        "done_bytes": 0,
                        "total_bytes": total_bytes,
                        "speed_bps": 0,
                        "state": "transferring",
                    }

                ev = None
                err_resp = None
                with daemon.lock:
                    if tid in daemon.pending or tid in daemon.tokens or tid in daemon.active:
                        err_resp = (409, "ID de transferência já em uso")
                    elif not auto:
                        ip_pending = sum(
                            1 for e in daemon.pending.values()
                            if e.get("info", {}).get("from_ip") == from_ip
                        )
                        if len(daemon.pending) >= 5 or ip_pending >= 2:
                            err_resp = (429, "Muitas ofertas pendentes")
                        else:
                            ev = threading.Event()
                            info = {
                                "transfer_id": tid,
                                "from_id": from_id,
                                "from_name": from_name,
                                "from_ip": from_ip,
                                "files": files,
                                "total_bytes": total_bytes,
                            }
                            daemon.pending[tid] = {"info": info, "event": ev, "decision": None, "created_at": time.time()}
                    else:
                        daemon.tokens[tid] = _make_token_entry()
                        daemon.active[tid] = _make_active_entry()

                if err_resp:
                    self._send_json(err_resp[0], {"accepted": False, "reason": err_resp[1]}, close=True)
                    return

                if not auto:
                    accepted = False
                    try:
                        daemon.write_status(force=True)
                        ev.wait(timeout=60.0)
                    finally:
                        with daemon.lock:
                            entry = daemon.pending.pop(tid, None)
                            if entry and entry.get("decision"):
                                if tid not in daemon.tokens and tid not in daemon.active:
                                    daemon.tokens[tid] = _make_token_entry()
                                    daemon.active[tid] = _make_active_entry()
                                    accepted = True
                        daemon.write_status(force=True)
                    if not accepted:
                        self._send_json(200, {"accepted": False, "reason": "Recusado pelo usuário"})
                        return
                daemon.write_status(force=True)
                self._send_json(200, {"accepted": True, "token": token})

            def _handle_upload(self):
                tid = self.headers.get("X-Transfer-Id") or ""
                token = self.headers.get("X-Token") or ""
                enc_rel = self.headers.get("X-Rel-Path") or "arquivo"
                rel_path = urllib.parse.unquote(enc_rel).strip().lstrip("/")
                expected_sha = (self.headers.get("X-Sha256") or "").strip().lower()
                is_dir = self.headers.get("X-Is-Dir") == "1"
                try:
                    cl = int(self.headers.get("Content-Length") or 0)
                except (ValueError, TypeError):
                    self._send_json(400, {"error": "invalid content-length"}, close=True)
                    return

                with daemon.lock:
                    meta = daemon.tokens.get(tid)
                    if not meta or not secrets.compare_digest(meta["token"], token):
                        self._send_json(403, {"error": "invalid transfer token"}, close=True)
                        return
                    if meta.get("from_ip") and self.client_address[0] != meta["from_ip"]:
                        self._send_json(403, {"error": "peer ip mismatch"}, close=True)
                        return
                    fentry = meta["allowed_files"].get(rel_path)
                    if not fentry or fentry["received"] or fentry["in_progress"] or meta["received_count"] >= meta["file_count"]:
                        self._send_json(403, {"error": "file not in accepted offer or duplicate"}, close=True)
                        return
                    if cl < 0 or (not is_dir and cl > fentry["size"]) or (meta["reserved_bytes"] + cl > meta["total_bytes"]):
                        self._send_json(413, {"error": "upload exceeds offered size"}, close=True)
                        return
                    fentry["in_progress"] = True
                    meta["reserved_bytes"] += cl
                    meta["last_ts"] = time.time()
                    save_dir = meta["save_dir"]

                dest = unique_dest_path(save_dir, rel_path)

                if is_dir:
                    os.makedirs(dest, exist_ok=True)
                    with daemon.lock:
                        fentry["in_progress"] = False
                        fentry["received"] = True
                        meta["received_count"] += 1
                        meta["last_ts"] = time.time()
                        meta["saved_paths"].append(dest)
                    self._send_json(200, {"ok": True})
                    return

                os.makedirs(os.path.dirname(dest), exist_ok=True)
                part_path = f"{dest}.{uuid.uuid4().hex[:6]}.shelldeck.part"
                hasher = hashlib.sha256() if expected_sha else None
                remaining = cl

                try:
                    with open(part_path, "wb") as f:
                        while remaining > 0:
                            if tid in daemon.cancel_flags:
                                raise RuntimeError("Cancelado")
                            chunk = self.rfile.read(min(CHUNK_SIZE, remaining))
                            if not chunk:
                                raise RuntimeError("Conexão interrompida")
                            f.write(chunk)
                            if hasher:
                                hasher.update(chunk)
                            remaining -= len(chunk)
                            with daemon.lock:
                                meta["done_bytes"] += len(chunk)
                                meta["last_ts"] = time.time()
                                elapsed = max(0.05, time.time() - meta["start_ts"])
                                if tid in daemon.active:
                                    daemon.active[tid]["done_bytes"] = meta["done_bytes"]
                                    daemon.active[tid]["speed_bps"] = int(meta["done_bytes"] / elapsed)
                            daemon.write_status(force=False)

                    if hasher and hasher.hexdigest() != expected_sha:
                        raise RuntimeError("Falha na verificação de integridade (SHA-256)")

                    os.replace(part_path, dest)
                    with daemon.lock:
                        fentry["in_progress"] = False
                        fentry["received"] = True
                        meta["received_count"] += 1
                        meta["saved_paths"].append(dest)
                    self._send_json(200, {"ok": True, "path": dest})
                except Exception as e:
                    try:
                        if os.path.exists(part_path):
                            os.unlink(part_path)
                    except OSError:
                        pass
                    with daemon.lock:
                        fentry["in_progress"] = False
                        meta["reserved_bytes"] = max(0, meta["reserved_bytes"] - cl)
                        daemon.tokens.pop(tid, None)
                        daemon.active.pop(tid, None)
                        daemon.cancel_flags.discard(tid)
                    daemon.write_status(force=True)
                    self._send_json(500, {"error": str(e)}, close=True)

            def _handle_finish(self):
                body = self._read_json()
                tid = str(body.get("transfer_id") or "")
                token = str(body.get("token") or "")
                with daemon.lock:
                    meta = daemon.tokens.get(tid)
                    if not meta or not secrets.compare_digest(meta["token"], token):
                        meta = None
                    else:
                        daemon.tokens.pop(tid, None)
                        daemon.active.pop(tid, None)
                        daemon.cancel_flags.discard(tid)
                if not meta:
                    self._send_json(403, {"error": "invalid token"}, close=True)
                    return
                daemon.write_status(force=True)

                saved = meta.get("saved_paths") or []
                first_saved = saved[0] if saved else meta["save_dir"]
                daemon.add_recent({
                    "id": tid,
                    "direction": "receive",
                    "peer_name": meta["from_name"],
                    "label": meta["label"],
                    "file_count": meta["file_count"],
                    "total_bytes": meta["done_bytes"],
                    "path": first_saved,
                    "save_dir": meta["save_dir"],
                    "status": "ok",
                    "timestamp": time.time(),
                })
                notify_desktop(
                    f"Recebido de {meta['from_name']}",
                    f"{meta['label']} ({fmt_size(meta['done_bytes'])}) salvo em {os.path.basename(meta['save_dir'])}",
                )
                self._send_json(200, {"ok": True})

        return Handler

    def run(self):
        os.makedirs(CACHE_DIR, exist_ok=True)
        write_atomic(PID_PATH, str(os.getpid()))
        write_atomic(TOKEN_PATH, self.control_token, mode=0o600)

        install_nautilus_integration([], scripts_enabled=bool(self.settings.get("nautilus_scripts", True)))

        self._setup_udp()
        self.http_server = ThreadingHTTPServerV4(("0.0.0.0", self.settings["port"]), self._make_handler())
        self._start_avahi_publish()

        def handle_sig(_signum, _frame):
            self.stop_event.set()
            if self.http_server:
                threading.Thread(target=self.http_server.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, handle_sig)
        signal.signal(signal.SIGINT, handle_sig)

        threading.Thread(target=self._udp_listener_loop, daemon=True).start()
        threading.Thread(target=self._announce_loop, daemon=True).start()
        threading.Thread(target=self.browse_avahi_once, daemon=True).start()

        self.write_status(force=True)
        log(f"Daemon iniciado: {self.settings['device_name']} na porta {self.settings['port']}")

        try:
            self.http_server.serve_forever()
        finally:
            self.stop_event.set()
            if self.avahi_pub_proc:
                try:
                    self.avahi_pub_proc.terminate()
                except Exception:
                    pass
            if self.udp_sock:
                try:
                    self.udp_sock.close()
                except Exception:
                    pass
            self.write_status(force=True)
            for p in (PID_PATH, TOKEN_PATH):
                try:
                    os.unlink(p)
                except OSError:
                    pass
            log("Daemon finalizado")


# --------------------------------------------------------------- Local Control Client


def send_local_control(payload, timeout=5):
    settings = load_settings()
    token = read_control_token()
    if not token or daemon_pid() is None:
        return None
    try:
        raw = json.dumps(payload).encode("utf-8")
        conn = http.client.HTTPConnection("127.0.0.1", settings["port"], timeout=timeout)
        conn.request(
            "POST",
            "/local/control",
            body=raw,
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(raw)),
                "X-Local-Token": token,
            },
        )
        r = conn.getresponse()
        out = r.read().decode("utf-8", errors="replace")
        conn.close()
        return json.loads(out or "{}")
    except Exception:
        return None


def ensure_daemon_running():
    if daemon_pid() is not None:
        return True
    # Tenta via systemd --user primeiro
    r = subprocess.run(["systemctl", "--user", "start", UNIT_NAME], capture_output=True, check=False)
    if r.returncode == 0:
        for _ in range(20):
            if daemon_pid() is not None and read_control_token():
                return True
            time.sleep(0.15)
    # Fallback: inicia diretamente em sessão separada
    subprocess.Popen(
        [sys.executable, os.path.realpath(__file__), "daemon"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    for _ in range(25):
        if daemon_pid() is not None and read_control_token():
            return True
        time.sleep(0.15)
    return daemon_pid() is not None


# --------------------------------------------------------------- Systemd Setup


UNIT_TEXT = """[Unit]
Description=ShellDeck LAN Drop (Fedora file transfer)
After=network-online.target

[Service]
ExecStart=/usr/bin/python3 %s daemon
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
"""


def cmd_setup():
    settings = load_settings()
    save_settings(settings)
    os.makedirs(settings["save_dir"], exist_ok=True)
    install_nautilus_integration([], scripts_enabled=bool(settings.get("nautilus_scripts", True)))

    unit_dir = os.path.expanduser("~/.config/systemd/user")
    os.makedirs(unit_dir, exist_ok=True)
    me = os.path.realpath(__file__)
    write_atomic(os.path.join(unit_dir, UNIT_NAME), UNIT_TEXT % me)

    r = subprocess.run(["systemctl", "--user", "daemon-reload"], capture_output=True, check=False)
    if r.returncode == 0:
        subprocess.run(["systemctl", "--user", "enable", "--now", UNIT_NAME], capture_output=True, check=False)
        subprocess.run(["systemctl", "--user", "restart", UNIT_NAME], capture_output=True, check=False)
    else:
        ensure_daemon_running()

    print(json.dumps({"ok": True, "save_dir": settings["save_dir"], "port": settings["port"]}))


def cmd_stop():
    subprocess.run(["systemctl", "--user", "disable", "--now", UNIT_NAME], capture_output=True, check=False)
    pid = daemon_pid()
    if pid:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    print(json.dumps({"ok": True}))


def cmd_status():
    settings = load_settings()
    st = {}
    try:
        with open(STATUS_PATH, encoding="utf-8") as f:
            st = json.load(f)
    except Exception:
        st = {}
    running = daemon_pid() is not None
    st.setdefault("peers", [])
    st.setdefault("active", [])
    st.setdefault("pending", [])
    st.setdefault("recent", [])
    st["running"] = running
    st["device_id"] = settings["device_id"]
    st["device_name"] = settings["device_name"]
    st["port"] = settings["port"]
    st["save_dir"] = settings["save_dir"]
    st["auto_accept"] = bool(settings.get("auto_accept", True))
    st["nautilus_scripts"] = bool(settings.get("nautilus_scripts", True))
    st["nautilus_python"] = nautilus_python_installed()
    st["local_ips"] = get_local_ips()
    if not running:
        st["peers"] = []
        st["active"] = []
        st["pending"] = []
    print(json.dumps(st, ensure_ascii=False))


# --------------------------------------------------------------- GTK4 / Adwaita Picker


def cmd_pick(paths):
    if not paths:
        return
    ensure_daemon_running()
    send_local_control({"cmd": "discover"})

    try:
        import gi

        gi.require_version("Gtk", "4.0")
        gi.require_version("Adw", "1")
        from gi.repository import Adw, Gio, GLib, Gtk
    except Exception:
        # Fallback sem GTK: envia para o único peer se houver exatamente 1
        time.sleep(0.5)
        try:
            with open(STATUS_PATH, encoding="utf-8") as f:
                peers = json.load(f).get("peers", [])
        except Exception:
            peers = []
        if len(peers) == 1:
            send_local_control({"cmd": "send", "target": peers[0]["id"], "paths": paths})
        else:
            notify_desktop("ShellDeck Drop", "Abra o applet ShellDeck Drop na barra superior para escolher a máquina.")
        return

    items, total_bytes = collect_files_for_send(paths)
    if not items:
        notify_desktop("ShellDeck Drop", "Nenhum arquivo válido selecionado.")
        return

    summary = (
        f"{os.path.basename(paths[0])} ({fmt_size(total_bytes)})"
        if len(paths) == 1
        else f"{len(paths)} itens selecionados · {fmt_size(total_bytes)}"
    )

    class PickerApp(Adw.Application):
        def __init__(self):
            super().__init__(
                application_id="dev.shelldeck.DropPicker",
                flags=Gio.ApplicationFlags.NON_UNIQUE,
            )
            self._timer = 0

        def do_activate(self):
            win = Adw.ApplicationWindow(application=self, title="Enviar para outro PC")
            win.set_default_size(420, 440)
            self._win = win

            tb = Adw.ToolbarView()
            hb = Adw.HeaderBar()
            ref_btn = Gtk.Button.new_from_icon_name("view-refresh-symbolic")
            ref_btn.set_tooltip_text("Buscar máquinas na rede")
            ref_btn.connect("clicked", lambda _b: self._trigger_scan())
            hb.pack_end(ref_btn)
            tb.add_top_bar(hb)

            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14)
            box.set_margin_top(16)
            box.set_margin_bottom(16)
            box.set_margin_start(16)
            box.set_margin_end(16)

            info_lbl = Gtk.Label(label=summary, xalign=0)
            info_lbl.add_css_class("heading")
            info_lbl.set_ellipsize(3)
            box.append(info_lbl)

            sub_lbl = Gtk.Label(label="Clique na máquina de destino para enviar imediatamente:", xalign=0)
            sub_lbl.add_css_class("dim-label")
            box.append(sub_lbl)

            self._listbox = Gtk.ListBox()
            self._listbox.add_css_class("boxed-list")
            self._listbox.set_selection_mode(Gtk.SelectionMode.NONE)
            box.append(self._listbox)

            # Envio manual por IP
            ip_group = Adw.PreferencesGroup(title="Ou enviar por IP / hostname")
            ip_row = Adw.EntryRow(title="IP do outro Fedora (ex.: 192.168.1.50)")
            send_ip_btn = Gtk.Button(label="Enviar")
            send_ip_btn.add_css_class("suggested-action")
            send_ip_btn.set_valign(Gtk.Align.CENTER)

            def on_send_ip(_w=None):
                addr = ip_row.get_text().strip()
                if addr:
                    self._do_send(addr)

            send_ip_btn.connect("clicked", on_send_ip)
            ip_row.connect("entry-activated", on_send_ip)
            ip_row.add_suffix(send_ip_btn)
            ip_group.add(ip_row)
            box.append(ip_group)

            tb.set_content(box)
            win.set_content(tb)
            win.present()

            self._refresh_peers()
            self._timer = GLib.timeout_add(1200, self._on_tick)

        def _trigger_scan(self):
            send_local_control({"cmd": "discover"})
            GLib.timeout_add(350, lambda: (self._refresh_peers(), False)[1])

        def _on_tick(self):
            self._refresh_peers()
            return True

        def _refresh_peers(self):
            while True:
                child = self._listbox.get_first_child()
                if child is None:
                    break
                self._listbox.remove(child)

            peers = []
            try:
                with open(STATUS_PATH, encoding="utf-8") as f:
                    peers = json.load(f).get("peers", [])
            except Exception:
                peers = []

            if not peers:
                row = Adw.ActionRow(
                    title="Procurando máquinas Fedora na rede…",
                    subtitle="Certifique-se de que o ShellDeck Drop está ativo no outro PC.",
                )
                row.add_prefix(Gtk.Image.new_from_icon_name("system-search-symbolic"))
                self._listbox.append(row)
                return

            for peer in peers:
                row = Adw.ActionRow(
                    title=peer.get("name") or peer.get("ip"),
                    subtitle=f"{peer.get('ip')} · {peer.get('os', 'Fedora')}",
                )
                row.add_prefix(Gtk.Image.new_from_icon_name("computer-symbolic"))
                btn = Gtk.Button(label="Enviar")
                btn.add_css_class("suggested-action")
                btn.set_valign(Gtk.Align.CENTER)
                pid = peer.get("id") or peer.get("ip")
                btn.connect("clicked", lambda _b, target=pid: self._do_send(target))
                row.add_suffix(btn)
                row.set_activatable_widget(btn)
                self._listbox.append(row)

        def _do_send(self, target):
            res = send_local_control({"cmd": "send", "target": target, "paths": paths})
            if not res or not res.get("ok"):
                err = (res or {}).get("error") or "Não foi possível iniciar o envio."
                notify_desktop("ShellDeck Drop", err)
            if self._timer:
                GLib.source_remove(self._timer)
                self._timer = 0
            self.quit()

    app = PickerApp()
    app.run([])


# --------------------------------------------------------------- CLI Dispatch


def main():
    if len(sys.argv) < 2:
        print("Uso: shelldeck_drop.py <daemon|setup|stop|status|discover|send|pick|accept|decline|cancel|set-name|set-save-dir|set-auto-accept|install-nautilus|uninstall-nautilus|clear-recent>", file=sys.stderr)
        sys.exit(2)

    cmd = sys.argv[1]
    args = sys.argv[2:]

    if cmd == "daemon":
        DropDaemon().run()
    elif cmd == "setup":
        cmd_setup()
    elif cmd == "stop":
        cmd_stop()
    elif cmd == "status":
        cmd_status()
    elif cmd == "discover":
        ensure_daemon_running()
        res = send_local_control({"cmd": "discover"}) or {"ok": False}
        print(json.dumps(res))
    elif cmd == "send":
        if len(args) < 2:
            print("Uso: shelldeck_drop.py send TARGET PATH...", file=sys.stderr)
            sys.exit(2)
        target, paths = args[0], args[1:]
        ensure_daemon_running()
        res = send_local_control({"cmd": "send", "target": target, "paths": paths})
        if not res or not res.get("ok"):
            msg = (res or {}).get("error") or "Falha ao comunicar com o serviço ShellDeck Drop."
            notify_desktop("ShellDeck Drop", msg)
            print(msg, file=sys.stderr)
            sys.exit(1)
        print(json.dumps(res))
    elif cmd == "pick":
        cmd_pick(args)
    elif cmd == "accept":
        if not args:
            sys.exit(2)
        always = len(args) > 1 and args[1] == "always"
        res = send_local_control({"cmd": "accept", "id": args[0], "always": always}) or {"ok": False}
        print(json.dumps(res))
    elif cmd == "decline":
        if not args:
            sys.exit(2)
        res = send_local_control({"cmd": "decline", "id": args[0]}) or {"ok": False}
        print(json.dumps(res))
    elif cmd == "cancel":
        if not args:
            sys.exit(2)
        res = send_local_control({"cmd": "cancel", "id": args[0]}) or {"ok": False}
        print(json.dumps(res))
    elif cmd == "clear-recent":
        res = send_local_control({"cmd": "clear_recent"}) or {"ok": False}
        print(json.dumps(res))
    elif cmd == "set-name":
        if not args:
            sys.exit(2)
        s = load_settings()
        s["device_name"] = args[0].strip() or default_device_name()
        save_settings(s)
        send_local_control({"cmd": "reload"})
        print(json.dumps({"ok": True, "device_name": s["device_name"]}))
    elif cmd == "set-save-dir":
        if not args:
            sys.exit(2)
        s = load_settings()
        s["save_dir"] = os.path.abspath(os.path.expanduser(args[0].strip()))
        os.makedirs(s["save_dir"], exist_ok=True)
        save_settings(s)
        send_local_control({"cmd": "reload"})
        print(json.dumps({"ok": True, "save_dir": s["save_dir"]}))
    elif cmd == "set-auto-accept":
        if not args:
            sys.exit(2)
        s = load_settings()
        s["auto_accept"] = args[0].lower() in ("1", "true", "sim", "yes", "on")
        save_settings(s)
        send_local_control({"cmd": "reload"})
        print(json.dumps({"ok": True, "auto_accept": s["auto_accept"]}))
    elif cmd == "set-nautilus-scripts":
        if not args:
            sys.exit(2)
        s = load_settings()
        s["nautilus_scripts"] = args[0].lower() in ("1", "true", "sim", "yes", "on")
        save_settings(s)
        send_local_control({"cmd": "reload"})
        print(json.dumps({"ok": True, "nautilus_scripts": s["nautilus_scripts"]}))
    elif cmd == "install-nautilus":
        s = load_settings()
        peers = []
        try:
            with open(STATUS_PATH, encoding="utf-8") as f:
                peers = json.load(f).get("peers", [])
        except Exception:
            pass
        install_nautilus_integration(peers, scripts_enabled=bool(s.get("nautilus_scripts", True)))
        print(json.dumps({"ok": True, "nautilus_python": nautilus_python_installed()}))
    elif cmd == "uninstall-nautilus":
        uninstall_nautilus_integration()
        print(json.dumps({"ok": True}))
    else:
        print(f"Comando desconhecido: {cmd}", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
