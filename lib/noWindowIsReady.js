// Sem notificação "Janela pronta" (incorpora no-window-is-ready@diskettefox.github.com):
// - Desativa o aviso "Janela está pronta" do GNOME Shell e foca/mostra imediatamente a janela aberta.
// - Compatível com GNOME 45–51 (bloqueia handlers nativos do WindowAttentionHandler + InjectionManager)
//   e reage em tempo real à chave `no-window-is-ready-enabled`.
import GObject from 'gi://GObject';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

export class NoWindowIsReadyController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._active = false;
        this._blockedIds = [];
        this._injectionManager = new InjectionManager();
    }

    enable() {
        this._destroyed = false;
        this._settings.connectObject(
            'changed::no-window-is-ready-enabled',
            () => this._sync(),
            this
        );
        this._sync();
    }

    _sync() {
        if (this._destroyed) return;
        const want = this._settings?.get_boolean('no-window-is-ready-enabled') ?? true;
        if (want && !this._active)
            this._activate();
        else if (!want && this._active)
            this._deactivate();
    }

    _activate() {
        this._active = true;
        const self = this;

        // 1. Bloqueia signal handlers do WindowAttentionHandler nativo (GNOME 45–50)
        const wah = Main.windowAttentionHandler;
        if (wah) {
            for (const prop of ['_windowDemandsAttentionId', '_windowMarkedUrgentId']) {
                const id = wah[prop];
                if (typeof id === 'number' && id > 0) {
                    try {
                        if (GObject.signal_handler_is_connected(global.display, id)) {
                            GObject.signal_handler_block(global.display, id);
                            this._blockedIds.push(id);
                        }
                    } catch (_e) {}
                }
            }
            // 2. Override do método na instância e no prototype (cobre GNOME 51)
            const proto = Object.getPrototypeOf(wah);
            for (const target of [wah, proto]) {
                if (target && typeof target._onWindowDemandsAttention === 'function') {
                    this._injectionManager.overrideMethod(target, '_onWindowDemandsAttention', () => {
                        return function (_display, window) {
                            self._focusWindow(window);
                        };
                    });
                }
            }
        }

        // 3. Suprime qualquer notificação "window-attention" no MessageTray (fallback seguro para GNOME 51)
        if (Main.messageTray && typeof Main.messageTray.add === 'function') {
            this._injectionManager.overrideMethod(Object.getPrototypeOf(Main.messageTray), 'add', orig => {
                return function (source) {
                    try {
                        const cls = source?.constructor?.name ?? '';
                        if (self._active && /WindowAttention/i.test(cls))
                            return;
                    } catch (_e) {}
                    return orig.call(this, source);
                };
            });
        }

        // 4. Conecta nosso handler direto no display para ativar imediatamente a janela
        global.display.connectObject(
            'window-demands-attention', (_d, win) => this._focusWindow(win),
            'window-marked-urgent', (_d, win) => this._focusWindow(win),
            this
        );
    }

    _focusWindow(window) {
        if (this._destroyed || !this._active || !window)
            return;
        if (Main.sessionMode.isLocked)
            return;
        try {
            if (window.has_focus?.() || window.is_skip_taskbar?.())
                return;
            Main.activateWindow(window);
        } catch (_e) {}
    }

    _deactivate() {
        this._active = false;
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { this._injectionManager.clear(); } catch (_e) {}
        for (const id of this._blockedIds) {
            try {
                if (GObject.signal_handler_is_connected(global.display, id))
                    GObject.signal_handler_unblock(global.display, id);
            } catch (_e) {}
        }
        this._blockedIds = [];
    }

    destroy() {
        this._destroyed = true;
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._deactivate();
    }
}
