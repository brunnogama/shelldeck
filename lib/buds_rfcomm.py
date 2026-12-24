#!/usr/bin/env python3
"""
Helper RFCOMM para Samsung Galaxy Buds (Pro / 2 Pro / 3 Pro / 4 Pro) no Linux.
Usa apenas a biblioteca padrão do Python (AF_BLUETOOTH / BTPROTO_RFCOMM) sem depender de sdptool.
Trata corretamente a máscara de tamanho de 10 bits do protocolo Samsung (SOM=0xFD, EOM=0xDD).
"""
import json
import re
import socket
import struct
import subprocess
import sys
import time

SOM = 0xFD
EOM = 0xDD

MSG_STATUS = 0x60
MSG_EXTENDED_STATUS = 0x61
MSG_SET_NOISE = 0x78
MSG_AMBIENT_VOL = 0x81
MSG_EQUALIZER = 0x86
MSG_GAME_MODE = 0x87
MSG_LOCK_TOUCH = 0x90
MSG_VOICE_DETECT = 0x97
MSG_FIND_START = 0xA0
MSG_FIND_STOP = 0xA1
MSG_MUTE_EARBUD = 0xA2

ANC_TO_BYTE = {"off": 0, "anc": 1, "ambient": 2, "adaptive": 3}
BYTE_TO_ANC = {0: "off", 1: "anc", 2: "ambient", 3: "adaptive"}
EQ_TO_BYTE = {"normal": 0, "bass": 1, "soft": 2, "dynamic": 3, "clear": 4, "treble": 5}

MAC_RE = re.compile(r"^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$")
SAMSUNG_UUID_RE = re.compile(r"2e73a4ad|00001102|00001101|a23d00bc|b4a9d6a0", re.I)


def crc16_ccitt(data: bytes) -> int:
    crc = 0
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc


def build_frame(msg_id: int, payload: bytes = b"") -> bytes:
    body = bytes([msg_id]) + payload
    crc = crc16_ccitt(body)
    # Header Samsung Buds Pro/2/3/4: SOM (1B) + header_le (2B: 10 bits tamanho = len(body)+2 CRC)
    size = (len(body) + 2) & 0x03FF
    return bytes([SOM]) + struct.pack("<H", size) + body + struct.pack("<H", crc) + bytes([EOM])


def has_spp_uuid(mac: str) -> bool:
    """Verifica via bluetoothctl (nativo no Fedora) se o dispositivo anuncia SPP/UUID Samsung."""
    try:
        out = subprocess.check_output(
            ["bluetoothctl", "info", mac], stderr=subprocess.DEVNULL, timeout=1.8, text=True
        )
        return bool(SAMSUNG_UUID_RE.search(out))
    except Exception:
        return True


def discover_channels(mac: str):
    # Sem sdptool: se o dispositivo anuncia UUID SPP/Samsung, testa os canais usados pelos Buds Pro/2/3/4
    if not has_spp_uuid(mac):
        return [1, 2]
    return [1, 2, 3, 4, 5, 6, 8, 9, 12]


def open_rfcomm(mac: str):
    if not hasattr(socket, "AF_BLUETOOTH"):
        return None, "AF_BLUETOOTH indisponível nesta build do Python"
    last_err = "sem resposta RFCOMM"
    for ch in discover_channels(mac):
        sock = None
        try:
            sock = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
            sock.settimeout(0.85)
            sock.connect((mac, ch))
            return sock, None
        except Exception as e:
            last_err = str(e)
            if sock:
                try:
                    sock.close()
                except Exception:
                    pass
    return None, last_err


def parse_frames(buf: bytes):
    frames = []
    i = 0
    n = len(buf)
    while i + 6 <= n:
        if buf[i] != SOM:
            i += 1
            continue
        raw_hdr = struct.unpack_from("<H", buf, i + 1)[0]
        # Bits 0..9 = tamanho do payload + id + CRC; bits 10..15 = flags (tipo/fragmento)
        size = raw_hdr & 0x03FF
        if size < 3 or size > 512 or i + 3 + size + 1 > n:
            i += 1
            continue
        end_idx = i + 3 + size
        if buf[end_idx] != EOM:
            i += 1
            continue
        msg_id = buf[i + 3]
        payload = buf[i + 4 : end_idx - 2]
        frames.append((msg_id, payload))
        i = end_idx + 1
    return frames


