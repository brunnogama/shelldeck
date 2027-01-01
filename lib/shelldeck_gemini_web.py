#!/usr/bin/env python3
"""Helper GTK4 + Libadwaita + WebKit 6.0 para o Gemini Web embutido do ShellDeck.

Comunicação local via JSON-lines em stdin/stdout (sem portas de rede).
Sessão persistente em ~/.local/share/shelldeck/gemini-web/ (0700).
"""
import html
import json
import os
import re
import signal
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request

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
    background-color: transparent;
    box-shadow: none;
    color: rgba(255, 255, 255, 0.92);
}}
.sd-gem-web-shell {{
    /* Translúcido: o desfoque do que está atrás é feito pelo Shell (geminiOverlay.js). */
    background-color: rgba(16, 18, 26, 0.70);
    background-image: radial-gradient(ellipse at 50% 0%, alpha({accent}, 0.14) 0%, rgba(124, 108, 255, 0.06) 38%, transparent 72%);
    border-radius: 24px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12);
}}
.sd-gem-web-hdr {{
    background-color: transparent;
    padding: 6px 10px 4px 12px;
    min-height: 32px;
}}
.sd-gem-web-title {{
    font-weight: 700;
    font-size: 12.5px;
    color: rgba(255, 255, 255, 0.88);
}}
.sd-gem-web-avatar {{
    min-width: 22px;
    min-height: 22px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.28);
    background-color: rgba(255, 255, 255, 0.08);
    box-shadow: none;
}}
.sd-gem-web-avatar:hover {{
    border-color: alpha({accent}, 0.85);
}}
.sd-gem-web-pill {{
    min-width: 36px;
    min-height: 4px;
    border-radius: 999px;
    background-color: rgba(255, 255, 255, 0.20);
}}
.sd-gem-web-btn,
.sd-gem-web-menu-btn > button {{
    min-width: 26px;
    min-height: 26px;
    padding: 0;
    border-radius: 999px;
    background: transparent;
    border: 1px solid transparent;
    color: rgba(255, 255, 255, 0.62);
    box-shadow: none;
}}
.sd-gem-web-btn:hover,
.sd-gem-web-menu-btn > button:hover,
.sd-gem-web-menu-btn > button:checked {{
    background-color: rgba(255, 255, 255, 0.12);
    color: #ffffff;
}}
.sd-gem-web-close:hover {{
    background-color: rgba(255, 69, 58, 0.28);
    color: #ffffff;
}}
popover.sd-gem-web-popover > contents {{
    background-color: rgba(20, 22, 32, 0.96);
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 16px;
    padding: 8px;
    color: rgba(255, 255, 255, 0.92);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
}}
.sd-gem-web-pop-item {{
    padding: 7px 10px;
    border-radius: 10px;
    background: transparent;
    border: none;
    color: rgba(255, 255, 255, 0.88);
    font-size: 12.5px;
    font-weight: 500;
}}
.sd-gem-web-pop-item:hover {{
    background-color: rgba(255, 255, 255, 0.10);
    color: #ffffff;
}}
.sd-gem-web-pop-sep {{
    background-color: rgba(255, 255, 255, 0.09);
    margin: 4px 6px;
}}
.sd-gem-web-pop-lbl {{
    font-size: 10.5px;
    font-weight: 700;
    color: rgba(255, 255, 255, 0.48);
    padding: 2px 8px 4px 8px;
}}
.sd-gem-web-seg {{
    padding: 5px 9px;
    border-radius: 9px;
    background-color: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: rgba(255, 255, 255, 0.74);
    font-size: 11.5px;
    font-weight: 600;
}}
.sd-gem-web-seg:hover {{
    background-color: rgba(255, 255, 255, 0.12);
    color: #ffffff;
}}
.sd-gem-web-seg.active {{
    background-color: alpha({accent}, 0.24);
    border-color: alpha({accent}, 0.55);
    color: #ffffff;
}}
.sd-gem-web-toast {{
    background-color: rgba(20, 22, 32, 0.94);
    border: 1px solid alpha({accent}, 0.42);
    border-radius: 999px;
    padding: 6px 14px;
    margin: 10px 12px;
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
            padding-left: 10px !important;
            padding-right: 10px !important;
        }
    }
    """ if compact else ""

    return f"""
