#!/usr/bin/env python3
# shelldeck_flow.py: daemon de descoberta LAN e controlador Logitech MX (HID++ 2.0)
# para o ShellDeck Flow (KVM nativo Wayland + Logitech Easy-Switch sincronizado).
#
# Recursos:
# - Descoberta automática zero-config na LAN: UDP Multicast (224.0.0.168:53319) + Broadcast + Avahi
# - Inventário em tempo real de dispositivos Logitech (MX Master 3, MX Keys, Brio 300, etc.)
#   com leitura de bateria via /sys/class/power_supply/hidpp_battery_*
# - Troca sincronizada de canal Easy-Switch via HID++ 2.0 (feature 0x1814 Change Host)
#   diretamente em /dev/hidraw* (sem depender do Solaar)
# - Serviço systemd de usuário (shelldeck-flow.service) com status atômico em
#   ~/.cache/shelldeck/flow/status.json
#
# SPDX-License-Identifier: GPL-3.0-or-later

import glob
import json
import os
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid

CONFIG_DIR = os.path.join(
    os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"),
    "shelldeck",
    "flow",
)
CACHE_DIR = os.path.join(
    os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"),
    "shelldeck",
    "flow",
)
SETTINGS_PATH = os.path.join(CONFIG_DIR, "settings.json")
STATUS_PATH = os.path.join(CACHE_DIR, "status.json")
PID_PATH = os.path.join(CACHE_DIR, "daemon.pid")
LOG_PATH = os.path.join(CACHE_DIR, "flow.log")
UNIT_NAME = "shelldeck-flow.service"

DISCOVERY_PORT = 53319
KVM_UDP_PORT = 53320
MULTICAST_GROUP = "224.0.0.168"
AVAHI_TYPE = "_shelldeck-flow._udp"
PEER_TTL_SEC = 25.0
ANNOUNCE_INTERVAL_SEC = 5.0
LOGITECH_SCAN_INTERVAL_SEC = 8.0

CAPACITY_LEVEL_MAP = {
    "Full": 100,
    "High": 80,
    "Normal": 55,
    "Low": 20,
    "Critical": 5,
}


