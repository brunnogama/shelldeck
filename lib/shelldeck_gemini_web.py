#!/usr/bin/env python3
"""Helper GTK4 + Libadwaita + WebKit 6.0 para o Gemini Web embutido do ShellDeck.

Comunicação local via JSON-lines em stdin/stdout (sem portas de rede).
Sessão persistente em ~/.local/share/shelldeck/gemini-web/ (0700).
"""
import json
import os
import re
import signal
import sys
import threading
import urllib.parse

import gi

gi.require_version('Gtk', '4.0')
gi.require_version('Gdk', '4.0')
gi.require_version('Adw', '1')
gi.require_version('WebKit', '6.0')

from gi.repository import Adw, Gdk, Gio, GLib, Gtk, WebKit

APP_ID = 'br.brunogama.shelldeck.GeminiWeb'
GEMINI_HOME = 'https://gemini.google.com/app'
USER_AGENT = (
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
    '(KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
)
GOOGLE_AUTH_HOSTS = (
    'gemini.google.com',
    'accounts.google.com',
    'accounts.youtube.com',
    'myaccount.google.com',
    'consent.google.com',
    'ogs.google.com',
    'gds.google.com',
    'lh3.googleusercontent.com',
)
LAYOUT_ORDER = ('sidebar', 'floating', 'wide')
LAYOUT_LABELS = {
    'sidebar': 'Painel lateral',
    'floating': 'Flutuante compacto',
    'wide': 'Expandido',
}
HEX_RE = re.compile(r'^#[0-9a-fA-F]{6}$')


def sanitize_accent(val: str) -> str:
    if isinstance(val, str) and HEX_RE.match(val.strip()):
        return val.strip()
    return '#64d2ff'


def emit(obj: dict) -> None:
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
        sys.stdout.flush()
    except Exception:
        pass


def build_shell_css(accent: str) -> str:
    return f"""
window.sd-gem-web-win {{
    background-color: #111319;
    border-radius: 16px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: rgba(255, 255, 255, 0.92);
}}
.sd-gem-web-hdr {{
    background-color: rgba(17, 19, 25, 0.96);
    border-bottom: 1px solid rgba(255, 255, 255, 0.09);
    padding: 5px 8px 5px 12px;
    min-height: 36px;
}}
.sd-gem-web-title {{
    font-weight: 700;
    font-size: 13px;
    color: rgba(255, 255, 255, 0.92);
}}
.sd-gem-web-badge {{
    font-size: 10px;
    font-weight: 600;
    color: {accent};
    background-color: alpha({accent}, 0.16);
    border: 1px solid alpha({accent}, 0.32);
    border-radius: 999px;
    padding: 1px 7px;
}}
.sd-gem-web-btn {{
    min-width: 26px;
    min-height: 26px;
    padding: 3px 6px;
    border-radius: 8px;
    background: transparent;
    border: 1px solid transparent;
    color: rgba(255, 255, 255, 0.78);
}}
.sd-gem-web-btn:hover {{
    background-color: rgba(255, 255, 255, 0.11);
    color: #ffffff;
}}
.sd-gem-web-btn.active {{
    background-color: alpha({accent}, 0.22);
    border-color: alpha({accent}, 0.45);
    color: #ffffff;
}}
.sd-gem-web-close:hover {{
    background-color: rgba(255, 69, 58, 0.28);
    color: #ffffff;
}}
.sd-gem-web-toast {{
    background-color: rgba(24, 27, 36, 0.94);
    border: 1px solid alpha({accent}, 0.42);
    border-radius: 10px;
    padding: 6px 12px;
    margin: 8px 12px;
    color: rgba(255, 255, 255, 0.92);
    font-size: 12px;
}}
"""


