#!/usr/bin/env python3
"""ShellDeck IPTV Player — Player nativo GTK4 + Libadwaita + GStreamer com modo PiP,
listas M3U/M3U8 (arquivo local ou URL), favoritos e personalização de logos."""

import argparse
import hashlib
import ipaddress
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import threading
import urllib.parse
import urllib.request

import gi

gi.require_version('Gtk', '4.0')
gi.require_version('Adw', '1')
gi.require_version('Gdk', '4.0')
gi.require_version('GdkPixbuf', '2.0')
gi.require_version('Gst', '1.0')

from gi.repository import Adw, Gdk, GdkPixbuf, Gio, GLib, Gst, Gtk  # noqa: E402

APP_ID = 'br.com.shelldeck.IptvPlayer'
CONFIG_DIR = os.path.join(GLib.get_user_config_dir(), 'shelldeck')
DATA_PATH = os.path.join(CONFIG_DIR, 'iptv.json')
CHANNELS_PATH = os.path.join(CONFIG_DIR, 'iptv-channels.json')
CUSTOM_LOGO_DIR = os.path.join(CONFIG_DIR, 'iptv', 'logos')
CACHE_LOGO_DIR = os.path.join(GLib.get_user_cache_dir(), 'shelldeck', 'iptv', 'logos')
ALLOWED_SCHEMES = ('http', 'https', 'rtsp', 'rtmp')
USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) ShellDeck-IPTV/1.0'
MAX_PLAYLIST_BYTES = 128 * 1024 * 1024
MAX_LOGO_BYTES = 2 * 1024 * 1024

CSS = """
/* ShellDeck Control Center Glass — Padronizado com styles/gnome-blur.css */
window.sd-iptv-win,
window.sd-iptv-dialog {
    background-color: rgba(20, 20, 24, 0.86);
    color: #ffffff;
}
window.sd-iptv-win > box {
    background-color: transparent;
}
.sd-iptv-video-bg {
    background-color: #090a0d;
}
.sd-iptv-hud-top {
    background: linear-gradient(to bottom, rgba(16, 16, 20, 0.82), rgba(16, 16, 20, 0.0));
    padding: 10px 12px 18px 12px;
}
.sd-iptv-hud-bottom {
    background: linear-gradient(to top, rgba(16, 16, 20, 0.86), rgba(16, 16, 20, 0.0));
    padding: 18px 12px 10px 12px;
}
.sd-iptv-badge {
    background-color: rgba(255, 69, 58, 0.90);
    color: #ffffff;
    font-size: 9px;
    font-weight: 800;
    padding: 2px 7px;
    border-radius: 999px;
    letter-spacing: 0.4px;
}
.sd-iptv-badge-warn {
    background-color: rgba(255, 214, 10, 0.90);
    color: #141418;
}
.sd-iptv-title {
    color: #ffffff;
    font-weight: 700;
    font-size: 13px;
    text-shadow: 0 1px 6px rgba(0, 0, 0, 0.80);
}
.sd-iptv-sub {
    color: rgba(255, 255, 255, 0.72);
    font-size: 11px;
    text-shadow: 0 1px 4px rgba(0, 0, 0, 0.80);
}
button.sd-iptv-hud-btn {
    background-color: rgba(24, 24, 28, 0.62);
    background-image: none;
    color: rgba(255, 255, 255, 0.92);
    border-radius: 999px;
    min-width: 28px;
    min-height: 28px;
    padding: 0;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: none;
}
button.sd-iptv-hud-btn:hover {
    background-color: rgba(255, 255, 255, 0.20);
    border-color: rgba(255, 255, 255, 0.28);
    color: #ffffff;
}
button.sd-iptv-hud-btn.fav-on {
    color: #ffd60a;
    border-color: rgba(255, 214, 10, 0.40);
}
button.sd-iptv-hud-btn.close-btn:hover {
    background-color: rgba(255, 69, 58, 0.42);
    border-color: rgba(255, 105, 97, 0.55);
}
.sd-iptv-center-box {
    background-color: rgba(24, 24, 28, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 18px;
    padding: 18px 24px;
}
.sd-iptv-sidebar {
    background-color: rgba(24, 24, 28, 0.78);
    border-left: 1px solid rgba(255, 255, 255, 0.12);
    padding: 12px;
}
.sd-iptv-sb-title {
    color: #ffffff;
    font-weight: 700;
    font-size: 14px;
}
button.sd-iptv-sb-icon {
    background-color: rgba(255, 255, 255, 0.08);
    background-image: none;
    color: rgba(255, 255, 255, 0.88);
    border: 1px solid rgba(255, 255, 255, 0.10);
    border-radius: 999px;
    min-width: 28px;
    min-height: 28px;
    padding: 0;
    box-shadow: none;
}
button.sd-iptv-sb-icon:hover {
    background-color: rgba(255, 255, 255, 0.17);
    color: #ffffff;
}
button.sd-iptv-sb-icon.close-btn:hover {
    background-color: rgba(255, 69, 58, 0.36);
    border-color: rgba(255, 105, 97, 0.48);
}
button.sd-iptv-tab {
    background-color: rgba(255, 255, 255, 0.07);
    background-image: none;
    color: rgba(255, 255, 255, 0.72);
    border: 1px solid rgba(255, 255, 255, 0.09);
    border-radius: 999px;
    min-height: 28px;
    padding: 3px 8px;
    font-size: 11px;
    font-weight: 600;
    box-shadow: none;
}
button.sd-iptv-tab:hover {
    background-color: rgba(255, 255, 255, 0.14);
    color: #ffffff;
}
button.sd-iptv-tab:checked {
    background-color: rgba(255, 255, 255, 0.22);
    border-color: rgba(255, 255, 255, 0.24);
    color: #ffffff;
}
entry.sd-iptv-input,
searchentry.sd-iptv-input {
    background-color: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 12px;
    color: #ffffff;
    box-shadow: none;
}
entry.sd-iptv-input:focus-within,
searchentry.sd-iptv-input:focus-within {
    background-color: rgba(255, 255, 255, 0.10);
    border-color: rgba(255, 255, 255, 0.30);
}
dropdown.sd-iptv-dropdown > button {
    background-color: rgba(255, 255, 255, 0.07);
    background-image: none;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 12px;
    color: rgba(255, 255, 255, 0.90);
    box-shadow: none;
}
dropdown.sd-iptv-dropdown > button:hover {
    background-color: rgba(255, 255, 255, 0.14);
}
list.sd-iptv-list {
    background-color: transparent;
}
list.sd-iptv-list > row {
    background-color: rgba(255, 255, 255, 0.04);
    border-radius: 12px;
    margin: 2px 0;
    padding: 0;
}
list.sd-iptv-list > row:hover {
    background-color: rgba(255, 255, 255, 0.12);
}
.sd-iptv-ch-row {
    padding: 6px 8px;
}
.sd-iptv-ch-logo {
    border-radius: 8px;
    background-color: rgba(255, 255, 255, 0.08);
}
.sd-iptv-src-card {
    background-color: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(255, 255, 255, 0.10);
    border-radius: 12px;
    padding: 8px 10px;
}
button.sd-iptv-action-btn {
    background-color: rgba(255, 255, 255, 0.12);
    background-image: none;
    color: #ffffff;
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 999px;
    padding: 6px 14px;
    font-weight: 600;
    box-shadow: none;
}
button.sd-iptv-action-btn:hover {
    background-color: rgba(255, 255, 255, 0.22);
}
button.sd-iptv-action-btn.primary {
    background-color: rgba(255, 255, 255, 0.24);
    border-color: rgba(255, 255, 255, 0.34);
}
button.sd-iptv-action-btn.primary:hover {
    background-color: rgba(255, 255, 255, 0.32);
}
scale.sd-iptv-vol trough {
    min-height: 4px;
    border-radius: 999px;
    background-color: rgba(255, 255, 255, 0.24);
}
scale.sd-iptv-vol highlight {
    border-radius: 999px;
    background-color: #ffffff;
}
progressbar.sd-iptv-progress trough {
    min-height: 6px;
    border-radius: 999px;
    background-color: rgba(255, 255, 255, 0.14);
}
progressbar.sd-iptv-progress progress {
    min-height: 6px;
    border-radius: 999px;
    background-color: #ffffff;
}
"""


def ensure_dirs():
    os.makedirs(CONFIG_DIR, mode=0o700, exist_ok=True)
    os.makedirs(CUSTOM_LOGO_DIR, mode=0o700, exist_ok=True)
    os.makedirs(CACHE_LOGO_DIR, mode=0o700, exist_ok=True)


def _redact_creds(text: str) -> str:
    return re.sub(r'((?:username|password|pass|token|key)=)[^&\s"\']+', r'\1***', str(text or ''), flags=re.IGNORECASE)


def is_valid_stream_url(url: str) -> bool:
    try:
        p = urllib.parse.urlparse(url.strip())
        return p.scheme.lower() in ALLOWED_SCHEMES and bool(p.netloc)
    except Exception:
        return False


def is_valid_http_url(url: str) -> bool:
    try:
        p = urllib.parse.urlparse(url.strip())
        return p.scheme.lower() in ('http', 'https') and bool(p.netloc)
    except Exception:
        return False