:root {{
    --sd-accent: {accent};
    color-scheme: dark !important;
}}
html,
body,
mat-sidenav-container,
.mat-drawer-container,
chat-window,
main,
.chat-container,
.conversation-container,
.content-container,
infinite-scroller {{
    background: transparent !important;
    background-color: transparent !important;
}}
bard-header,
top-bar-actions,
.top-bar-actions {{
    background: transparent !important;
    background-color: transparent !important;
    box-shadow: none !important;
    border-bottom: none !important;
}}
bard-sidenav,
.mat-drawer,
side-navigation-content {{
    background: rgba(14, 16, 24, 0.94) !important;
    backdrop-filter: blur(18px) !important;
    border-right: 1px solid rgba(255, 255, 255, 0.09) !important;
}}
.input-area-container,
input-container:not(:has(.input-area-container)) {{
    max-width: 80% !important;
    margin-left: auto !important;
    margin-right: auto !important;
    padding-left: 0 !important;
    padding-right: 0 !important;
    padding-bottom: 14px !important;
}}
input-area-v2 {{
    min-height: 0 !important;
    /* O Gemini pinta aqui um fundo cinza opaco, que escondia o vidro azul da pílula. */
    background: transparent !important;
}}
/* Campo provisório (SSR), maior que o definitivo: fica oculto enquanto o app carrega.
   Se o app não o substituir, reaparece sozinho. */
.initial-input-area {{
    animation: sd-late-reveal 6s steps(1, end) both !important;
}}
@keyframes sd-late-reveal {{
    from {{ visibility: hidden; }}
    to {{ visibility: visible; }}
}}
.input-area .text-input-field-main-area {{
    display: flex !important;
    flex-direction: column !important;
    justify-content: center !important;
}}
.input-area,
input-container .input-area,
.input-area-container .input-area {{
    --gem-sys-color--surface-container: transparent !important;
    --mdc-filled-text-field-container-color: transparent !important;
    --mdc-icon-button-state-layer-size: 32px !important;
    background: rgba(52, 92, 200, 0.20) !important;
    background-color: rgba(52, 92, 200, 0.20) !important;
    backdrop-filter: blur(22px) !important;
    border: 1px solid rgba(135, 175, 255, 0.26) !important;
    border-radius: 22px !important;
    min-height: 36px !important;
    padding: 2px 8px !important;
    row-gap: 0 !important;
    box-shadow: none !important;
    transition: border-color 150ms ease, background-color 150ms ease !important;
}}
.input-area:hover,
input-container .input-area:hover,
.input-area-container .input-area:hover {{
    background: rgba(62, 108, 220, 0.26) !important;
    background-color: rgba(62, 108, 220, 0.26) !important;
    border-color: rgba(145, 188, 255, 0.40) !important;
}}
.input-area:focus-within,
input-container .input-area:focus-within,
.input-area-container .input-area:focus-within {{
    background: rgba(70, 120, 235, 0.30) !important;
    background-color: rgba(70, 120, 235, 0.30) !important;
    border-color: rgba(155, 198, 255, 0.55) !important;
    box-shadow: none !important;
}}
.input-area .text-input-field,
.input-area-container .text-input-field,
.input-area fieldset,
.input-area rich-textarea,
.input-area .ql-editor,
.input-area .input-box,
.input-area .text-input-field_textarea-wrapper {{
    background: transparent !important;
    background-color: transparent !important;
    border: none !important;
    box-shadow: none !important;
    outline: none !important;
    min-height: 0 !important;
}}
.input-area .text-input-field {{
    padding: 0 4px !important;
    min-height: 32px !important;
    row-gap: 0 !important;
}}
.input-area .single-line-format,
.input-area-container .single-line-format {{
    padding-top: 1px !important;
    padding-bottom: 1px !important;
    min-height: 32px !important;
}}
.input-area .text-input-field_textarea-wrapper,
.input-area rich-textarea {{
    min-height: 24px !important;
    padding: 0 !important;
    margin: 0 !important;
}}
.input-area .leading-actions-wrapper,
.input-area .trailing-actions-wrapper,
.input-area .input-buttons-wrapper-bottom,
.input-area .input-buttons-wrapper-top {{
    height: 32px !important;
    min-height: 32px !important;
    margin: 0 !important;
    padding: 0 !important;
}}
.input-area button.mat-mdc-icon-button,
.input-area .mdc-icon-button {{
    width: 32px !important;
    height: 32px !important;
    padding: 4px !important;
}}
.input-area .ql-editor,
.input-area textarea,
.input-area [contenteditable="true"] {{
    color: rgba(255, 255, 255, 0.94) !important;
    caret-color: #ffffff !important;
    font-size: 13.5px !important;
    line-height: 20px !important;
    min-height: 24px !important;
    padding: 3px 4px !important;
}}
.input-area .ql-editor.ql-blank::before,
.input-area textarea::placeholder {{
    font-size: 13.5px !important;
    line-height: 20px !important;
    color: rgba(255, 255, 255, 0.52) !important;
}}
html[data-sd-hide-bar="1"] bard-header,
html[data-sd-hide-bar="1"] top-bar-actions,
html[data-sd-hide-bar="1"] .top-bar-actions,
html[data-sd-hide-bar="1"] bard-mode-switcher,
html[data-sd-hide-bar="1"] side-nav-menu-button,
html[data-sd-hide-bar="1"] .side-nav-menu-button {{
    height: 0 !important;
    min-height: 0 !important;
    max-height: 0 !important;
    padding: 0 !important;
    margin: 0 !important;
    overflow: hidden !important;
    opacity: 0 !important;
    pointer-events: none !important;
}}
html[data-sd-hide-bar="1"]:not([data-sd-show-gb="1"]) #gb,
html[data-sd-hide-bar="1"]:not([data-sd-show-gb="1"]) google-one-bar,
html[data-sd-hide-bar="1"]:not([data-sd-show-gb="1"]) a[aria-label*="Conta do Google" i],
html[data-sd-hide-bar="1"]:not([data-sd-show-gb="1"]) a[aria-label*="Google Account" i] {{
    height: 0 !important;
    min-height: 0 !important;
    max-height: 0 !important;
    padding: 0 !important;
    margin: 0 !important;
    overflow: hidden !important;
    opacity: 0 !important;
    pointer-events: none !important;
}}
.user-query-bubble-with-background {{
    background: rgba(255, 255, 255, 0.11) !important;
    border: 1px solid rgba(255, 255, 255, 0.15) !important;
    border-radius: 18px 18px 6px 18px !important;
}}
code-block,
.code-block,
pre {{
    background: rgba(10, 12, 18, 0.72) !important;
    border: 1px solid rgba(255, 255, 255, 0.10) !important;
    border-radius: 14px !important;
}}
::-webkit-scrollbar {{
    width: 5px !important;
    height: 5px !important;
}}
::-webkit-scrollbar-track {{
    background: transparent !important;
}}
::-webkit-scrollbar-thumb {{
    background: rgba(255, 255, 255, 0.16) !important;
    border-radius: 999px !important;
}}
::-webkit-scrollbar-thumb:hover {{
    background: rgba(255, 255, 255, 0.30) !important;
}}
upsell-button,
.upgrade-button-container,
g1-dynamic-upsell-button,
[data-test-id="upgrade-button"],
hallucination-disclaimer {{
    display: none !important;
}}
{compact_css}
"""


def build_page_js() -> str:
    return """