def build_page_css(accent: str, compact: bool) -> str:
    compact_css = """
    @media (max-width: 560px) {
        .conversation-container,
        main,
        [class*="chat-window"] {
            padding-left: 8px !important;
            padding-right: 8px !important;
        }
        .input-area-container,
        input-container {
            padding-left: 8px !important;
            padding-right: 8px !important;
            padding-bottom: 10px !important;
        }
    }
    """ if compact else ""

    return f"""
:root {{
    --sd-accent: {accent};
    color-scheme: dark !important;
}}
html, body, mat-sidenav-container, .mat-drawer-container {{
    background-color: #111319 !important;
}}
bard-sidenav, .mat-drawer, side-navigation-content {{
    background-color: #151821 !important;
    border-right: 1px solid rgba(255, 255, 255, 0.08) !important;
}}
.input-area, .text-input-field, rich-textarea {{
    border-color: rgba(255, 255, 255, 0.14) !important;
}}
.input-area:focus-within, .text-input-field:focus-within {{
    border-color: {accent} !important;
    box-shadow: 0 0 0 1px {accent}44 !important;
}}
::-webkit-scrollbar {{
    width: 6px !important;
    height: 6px !important;
}}
::-webkit-scrollbar-track {{
    background: transparent !important;
}}
::-webkit-scrollbar-thumb {{
    background: rgba(255, 255, 255, 0.18) !important;
    border-radius: 999px !important;
}}
::-webkit-scrollbar-thumb:hover {{
    background: rgba(255, 255, 255, 0.32) !important;
}}
upsell-button, .upgrade-button-container {{
    display: none !important;
}}
{compact_css}
"""


def parse_http_uri(uri: str):
    if not uri:
        return None, None
    try:
        p = urllib.parse.urlparse(uri)
        scheme = (p.scheme or '').lower()
        host = (p.hostname or '').lower()
        return scheme, host
    except Exception:
        return None, None


def is_http_uri(uri: str) -> bool:
    scheme, host = parse_http_uri(uri)
    return scheme in ('http', 'https') and bool(host)


def is_internal_host(uri: str) -> bool:
    scheme, host = parse_http_uri(uri)
    if scheme not in ('http', 'https') or not host:
        return False
    for allowed in GOOGLE_AUTH_HOSTS:
        if host == allowed or host.endswith('.' + allowed):
            return True
    return False


def is_gemini_page(uri: str) -> bool:
    scheme, host = parse_http_uri(uri)
    return scheme in ('http', 'https') and host == 'gemini.google.com'


def is_clean_gemini_home(uri: str) -> bool:
    if not is_gemini_page(uri):
        return False
    try:
        path = (urllib.parse.urlparse(uri).path or '').rstrip('/')
        return path in ('', '/app', '/u/0/app')
    except Exception:
        return False


def is_google_auth_page(uri: str) -> bool:
    scheme, host = parse_http_uri(uri)
    if scheme not in ('http', 'https') or not host:
        return False
    return 'accounts.google.com' in host or 'consent.google.com' in host


def safe_unlink_temp_image(path: str | None) -> None:
    if not path:
        return
    base = os.path.basename(path)
    if not base.startswith('shelldeck-gem-') or not base.endswith('.png'):
        return
    try:
        os.unlink(path)
    except OSError:
        pass