def is_safe_public_http_url(url: str) -> bool:
    """Valida HTTP/HTTPS e bloqueia loopback, redes privadas e link-local (proteção anti-SSRF)."""
    if not is_valid_http_url(url):
        return False
    try:
        host = urllib.parse.urlparse(url.strip()).hostname
        if not host:
            return False
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
        if not infos:
            return False
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if (ip.is_loopback or ip.is_private or ip.is_link_local
                    or ip.is_multicast or ip.is_reserved or ip.is_unspecified):
                return False
        return True
    except Exception:
        return False


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, require_public: bool):
        super().__init__()
        self._require_public = require_public

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        ok = is_safe_public_http_url(newurl) if self._require_public else is_valid_http_url(newurl)
        if not ok:
            raise urllib.error.URLError('Redirecionamento bloqueado por segurança')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class _NoExitArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)


def channel_id_for(url: str) -> str:
    return hashlib.sha1(url.strip().encode('utf-8')).hexdigest()[:16]


def default_data():
    return {
        'sources': [],
        'channels': [],
        'quickChannels': [],
        'totalChannels': 0,
        'favorites': [],
        'customLogos': {},
        'customNames': {},
        'recent': [],
        'lastChannelId': '',
        'pipMode': True,
        'alwaysOnTop': False,
        'sticky': False,
        'volume': 0.85,
        'muted': False,
    }


def _atomic_write_json(path: str, payload):
    ensure_dirs()
    fd, tmp = tempfile.mkstemp(prefix='.iptv-', suffix='.json', dir=CONFIG_DIR)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(payload, f, ensure_ascii=False)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _build_quick_channels(data):
    """Subconjunto leve (favoritos + recentes + primeiros 120) para o applet do GNOME Shell nunca travar."""
    all_ch = data.get('channels', [])
    by_id = {c['id']: c for c in all_ch if isinstance(c, dict) and 'id' in c}
    picked = []
    seen = set()
    for cid in list(data.get('favorites', [])) + list(data.get('recent', [])):
        if cid in by_id and cid not in seen:
            picked.append(by_id[cid])
            seen.add(cid)
    for c in all_ch:
        if len(picked) >= 240:
            break
        cid = c.get('id')
        if cid and cid not in seen:
            picked.append(c)
            seen.add(cid)
    return picked


def load_data():
    ensure_dirs()
    base = default_data()
    if os.path.isfile(DATA_PATH):
        try:
            with open(DATA_PATH, 'r', encoding='utf-8') as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                for k in base:
                    if k in raw and type(raw[k]) is type(base[k]):
                        base[k] = raw[k]
        except Exception as e:
            print(f'[shelldeck-iptv] erro lendo dados: {e}', file=sys.stderr)

    # Canais completos ficam em iptv-channels.json (evita travar o GNOME Shell com listas de dezenas de MB)
    if os.path.isfile(CHANNELS_PATH):
        try:
            with open(CHANNELS_PATH, 'r', encoding='utf-8') as f:
                chs = json.load(f)
            if isinstance(chs, list):
                base['channels'] = chs
        except Exception as e:
            print(f'[shelldeck-iptv] erro lendo canais: {e}', file=sys.stderr)
    elif base['channels']:
        # Migração automática de versão anterior
        try:
            _atomic_write_json(CHANNELS_PATH, base['channels'])
        except Exception:
            pass
    base['totalChannels'] = len(base['channels'])
    return base


def save_data(data, save_channels: bool = False):
    ensure_dirs()
    channels = data.get('channels', [])
    if save_channels:
        _atomic_write_json(CHANNELS_PATH, channels)
    meta = {k: v for k, v in data.items() if k != 'channels'}
    meta['totalChannels'] = len(channels)
    meta['quickChannels'] = _build_quick_channels(data)
    _atomic_write_json(DATA_PATH, meta)


ATTR_RE = re.compile(r'''([a-zA-Z0-9_-]+)=(?:"([^"]*)"|'([^']*)')''')
M3U_HEADER_RE = re.compile(r'#ext(?:inf|m3u)', re.IGNORECASE)


def parse_m3u(text: str, source_id: str, on_progress=None, cancel_ev=None):
    channels = []
    seen = set()
    pending = None
    lines = text.splitlines()
    total_lines = max(1, len(lines))
    for idx, raw_line in enumerate(lines):
        if cancel_ev is not None and cancel_ev.is_set():
            raise InterruptedError('Cancelado pelo usuário')
        if on_progress is not None and (idx % 4000 == 0):
            on_progress(idx / total_lines, len(channels))
        line = raw_line.strip()
        if not line:
            continue
        upper = line.upper()
        if upper.startswith('#EXTINF:'):
            attrs = {k.lower(): (v1 if v1 != '' else v2) for k, v1, v2 in ATTR_RE.findall(line)}
            comma = line.rfind(',')
            title = line[comma + 1:].strip() if comma >= 0 else ''
            if not title:
                title = attrs.get('tvg-name', '').strip() or 'Canal sem nome'
            logo = attrs.get('tvg-logo', '').strip()
            if logo and not is_valid_http_url(logo):
                logo = ''
            group = attrs.get('group-title', '').strip() or 'Geral'
            pending = {
                'name': title,
                'logo': logo,
                'group': group,
            }
        elif upper.startswith('#EXTGRP:'):
            grp = line.split(':', 1)[1].strip()
            if grp:
                if pending is None:
                    pending = {'name': '', 'logo': '', 'group': grp}
                else:
                    pending['group'] = grp
        elif line.startswith('#'):
            continue
        else:
            if is_valid_stream_url(line):
                cid = channel_id_for(line)
                if cid not in seen:
                    seen.add(cid)
                    fallback_name = os.path.basename(urllib.parse.urlparse(line).path) or line
                    meta = pending or {'name': fallback_name, 'logo': '', 'group': 'Geral'}
                    channels.append({
                        'id': cid,
                        'name': meta['name'] or fallback_name,
                        'url': line,
                        'group': meta['group'] or 'Geral',
                        'logo': meta['logo'],
                        'sourceId': source_id,
                    })
            pending = None
    if on_progress is not None:
        on_progress(1.0, len(channels))
    return channels


def fetch_url_bytes(url: str, max_bytes: int, timeout: int = 12, require_public: bool = True, on_progress=None, cancel_ev=None) -> bytes:
    ok = is_safe_public_http_url(url) if require_public else is_valid_http_url(url)
    if not ok:
        raise ValueError('URL bloqueada ou inválida (use http:// ou https:// público)')
    # Se a URL inicial já for pública, exige que redirecionamentos também permaneçam públicos
    redir_public = True if require_public else is_safe_public_http_url(url)
    opener = urllib.request.build_opener(_SafeRedirectHandler(redir_public))
    req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT, 'Accept': '*/*'})
    with opener.open(req, timeout=timeout) as resp:
        cl_raw = resp.headers.get('Content-Length') if resp.headers else None
        total = int(cl_raw) if (cl_raw and cl_raw.isdigit()) else 0
        if total > max_bytes:
            raise ValueError(f'Arquivo excede o limite máximo ({max_bytes // (1024 * 1024)} MB)')
        buf = bytearray()
        last_report = 0
        while True:
            if cancel_ev is not None and cancel_ev.is_set():
                raise InterruptedError('Download cancelado')
            chunk = resp.read(65536)
            if not chunk:
                break
            buf.extend(chunk)
            if len(buf) > max_bytes:
                raise ValueError(f'Arquivo excede o limite máximo ({max_bytes // (1024 * 1024)} MB)')
            if on_progress is not None and (len(buf) - last_report >= 131072 or len(buf) == total):
                last_report = len(buf)
                on_progress(len(buf), total)
        if on_progress is not None:
            on_progress(len(buf), total or len(buf))
        return bytes(buf)