(() => {
    if (window.__sdGemUiPatched) return;
    window.__sdGemUiPatched = true;

    const TASK_LABELS = new Set(['tarefas', 'tasks']);
    const CHAT_LABELS = new Set(['chat', 'bate-papo']);
    const LOGIN_LABELS = new Set(['fazer login', 'sign in', 'entrar']);
    let rafId = 0;

    if (typeof window.__sdWantHideBar === 'undefined')
        window.__sdWantHideBar = true;

    function syncTopBarVisibility() {
        if (!window.__sdWantHideBar) {
            document.documentElement.removeAttribute('data-sd-hide-bar');
            return;
        }
        const bars = document.querySelectorAll('bard-header, top-bar-actions, .top-bar-actions, #gb');
        let needsLogin = Boolean(document.querySelector('a[href*="accounts.google.com/ServiceLogin"]'));
        if (!needsLogin) {
            for (const bar of bars) {
                const links = bar.querySelectorAll('a, button');
                for (const el of links) {
                    const txt = (el.textContent || '').trim().toLowerCase();
                    const lbl = (el.getAttribute('aria-label') || '').trim().toLowerCase();
                    if (
                        LOGIN_LABELS.has(txt) ||
                        LOGIN_LABELS.has(lbl) ||
                        txt.endsWith('fazer login') ||
                        txt.endsWith('sign in')
                    ) {
                        needsLogin = true;
                        break;
                    }
                }
                if (needsLogin) break;
            }
        }
        if (needsLogin)
            document.documentElement.removeAttribute('data-sd-hide-bar');
        else
            document.documentElement.setAttribute('data-sd-hide-bar', '1');
    }

    window.__sdSetHideBar = (hide) => {
        window.__sdWantHideBar = !!hide;
        syncTopBarVisibility();
    };

    function hideChatTasksSwitcher() {
        const btns = Array.from(document.querySelectorAll('button, [role="tab"], [role="radio"]'));
        for (const taskBtn of btns) {
            const tTxt = (taskBtn.textContent || '').trim().toLowerCase();
            if (!TASK_LABELS.has(tTxt)) continue;

            let cur = taskBtn.parentElement;
            for (let depth = 0; depth < 3 && cur && cur !== document.body; depth++) {
                if (cur.querySelector('textarea, [contenteditable="true"], input'))
                    break;
                const siblings = Array.from(cur.querySelectorAll('button, [role="tab"], [role="radio"]'));
                if (siblings.length === 2) {
                    const chatBtn = siblings.find(el => CHAT_LABELS.has((el.textContent || '').trim().toLowerCase()));
                    if (chatBtn) {
                        if (chatBtn.getAttribute('aria-selected') === 'false' ||
                            chatBtn.getAttribute('aria-pressed') === 'false' ||
                            chatBtn.getAttribute('aria-checked') === 'false') {
                            try { chatBtn.click(); } catch (_e) {}
                        }
                        cur.style.setProperty('display', 'none', 'important');
                        return;
                    }
                }
                cur = cur.parentElement;
            }
        }
    }

    function schedule() {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = 0;
            syncTopBarVisibility();
            hideChatTasksSwitcher();
        });
    }

    syncTopBarVisibility();
    hideChatTasksSwitcher();
    if (document.body) {
        const obs = new MutationObserver(schedule);
        obs.observe(document.body, {childList: true, subtree: true});
    }
})();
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
        self._pinned = False
        self._width = 440
        self._height = 760
        self._win = None
        self._webview = None
        self._ucm = None
        self._css_provider = None
        self._popover = None
        self._layout_btns = {}
        self._pin_lbl = None
        self._bar_lbl = None
        self._hide_google_bar = True
        self._avatar_btn = None
        self._avatar_img = None
        self._brand_ico = None
        self._avatar_url = ''
        self._avatar_seq = 0
        self._toast_rev = None
        self._toast_lbl = None
        self._toast_tid = 0
        self._close_fallback_tid = 0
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
        self._ucm.add_script(WebKit.UserScript(
            build_page_js(),
            WebKit.UserContentInjectedFrames.TOP_FRAME,
            WebKit.UserScriptInjectionTime.END,
            ['https://gemini.google.com/*'],
            None,
        ))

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
        self._set_webview_transparent(True)
        self._webview.connect('decide-policy', self._on_decide_policy)
        self._webview.connect('load-changed', self._on_load_changed)
        self._webview.connect('load-failed', self._on_load_failed)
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
        root.add_css_class('sd-gem-web-shell')
        root.set_overflow(Gtk.Overflow.HIDDEN)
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
        bar = Gtk.CenterBox()
        bar.add_css_class('sd-gem-web-hdr')

        left = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=7)
        left.set_valign(Gtk.Align.CENTER)

        self._avatar_img = Gtk.Image()
        self._avatar_img.set_pixel_size(20)
        self._avatar_btn = Gtk.Button(child=self._avatar_img)
        self._avatar_btn.add_css_class('sd-gem-web-avatar')
        self._avatar_btn.set_overflow(Gtk.Overflow.HIDDEN)
        self._avatar_btn.set_tooltip_text('Conta Google')
        self._avatar_btn.set_visible(False)
        self._avatar_btn.connect('clicked', lambda _b: self._open_google_account())
        left.append(self._avatar_btn)

        color_path = os.path.join(self._ext_dir, 'icons', 'gemini-sparkle.svg') if self._ext_dir else ''
        sym_path = os.path.join(self._ext_dir, 'icons', 'gemini-symbolic.svg') if self._ext_dir else ''
        icon_path = color_path if (color_path and os.path.exists(color_path)) else sym_path
        if icon_path and os.path.exists(icon_path):
            ico = Gtk.Image.new_from_gicon(Gio.FileIcon.new(Gio.File.new_for_path(icon_path)))
        else:
            ico = Gtk.Image.new_from_icon_name('starred-symbolic')
        ico.set_pixel_size(15)
        self._brand_ico = ico
        left.append(ico)

        title = Gtk.Label(label='Gemini')
        title.add_css_class('sd-gem-web-title')
        left.append(title)
        bar.set_start_widget(left)

        pill = Gtk.Box()
        pill.add_css_class('sd-gem-web-pill')
        pill.set_valign(Gtk.Align.CENTER)
        pill.set_halign(Gtk.Align.CENTER)
        bar.set_center_widget(pill)

        right = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=3)
        right.set_valign(Gtk.Align.CENTER)

        def mk_btn(icon_name: str, tip: str, cb, extra_cls: str = '') -> Gtk.Button:
            b = Gtk.Button.new_from_icon_name(icon_name)
            b.add_css_class('sd-gem-web-btn')
            if extra_cls:
                b.add_css_class(extra_cls)
            b.set_tooltip_text(tip)
            b.connect('clicked', cb)
            return b

        right.append(mk_btn('list-add-symbolic', 'Nova conversa', lambda _b: self._start_new_chat()))

        menu_btn = Gtk.MenuButton(icon_name='view-more-symbolic')
        menu_btn.add_css_class('sd-gem-web-menu-btn')
        menu_btn.set_tooltip_text('Opções do Gemini')
        menu_btn.set_popover(self._build_options_popover())
        right.append(menu_btn)

        right.append(mk_btn('window-close-symbolic', 'Ocultar (Esc)', lambda _b: self._request_close(), 'sd-gem-web-close'))
        bar.set_end_widget(right)

        handle.set_child(bar)
        return handle

    def _build_options_popover(self) -> Gtk.Popover:
        pop = Gtk.Popover()
        pop.add_css_class('sd-gem-web-popover')
        pop.set_has_arrow(False)
        self._popover = pop

        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        box.set_size_request(210, -1)

        def mk_item(icon_name: str, label_text: str, cb):
            row_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
            ico = Gtk.Image.new_from_icon_name(icon_name)
            ico.set_pixel_size(14)
            lbl = Gtk.Label(label=label_text, xalign=0.0)
            lbl.set_hexpand(True)
            row_box.append(ico)
            row_box.append(lbl)
            btn = Gtk.Button(child=row_box)
            btn.add_css_class('sd-gem-web-pop-item')
            btn.connect('clicked', lambda _b: (pop.popdown(), cb()))
            return btn, lbl

        hist_btn, _ = mk_item('document-open-recent-symbolic', 'Histórico de conversas', self._toggle_history_drawer)
        box.append(hist_btn)

        model_btn, _ = mk_item('view-list-symbolic', 'Trocar modelo do Gemini', self._open_model_picker)
        box.append(model_btn)

        temp_btn, _ = mk_item('user-not-tracked-symbolic', 'Chat temporário', self._toggle_temp_chat)
        box.append(temp_btn)

        acct_btn, _ = mk_item('avatar-default-symbolic', 'Conta Google', self._open_google_account)
        box.append(acct_btn)

        bar_btn, self._bar_lbl = mk_item('view-reveal-symbolic', 'Mostrar barra do Gemini', self._toggle_google_bar)
        self._sync_bar_btn()
        box.append(bar_btn)

        sep1 = Gtk.Separator(orientation=Gtk.Orientation.HORIZONTAL)
        sep1.add_css_class('sd-gem-web-pop-sep')
        box.append(sep1)

        fmt_lbl = Gtk.Label(label='FORMATO', xalign=0.0)
        fmt_lbl.add_css_class('sd-gem-web-pop-lbl')
        box.append(fmt_lbl)

        seg_row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=4)
        seg_row.set_homogeneous(True)
        seg_row.set_margin_start(4)
        seg_row.set_margin_end(4)
        seg_row.set_margin_bottom(2)
        self._layout_btns = {}
        for key, short_lbl in (('sidebar', 'Lateral'), ('floating', 'Flutuante'), ('wide', 'Expandido')):
            sb = Gtk.Button(label=short_lbl)
            sb.add_css_class('sd-gem-web-seg')
            sb.connect('clicked', lambda _b, k=key: (pop.popdown(), self._set_layout_user(k)))
            seg_row.append(sb)
            self._layout_btns[key] = sb
        self._sync_layout_btns()
        box.append(seg_row)

        sep2 = Gtk.Separator(orientation=Gtk.Orientation.HORIZONTAL)
        sep2.add_css_class('sd-gem-web-pop-sep')
        box.append(sep2)

        pin_btn, self._pin_lbl = mk_item('view-pin-symbolic', 'Sempre no topo', self._toggle_pin)
        self._sync_pin_btn()
        box.append(pin_btn)

        reload_btn, _ = mk_item('view-refresh-symbolic', 'Recarregar página', lambda: self._webview.reload())
        box.append(reload_btn)

        native_btn, _ = mk_item('starred-symbolic', 'Usar Overlay nativo', self._switch_to_native)
        box.append(native_btn)

        pop.set_child(box)
        return pop

    def _sync_layout_btns(self):
        for key, btn in self._layout_btns.items():
            if key == self._layout:
                btn.add_css_class('active')
            else:
                btn.remove_css_class('active')

    def _sync_pin_btn(self):
        if self._pin_lbl:
            self._pin_lbl.set_label('Sempre no topo ✓' if self._pinned else 'Sempre no topo')

    def _sync_bar_btn(self):
        if self._bar_lbl:
            self._bar_lbl.set_label('Mostrar barra do Gemini' if self._hide_google_bar else 'Barra do Gemini visível ✓')

    def _apply_google_bar_visibility(self):
        if not is_gemini_page(self._webview.get_uri() or ''):
            return
        flag = 'true' if self._hide_google_bar else 'false'
        self._run_js(f'window.__sdSetHideBar && window.__sdSetHideBar({flag});')

    def _toggle_google_bar(self):
        self._hide_google_bar = not self._hide_google_bar
        self._sync_bar_btn()
        self._apply_google_bar_visibility()

    def _click_page_selectors(self, selectors: list[str], fail_msg: str):
        if not is_gemini_page(self._webview.get_uri() or ''):
            return
        sel_json = json.dumps(selectors)
        js = f"""
        (() => {{
            const selectors = {sel_json};
            for (const s of selectors) {{
                const el = document.querySelector(s);
                if (el) {{ el.click(); return true; }}
            }}
            return false;
        }})();
        """

        def _done(wv, res, *_):
            ok = False
            try:
                val = wv.evaluate_javascript_finish(res)
                ok = bool(val and val.is_boolean() and val.to_boolean())
            except Exception:
                ok = False
            if not ok and fail_msg:
                self._show_toast(fail_msg, 3400)

        self._run_js(js, _done)

    def _open_model_picker(self):
        self._click_page_selectors(
            [
                'bard-mode-switcher button',
                '[data-test-id="bard-mode-menu-button"]',
                'button[aria-label*="modelo" i]',
                'button[aria-label*="model" i]',
            ],
            'Seletor de modelo não encontrado nesta tela',
        )

    def _toggle_temp_chat(self):
        self._click_page_selectors(
            [
                'button[aria-label*="tempor" i]',
                'button[aria-label*="Temporary" i]',
                'button[data-test-id*="temp" i]',
                '[mattooltip*="tempor" i]',
                '[mattooltip*="Temporary" i]',
            ],
            'Botão de chat temporário não encontrado nesta tela',
        )

    def _is_safe_avatar_url(self, url: str) -> bool:
        scheme, host = parse_http_uri(url)
        if scheme != 'https' or not host:
            return False
        return host == 'googleusercontent.com' or host.endswith('.googleusercontent.com')

    def _clear_header_avatar(self):
        self._avatar_seq += 1
        self._avatar_url = ''
        if self._avatar_btn:
            self._avatar_btn.set_visible(False)
        if self._brand_ico:
            self._brand_ico.set_visible(True)

    def _download_safe_avatar(self, url: str) -> bytes | None:
        if not self._is_safe_avatar_url(url):
            return None
        is_safe = self._is_safe_avatar_url

        class _SafeRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                if not is_safe(newurl):
                    raise urllib.error.URLError('Unsafe avatar redirect blocked')
                return super().redirect_request(req, fp, code, msg, headers, newurl)

        opener = urllib.request.build_opener(_SafeRedirect)
        req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
        with opener.open(req, timeout=5) as resp:
            if not self._is_safe_avatar_url(resp.geturl()):
                return None
            return resp.read(262144)

    def _sync_header_avatar(self):
        if not is_gemini_page(self._webview.get_uri() or ''):
            return
        js = """
        (() => {
            const selectors = [
                'a[aria-label*="Conta do Google" i] img',
                'a[aria-label*="Google Account" i] img',
                'button[aria-label*="Conta do Google" i] img',
                'button[aria-label*="Google Account" i] img',
                '#gb img[src*="googleusercontent.com"]',
                'img.gb_Q[src*="googleusercontent.com"]',
                'img.gbii[src*="googleusercontent.com"]',
            ];
            for (const s of selectors) {
                const img = document.querySelector(s);
                if (img && img.src && img.src.startsWith('https://'))
                    return img.src;
            }
            return '';
        })();
        """

        def _done(wv, res, *_):
            url = ''
            try:
                val = wv.evaluate_javascript_finish(res)
                if val and val.is_string():
                    url = val.to_string() or ''
            except Exception:
                url = ''
            if not url:
                self._clear_header_avatar()
                return
            if not self._is_safe_avatar_url(url) or url == self._avatar_url:
                return
            self._avatar_seq += 1
            seq = self._avatar_seq

            def _fetch(target_url: str, target_seq: int):
                try:
                    data = self._download_safe_avatar(target_url)
                    if not data:
                        return

                    def _apply():
                        if target_seq != self._avatar_seq or not self._avatar_img or not self._avatar_btn:
                            return GLib.SOURCE_REMOVE
                        try:
                            tex = Gdk.Texture.new_from_bytes(GLib.Bytes.new(data))
                            self._avatar_url = target_url
                            self._avatar_img.set_from_paintable(tex)
                            self._avatar_btn.set_visible(True)
                            if self._brand_ico:
                                self._brand_ico.set_visible(False)
                        except Exception:
                            pass
                        return GLib.SOURCE_REMOVE

                    GLib.idle_add(_apply)
                except Exception:
                    pass

            threading.Thread(target=_fetch, args=(url, seq), daemon=True).start()

        self._run_js(js, _done)

    def _open_google_account(self):
        if not is_gemini_page(self._webview.get_uri() or ''):
            return
        js = """
        (() => {
            const root = document.documentElement;
            const wasShowing = root.getAttribute('data-sd-show-gb') === '1';
            root.setAttribute('data-sd-show-gb', '1');
            const selectors = [
                'a[aria-label*="Conta do Google" i]',
                'a[aria-label*="Google Account" i]',
                'button[aria-label*="Conta do Google" i]',
                'button[aria-label*="Google Account" i]',
                'a[href*="SignOutOptions"]',
                '.gb_A, .gb_B',
            ];
            let clicked = false;
            for (const s of selectors) {
                const el = document.querySelector(s);
                if (el) { el.click(); clicked = true; break; }
            }
            if (!clicked) {
                if (!wasShowing) root.removeAttribute('data-sd-show-gb');
                return false;
            }
            if (!window.__sdGbDismissBound) {
                window.__sdGbDismissBound = true;
                document.addEventListener('click', (ev) => {
                    if (!ev.isTrusted) return;
                    const gb = document.querySelector('#gb, google-one-bar');
                    if (gb && gb.contains(ev.target)) return;
                    document.documentElement.removeAttribute('data-sd-show-gb');
                }, true);
                document.addEventListener('keydown', (ev) => {
                    if (ev.key === 'Escape')
                        document.documentElement.removeAttribute('data-sd-show-gb');
                }, true);
            }
            return true;
        })();
        """

        def _done(wv, res, *_):
            ok = False
            try:
                val = wv.evaluate_javascript_finish(res)
                ok = bool(val and val.is_boolean() and val.to_boolean())
            except Exception:
                ok = False
            if not ok:
                self._show_toast('Conta Google não encontrada — use "Mostrar barra do Gemini"', 3400)

        self._run_js(js, _done)

    def _set_layout_user(self, layout: str):
        if layout not in LAYOUT_ORDER or layout == self._layout:
            return
        self._layout = layout
        self._sync_layout_btns()
        self._apply_page_css()
        emit({'event': 'layout_changed', 'layout': layout})

    def _set_webview_transparent(self, transparent: bool):
        if not self._webview:
            return
        bg = Gdk.RGBA()
        bg.parse('rgba(0, 0, 0, 0)' if transparent else '#ffffff')
        self._webview.set_background_color(bg)

    def _switch_to_native(self):
        self._pending_prompt = None
        self._pending_auto_submit = False
        self._cleanup_pending_image()
        self._hide_window()
        emit({'event': 'switch_ui_mode', 'mode': 'native'})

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
        self._request_close()
        return True

    def _on_key_pressed(self, _ctrl, keyval, _keycode, _state):
        if keyval == Gdk.KEY_Escape:
            self._request_close()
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

    def _build_error_html(self, message: str, failing_uri: str) -> str:
        safe_msg = html.escape(message or 'Verifique sua conexão com a internet e tente novamente.')
        retry_uri = failing_uri if is_internal_host(failing_uri) else GEMINI_HOME
        safe_href = html.escape(retry_uri, quote=True)
        acc = self._accent
        return f"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<style>