class GeminiWebApp(Adw.Application):
    def __init__(self, ext_dir: str):
        super().__init__(application_id=APP_ID, flags=Gio.ApplicationFlags.NON_UNIQUE)
        self._ext_dir = ext_dir
        self._accent = '#64d2ff'
        self._layout = 'sidebar'
        self._pinned = True
        self._width = 440
        self._height = 760
        self._win = None
        self._webview = None
        self._ucm = None
        self._css_provider = None
        self._layout_btn = None
        self._layout_badge = None
        self._pin_btn = None
        self._toast_rev = None
        self._toast_lbl = None
        self._toast_tid = 0
        self._pending_prompt = None
        self._pending_image = None
        self._pending_auto_submit = False
        self._ready_emitted = False

    def do_activate(self):
        if self._win is not None:
            return
        sm = Adw.StyleManager.get_default()
        sm.set_color_scheme(Adw.ColorScheme.FORCE_DARK)

        self._css_provider = Gtk.CssProvider()
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(),
            self._css_provider,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
        )
        self._apply_shell_css()

        # Sessão persistente privada para cookies/login do Google
        data_dir = os.path.join(GLib.get_user_data_dir(), 'shelldeck', 'gemini-web', 'data')
        cache_dir = os.path.join(GLib.get_user_cache_dir(), 'shelldeck', 'gemini-web', 'cache')
        os.makedirs(data_dir, mode=0o700, exist_ok=True)
        os.makedirs(cache_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(data_dir, 0o700)
            os.chmod(cache_dir, 0o700)
        except OSError:
            pass

        session = WebKit.NetworkSession.new(data_dir, cache_dir)
        cm = session.get_cookie_manager()
        cm.set_persistent_storage(
            os.path.join(data_dir, 'cookies.sqlite'),
            WebKit.CookiePersistentStorage.SQLITE,
        )
        cm.set_accept_policy(WebKit.CookieAcceptPolicy.ALWAYS)

        self._ucm = WebKit.UserContentManager()
        self._apply_page_css()

        settings = WebKit.Settings()
        settings.set_enable_javascript(True)
        settings.set_enable_smooth_scrolling(True)
        settings.set_enable_webgl(True)
        settings.set_enable_media_stream(True)
        settings.set_javascript_can_access_clipboard(False)
        settings.set_enable_developer_extras(False)
        settings.set_user_agent(USER_AGENT)

        self._webview = WebKit.WebView(
            network_session=session,
            user_content_manager=self._ucm,
            settings=settings,
        )
        self._webview.set_vexpand(True)
        self._webview.set_hexpand(True)
        bg = Gdk.RGBA()
        bg.parse('#111319')
        self._webview.set_background_color(bg)
        self._webview.connect('decide-policy', self._on_decide_policy)
        self._webview.connect('load-changed', self._on_load_changed)
        self._webview.connect('create', self._on_create_window)

        self._win = Adw.ApplicationWindow(application=self)
        self._win.set_title('ShellDeck Gemini')
        self._win.set_decorated(False)
        self._win.set_resizable(True)
        self._win.set_default_size(self._width, self._height)
        self._win.add_css_class('sd-gem-web-win')
        self._win.connect('close-request', self._on_close_request)

        key_ctrl = Gtk.EventControllerKey()
        key_ctrl.connect('key-pressed', self._on_key_pressed)
        self._win.add_controller(key_ctrl)

        root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        root.append(self._build_header())

        overlay = Gtk.Overlay()
        overlay.set_vexpand(True)
        overlay.set_hexpand(True)
        overlay.set_child(self._webview)

        self._toast_rev = Gtk.Revealer()
        self._toast_rev.set_transition_type(Gtk.RevealerTransitionType.SLIDE_UP)
        self._toast_rev.set_valign(Gtk.Align.END)
        self._toast_rev.set_halign(Gtk.Align.CENTER)
        self._toast_lbl = Gtk.Label(label='')
        self._toast_lbl.add_css_class('sd-gem-web-toast')
        self._toast_rev.set_child(self._toast_lbl)
        overlay.add_overlay(self._toast_rev)

        root.append(overlay)
        self._win.set_content(root)

        self.hold()
        if not self._ready_emitted:
            self._ready_emitted = True
            emit({'event': 'ready'})

    def _build_header(self) -> Gtk.Widget:
        handle = Gtk.WindowHandle()
        bar = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=4)
        bar.add_css_class('sd-gem-web-hdr')

        sym_path = os.path.join(self._ext_dir, 'icons', 'gemini-symbolic.svg') if self._ext_dir else ''
        if sym_path and os.path.exists(sym_path):
            ico = Gtk.Image.new_from_gicon(Gio.FileIcon.new(Gio.File.new_for_path(sym_path)))
        else:
            ico = Gtk.Image.new_from_icon_name('starred-symbolic')
        ico.set_pixel_size(15)
        bar.append(ico)

        title = Gtk.Label(label='Gemini')
        title.add_css_class('sd-gem-web-title')
        title.set_margin_start(4)
        bar.append(title)

        self._layout_badge = Gtk.Label(label=LAYOUT_LABELS.get(self._layout, 'Lateral'))
        self._layout_badge.add_css_class('sd-gem-web-badge')
        self._layout_badge.set_margin_start(4)
        bar.append(self._layout_badge)

        spacer = Gtk.Box()
        spacer.set_hexpand(True)
        bar.append(spacer)

        def mk_btn(icon_name: str, tip: str, cb, extra_cls: str = '') -> Gtk.Button:
            b = Gtk.Button.new_from_icon_name(icon_name)
            b.add_css_class('sd-gem-web-btn')
            if extra_cls:
                b.add_css_class(extra_cls)
            b.set_tooltip_text(tip)
            b.connect('clicked', cb)
            return b

        bar.append(mk_btn('document-new-symbolic', 'Nova conversa', lambda _b: self._start_new_chat()))
        bar.append(mk_btn('document-open-recent-symbolic', 'Histórico de conversas', lambda _b: self._toggle_history_drawer()))

        self._layout_btn = mk_btn(
            'view-dual-symbolic',
            'Alternar formato (Lateral / Flutuante / Expandido)',
            lambda _b: self._cycle_layout(),
        )
        bar.append(self._layout_btn)

        self._pin_btn = mk_btn('view-pin-symbolic', 'Manter sempre no topo', lambda _b: self._toggle_pin())
        self._sync_pin_btn()
        bar.append(self._pin_btn)

        bar.append(mk_btn('view-refresh-symbolic', 'Recarregar página', lambda _b: self._webview.reload()))
        bar.append(mk_btn('window-close-symbolic', 'Ocultar (Esc)', lambda _b: self._hide_window(), 'sd-gem-web-close'))

        handle.set_child(bar)
        return handle

    def _sync_pin_btn(self):
        if not self._pin_btn:
            return
        if self._pinned:
            self._pin_btn.add_css_class('active')
        else:
            self._pin_btn.remove_css_class('active')

    def _apply_shell_css(self):
        if self._css_provider:
            self._css_provider.load_from_string(build_shell_css(self._accent))

    def _apply_page_css(self):
        if not self._ucm:
            return
        self._ucm.remove_all_style_sheets()
        sheet = WebKit.UserStyleSheet(
            build_page_css(self._accent, compact=(self._layout != 'wide')),
            WebKit.UserContentInjectedFrames.TOP_FRAME,
            WebKit.UserStyleLevel.USER,
            ['https://gemini.google.com/*'],
            None,
        )
        self._ucm.add_style_sheet(sheet)

    def _show_toast(self, text: str, ms: int = 3400):
        if not self._toast_rev or not self._toast_lbl:
            return
        if self._toast_tid:
            GLib.source_remove(self._toast_tid)
            self._toast_tid = 0
        self._toast_lbl.set_label(text)
        self._toast_rev.set_reveal_child(True)

        def _hide():
            self._toast_tid = 0
            if self._toast_rev:
                self._toast_rev.set_reveal_child(False)
            return GLib.SOURCE_REMOVE

        self._toast_tid = GLib.timeout_add(ms, _hide)

    def _open_external_http(self, uri: str):
        if not is_http_uri(uri):
            return
        try:
            Gio.AppInfo.launch_default_for_uri(uri, None)
        except Exception:
            pass

    def _on_close_request(self, _win):
        self._hide_window()
        return True

    def _on_key_pressed(self, _ctrl, keyval, _keycode, _state):
        if keyval == Gdk.KEY_Escape:
            self._hide_window()
            return True
        return False

    def _on_create_window(self, _webview, nav_action):
        req = nav_action.get_request()
        uri = req.get_uri() if req else ''
        if not uri:
            return None
        if is_internal_host(uri):
            self._webview.load_uri(uri)
        elif is_http_uri(uri):
            self._open_external_http(uri)
        return None

    def _on_decide_policy(self, _webview, decision, decision_type):
        if decision_type not in (
            WebKit.PolicyDecisionType.NAVIGATION_ACTION,
            WebKit.PolicyDecisionType.NEW_WINDOW_ACTION,
        ):
            return False

        nav_action = decision.get_navigation_action()
        req = nav_action.get_request() if nav_action else None
        uri = req.get_uri() if req else ''
        if not uri or uri in ('about:blank', 'about:srcdoc') or uri.startswith('blob:'):
            return False

        if not is_http_uri(uri):
            decision.ignore()
            return True

        nav_type = nav_action.get_navigation_type() if nav_action else None
        if decision_type == WebKit.PolicyDecisionType.NEW_WINDOW_ACTION:
            if is_internal_host(uri):
                self._webview.load_uri(uri)
            else:
                self._open_external_http(uri)
            decision.ignore()
            return True

        # Em NAVIGATION_ACTION: só redireciona ao navegador externo em cliques reais de link
        # (preserva iframes de terceiros, reCAPTCHA e fluxos de redirecionamento OAuth/SSO)
        if nav_type == WebKit.NavigationType.LINK_CLICKED and not is_internal_host(uri):
            self._open_external_http(uri)
            decision.ignore()
            return True

        return False

    def _on_load_changed(self, _webview, event):
        if event != WebKit.LoadEvent.FINISHED:
            return
        uri = self._webview.get_uri() or ''
        if not is_gemini_page(uri):
            return
        if self._layout != 'wide':
            self._collapse_drawer_if_open()
        if self._pending_prompt or self._pending_image:
            prompt = self._pending_prompt
            img = self._pending_image
            auto_submit = self._pending_auto_submit
            self._pending_prompt = None
            self._pending_image = None
            self._pending_auto_submit = False
            GLib.timeout_add(
                450,
                lambda: (self._deliver_payload(prompt, img, auto_submit, 4), GLib.SOURCE_REMOVE)[1],
            )

    def _run_js(self, script: str, callback=None):
        if not self._webview:
            return
        try:
            self._webview.evaluate_javascript(script, -1, None, None, None, callback, None)
        except Exception:
            pass

    def _collapse_drawer_if_open(self):
        if not is_gemini_page(self._webview.get_uri() or ''):
            return
        js = """
        (() => {
            const drawer = document.querySelector('mat-sidenav.mat-drawer-opened, bard-sidenav .mat-drawer-opened');
            if (!drawer) return;
            const btn = document.querySelector('button[aria-label*="Menu"], button[aria-label*="menu"], button[data-test-id="side-nav-menu-button"]');
            if (btn) btn.click();
        })();
        """
        self._run_js(js)

    def _toggle_history_drawer(self):
        if not is_gemini_page(self._webview.get_uri() or ''):
            return
        js = """
        (() => {
            const selectors = [
                'button[data-test-id="side-nav-menu-button"]',
                'button[aria-label*="Main menu"]',
                'button[aria-label*="Menu principal"]',
                'button[aria-label*="menu" i]',
                'side-nav-menu-button button',
            ];
            for (const s of selectors) {
                const el = document.querySelector(s);
                if (el) { el.click(); return; }
            }
        })();
        """
        self._run_js(js)

    def _start_new_chat(self):
        if not self._webview:
            return
        uri = self._webview.get_uri() or ''
        if is_google_auth_page(uri):
            return
        if is_clean_gemini_home(uri):
            self._focus_composer()
            return
        self._webview.load_uri(GEMINI_HOME)

    def _focus_composer(self):
        if not is_gemini_page(self._webview.get_uri() or ''):
            return
        js = """
        (() => {
            const ed = document.querySelector('rich-textarea [contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea');
            if (ed) ed.focus();
        })();
        """
        self._run_js(js)

    def _deliver_payload(
        self,
        prompt: str | None,
        image_path: str | None,
        auto_submit: bool = False,
        retries: int = 4,
        preserve_clipboard: bool = False,
    ):
        uri = self._webview.get_uri() if self._webview else ''
        if not is_gemini_page(uri):
            # Ainda em login ou redirecionamento: preserva pendente até chegar no Gemini
            if prompt:
                self._pending_prompt = prompt
                self._pending_auto_submit = auto_submit
            if image_path:
                self._pending_image = image_path
            return

        copied_image = preserve_clipboard
        if image_path and os.path.exists(image_path):
            try:
                tex = Gdk.Texture.new_from_filename(image_path)
                cb = Gdk.Display.get_default().get_clipboard()
                cb.set(tex)
                copied_image = True
                self._show_toast('Imagem copiada — pressione Ctrl+V para anexar no Gemini', 4500)
            except Exception as e:
                self._show_toast(f'Não foi possível copiar a imagem: {e}', 4000)
            if copied_image:
                safe_unlink_temp_image(image_path)
            image_path = None

        if prompt:
            safe_txt = json.dumps(prompt)
            submit_flag = 'true' if auto_submit else 'false'
            js = f"""
            (() => {{
                const txt = {safe_txt};
                const autoSubmit = {submit_flag};
                const ed = document.querySelector('rich-textarea [contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea');
                if (!ed) return false;
                ed.focus();
                if (ed.tagName === 'TEXTAREA') {{
                    ed.value = txt;
                    ed.dispatchEvent(new Event('input', {{ bubbles: true }}));
                }} else {{
                    ed.textContent = txt;
                    ed.dispatchEvent(new InputEvent('input', {{ bubbles: true, data: txt, inputType: 'insertText' }}));
                }}
                if (autoSubmit) {{
                    setTimeout(() => {{
                        const btn = document.querySelector(
                            'button.send-button, [class*="send-button"] button, button[aria-label="Send message"], button[aria-label="Enviar mensagem"], button[aria-label="Enviar"]'
                        );
                        if (btn && !btn.disabled) btn.click();
                    }}, 180);
                }}
                return true;
            }})();
            """

            def _on_done(wv, res, *_):
                ok = False
                try:
                    val = wv.evaluate_javascript_finish(res)
                    ok = bool(val and val.is_boolean() and val.to_boolean())
                except Exception:
                    ok = False
                if not ok:
                    if retries > 1:
                        GLib.timeout_add(
                            450,
                            lambda: (
                                self._deliver_payload(prompt, None, auto_submit, retries - 1, copied_image),
                                GLib.SOURCE_REMOVE,
                            )[1],
                        )
                    elif not copied_image:
                        try:
                            Gdk.Display.get_default().get_clipboard().set(prompt)
                            self._show_toast('Prompt copiado — cole no Gemini com Ctrl+V', 4200)
                        except Exception:
                            pass

            self._run_js(js, _on_done)

    def _cycle_layout(self):
        idx = LAYOUT_ORDER.index(self._layout) if self._layout in LAYOUT_ORDER else 0
        nxt = LAYOUT_ORDER[(idx + 1) % len(LAYOUT_ORDER)]
        self._layout = nxt
        if self._layout_badge:
            self._layout_badge.set_label(LAYOUT_LABELS.get(nxt, nxt))
        self._apply_page_css()
        emit({'event': 'layout_changed', 'layout': nxt})

    def _toggle_pin(self):
        self._pinned = not self._pinned
        self._sync_pin_btn()
        emit({'event': 'pin_changed', 'pinned': self._pinned})

    def _hide_window(self):
        if self._win and self._win.get_visible():
            self._win.set_visible(False)
            emit({'event': 'hidden'})

    def _cleanup_pending_image(self):
        if self._pending_image:
            safe_unlink_temp_image(self._pending_image)
            self._pending_image = None

    def handle_cmd(self, msg: dict):
        cmd = msg.get('cmd')
        if cmd == 'quit':
            self._cleanup_pending_image()
            self.quit()
            return
        if not self._win:
            self.activate()

        if cmd == 'set_theme':
            self._accent = sanitize_accent(msg.get('accent', self._accent))
            self._apply_shell_css()
            self._apply_page_css()
            return

        if cmd == 'set_layout':
            layout = msg.get('layout')
            if layout in LAYOUT_ORDER:
                self._layout = layout
                if self._layout_badge:
                    self._layout_badge.set_label(LAYOUT_LABELS.get(layout, layout))
                self._apply_page_css()
            w = int(msg.get('width', 0) or 0)
            h = int(msg.get('height', 0) or 0)
            if w >= 320 and h >= 420:
                self._width, self._height = w, h
                self._win.set_default_size(w, h)
            return

        if cmd == 'new_chat':
            self._start_new_chat()
            return

        if cmd == 'hide':
            self._hide_window()
            return

        if cmd == 'show':
            if 'accent' in msg:
                new_acc = sanitize_accent(msg.get('accent'))
                if new_acc != self._accent:
                    self._accent = new_acc
                    self._apply_shell_css()
                    self._apply_page_css()
            if 'pinned' in msg:
                self._pinned = bool(msg.get('pinned'))
                self._sync_pin_btn()
            layout = msg.get('layout')
            if layout in LAYOUT_ORDER and layout != self._layout:
                self._layout = layout
                if self._layout_badge:
                    self._layout_badge.set_label(LAYOUT_LABELS.get(layout, layout))
                self._apply_page_css()
            w = int(msg.get('width', 0) or 0)
            h = int(msg.get('height', 0) or 0)
            if w >= 320 and h >= 420:
                self._width, self._height = w, h
                self._win.set_default_size(w, h)

            fresh = bool(msg.get('fresh', True))
            prompt = msg.get('prompt') or None
            image_path = msg.get('image_path') or None
            auto_submit = bool(msg.get('auto_submit', False))

            if image_path and self._pending_image and self._pending_image != image_path:
                safe_unlink_temp_image(self._pending_image)

            uri = self._webview.get_uri() or ''
            is_loading = self._webview.is_loading()
            need_load = False
            if not uri:
                need_load = True
            elif fresh and not is_google_auth_page(uri) and not is_clean_gemini_home(uri):
                need_load = True

            if need_load:
                if self._pending_image and self._pending_image != image_path:
                    self._cleanup_pending_image()
                self._pending_prompt = prompt
                self._pending_image = image_path
                self._pending_auto_submit = auto_submit
                self._webview.load_uri(GEMINI_HOME)
            elif is_loading or not is_gemini_page(uri):
                if prompt:
                    self._pending_prompt = prompt
                    self._pending_auto_submit = auto_submit
                if image_path:
                    self._pending_image = image_path
            else:
                if prompt or image_path:
                    GLib.timeout_add(
                        180,
                        lambda: (self._deliver_payload(prompt, image_path, auto_submit, 4), GLib.SOURCE_REMOVE)[1],
                    )
                else:
                    GLib.timeout_add(120, lambda: (self._focus_composer(), GLib.SOURCE_REMOVE)[1])

            self._win.set_visible(True)
            self._win.present()
            emit({'event': 'shown', 'layout': self._layout})


def start_stdin_reader(app: GeminiWebApp):
    def _loop():
        try:
            for raw in sys.stdin:
                line = raw.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                GLib.idle_add(lambda m=msg: (app.handle_cmd(m), GLib.SOURCE_REMOVE)[1])
        finally:
            GLib.idle_add(lambda: (app._cleanup_pending_image(), app.quit(), GLib.SOURCE_REMOVE)[2])

    t = threading.Thread(target=_loop, daemon=True)
    t.start()


def main():
    ext_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    app = GeminiWebApp(ext_dir)
    signal.signal(signal.SIGTERM, lambda *_: GLib.idle_add(app.quit))
    signal.signal(signal.SIGINT, lambda *_: GLib.idle_add(app.quit))
    start_stdin_reader(app)
    return app.run([])


if __name__ == '__main__':
    sys.exit(main())