def decode_playlist(raw: bytes) -> str:
    for enc in ('utf-8-sig', 'utf-8', 'latin-1'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode('utf-8', errors='replace')


def load_pixbuf_scaled(path: str, size: int):
    try:
        return GdkPixbuf.Pixbuf.new_from_file_at_scale(path, size, size, True)
    except Exception:
        return None


def make_logo_widget(logo_path_or_url: str, size: int = 28):
    pic = Gtk.Picture()
    pic.set_size_request(size, size)
    pic.set_can_shrink(True)
    pic.set_content_fit(Gtk.ContentFit.CONTAIN)
    pic.add_css_class('sd-iptv-ch-logo')

    if logo_path_or_url and os.path.isfile(logo_path_or_url):
        pb = load_pixbuf_scaled(logo_path_or_url, size * 2)
        if pb:
            pic.set_paintable(Gdk.Texture.new_for_pixbuf(pb))
            return pic

    if logo_path_or_url and is_valid_http_url(logo_path_or_url):
        h = hashlib.sha1(logo_path_or_url.encode('utf-8')).hexdigest()[:16]
        cached = os.path.join(CACHE_LOGO_DIR, f'{h}.img')
        if os.path.isfile(cached):
            pb = load_pixbuf_scaled(cached, size * 2)
            if pb:
                pic.set_paintable(Gdk.Texture.new_for_pixbuf(pb))
                return pic
        else:
            def _dl():
                try:
                    raw = fetch_url_bytes(logo_path_or_url, MAX_LOGO_BYTES, timeout=8)
                    ensure_dirs()
                    fd, tmp = tempfile.mkstemp(prefix='.logo-', dir=CACHE_LOGO_DIR)
                    with os.fdopen(fd, 'wb') as f:
                        f.write(raw)
                    os.replace(tmp, cached)
                    pb2 = load_pixbuf_scaled(cached, size * 2)
                    if pb2:
                        GLib.idle_add(lambda: pic.set_paintable(Gdk.Texture.new_for_pixbuf(pb2)) or False)
                except Exception:
                    pass
            threading.Thread(target=_dl, daemon=True).start()

    img = Gtk.Image.new_from_icon_name('tv-symbolic')
    img.set_pixel_size(max(16, size - 6))
    box = Gtk.Box(halign=Gtk.Align.CENTER, valign=Gtk.Align.CENTER)
    box.set_size_request(size, size)
    box.add_css_class('sd-iptv-ch-logo')
    box.append(img)
    return box


class IptvWindow(Adw.ApplicationWindow):
    def __init__(self, app):
        super().__init__(application=app, title='ShellDeck IPTV')
        self.add_css_class('sd-iptv-win')
        self.set_icon_name('video-display-symbolic')

        self.data = load_data()
        self.current_channel = None
        self.pip_mode = bool(self.data.get('pipMode', True))
        self.sidebar_visible = not self.pip_mode
        self.is_fullscreen = False
        self.is_paused = False
        self.hud_hide_id = 0
        self.retry_id = 0
        self.retry_count = 0
        self.active_tab = 'favorites' if self.data.get('favorites') else 'all'
        self.selected_group = 'Todos'
        self.search_text = ''
        self.filtered_channels = []

        self._loaded_mtimes = (
            os.path.getmtime(DATA_PATH) if os.path.isfile(DATA_PATH) else 0,
            os.path.getmtime(CHANNELS_PATH) if os.path.isfile(CHANNELS_PATH) else 0,
        )
        self._init_gstreamer()
        self._build_ui()
        self._apply_mode(initial=True)
        self._rebuild_channel_list()
        self._rebuild_sources_list()

        self.connect('close-request', self._on_close)

    def _init_gstreamer(self):
        self.pipeline = Gst.ElementFactory.make('playbin3', 'player')
        if self.pipeline is None:
            self.pipeline = Gst.ElementFactory.make('playbin', 'player')
        self.sink = Gst.ElementFactory.make('gtk4paintablesink', 'vsink')
        self.bus = None
        if self.pipeline and self.sink:
            self.pipeline.set_property('video-sink', self.sink)
            self.paintable = self.sink.get_property('paintable')
            self.pipeline.set_property('volume', float(self.data.get('volume', 0.85)))
            self.pipeline.set_property('mute', bool(self.data.get('muted', False)))
            self.pipeline.connect('source-setup', self._on_source_setup)
            self.bus = self.pipeline.get_bus()
            self.bus.add_signal_watch()
            self.bus.connect('message', self._on_gst_message)
        else:
            self.pipeline = None
            self.paintable = None

    def _on_source_setup(self, _playbin, source):
        for prop, val in (('user-agent', USER_AGENT), ('timeout', 15), ('retries', 3)):
            if source.find_property(prop) is not None:
                try:
                    source.set_property(prop, val)
                except Exception:
                    pass

    def _build_ui(self):
        root = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        self.set_content(root)

        # ---- Área do vídeo + HUD flutuante ----
        self.video_overlay = Gtk.Overlay()
        self.video_overlay.set_hexpand(True)
        self.video_overlay.set_vexpand(True)
        self.video_overlay.set_overflow(Gtk.Overflow.HIDDEN)
        self.video_overlay.add_css_class('sd-iptv-video-bg')
        root.append(self.video_overlay)

        # WindowHandle permite arrastar a janela PiP clicando em qualquer ponto do vídeo
        handle = Gtk.WindowHandle()
        handle.set_hexpand(True)
        handle.set_vexpand(True)
        self.video_pic = Gtk.Picture()
        self.video_pic.set_hexpand(True)
        self.video_pic.set_vexpand(True)
        self.video_pic.set_can_shrink(True)
        self.video_pic.set_content_fit(Gtk.ContentFit.CONTAIN)
        if self.paintable:
            self.video_pic.set_paintable(self.paintable)
        handle.set_child(self.video_pic)
        self.video_overlay.set_child(handle)

        # Duplo clique = tela cheia; scroll = volume
        dbl = Gtk.GestureClick()
        dbl.set_button(1)
        dbl.connect('pressed', self._on_video_click)
        self.video_pic.add_controller(dbl)

        scroll = Gtk.EventControllerScroll.new(Gtk.EventControllerScrollFlags.VERTICAL)
        scroll.connect('scroll', self._on_video_scroll)
        self.video_overlay.add_controller(scroll)

        motion = Gtk.EventControllerMotion()
        motion.connect('motion', lambda *_: self._show_hud())
        motion.connect('enter', lambda *_: self._show_hud())
        self.video_overlay.add_controller(motion)

        key_ctrl = Gtk.EventControllerKey()
        key_ctrl.connect('key-pressed', self._on_key_pressed)
        self.add_controller(key_ctrl)

        # ---- Estado central (vazio / buffering / erro) ----
        self.center_box = Gtk.Box(
            orientation=Gtk.Orientation.VERTICAL,
            spacing=10,
            halign=Gtk.Align.CENTER,
            valign=Gtk.Align.CENTER,
        )
        self.center_box.add_css_class('sd-iptv-center-box')
        self.center_spinner = Gtk.Spinner()
        self.center_spinner.set_size_request(28, 28)
        self.center_label = Gtk.Label(label='Escolha um canal ou importe uma lista .m3u / .m3u8')
        self.center_label.add_css_class('sd-iptv-title')
        self.center_label.set_wrap(True)
        self.center_label.set_max_width_chars(36)
        self.center_label.set_justify(Gtk.Justification.CENTER)

        self.center_actions = Gtk.Box(spacing=8, halign=Gtk.Align.CENTER)
        self.retry_btn = Gtk.Button(label='Reconectar')
        self.retry_btn.add_css_class('sd-iptv-action-btn')
        self.retry_btn.add_css_class('primary')
        self.retry_btn.connect('clicked', lambda *_: self._retry_current())
        self.retry_btn.set_visible(False)

        self.import_center_btn = Gtk.Button(label='Importar .m3u')
        self.import_center_btn.add_css_class('sd-iptv-action-btn')
        self.import_center_btn.add_css_class('primary')
        self.import_center_btn.connect('clicked', lambda *_: self.open_import_file_dialog())

        self.url_center_btn = Gtk.Button(label='Adicionar URL')
        self.url_center_btn.add_css_class('sd-iptv-action-btn')
        self.url_center_btn.connect('clicked', lambda *_: self.open_add_url_dialog())

        self.center_actions.append(self.retry_btn)
        self.center_actions.append(self.import_center_btn)
        self.center_actions.append(self.url_center_btn)

        self.center_box.append(self.center_spinner)
        self.center_box.append(self.center_label)
        self.center_box.append(self.center_actions)
        self.video_overlay.add_overlay(self.center_box)

        # ---- HUD Superior ----
        self.hud_top = Gtk.Box(
            orientation=Gtk.Orientation.HORIZONTAL,
            spacing=6,
            valign=Gtk.Align.START,
            hexpand=True,
        )
        self.hud_top.add_css_class('sd-iptv-hud-top')
        self.hud_logo_slot = Gtk.Box(valign=Gtk.Align.CENTER)
        self.hud_top.append(self.hud_logo_slot)

        title_col = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=1, hexpand=True, valign=Gtk.Align.CENTER)
        title_row = Gtk.Box(spacing=6)
        self.hud_title = Gtk.Label(label='ShellDeck IPTV', xalign=0)
        self.hud_title.add_css_class('sd-iptv-title')
        self.hud_title.set_ellipsize(3)
        self.hud_title.set_width_chars(1)
        self.hud_title.set_hexpand(True)
        self.hud_badge = Gtk.Label(label='AO VIVO')
        self.hud_badge.add_css_class('sd-iptv-badge')
        self.hud_badge.set_visible(False)
        title_row.append(self.hud_title)
        title_row.append(self.hud_badge)
        self.hud_sub = Gtk.Label(label='', xalign=0)
        self.hud_sub.add_css_class('sd-iptv-sub')
        self.hud_sub.set_ellipsize(3)
        self.hud_sub.set_width_chars(1)
        title_col.append(title_row)
        title_col.append(self.hud_sub)
        self.hud_top.append(title_col)

        hud_btns = Gtk.Box(spacing=5, valign=Gtk.Align.CENTER)
        self.fav_btn = self._hud_btn('non-starred-symbolic', 'Favoritar canal', self._toggle_current_favorite)
        self.logo_btn = self._hud_btn('image-x-generic-symbolic', 'Alterar logo do canal', self._edit_current_logo)
        self.pip_btn = self._hud_btn('view-restore-symbolic', 'Alternar PiP / Completo (P)', lambda *_: self.toggle_pip_mode())
        self.sidebar_btn = self._hud_btn('sidebar-show-right-symbolic', 'Mostrar/ocultar lista de canais (L)', lambda *_: self.toggle_sidebar())
        self.close_btn = self._hud_btn('window-close-symbolic', 'Fechar player', lambda *_: self.close())
        self.close_btn.add_css_class('close-btn')

        for b in (self.fav_btn, self.logo_btn, self.pip_btn, self.sidebar_btn, self.close_btn):
            hud_btns.append(b)
        self.hud_top.append(hud_btns)
        self.video_overlay.add_overlay(self.hud_top)

        # ---- HUD Inferior ----
        self.hud_bottom = Gtk.Box(
            orientation=Gtk.Orientation.HORIZONTAL,
            spacing=8,
            valign=Gtk.Align.END,
            hexpand=True,
        )
        self.hud_bottom.add_css_class('sd-iptv-hud-bottom')

        self.prev_btn = self._hud_btn('media-skip-backward-symbolic', 'Canal anterior ([)', lambda *_: self.step_channel(-1))
        self.play_btn = self._hud_btn('media-playback-pause-symbolic', 'Pausar / Retomar (Espaço)', lambda *_: self.toggle_pause())
        self.next_btn = self._hud_btn('media-skip-forward-symbolic', 'Próximo canal (])', lambda *_: self.step_channel(1))
        self.mute_btn = self._hud_btn('audio-volume-high-symbolic', 'Mudo (M)', lambda *_: self.toggle_mute())

        self.vol_scale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 0.0, 1.0, 0.05)
        self.vol_scale.set_draw_value(False)
        self.vol_scale.set_size_request(92, -1)
        self.vol_scale.set_value(float(self.data.get('volume', 0.85)))
        self.vol_scale.add_css_class('sd-iptv-vol')
        self.vol_scale.connect('value-changed', self._on_volume_changed)

        spacer = Gtk.Box(hexpand=True)
        self.fs_btn = self._hud_btn('view-fullscreen-symbolic', 'Tela cheia (F)', lambda *_: self.toggle_fullscreen())

        for w in (self.prev_btn, self.play_btn, self.next_btn, self.mute_btn, self.vol_scale, spacer, self.fs_btn):
            self.hud_bottom.append(w)
        self.video_overlay.add_overlay(self.hud_bottom)

        # ---- Barra lateral de canais & listas (.m3u / .m3u8) ----
        self.sidebar = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        self.sidebar.set_size_request(310, -1)
        self.sidebar.add_css_class('sd-iptv-sidebar')
        root.append(self.sidebar)

        # Cabeçalho arrastável da sidebar (botão fechar sempre no canto superior direito real)
        sb_handle = Gtk.WindowHandle()
        sb_head = Gtk.Box(spacing=5)
        sb_title = Gtk.Label(label='Canais & Listas', xalign=0, hexpand=True)
        sb_title.add_css_class('sd-iptv-sb-title')
        imp_btn = Gtk.Button(icon_name='document-open-symbolic', tooltip_text='Importar arquivo .m3u / .m3u8')
        imp_btn.add_css_class('sd-iptv-sb-icon')
        imp_btn.connect('clicked', lambda *_: self.open_import_file_dialog())
        url_btn = Gtk.Button(icon_name='list-add-symbolic', tooltip_text='Adicionar URL .m3u ou canal')
        url_btn.add_css_class('sd-iptv-sb-icon')
        url_btn.connect('clicked', lambda *_: self.open_add_url_dialog())
        ref_btn = Gtk.Button(icon_name='view-refresh-symbolic', tooltip_text='Atualizar listas remotas')
        ref_btn.add_css_class('sd-iptv-sb-icon')
        ref_btn.connect('clicked', lambda *_: self.refresh_all_sources())
        sb_close_btn = Gtk.Button(icon_name='window-close-symbolic', tooltip_text='Fechar player')
        sb_close_btn.add_css_class('sd-iptv-sb-icon')
        sb_close_btn.add_css_class('close-btn')
        sb_close_btn.connect('clicked', lambda *_: self.close())
        for w in (sb_title, imp_btn, url_btn, ref_btn, sb_close_btn):
            sb_head.append(w)
        sb_handle.set_child(sb_head)
        self.sidebar.append(sb_handle)

        # Abas: Favoritos / Todos / Recentes / Fontes
        tabs_box = Gtk.Box(spacing=5, homogeneous=True)
        self.tab_buttons = {}
        for tid, label in (('favorites', '★ Fav'), ('all', 'Todos'), ('recent', 'Recentes'), ('sources', 'Listas')):
            b = Gtk.ToggleButton(label=label)
            b.add_css_class('sd-iptv-tab')
            b.set_active(tid == self.active_tab)
            b.connect('toggled', self._on_tab_toggled, tid)
            self.tab_buttons[tid] = b
            tabs_box.append(b)
        self.sidebar.append(tabs_box)

        # Busca + filtro de grupo
        self.search_entry = Gtk.SearchEntry(placeholder_text='Buscar canal ou categoria…')
        self.search_entry.add_css_class('sd-iptv-input')
        self.search_entry.connect('search-changed', self._on_search_changed)
        self.sidebar.append(self.search_entry)

        self.group_dropdown = Gtk.DropDown.new_from_strings(['Todos'])
        self.group_dropdown.add_css_class('sd-iptv-dropdown')
        self.group_dropdown.connect('notify::selected', self._on_group_changed)
        self.sidebar.append(self.group_dropdown)

        # Stack: lista de canais vs gerenciador de listas
        self.sb_stack = Gtk.Stack()
        self.sb_stack.set_vexpand(True)
        self.sidebar.append(self.sb_stack)

        # Página 1: Canais
        ch_scroll = Gtk.ScrolledWindow(vexpand=True, hscrollbar_policy=Gtk.PolicyType.NEVER)
        self.channel_listbox = Gtk.ListBox()
        self.channel_listbox.set_selection_mode(Gtk.SelectionMode.NONE)
        self.channel_listbox.add_css_class('sd-iptv-list')
        ch_scroll.set_child(self.channel_listbox)
        self.sb_stack.add_named(ch_scroll, 'channels')

        # Página 2: Fontes (.m3u / .m3u8)
        src_scroll = Gtk.ScrolledWindow(vexpand=True, hscrollbar_policy=Gtk.PolicyType.NEVER)
        self.sources_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        src_scroll.set_child(self.sources_box)
        self.sb_stack.add_named(src_scroll, 'sources')

        self.sb_progress = Gtk.ProgressBar()
        self.sb_progress.add_css_class('sd-iptv-progress')
        self.sb_progress.set_visible(False)
        self.sidebar.append(self.sb_progress)

        self.sb_status = Gtk.Label(label='', xalign=0)
        self.sb_status.add_css_class('dim-label')
        self.sb_status.add_css_class('caption')
        self.sb_status.set_ellipsize(3)
        self.sidebar.append(self.sb_status)

        self._sync_mute_icon()

    def _hud_btn(self, icon_name, tooltip, cb):
        b = Gtk.Button(icon_name=icon_name, tooltip_text=tooltip)
        b.add_css_class('sd-iptv-hud-btn')
        b.connect('clicked', cb)
        return b

    def _apply_mode(self, initial=False):
        show_sb = (not self.pip_mode) and self.sidebar_visible and (not self.is_fullscreen)
        self.sidebar.set_visible(show_sb)
        # Fecha fica no canto superior direito real da janela (na sidebar se aberta, no HUD se PiP)
        self.close_btn.set_visible(not show_sb)
        if self.pip_mode:
            self.video_overlay.set_size_request(340, 190)
            self.pip_btn.set_icon_name('view-fullscreen-symbolic')
            self.pip_btn.set_tooltip_text('Expandir para modo completo (P)')
            if not self.is_fullscreen:
                self.set_default_size(480, 270)
        else:
            self.video_overlay.set_size_request(520 if show_sb else 380, 300)
            self.pip_btn.set_icon_name('view-restore-symbolic')
            self.pip_btn.set_tooltip_text('Modo compacto PiP (P)')
            if not self.is_fullscreen and (initial or self.get_width() < 830):
                self.set_default_size(1040, 580)
        if self.data.get('pipMode') != self.pip_mode:
            self.data['pipMode'] = self.pip_mode
            try:
                save_data(self.data)
            except Exception:
                pass

    def toggle_pip_mode(self, force=None):
        if self.is_fullscreen:
            self.toggle_fullscreen()
        new_mode = (not self.pip_mode) if force is None else bool(force)
        self.pip_mode = new_mode
        self.sidebar_visible = not self.pip_mode
        self._apply_mode()
        self._show_hud()

    def toggle_sidebar(self, force=None):
        if self.pip_mode and (force is None or force):
            self.pip_mode = False
            self.sidebar_visible = True
            self._apply_mode()
            return
        self.sidebar_visible = (not self.sidebar_visible) if force is None else bool(force)
        self._apply_mode()

    def toggle_fullscreen(self):
        self.is_fullscreen = not self.is_fullscreen
        if self.is_fullscreen:
            self.fullscreen()
            self.fs_btn.set_icon_name('view-restore-symbolic')
        else:
            self.unfullscreen()
            self.fs_btn.set_icon_name('view-fullscreen-symbolic')
        self._apply_mode()

    def _show_hud(self):
        self.hud_top.set_visible(True)
        self.hud_bottom.set_visible(True)
        if self.hud_hide_id:
            GLib.source_remove(self.hud_hide_id)
            self.hud_hide_id = 0
        if self.current_channel and not self.is_paused:
            self.hud_hide_id = GLib.timeout_add(2800, self._hide_hud_cb)

    def _hide_hud_cb(self):
        self.hud_hide_id = 0
        if self.current_channel and not self.is_paused and not self.center_box.get_visible():
            self.hud_top.set_visible(False)
            self.hud_bottom.set_visible(False)
        return GLib.SOURCE_REMOVE

    def _on_video_click(self, _gesture, n_press, _x, _y):
        self._show_hud()
        if n_press == 2:
            self.toggle_fullscreen()

    def _on_video_scroll(self, _ctrl, _dx, dy):
        delta = -0.05 if dy > 0 else 0.05
        v = max(0.0, min(1.0, self.vol_scale.get_value() + delta))
        self.vol_scale.set_value(v)
        self._show_hud()
        return True

    def _on_key_pressed(self, _ctrl, keyval, _keycode, _state):
        if self.search_entry.has_focus():
            return False
        if keyval == Gdk.KEY_space:
            self.toggle_pause()
            return True
        if keyval in (Gdk.KEY_m, Gdk.KEY_M):
            self.toggle_mute()
            return True
        if keyval in (Gdk.KEY_p, Gdk.KEY_P):
            self.toggle_pip_mode()
            return True
        if keyval in (Gdk.KEY_f, Gdk.KEY_F):
            self.toggle_fullscreen()
            return True
        if keyval in (Gdk.KEY_l, Gdk.KEY_L):
            self.toggle_sidebar()
            return True
        if keyval == Gdk.KEY_Escape and self.is_fullscreen:
            self.toggle_fullscreen()
            return True
        if keyval in (Gdk.KEY_bracketright, Gdk.KEY_Page_Down):
            self.step_channel(1)
            return True
        if keyval in (Gdk.KEY_bracketleft, Gdk.KEY_Page_Up):
            self.step_channel(-1)
            return True
        if keyval == Gdk.KEY_Up:
            self.vol_scale.set_value(min(1.0, self.vol_scale.get_value() + 0.05))
            return True
        if keyval == Gdk.KEY_Down:
            self.vol_scale.set_value(max(0.0, self.vol_scale.get_value() - 0.05))
            return True
        return False

    # ---- Playback ----

    def _channel_display_name(self, ch):
        return self.data.get('customNames', {}).get(ch['id']) or ch.get('name') or 'Canal'

    def _channel_logo(self, ch):
        return self.data.get('customLogos', {}).get(ch['id']) or ch.get('logo') or ''

    def play_channel(self, ch):
        if not ch or not is_valid_stream_url(ch.get('url', '')):
            return
        self.current_channel = ch
        self.retry_count = 0
        self.is_paused = False
        if self.retry_id:
            GLib.source_remove(self.retry_id)
            self.retry_id = 0

        name = self._channel_display_name(ch)
        self.set_title(f'{name} — ShellDeck IPTV')
        self.hud_title.set_label(name)
        self.hud_sub.set_label(ch.get('group') or '')
        self.hud_badge.set_label('CONECTANDO')
        self.hud_badge.add_css_class('sd-iptv-badge-warn')
        self.hud_badge.set_visible(True)
        self._refresh_hud_logo()
        self._sync_fav_button()

        self.center_spinner.start()
        self.center_spinner.set_visible(True)
        self.center_label.set_label(f'Carregando {name}…')
        self.retry_btn.set_visible(False)
        self.import_center_btn.set_visible(False)
        self.url_center_btn.set_visible(False)
        self.center_box.set_visible(True)

        # Atualiza recentes e último canal
        cid = ch['id']
        rec = [x for x in self.data.get('recent', []) if x != cid]
        rec.insert(0, cid)
        self.data['recent'] = rec[:30]
        self.data['lastChannelId'] = cid
        try:
            save_data(self.data)
        except Exception:
            pass

        if self.pipeline:
            self.pipeline.set_state(Gst.State.NULL)
            self.pipeline.set_property('uri', ch['url'])
            self.pipeline.set_state(Gst.State.PLAYING)
        else:
            self.center_spinner.stop()
            self.center_spinner.set_visible(False)
            self.center_label.set_label('Falta o plugin GStreamer GTK4 (gstreamer1-plugin-gtk4).\nInstale via dnf e reabra o player.')
            self.center_box.set_visible(True)
        self.play_btn.set_icon_name('media-playback-pause-symbolic')
        self._show_hud()

    def play_by_id(self, cid: str):
        for ch in self.data.get('channels', []):
            if ch.get('id') == cid:
                self.play_channel(ch)
                return True
        return False

    def play_direct(self, url: str, name: str = '', logo: str = ''):
        if not is_valid_stream_url(url):
            return
        cid = channel_id_for(url)
        for ch in self.data.get('channels', []):
            if ch.get('id') == cid:
                self.play_channel(ch)
                return
        self.play_channel({
            'id': cid,
            'name': name or url,
            'url': url,
            'group': 'Direto',
            'logo': logo if is_valid_http_url(logo) or os.path.isfile(logo) else '',
            'sourceId': 'direct',
        })

    def _retry_current(self):
        if self.current_channel:
            self.play_channel(self.current_channel)

    def toggle_pause(self, force_pause=None):
        if not self.pipeline or not self.current_channel:
            return
        self.is_paused = (not self.is_paused) if force_pause is None else bool(force_pause)
        self.pipeline.set_state(Gst.State.PAUSED if self.is_paused else Gst.State.PLAYING)
        self.play_btn.set_icon_name('media-playback-start-symbolic' if self.is_paused else 'media-playback-pause-symbolic')
        self._show_hud()

    def toggle_mute(self):
        muted = not bool(self.data.get('muted', False))
        self.data['muted'] = muted
        if self.pipeline:
            self.pipeline.set_property('mute', muted)
        self._sync_mute_icon()
        try:
            save_data(self.data)
        except Exception:
            pass
        self._show_hud()

    def _sync_mute_icon(self):
        muted = bool(self.data.get('muted', False))
        vol = float(self.data.get('volume', 0.85))
        if muted or vol <= 0.01:
            icon = 'audio-volume-muted-symbolic'
        elif vol < 0.4:
            icon = 'audio-volume-low-symbolic'
        elif vol < 0.75:
            icon = 'audio-volume-medium-symbolic'
        else:
            icon = 'audio-volume-high-symbolic'
        self.mute_btn.set_icon_name(icon)

    def _on_volume_changed(self, scale):
        val = max(0.0, min(1.0, float(scale.get_value())))
        self.data['volume'] = round(val, 2)
        if val > 0.01 and self.data.get('muted'):
            self.data['muted'] = False
            if self.pipeline:
                self.pipeline.set_property('mute', False)
        if self.pipeline:
            self.pipeline.set_property('volume', val)
        self._sync_mute_icon()
        try:
            save_data(self.data)
        except Exception:
            pass

    def step_channel(self, delta: int):
        pool = self.filtered_channels or self.data.get('channels', [])
        if not pool:
            return
        if not self.current_channel:
            self.play_channel(pool[0])
            return
        idx = next((i for i, c in enumerate(pool) if c['id'] == self.current_channel['id']), -1)
        nxt = pool[(idx + delta) % len(pool)]
        self.play_channel(nxt)

    def _on_gst_message(self, _bus, msg):
        t = msg.type
        if t == Gst.MessageType.BUFFERING:
            pct = msg.parse_buffering()
            if pct < 100:
                self.hud_badge.set_label(f'BUFFER {pct}%')
                self.hud_badge.add_css_class('sd-iptv-badge-warn')
                self.hud_badge.set_visible(True)
            else:
                self._mark_live()
        elif t == Gst.MessageType.STATE_CHANGED and msg.src == self.pipeline:
            _, new_state, _ = msg.parse_state_changed()
            if new_state == Gst.State.PLAYING:
                self._mark_live()
        elif t == Gst.MessageType.ERROR:
            err, _dbg = msg.parse_error()
            self._handle_stream_error(err.message if err else 'Falha ao reproduzir canal')
        elif t == Gst.MessageType.EOS:
            self._handle_stream_error('Transmissão encerrada')

    def _mark_live(self):
        self.retry_count = 0
        self.center_spinner.stop()
        self.center_box.set_visible(False)
        self.hud_badge.set_label('AO VIVO')
        self.hud_badge.remove_css_class('sd-iptv-badge-warn')
        self.hud_badge.set_visible(True)
        self._show_hud()

    def _handle_stream_error(self, message: str):
        if self.retry_id:
            return
        if self.pipeline:
            self.pipeline.set_state(Gst.State.NULL)
        safe_msg = _redact_creds(message)
        low = safe_msg.lower()
        fatal_codec = any(k in low for k in ('missing', 'no decoder', 'codec', 'not-negotiated'))
        if fatal_codec:
            self.center_spinner.stop()
            self.center_spinner.set_visible(False)
            self.hud_badge.set_label('CODEC')
            self.hud_badge.add_css_class('sd-iptv-badge-warn')
            self.hud_badge.set_visible(True)
            self.center_label.set_label(
                f'Codec/formato não suportado pelo GStreamer.\n{safe_msg}\n\n'
                'No Fedora, instale os codecs H.264/HEVC:\n'
                'sudo dnf install gstreamer1-plugin-libav'
            )
            self.retry_btn.set_visible(True)
            self.import_center_btn.set_visible(False)
            self.url_center_btn.set_visible(False)
            self.center_box.set_visible(True)
            self._show_hud()
            return
        if self.current_channel and self.retry_count < 2:
            self.retry_count += 1
            self.center_spinner.start()
            self.center_spinner.set_visible(True)
            self.center_label.set_label(f'Reconectando ({self.retry_count}/2)…\n{safe_msg}')
            self.retry_btn.set_visible(False)
            self.center_box.set_visible(True)
            self.retry_id = GLib.timeout_add(2200, self._auto_retry_cb)
            return

        self.center_spinner.stop()
        self.center_spinner.set_visible(False)
        self.hud_badge.set_label('OFFLINE')
        self.hud_badge.add_css_class('sd-iptv-badge-warn')
        self.hud_badge.set_visible(True)
        self.center_label.set_label(f'Não foi possível abrir o stream.\n{safe_msg}')
        self.retry_btn.set_visible(True)
        self.import_center_btn.set_visible(False)
        self.url_center_btn.set_visible(False)
        self.center_box.set_visible(True)
        self._show_hud()

    def _auto_retry_cb(self):
        self.retry_id = 0
        if self.current_channel and self.pipeline:
            self.pipeline.set_property('uri', self.current_channel['url'])
            self.pipeline.set_state(Gst.State.PLAYING)
        return GLib.SOURCE_REMOVE

    # ---- Favoritos & Logos ----

    def _refresh_hud_logo(self):
        child = self.hud_logo_slot.get_first_child()
        while child:
            nxt = child.get_next_sibling()
            self.hud_logo_slot.remove(child)
            child = nxt
        if self.current_channel:
            self.hud_logo_slot.append(make_logo_widget(self._channel_logo(self.current_channel), 28))

    def _sync_fav_button(self):
        if not self.current_channel:
            return
        is_fav = self.current_channel['id'] in self.data.get('favorites', [])
        self.fav_btn.set_icon_name('starred-symbolic' if is_fav else 'non-starred-symbolic')
        if is_fav:
            self.fav_btn.add_css_class('fav-on')
        else:
            self.fav_btn.remove_css_class('fav-on')

    def _toggle_favorite(self, cid: str):
        favs = self.data.setdefault('favorites', [])
        if cid in favs:
            favs.remove(cid)
        else:
            favs.append(cid)
        save_data(self.data)
        self._sync_fav_button()
        self._rebuild_channel_list()

    def _toggle_current_favorite(self, *_):
        if self.current_channel:
            self._toggle_favorite(self.current_channel['id'])

    def _edit_current_logo(self, *_):
        if self.current_channel:
            self.open_edit_channel_dialog(self.current_channel)

    def open_edit_channel_dialog(self, ch):
        dlg = Adw.Window(title='Personalizar canal', transient_for=self, modal=True, default_width=420)
        dlg.add_css_class('sd-iptv-dialog')
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        box.set_margin_top(16)
        box.set_margin_bottom(16)
        box.set_margin_start(16)
        box.set_margin_end(16)

        head = Adw.HeaderBar()
        outer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        outer.append(head)
        outer.append(box)
        dlg.set_content(outer)

        name_entry = Gtk.Entry(text=self._channel_display_name(ch), placeholder_text='Nome do canal')
        box.append(Gtk.Label(label='Nome exibido', xalign=0))
        box.append(name_entry)

        cur_logo = self._channel_logo(ch)
        logo_entry = Gtk.Entry(text=cur_logo, placeholder_text='Caminho local ou URL da imagem (PNG/JPG/WebP/SVG)')
        box.append(Gtk.Label(label='Logo do canal', xalign=0))
        logo_row = Gtk.Box(spacing=6)
        logo_entry.set_hexpand(True)
        pick_btn = Gtk.Button(label='Escolher imagem…')
        logo_row.append(logo_entry)
        logo_row.append(pick_btn)
        box.append(logo_row)

        def on_pick(_btn):
            fdlg = Gtk.FileDialog(title='Escolher logo do canal')
            flt = Gtk.FileFilter()
            flt.set_name('Imagens')
            flt.add_mime_type('image/*')
            store = Gio.ListStore.new(Gtk.FileFilter)
            store.append(flt)
            fdlg.set_filters(store)

            def _cb(d, res):
                try:
                    f = d.open_finish(res)
                    if f and f.get_path():
                        logo_entry.set_text(f.get_path())
                except Exception:
                    pass
            fdlg.open(dlg, None, _cb)

        pick_btn.connect('clicked', on_pick)

        btn_row = Gtk.Box(spacing=8, halign=Gtk.Align.END)
        reset_btn = Gtk.Button(label='Restaurar logo padrão')
        save_btn = Gtk.Button(label='Salvar')
        save_btn.add_css_class('suggested-action')
        btn_row.append(reset_btn)
        btn_row.append(save_btn)
        box.append(btn_row)

        def on_reset(_btn):
            self.data.setdefault('customLogos', {}).pop(ch['id'], None)
            save_data(self.data)
            self._refresh_hud_logo()
            self._rebuild_channel_list()
            dlg.close()

        def on_save(_btn):
            new_name = name_entry.get_text().strip()
            if new_name and new_name != ch.get('name'):
                self.data.setdefault('customNames', {})[ch['id']] = new_name
            elif not new_name or new_name == ch.get('name'):
                self.data.setdefault('customNames', {}).pop(ch['id'], None)

            val = logo_entry.get_text().strip()
            if not val:
                self.data.setdefault('customLogos', {}).pop(ch['id'], None)
            elif os.path.isfile(val):
                ensure_dirs()
                ext = os.path.splitext(val)[1].lower()
                if ext not in ('.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif'):
                    ext = '.img'
                dst = os.path.join(CUSTOM_LOGO_DIR, f"{ch['id']}{ext}")
                if os.path.abspath(val) != os.path.abspath(dst):
                    shutil.copy2(val, dst)
                self.data.setdefault('customLogos', {})[ch['id']] = dst
            elif is_valid_http_url(val):
                ensure_dirs()
                dst = os.path.join(CUSTOM_LOGO_DIR, f"{ch['id']}.img")
                try:
                    raw = fetch_url_bytes(val, MAX_LOGO_BYTES, timeout=10)
                    fd, tmp = tempfile.mkstemp(prefix='.clogo-', dir=CUSTOM_LOGO_DIR)
                    with os.fdopen(fd, 'wb') as f:
                        f.write(raw)
                    os.replace(tmp, dst)
                    self.data.setdefault('customLogos', {})[ch['id']] = dst
                except Exception:
                    self.data.setdefault('customLogos', {})[ch['id']] = val

            save_data(self.data)
            if self.current_channel and self.current_channel['id'] == ch['id']:
                self.hud_title.set_label(self._channel_display_name(ch))
                self._refresh_hud_logo()
            self._rebuild_channel_list()
            dlg.close()

        reset_btn.connect('clicked', on_reset)
        save_btn.connect('clicked', on_save)
        dlg.present()

    # ---- Listas M3U / M3U8 ----

    def open_import_file_dialog(self):
        fdlg = Gtk.FileDialog(title='Importar lista IPTV (.m3u / .m3u8)')
        flt = Gtk.FileFilter()
        flt.set_name('Listas IPTV (*.m3u, *.m3u8)')
        flt.add_pattern('*.m3u')
        flt.add_pattern('*.m3u8')
        flt.add_pattern('*.M3U')
        flt.add_pattern('*.M3U8')
        store = Gio.ListStore.new(Gtk.FileFilter)
        store.append(flt)
        fdlg.set_filters(store)

        def _cb(d, res):
            try:
                f = d.open_finish(res)
                if f and f.get_path():
                    self.import_m3u_file(f.get_path())
            except Exception:
                pass
        fdlg.open(self, None, _cb)

    def import_m3u_file(self, path: str):
        if not os.path.isfile(path):
            return
        try:
            fsize = os.path.getsize(path)
        except OSError as e:
            self.sb_status.set_label(f'Erro ao acessar arquivo: {e}')
            return
        if fsize > MAX_PLAYLIST_BYTES:
            mb = fsize / (1024 * 1024)
            lim = MAX_PLAYLIST_BYTES // (1024 * 1024)
            self.sb_status.set_label(f'Arquivo muito grande ({mb:.1f} MB — máx. {lim} MB).')
            return

        name = os.path.splitext(os.path.basename(path))[0]
        self.toggle_sidebar(True)
        self.sb_progress.set_fraction(0.0)
        self.sb_progress.set_visible(True)
        self.sb_status.set_label(f'Lendo "{name}"…')

        def _set_prog(frac, text):
            def _u():
                self.sb_progress.set_visible(True)
                if frac is None:
                    self.sb_progress.pulse()
                else:
                    self.sb_progress.set_fraction(max(0.0, min(1.0, frac)))
                self.sb_status.set_label(text)
                return False
            GLib.idle_add(_u)

        def _worker():
            try:
                buf = bytearray()
                last_rep = 0
                with open(path, 'rb') as f:
                    while True:
                        chunk = f.read(262144)
                        if not chunk:
                            break
                        buf.extend(chunk)
                        if len(buf) > MAX_PLAYLIST_BYTES:
                            raise ValueError(f'Arquivo excede o limite ({MAX_PLAYLIST_BYTES // (1024 * 1024)} MB).')
                        if len(buf) - last_rep >= 524288 or len(buf) >= fsize:
                            last_rep = len(buf)
                            frac = 0.45 * (len(buf) / max(1, fsize))
                            _set_prog(frac, f'Lendo… {len(buf) / (1024 * 1024):.1f} / {fsize / (1024 * 1024):.1f} MB')

                _set_prog(0.48, 'Decodificando lista…')
                text = decode_playlist(bytes(buf))
                sid = hashlib.sha1(f'file:{os.path.abspath(path)}'.encode('utf-8')).hexdigest()[:12]

                def _on_parse(p_frac, count):
                    _set_prog(0.50 + 0.45 * p_frac, f'Analisando… {count} canais')

                parsed = parse_m3u(text, sid, on_progress=_on_parse)
                if not parsed:
                    def _empty():
                        self.sb_progress.set_visible(False)
                        self.sb_status.set_label(f'Nenhum canal válido encontrado em "{name}".')
                        return False
                    GLib.idle_add(_empty)
                    return

                _set_prog(0.97, f'Salvando {len(parsed)} canais…')
                src = {'id': sid, 'name': name, 'type': 'file', 'location': os.path.abspath(path), 'enabled': True}

                def _done():
                    self._upsert_source(src, parsed)
                    self._switch_tab('all')
                    self.sb_progress.set_visible(False)
                    self.sb_status.set_label(f'Importados {len(parsed)} canais de "{name}".')
                    return False
                GLib.idle_add(_done)
            except Exception as e:
                def _err():
                    self.sb_progress.set_visible(False)
                    self.sb_status.set_label(f'Erro ao ler arquivo: {e}')
                    return False
                GLib.idle_add(_err)

        threading.Thread(target=_worker, daemon=True).start()

    def open_add_url_dialog(self):
        dlg = Adw.Window(title='Adicionar lista .m3u ou canal', transient_for=self, modal=True, default_width=460)
        dlg.add_css_class('sd-iptv-dialog')
        outer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        outer.append(Adw.HeaderBar())
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
        box.set_margin_top(16)
        box.set_margin_bottom(16)
        box.set_margin_start(16)
        box.set_margin_end(16)
        outer.append(box)
        dlg.set_content(outer)

        name_entry = Gtk.Entry(placeholder_text='Ex.: Canais Abertos BR')
        name_entry.add_css_class('sd-iptv-input')
        url_entry = Gtk.Entry(placeholder_text='https://.../lista.m3u ou URL completa get.php?...')
        url_entry.add_css_class('sd-iptv-input')
        progress = Gtk.ProgressBar()
        progress.add_css_class('sd-iptv-progress')
        progress.set_visible(False)
        status_lbl = Gtk.Label(label='', xalign=0, wrap=True)
        status_lbl.add_css_class('dim-label')

        box.append(Gtk.Label(label='Nome da lista ou canal', xalign=0))
        box.append(name_entry)
        box.append(Gtk.Label(label='URL completa (.m3u / .m3u8 / stream)', xalign=0))
        box.append(url_entry)

        hint = Gtk.Label(
            label='Dica: cole a URL completa da lista .m3u/.m3u8 (não apenas o domínio) ou o link direto de um stream.',
            xalign=0,
            wrap=True,
        )
        hint.add_css_class('caption')
        hint.add_css_class('dim-label')
        box.append(hint)
        box.append(progress)
        box.append(status_lbl)

        cancel_ev = threading.Event()
        pulse_id = [0]

        def _stop_pulse():
            if pulse_id[0]:
                GLib.source_remove(pulse_id[0])
                pulse_id[0] = 0

        def _on_cancel(*_):
            cancel_ev.set()
            _stop_pulse()
            dlg.close()

        dlg.connect('close-request', lambda *_: (cancel_ev.set(), _stop_pulse(), False)[2])

        btn_row = Gtk.Box(spacing=8, halign=Gtk.Align.END)
        cancel_btn = Gtk.Button(label='Cancelar')
        cancel_btn.add_css_class('sd-iptv-action-btn')
        cancel_btn.connect('clicked', _on_cancel)
        add_btn = Gtk.Button(label='Adicionar')
        add_btn.add_css_class('sd-iptv-action-btn')
        add_btn.add_css_class('primary')
        btn_row.append(cancel_btn)
        btn_row.append(add_btn)
        box.append(btn_row)

        def on_add(_btn):
            url = url_entry.get_text().strip()
            name = name_entry.get_text().strip() or 'Lista IPTV'
            if not is_valid_stream_url(url):
                status_lbl.set_label('Informe uma URL válida (http://, https://, rtsp:// ou rtmp://).')
                return
            cancel_ev.clear()
            add_btn.set_sensitive(False)
            progress.set_visible(True)
            progress.set_fraction(0.0)
            status_lbl.set_label('Conectando ao servidor…')

            got_bytes = [False]

            def _pulse():
                if cancel_ev.is_set():
                    pulse_id[0] = 0
                    return GLib.SOURCE_REMOVE
                if not got_bytes[0]:
                    progress.pulse()
                return GLib.SOURCE_CONTINUE

            _stop_pulse()
            pulse_id[0] = GLib.timeout_add(120, _pulse)

            def _ui_prog(frac, text):
                def _u():
                    if cancel_ev.is_set():
                        return False
                    if frac is not None:
                        progress.set_fraction(max(0.0, min(1.0, frac)))
                    else:
                        progress.pulse()
                    status_lbl.set_label(text)
                    return False
                GLib.idle_add(_u)

            def _worker():
                try:
                    sid = hashlib.sha1(f'url:{url}'.encode('utf-8')).hexdigest()[:12]
                    parsed = []
                    if is_valid_http_url(url):
                        def _dl_prog(done_b, total_b):
                            got_bytes[0] = True
                            mb = done_b / (1024 * 1024)
                            if total_b > 0:
                                _ui_prog(0.65 * (done_b / total_b), f'Baixando… {mb:.1f} / {total_b / (1024 * 1024):.1f} MB')
                            else:
                                _ui_prog(None, f'Baixando… {mb:.1f} MB')

                        raw = fetch_url_bytes(
                            url, MAX_PLAYLIST_BYTES, timeout=20, require_public=False,
                            on_progress=_dl_prog, cancel_ev=cancel_ev,
                        )
                        got_bytes[0] = True
                        _ui_prog(0.70, 'Analisando lista…')
                        text = decode_playlist(raw)
                        head = text.lstrip()[:4096]
                        if M3U_HEADER_RE.search(head):
                            parsed = parse_m3u(
                                text, sid,
                                on_progress=lambda pf, cnt: _ui_prog(0.70 + 0.25 * pf, f'Analisando… {cnt} canais'),
                                cancel_ev=cancel_ev,
                            )
                        elif head[:256].lower().startswith(('<!doctype html', '<html')):
                            raise ValueError('A URL retornou uma página HTML, não uma lista .m3u/.m3u8 nem um stream.')
                    if not parsed:
                        # Trata como canal único direto (HLS .m3u8 de stream ou rtsp/rtmp)
                        parsed = [{
                            'id': channel_id_for(url),
                            'name': name,
                            'url': url,
                            'group': 'Canais Diretos',
                            'logo': '',
                            'sourceId': sid,
                        }]
                    src = {'id': sid, 'name': name, 'type': 'url', 'location': url, 'enabled': True}

                    def _done():
                        _stop_pulse()
                        if cancel_ev.is_set():
                            return False
                        self._upsert_source(src, parsed)
                        self._switch_tab('all')
                        self.sb_status.set_label(f'Adicionados {len(parsed)} canais de "{name}".')
                        dlg.close()
                        return False
                    GLib.idle_add(_done)
                except InterruptedError:
                    GLib.idle_add(lambda: (_stop_pulse(), False)[1])
                except Exception as e:
                    def _err():
                        _stop_pulse()
                        add_btn.set_sensitive(True)
                        progress.set_visible(False)
                        status_lbl.set_label(f'Erro: {e}')
                        return False
                    GLib.idle_add(_err)

            threading.Thread(target=_worker, daemon=True).start()

        add_btn.connect('clicked', on_add)
        dlg.present()

    def _upsert_source(self, src, new_channels):
        sources = [s for s in self.data.get('sources', []) if s['id'] != src['id']]
        sources.append(src)
        self.data['sources'] = sources

        kept = [c for c in self.data.get('channels', []) if c.get('sourceId') != src['id']]
        existing_ids = {c['id'] for c in kept}
        for c in new_channels:
            if c['id'] not in existing_ids:
                kept.append(c)
                existing_ids.add(c['id'])
        self.data['channels'] = kept
        save_data(self.data, save_channels=True)
        self._rebuild_groups()
        self._rebuild_channel_list()
        self._rebuild_sources_list()

    def remove_source(self, sid: str):
        self.data['sources'] = [s for s in self.data.get('sources', []) if s['id'] != sid]
        self.data['channels'] = [c for c in self.data.get('channels', []) if c.get('sourceId') != sid]
        save_data(self.data, save_channels=True)
        self._rebuild_groups()
        self._rebuild_channel_list()
        self._rebuild_sources_list()

    def refresh_all_sources(self):
        sources = list(self.data.get('sources', []))
        if not sources:
            self.sb_status.set_label('Nenhuma lista adicionada ainda.')
            return
        self.sb_status.set_label('Atualizando listas…')

        def _worker():
            updated = 0
            for src in sources:
                try:
                    if src['type'] == 'file' and os.path.isfile(src['location']):
                        with open(src['location'], 'rb') as f:
                            raw = f.read(MAX_PLAYLIST_BYTES)
                        parsed = parse_m3u(decode_playlist(raw), src['id'])
                    elif src['type'] == 'url' and is_valid_http_url(src['location']):
                        raw = fetch_url_bytes(src['location'], MAX_PLAYLIST_BYTES, timeout=30, require_public=False)
                        text = decode_playlist(raw)
                        if M3U_HEADER_RE.search(text.lstrip()[:4096]):
                            parsed = parse_m3u(text, src['id'])
                        else:
                            continue
                    else:
                        continue
                    if not parsed:
                        continue
                    GLib.idle_add(lambda s=src, p=parsed: self._upsert_source(s, p) or False)
                    updated += len(parsed)
                except Exception:
                    pass
            GLib.idle_add(lambda: self.sb_status.set_label(f'Listas atualizadas ({updated} canais).') or False)

        threading.Thread(target=_worker, daemon=True).start()

    # ---- Sidebar UI ----

    def _switch_tab(self, tid: str):
        btn = self.tab_buttons.get(tid)
        if btn and not btn.get_active():
            btn.set_active(True)
        elif btn:
            self._on_tab_toggled(btn, tid)

    def _on_tab_toggled(self, btn, tid):
        if not btn.get_active():
            if self.active_tab == tid:
                btn.set_active(True)
            return
        self.active_tab = tid
        for k, b in self.tab_buttons.items():
            if k != tid and b.get_active():
                b.set_active(False)
        is_src = tid == 'sources'
        self.search_entry.set_visible(not is_src)
        self.group_dropdown.set_visible(not is_src and tid == 'all')
        self.sb_stack.set_visible_child_name('sources' if is_src else 'channels')
        if not is_src:
            self._rebuild_channel_list()
        else:
            self._rebuild_sources_list()

    def _on_search_changed(self, entry):
        self.search_text = entry.get_text().strip().lower()
        self._rebuild_channel_list()

    def _on_group_changed(self, dd, _pspec):
        item = dd.get_selected_item()
        self.selected_group = item.get_string() if item else 'Todos'
        self._rebuild_channel_list()

    def _rebuild_groups(self):
        groups = sorted({c.get('group') or 'Geral' for c in self.data.get('channels', [])})
        model = Gtk.StringList.new(['Todos'] + groups)
        self.group_dropdown.set_model(model)
        self.selected_group = 'Todos'

    def _rebuild_channel_list(self):
        # Atualiza grupos se dropdown só tem 'Todos'
        if self.group_dropdown.get_model().get_n_items() <= 1 and self.data.get('channels'):
            self._rebuild_groups()

        while True:
            row = self.channel_listbox.get_row_at_index(0)
            if row is None:
                break
            self.channel_listbox.remove(row)

        all_ch = self.data.get('channels', [])
        fav_set = set(self.data.get('favorites', []))
        if self.active_tab == 'favorites':
            pool = [c for c in all_ch if c['id'] in fav_set]
        elif self.active_tab == 'recent':
            by_id = {c['id']: c for c in all_ch}
            pool = [by_id[cid] for cid in self.data.get('recent', []) if cid in by_id]
        else:
            pool = all_ch
            if self.selected_group != 'Todos':
                pool = [c for c in pool if (c.get('group') or 'Geral') == self.selected_group]

        q = self.search_text
        if q:
            pool = [
                c for c in pool
                if q in self._channel_display_name(c).lower() or q in (c.get('group') or '').lower()
            ]

        self.filtered_channels = pool
        shown = pool[:180]
        for ch in shown:
            row_box = Gtk.Box(spacing=8, valign=Gtk.Align.CENTER)
            row_box.add_css_class('sd-iptv-ch-row')

            row_box.append(make_logo_widget(self._channel_logo(ch), 28))

            info = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=1, hexpand=True)
            lbl = Gtk.Label(label=self._channel_display_name(ch), xalign=0)
            lbl.set_ellipsize(3)
            sub = Gtk.Label(label=ch.get('group') or 'Geral', xalign=0)
            sub.add_css_class('caption')
            sub.add_css_class('dim-label')
            sub.set_ellipsize(3)
            info.append(lbl)
            info.append(sub)
            row_box.append(info)

            logo_b = Gtk.Button(icon_name='image-x-generic-symbolic', tooltip_text='Alterar logo / nome')
            logo_b.add_css_class('flat')
            logo_b.connect('clicked', lambda _b, c=ch: self.open_edit_channel_dialog(c))

            is_fav = ch['id'] in fav_set
            fav_b = Gtk.Button(
                icon_name='starred-symbolic' if is_fav else 'non-starred-symbolic',
                tooltip_text='Favoritar',
            )
            fav_b.add_css_class('flat')
            fav_b.connect('clicked', lambda _b, cid=ch['id']: self._toggle_favorite(cid))

            row_box.append(logo_b)
            row_box.append(fav_b)

            lrow = Gtk.ListBoxRow()
            lrow.set_child(row_box)
            click = Gtk.GestureClick()
            click.connect('released', lambda _g, _n, _x, _y, c=ch: self.play_channel(c))
            info.add_controller(click)
            self.channel_listbox.append(lrow)

        if not pool:
            empty = Gtk.Label(
                label='Nenhum canal aqui ainda.\nUse os botões acima para importar .m3u/.m3u8 ou adicionar URL.',
                wrap=True,
                justify=Gtk.Justification.CENTER,
            )
            empty.add_css_class('dim-label')
            empty.set_margin_top(24)
            self.channel_listbox.append(empty)

        self.sb_status.set_label(
            f'{len(pool)} canais' + (f' (mostrando {len(shown)} — use a busca)' if len(pool) > len(shown) else '')
        )

    def _rebuild_sources_list(self):
        child = self.sources_box.get_first_child()
        while child:
            nxt = child.get_next_sibling()
            self.sources_box.remove(child)
            child = nxt

        sources = self.data.get('sources', [])
        if not sources:
            lbl = Gtk.Label(
                label='Nenhuma lista .m3u/.m3u8 cadastrada.\nClique em 📂 para subir um arquivo local ou + para adicionar uma URL.',
                wrap=True,
                justify=Gtk.Justification.CENTER,
            )
            lbl.add_css_class('dim-label')
            lbl.set_margin_top(24)
            self.sources_box.append(lbl)
            return

        counts = {}
        for c in self.data.get('channels', []):
            sid = c.get('sourceId')
            counts[sid] = counts.get(sid, 0) + 1

        for src in sources:
            card = Gtk.Box(spacing=8, valign=Gtk.Align.CENTER)
            card.add_css_class('sd-iptv-src-card')
            card.set_margin_bottom(2)
            inner = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2, hexpand=True)
            inner.set_margin_top(8)
            inner.set_margin_bottom(8)
            inner.set_margin_start(10)
            t = Gtk.Label(label=f"{src['name']} ({counts.get(src['id'], 0)})", xalign=0)
            t.add_css_class('heading')
            t.set_ellipsize(3)
            s = Gtk.Label(label=src['location'], xalign=0)
            s.add_css_class('caption')
            s.add_css_class('dim-label')
            s.set_ellipsize(3)
            inner.append(t)
            inner.append(s)

            del_b = Gtk.Button(icon_name='user-trash-symbolic', tooltip_text='Remover lista')
            del_b.add_css_class('flat')
            del_b.set_margin_end(6)
            del_b.connect('clicked', lambda _b, sid=src['id']: self.remove_source(sid))
            card.append(inner)
            card.append(del_b)
            self.sources_box.append(card)

    def _on_close(self, *_):
        if self.hud_hide_id:
            GLib.source_remove(self.hud_hide_id)
            self.hud_hide_id = 0
        if self.retry_id:
            GLib.source_remove(self.retry_id)
            self.retry_id = 0
        if self.bus:
            try:
                self.bus.remove_signal_watch()
            except Exception:
                pass
            self.bus = None
        if self.pipeline:
            self.pipeline.set_state(Gst.State.NULL)
        return False