html, body {{
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: #10121a;
    color: rgba(255, 255, 255, 0.90);
    font-family: system-ui, -apple-system, sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
}}
.card {{
    max-width: 320px;
    padding: 24px 22px;
    border-radius: 20px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.13);
    text-align: center;
}}
h2 {{
    margin: 0 0 8px 0;
    font-size: 16px;
    font-weight: 700;
}}
p {{
    margin: 0 0 18px 0;
    font-size: 13px;
    line-height: 1.45;
    color: rgba(255, 255, 255, 0.68);
}}
a.btn {{
    display: inline-block;
    text-decoration: none;
    padding: 8px 18px;
    border-radius: 999px;
    border: 1px solid {acc}88;
    background: {acc}2e;
    color: #ffffff;
    font-size: 13px;
    font-weight: 600;
}}
a.btn:hover {{
    background: {acc}4a;
}}
</style>
</head>
<body>
<div class="card">
    <h2>Sem conexão com o Gemini</h2>
    <p>{safe_msg}</p>
    <a class="btn" href="{safe_href}">Tentar novamente</a>
</div>
</body>
</html>"""

    def _on_load_failed(self, _webview, _load_event, failing_uri, error):
        if error is not None:
            try:
                if (
                    error.matches(WebKit.NetworkError.quark(), WebKit.NetworkError.CANCELLED)
                    or error.matches(
                        WebKit.PolicyError.quark(),
                        WebKit.PolicyError.FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE,
                    )
                ):
                    return True
            except Exception:
                pass
        msg = getattr(error, 'message', '') if error is not None else ''
        self._webview.load_alternate_html(
            self._build_error_html(msg, failing_uri or GEMINI_HOME),
            failing_uri or GEMINI_HOME,
            None,
        )
        return True

    def _on_load_changed(self, _webview, event):
        uri = self._webview.get_uri() or ''
        if event == WebKit.LoadEvent.COMMITTED:
            self._set_webview_transparent(is_gemini_page(uri))
            return
        if event != WebKit.LoadEvent.FINISHED:
            return
        self._set_webview_transparent(is_gemini_page(uri))
        if not is_gemini_page(uri):
            return
        self._apply_google_bar_visibility()
        self._sync_header_avatar()
        GLib.timeout_add(1200, lambda: (self._sync_header_avatar(), GLib.SOURCE_REMOVE)[1])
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

    def _toggle_pin(self):
        self._pinned = not self._pinned
        self._sync_pin_btn()
        emit({'event': 'pin_changed', 'pinned': self._pinned})

    def _cancel_close_fallback(self):
        if self._close_fallback_tid:
            GLib.source_remove(self._close_fallback_tid)
            self._close_fallback_tid = 0

    def _request_close(self):
        if self._popover:
            try:
                self._popover.popdown()
            except Exception:
                pass
        if not self._win or not self._win.get_visible():
            return
        emit({'event': 'request_close'})
        self._cancel_close_fallback()

        def _fallback():
            self._close_fallback_tid = 0
            self._hide_window()
            return GLib.SOURCE_REMOVE

        self._close_fallback_tid = GLib.timeout_add(280, _fallback)

    def _hide_window(self):
        self._cancel_close_fallback()
        if self._popover:
            try:
                self._popover.popdown()
            except Exception:
                pass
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
                self._sync_layout_btns()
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
            self._cancel_close_fallback()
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
                self._sync_layout_btns()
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
    def _shutdown():
        app._cleanup_pending_image()
        app.quit()
        return GLib.SOURCE_REMOVE

    signal.signal(signal.SIGTERM, lambda *_: GLib.idle_add(_shutdown))
    signal.signal(signal.SIGINT, lambda *_: GLib.idle_add(_shutdown))
    start_stdin_reader(app)
    return app.run([])


if __name__ == '__main__':
    sys.exit(main())