def detect_os_label():
    try:
        with open("/etc/os-release", encoding="utf-8") as f:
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
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def load_settings():
    os.makedirs(CONFIG_DIR, exist_ok=True)
    data = {}
    if os.path.exists(SETTINGS_PATH):
        try:
            with open(SETTINGS_PATH, encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            data = {}
    changed = False
    if not data.get("device_id"):
        data["device_id"] = uuid.uuid4().hex[:12]
        changed = True
    if not data.get("device_name"):
        data["device_name"] = default_device_name()
        changed = True
    if not data.get("udp_port"):
        data["udp_port"] = KVM_UDP_PORT
        changed = True
    if changed:
        save_settings(data)
    return data


def save_settings(data):
    os.makedirs(CONFIG_DIR, exist_ok=True)
    write_atomic(SETTINGS_PATH, json.dumps(data, indent=2, ensure_ascii=False) + "\n", 0o600)


def get_local_ips():
    ips = []
    try:
        out = subprocess.check_output(
            ["ip", "-4", "-o", "addr", "show", "scope", "global"],
            text=True,
            timeout=2,
        )
        for line in out.splitlines():
            parts = line.split()
            for i, tok in enumerate(parts):
                if tok == "inet" and i + 1 < len(parts):
                    ip = parts[i + 1].split("/")[0]
                    if ip and not ip.startswith("127.") and ip not in ips:
                        ips.append(ip)
    except Exception:
        pass
    if not ips:
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect(("192.0.2.1", 80))
            ip = s.getsockname()[0]
            s.close()
            if ip and not ip.startswith("127."):
                ips.append(ip)
        except Exception:
            pass
    return ips


def _read_text(path):
    try:
        with open(path, encoding="utf-8", errors="ignore") as f:
            return f.read().strip()
    except Exception:
        return ""


def _read_power_supplies():
    """Mapeia nomes/seriais de baterias hidpp_battery_* do kernel Linux."""
    items = []
    for base in sorted(glob.glob("/sys/class/power_supply/hidpp_battery_*")):
        model = _read_text(os.path.join(base, "model_name"))
        serial = _read_text(os.path.join(base, "serial_number")).lower()
        cap_raw = _read_text(os.path.join(base, "capacity"))
        level = _read_text(os.path.join(base, "capacity_level"))
        status = _read_text(os.path.join(base, "status"))
        pct = None
        if cap_raw.isdigit():
            pct = int(cap_raw)
        elif level in CAPACITY_LEVEL_MAP:
            pct = CAPACITY_LEVEL_MAP[level]
        items.append({
            "model": model,
            "serial": serial,
            "battery": pct,
            "level": level,
            "charging": status.lower() == "charging",
            "status": status,
        })
    return items


def _classify_device_kind(name):
    low = (name or "").lower()
    if any(k in low for k in ("mouse", "master", "anywhere", "lift", "vertical", "ergo m", "trackball", "g502", "g pro", "pebble")):
        return "mouse"
    if any(k in low for k in ("key", "keyboard", "teclado", "k380", "k780", "k850", "craft", "ergo k", "pop keys")):
        return "keyboard"
    if any(k in low for k in ("brio", "cam", "c920", "c922", "streamcam", "webcam")):
        return "camera"
    if "receiver" in low or "bolt" in low or "unifying" in low:
        return "receiver"
    return "device"


def scan_logitech_devices():
    """Detecta periféricos Logitech MX (Unifying/Bolt/Bluetooth) e câmeras USB."""
    batteries = _read_power_supplies()
    devices = []
    seen_keys = set()

    for uevent_path in sorted(glob.glob("/sys/class/hidraw/hidraw*/device/uevent")):
        hidraw_name = uevent_path.split("/")[4]  # hidraw0, hidraw1...
        hidraw_dev = f"/dev/{hidraw_name}"
        kv = {}
        for line in _read_text(uevent_path).splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                kv[k.strip()] = v.strip()

        hid_id = kv.get("HID_ID", "")
        hid_name = kv.get("HID_NAME", "")
        driver = kv.get("DRIVER", "")
        phys = kv.get("HID_PHYS", "")
        uniq = kv.get("HID_UNIQ", "").lower()

        # Vendor Logitech = 0000046D
        parts = hid_id.split(":")
        vendor = parts[1].upper() if len(parts) >= 3 else ""
        product = parts[2].upper() if len(parts) >= 3 else ""
        if vendor != "0000046D":
            continue

        kind = _classify_device_kind(hid_name)
        if kind == "receiver":
            continue

        slot = 0
        if ":" in phys:
            tail = phys.rsplit(":", 1)[-1]
            if tail.isdigit():
                slot = int(tail)

        # Associa bateria pelo serial ou nome
        bat = None
        bat_level = ""
        charging = False
        for b in batteries:
            if (uniq and b["serial"] and uniq == b["serial"]) or (
                b["model"] and hid_name and (
                    b["model"].lower() in hid_name.lower()
                    or hid_name.lower() in b["model"].lower()
                    or ("mx master" in b["model"].lower() and "mx master" in hid_name.lower())
                    or ("mx keys" in b["model"].lower() and "mx keys" in hid_name.lower())
                )
            ):
                bat = b["battery"]
                bat_level = b["level"]
                charging = b["charging"]
                break

        can_switch = driver in ("logitech-hidpp-device", "hid-generic") and kind in ("mouse", "keyboard")
        readable = os.access(hidraw_dev, os.R_OK | os.W_OK)

        key = f"{kind}:{uniq or hid_name}:{slot}"
        if key in seen_keys:
            continue
        seen_keys.add(key)

        devices.append({
            "name": hid_name or "Logitech HID++",
            "kind": kind,
            "slot": slot,
            "hidraw": hidraw_dev,
            "product_id": product[-4:] if len(product) >= 4 else product,
            "serial": uniq,
            "battery": bat,
            "battery_level": bat_level,
            "charging": charging,
            "can_switch_host": can_switch,
            "writable": readable,
        })

    # Detecta também câmeras Logitech USB (ex: Brio 300)
    for vid_path in sorted(glob.glob("/sys/bus/usb/devices/*/idVendor")):
        if _read_text(vid_path).lower() != "046d":
            continue
        dev_dir = os.path.dirname(vid_path)
        prod_name = _read_text(os.path.join(dev_dir, "product"))
        pid = _read_text(os.path.join(dev_dir, "idProduct")).upper()
        if not prod_name:
            continue
        kind = _classify_device_kind(prod_name)
        if kind != "camera":
            continue
        key = f"camera:{pid}:{prod_name}"
        if key in seen_keys:
            continue
        seen_keys.add(key)
        devices.append({
            "name": prod_name,
            "kind": "camera",
            "slot": 0,
            "hidraw": "",
            "product_id": pid,
            "serial": "",
            "battery": None,
            "battery_level": "",
            "charging": False,
            "can_switch_host": False,
            "writable": False,
        })

    # Ordena: mouse -> keyboard -> camera -> outros
    order = {"mouse": 0, "keyboard": 1, "camera": 2, "device": 3}
    devices.sort(key=lambda d: (order.get(d["kind"], 9), d["slot"], d["name"]))
    return devices


def _hidpp_exchange(fd, report_id, dev_idx, feat_idx, func_sw, payload, timeout=0.35):
    """Envia um pacote HID++ 2.0 longo (20 bytes) e aguarda resposta correspondente."""
    pkt = bytearray(20)
    pkt[0] = report_id  # 0x11 = long HID++ 2.0 report
    pkt[1] = dev_idx & 0xFF
    pkt[2] = feat_idx & 0xFF
    pkt[3] = func_sw & 0xFF
    for i, b in enumerate(payload[:16]):
        pkt[4 + i] = b & 0xFF

    # Limpa buffer pendente
    while True:
        r, _, _ = select.select([fd], [], [], 0.0)
        if not r:
            break
        try:
            os.read(fd, 64)
        except OSError:
            break

    os.write(fd, bytes(pkt))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rem = max(0.01, deadline - time.monotonic())
        r, _, _ = select.select([fd], [], [], rem)
        if not r:
            break
        try:
            resp = os.read(fd, 64)
        except OSError:
            break
        if len(resp) < 7:
            continue
        if resp[0] not in (0x10, 0x11):
            continue
        # Erro HID++ 2.0 (feature 0xFF ou 0x8F)
        if resp[2] in (0x8F, 0xFF):
            return None
        if resp[2] == (feat_idx & 0xFF) and (resp[3] & 0xF0) == (func_sw & 0xF0):
            return resp
    return None


def hidpp_switch_host(hidraw_path, slot, host_channel):
    """
    Troca o host Easy-Switch de um dispositivo Logitech MX via HID++ 2.0
    (Feature 0x1814 CHANGE_HOST, Function 0x01 SetCurrentHost).
    host_channel: 1, 2 ou 3.
    """
    host_idx = int(host_channel) - 1
    if host_idx < 0 or host_idx > 2:
        return False, "Canal inválido (use 1, 2 ou 3)"
    if not hidraw_path or not os.path.exists(hidraw_path):
        return False, "Dispositivo hidraw não encontrado"

    fd = -1
    try:
        fd = os.open(hidraw_path, os.O_RDWR | os.O_NONBLOCK)
        # Dispositivos sub-hidraw (logitech-hidpp-device) aceitam dev_idx = slot ou 0xFF
        candidates = []
        if slot and 1 <= slot <= 6:
            candidates.append(slot)
        candidates.append(0xFF)

        sw_id = 0x0D
        for dev_idx in candidates:
            # IRoot (0x00) -> getFeature(0x1814) -> function 0x00
            resp = _hidpp_exchange(fd, 0x11, dev_idx, 0x00, 0x00 | sw_id, [0x18, 0x14, 0x00])
            if not resp or len(resp) < 5:
                continue
            feat_idx = resp[4]
            if feat_idx == 0:
                continue
            # Feature 0x1814 -> setCurrentHost (function 1 => 0x10 | sw_id), param0 = host_idx
            pkt = bytearray(20)
            pkt[0] = 0x11
            pkt[1] = dev_idx & 0xFF
            pkt[2] = feat_idx & 0xFF
            pkt[3] = 0x10 | sw_id
            pkt[4] = host_idx & 0xFF
            os.write(fd, bytes(pkt))
            return True, f"Canal {host_channel} enviado (dev_idx={dev_idx}, feat=0x{feat_idx:02x})"

        return False, "Dispositivo não respondeu à feature Change Host (0x1814)"
    except PermissionError:
        return False, f"Sem permissão em {hidraw_path}"
    except OSError as e:
        return False, str(e)
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass


def switch_all_logitech_hosts(channel):
    """Troca mouse e teclado Logitech MX juntos para o canal Easy-Switch (1, 2 ou 3)."""
    devs = scan_logitech_devices()
    targets = [d for d in devs if d.get("can_switch_host") and d.get("hidraw")]
    results = []
    # Troca teclado primeiro, depois mouse (ou em paralelo leve), garantindo que ambos mudem
    targets.sort(key=lambda d: (0 if d["kind"] == "keyboard" else 1))
    for d in targets:
        ok, msg = hidpp_switch_host(d["hidraw"], d.get("slot", 0), channel)
        results.append({
            "name": d["name"],
            "kind": d["kind"],
            "ok": ok,
            "message": msg,
        })
    return {
        "channel": int(channel),
        "switched": sum(1 for r in results if r["ok"]),
        "total": len(results),
        "results": results,
    }


class FlowDaemon:
    def __init__(self):
        self.settings = load_settings()
        self.os_label = detect_os_label()
        self.stop_event = threading.Event()
        self.lock = threading.Lock()
        self.peers = {}  # peer_id -> dict
        self.logitech = []
        self.avahi_proc = None
        self.disc_sock = None

    def _build_announce_packet(self):
        payload = {
            "app": "shelldeck-flow",
            "v": 1,
            "id": self.settings["device_id"],
            "name": self.settings["device_name"],
            "os": self.os_label,
            "udp_port": int(self.settings.get("udp_port", KVM_UDP_PORT)),
            "has_logitech": any(d.get("can_switch_host") for d in self.logitech),
            "ts": time.time(),
        }
        return json.dumps(payload).encode("utf-8")

    def send_announce(self):
        data = self._build_announce_packet()
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
            try:
                s.sendto(data, (MULTICAST_GROUP, DISCOVERY_PORT))
            except OSError:
                pass
            try:
                s.sendto(data, ("255.255.255.255", DISCOVERY_PORT))
            except OSError:
                pass
            s.close()
        except OSError:
            pass

    def _start_avahi(self):
        if not shutil.which("avahi-publish-service"):
            return
        try:
            self.avahi_proc = subprocess.Popen(
                [
                    "avahi-publish-service",
                    self.settings["device_name"],
                    AVAHI_TYPE,
                    str(self.settings.get("udp_port", KVM_UDP_PORT)),
                    f"id={self.settings['device_id']}",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception:
            self.avahi_proc = None

    def _discovery_loop(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        except (AttributeError, OSError):
            pass
        sock.bind(("", DISCOVERY_PORT))
        try:
            mreq = struct.pack("4s4s", socket.inet_aton(MULTICAST_GROUP), socket.inet_aton("0.0.0.0"))
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
        except OSError:
            pass
        sock.settimeout(1.0)
        self.disc_sock = sock

        while not self.stop_event.is_set():
            try:
                data, addr = sock.recvfrom(4096)
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                msg = json.loads(data.decode("utf-8", errors="ignore"))
            except Exception:
                continue
            if not isinstance(msg, dict) or msg.get("app") != "shelldeck-flow":
                continue
            pid = str(msg.get("id") or "").strip()
            if not pid or pid == self.settings["device_id"]:
                continue
            try:
                raw_port = int(msg.get("udp_port") or KVM_UDP_PORT)
                if not (1024 <= raw_port <= 65535):
                    raw_port = KVM_UDP_PORT
            except (ValueError, TypeError):
                raw_port = KVM_UDP_PORT

            changed = False
            with self.lock:
                prev = self.peers.get(pid)
                entry = {
                    "id": pid[:32],
                    "name": str(msg.get("name") or addr[0])[:64],
                    "ip": addr[0],
                    "udp_port": raw_port,
                    "os": str(msg.get("os") or "Fedora Linux")[:64],
                    "has_logitech": bool(msg.get("has_logitech", False)),
                    "last_seen": time.time(),
                }
                if (not prev) or prev["ip"] != entry["ip"] or prev["name"] != entry["name"] or prev["udp_port"] != entry["udp_port"]:
                    changed = True
                self.peers[pid] = entry
            if changed:
                self.write_status()

        try:
            sock.close()
        except OSError:
            pass

    def _housekeeping_loop(self):
        last_announce = 0.0
        last_logi = 0.0
        while not self.stop_event.is_set():
            now = time.time()
            dirty = False

            if now - last_logi >= LOGITECH_SCAN_INTERVAL_SEC:
                last_logi = now
                new_logi = scan_logitech_devices()
                with self.lock:
                    if new_logi != self.logitech:
                        self.logitech = new_logi
                        dirty = True

            if now - last_announce >= ANNOUNCE_INTERVAL_SEC:
                last_announce = now
                self.send_announce()

            with self.lock:
                expired = [pid for pid, p in self.peers.items() if now - p["last_seen"] > PEER_TTL_SEC]
                for pid in expired:
                    del self.peers[pid]
                    dirty = True

            if dirty:
                self.write_status()

            self.stop_event.wait(1.0)

    def write_status(self, running=True):
        with self.lock:
            peers_list = sorted(self.peers.values(), key=lambda p: p["name"].lower())
            logi_list = list(self.logitech)
        payload = {
            "running": running,
            "pid": os.getpid() if running else 0,
            "device_id": self.settings["device_id"],
            "device_name": self.settings["device_name"],
            "os": self.os_label,
            "local_ips": get_local_ips(),
            "udp_port": int(self.settings.get("udp_port", KVM_UDP_PORT)),
            "peers": peers_list,
            "logitech": logi_list,
            "updated_at": time.time(),
        }
        try:
            write_atomic(STATUS_PATH, json.dumps(payload, indent=2, ensure_ascii=False) + "\n")
        except Exception:
            pass

    def run(self):
        os.makedirs(CACHE_DIR, exist_ok=True)
        write_atomic(PID_PATH, f"{os.getpid()}\n")
        self.logitech = scan_logitech_devices()
        self._start_avahi()
        self.write_status(running=True)
        self.send_announce()

        t_disc = threading.Thread(target=self._discovery_loop, daemon=True)
        t_hk = threading.Thread(target=self._housekeeping_loop, daemon=True)
        t_disc.start()
        t_hk.start()

        def _handle_sig(_signum, _frame):
            self.stop_event.set()

        signal.signal(signal.SIGTERM, _handle_sig)
        signal.signal(signal.SIGINT, _handle_sig)
        signal.signal(signal.SIGUSR1, lambda _s, _f: self.send_announce())

        try:
            while not self.stop_event.is_set():
                time.sleep(0.5)
        finally:
            self.stop_event.set()
            if self.avahi_proc:
                try:
                    self.avahi_proc.terminate()
                except Exception:
                    pass
            self.write_status(running=False)
            try:
                os.unlink(PID_PATH)
            except OSError:
                pass


def is_daemon_running():
    if not os.path.exists(PID_PATH):
        return False, 0
    try:
        pid = int(_read_text(PID_PATH))
        os.kill(pid, 0)
        return True, pid
    except Exception:
        return False, 0


def cmd_setup():
    unit_dir = os.path.expanduser("~/.config/systemd/user")
    os.makedirs(unit_dir, exist_ok=True)
    script_path = os.path.abspath(__file__)
    unit_path = os.path.join(unit_dir, UNIT_NAME)
    unit_content = f"""[Unit]
Description=ShellDeck Flow (Descoberta LAN e Logitech MX HID++)
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 {script_path} daemon
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
"""
    write_atomic(unit_path, unit_content)
    try:
        subprocess.run(["systemctl", "--user", "daemon-reload"], check=False, timeout=5)
        subprocess.run(["systemctl", "--user", "enable", "--now", UNIT_NAME], check=False, timeout=8)
        time.sleep(0.4)
    except Exception:
        pass
    running, _ = is_daemon_running()
    if not running:
        # Fallback sem systemd (ex: sessão sem dbus systemd)
        subprocess.Popen(
            [sys.executable, script_path, "daemon"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        time.sleep(0.4)
    return cmd_status()


def cmd_stop():
    try:
        subprocess.run(["systemctl", "--user", "disable", "--now", UNIT_NAME], check=False, timeout=8)
    except Exception:
        pass
    running, pid = is_daemon_running()
    if running and pid > 0:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        time.sleep(0.3)
    return cmd_status()


def cmd_discover():
    running, pid = is_daemon_running()
    if running and pid > 0:
        try:
            os.kill(pid, signal.SIGUSR1)
        except OSError:
            pass
    else:
        d = FlowDaemon()
        d.send_announce()
    time.sleep(0.25)
    return cmd_status()


def cmd_status():
    running, pid = is_daemon_running()
    data = {}
    if os.path.exists(STATUS_PATH):
        try:
            with open(STATUS_PATH, encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            data = {}
    cfg = load_settings()
    data["running"] = running
    data["pid"] = pid
    data["device_id"] = cfg["device_id"]
    data["device_name"] = cfg["device_name"]
    data["udp_port"] = int(cfg.get("udp_port", KVM_UDP_PORT))
    data["local_ips"] = get_local_ips()
    data.setdefault("peers", [])
    if not running or not data.get("logitech"):
        data["logitech"] = scan_logitech_devices()
    print(json.dumps(data, indent=2, ensure_ascii=False))
    return 0


def cmd_set_name(name):
    cfg = load_settings()
    cfg["device_name"] = name.strip()[:48] or default_device_name()
    save_settings(cfg)
    running, _ = is_daemon_running()
    if running:
        cmd_stop()
        cmd_setup()
        return 0
    return cmd_status()


def cmd_set_port(port_str):
    try:
        port = int(port_str)
        if not (1024 <= port <= 65535):
            raise ValueError("porta fora da faixa")
    except ValueError:
        print(json.dumps({"error": "Porta inválida (1024-65535)"}))
        return 2
    cfg = load_settings()
    cfg["udp_port"] = port
    save_settings(cfg)
    running, _ = is_daemon_running()
    if running:
        cmd_stop()
        cmd_setup()
        return 0
    return cmd_status()


def main():
    args = sys.argv[1:]
    if not args:
        return cmd_status()
    cmd = args[0]
    if cmd == "daemon":
        FlowDaemon().run()
        return 0
    if cmd == "setup":
        return cmd_setup()
    if cmd == "stop":
        return cmd_stop()
    if cmd == "status":
        return cmd_status()
    if cmd == "discover":
        return cmd_discover()
    if cmd == "devices":
        print(json.dumps(scan_logitech_devices(), indent=2, ensure_ascii=False))
        return 0
    if cmd == "switch-host":
        if len(args) < 2:
            print(json.dumps({"error": "Informe o canal (1, 2 ou 3)"}))
            return 2
        res = switch_all_logitech_hosts(int(args[1]))
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return 0 if res["switched"] > 0 else 1
    if cmd == "set-name":
        if len(args) < 2:
            return 2
        return cmd_set_name(" ".join(args[1:]))
    if cmd == "set-port":
        if len(args) < 2:
            return 2
        return cmd_set_port(args[1])
    print(f"Comando desconhecido: {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