def extract_status(frames):
    info = {}
    for msg_id, payload in frames:
        if msg_id in (MSG_STATUS, MSG_EXTENDED_STATUS) and len(payload) >= 7:
            bat_l = payload[1] if 0 <= payload[1] <= 100 else None
            bat_r = payload[2] if 0 <= payload[2] <= 100 else None
            bat_case = payload[6] if len(payload) > 6 and 0 <= payload[6] <= 100 else None
            if bat_l is not None:
                info["batteryL"] = bat_l
            if bat_r is not None:
                info["batteryR"] = bat_r
            if bat_case is not None and bat_case <= 100:
                info["batteryCase"] = bat_case
            if msg_id == MSG_EXTENDED_STATUS and len(payload) >= 13:
                cand = payload[12]
                if cand in BYTE_TO_ANC:
                    info["ancMode"] = BYTE_TO_ANC[cand]
    return info


def main():
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "uso: buds_rfcomm.py <MAC> <cmd> [arg]"}))
        sys.exit(2)
    mac = sys.argv[1].strip().upper()
    cmd = sys.argv[2].strip().lower()
    arg = sys.argv[3].strip().lower() if len(sys.argv) > 3 else ""

    if not MAC_RE.match(mac):
        print(json.dumps({"ok": False, "error": "MAC inválido"}))
        sys.exit(2)

    sock, err = open_rfcomm(mac)
    if not sock:
        print(json.dumps({"ok": False, "supported": False, "error": err}))
        sys.exit(1)

    try:
        sock.settimeout(1.1)
        if cmd == "status":
            raw = b""
            t0 = time.monotonic()
            info = {}
            while time.monotonic() - t0 < 1.8 and len(raw) < 1024:
                try:
                    chunk = sock.recv(256)
                    if not chunk:
                        break
                    raw += chunk
                    info = extract_status(parse_frames(raw))
                    if info:
                        break
                except socket.timeout:
                    break
            ok = bool(info)
            print(json.dumps({"ok": ok, "supported": ok, **info}))
            sys.exit(0 if ok else 1)

        frame = None
        if cmd == "anc" and arg in ANC_TO_BYTE:
            frame = build_frame(MSG_SET_NOISE, bytes([ANC_TO_BYTE[arg]]))
        elif cmd == "ambient_level":
            lvl = max(1, min(4, int(arg or "2"))) - 1
            frame = build_frame(MSG_AMBIENT_VOL, bytes([lvl]))
        elif cmd == "voice_detect":
            frame = build_frame(MSG_VOICE_DETECT, bytes([1 if arg in ("1", "true", "on") else 0]))
        elif cmd == "eq" and arg in EQ_TO_BYTE:
            frame = build_frame(MSG_EQUALIZER, bytes([EQ_TO_BYTE[arg]]))
        elif cmd == "gaming":
            frame = build_frame(MSG_GAME_MODE, bytes([1 if arg in ("1", "true", "on") else 0]))
        elif cmd == "lock_touch":
            frame = build_frame(MSG_LOCK_TOUCH, bytes([1 if arg in ("1", "true", "on") else 0]))
        elif cmd == "find":
            if arg == "stop":
                frame = build_frame(MSG_FIND_STOP)
            else:
                sock.sendall(build_frame(MSG_FIND_START))
                time.sleep(0.15)
                if arg == "left":
                    sock.sendall(build_frame(MSG_MUTE_EARBUD, bytes([0, 1])))
                elif arg == "right":
                    sock.sendall(build_frame(MSG_MUTE_EARBUD, bytes([1, 0])))
                else:
                    sock.sendall(build_frame(MSG_MUTE_EARBUD, bytes([0, 0])))
                time.sleep(0.22)
                print(json.dumps({"ok": True, "supported": True, "cmd": cmd, "arg": arg}))
                sys.exit(0)

        if frame is None:
            print(json.dumps({"ok": False, "error": f"comando inválido: {cmd} {arg}"}))
            sys.exit(2)

        sock.sendall(frame)
        time.sleep(0.25)
        print(json.dumps({"ok": True, "supported": True, "cmd": cmd, "arg": arg}))
        sys.exit(0)
    except Exception as e:
        print(json.dumps({"ok": False, "supported": False, "error": str(e)}))
        sys.exit(1)
    finally:
        try:
            sock.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