class IptvApp(Adw.Application):
    def __init__(self):
        super().__init__(
            application_id=APP_ID,
            flags=Gio.ApplicationFlags.HANDLES_COMMAND_LINE,
        )
        self.win = None

    def do_startup(self):
        Adw.Application.do_startup(self)
        Adw.StyleManager.get_default().set_color_scheme(Adw.ColorScheme.FORCE_DARK)
        prov = Gtk.CssProvider()
        prov.load_from_data(CSS.encode('utf-8'))
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(), prov, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )

    def _ensure_win(self):
        if self.win is None:
            self.win = IptvWindow(self)
            self.win.connect('destroy', lambda *_: setattr(self, 'win', None))
        return self.win

    def do_activate(self):
        win = self._ensure_win()
        win.present()

    def do_command_line(self, command_line):
        argv = command_line.get_arguments()[1:]
        parser = _NoExitArgumentParser(add_help=False, exit_on_error=False)
        parser.add_argument('--play', default='')
        parser.add_argument('--url', default='')
        parser.add_argument('--name', default='')
        parser.add_argument('--logo', default='')
        parser.add_argument('--pip', action='store_true')
        parser.add_argument('--manage', action='store_true')
        parser.add_argument('--import-file', action='store_true')
        parser.add_argument('--add-url', action='store_true')
        parser.add_argument('--toggle-pip', action='store_true')
        parser.add_argument('--toggle-pause', action='store_true')
        parser.add_argument('--pause', action='store_true')
        parser.add_argument('--toggle-mute', action='store_true')
        parser.add_argument('--next', action='store_true')
        parser.add_argument('--prev', action='store_true')
        parser.add_argument('--quit', action='store_true')
        try:
            args, _ = parser.parse_known_args(argv)
        except (argparse.ArgumentError, ValueError, SystemExit):
            return 1

        if args.quit:
            if self.win:
                self.win.close()
            self.quit()
            return 0

        if args.pause:
            if self.win:
                self.win.toggle_pause(True)
            return 0

        win = self._ensure_win()
        is_quick_ctrl = (
            (args.toggle_pause or args.toggle_mute or args.next or args.prev or args.toggle_pip)
            and not (args.play or args.url or args.manage or args.import_file or args.add_url)
        )
        if not is_quick_ctrl:
            cur_mtimes = (
                os.path.getmtime(DATA_PATH) if os.path.isfile(DATA_PATH) else 0,
                os.path.getmtime(CHANNELS_PATH) if os.path.isfile(CHANNELS_PATH) else 0,
            )
            if cur_mtimes != getattr(win, '_loaded_mtimes', None):
                win.data = load_data()
                win._loaded_mtimes = cur_mtimes
                win._rebuild_channel_list()
                win._rebuild_sources_list()

        if args.pip:
            win.toggle_pip_mode(True)
        elif args.manage:
            win.toggle_pip_mode(False)
            win.toggle_sidebar(True)
        elif args.toggle_pip:
            win.toggle_pip_mode()

        if args.play:
            win.play_by_id(args.play)
        elif args.url:
            win.play_direct(args.url, args.name, args.logo)
        elif args.toggle_pause:
            win.toggle_pause()
        elif args.toggle_mute:
            win.toggle_mute()
        elif args.next:
            win.step_channel(1)
        elif args.prev:
            win.step_channel(-1)

        win.present()
        if args.import_file:
            GLib.idle_add(lambda: win.open_import_file_dialog() or False)
        elif args.add_url:
            GLib.idle_add(lambda: win.open_add_url_dialog() or False)
        return 0


def main():
    Gst.init(None)
    app = IptvApp()
    return app.run(sys.argv)


if __name__ == '__main__':
    sys.exit(main())
