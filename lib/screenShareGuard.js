// Modo Compartilhamento de Tela / Apresentação Automático (#8):
// Detecta screencast / compartilhamento de tela (indicador nativo do GNOME ou janela Meet/Zoom/OBS)
// e ativa automaticamente Privacidade nas notificações + oculta widgets pessoais do desktop,
// restaurando o estado anterior ao encerrar. 100% reversível no destroy().
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const POLL_SECS = 4;
const SHARE_TITLE_RE = /(?:is sharing your screen|est[áa] compartilhando sua tela|compartilhando tela|screen sharing|obs\s+\d)/i;

export class ScreenShareGuardController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;
        this._active = false;
        this._pollId = 0;

        // Estado salvo antes de ativar o modo privacidade
        this._prevPrivacy = null;
        this._hiddenApplets = [];
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked && this._active)
            this._setGuardActive(false);
    }

    enable() {
        this._destroyed = false;
        this._settings.connectObject('changed::screenshare-privacy-enabled', () => {
            if (!this._settings.get_boolean('screenshare-privacy-enabled') && this._active)
                this._setGuardActive(false);
            else
                this._check();
        }, this);

        // Monitora o indicador nativo de RemoteAccess / Screencast do Quick Settings quando existir
        try {
            const ra = Main.panel?.statusArea?.quickSettings?._remoteAccess;
            if (ra)
                ra.connectObject('notify::visible', () => this._check(), this);
        } catch (_e) {}

        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, POLL_SECS, () => {
            if (this._destroyed) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._check();
            return GLib.SOURCE_CONTINUE;
        });
        this._check();
    }

    _isSharingNow() {
        if (this._locked || Main.sessionMode.isLocked)
            return false;
        // 1) Indicador nativo de Screencast / Remote Desktop do GNOME Shell
        try {
            const ra = Main.panel?.statusArea?.quickSettings?._remoteAccess;
            if (ra?.visible)
                return true;
            const sc = Main.panel?.statusArea?.quickSettings?._screenRecording;
            if (sc?.visible)
                return true;
        } catch (_e) {}

        // 2) Janelas explícitas de compartilhamento de tela (Chrome/Meet/Zoom/OBS)
        try {
            for (const actor of global.get_window_actors()) {
                const win = actor.get_meta_window?.();
                if (!win || win.minimized) continue;
                const title = String(win.get_title?.() || '');
                if (title && SHARE_TITLE_RE.test(title))
                    return true;
            }
        } catch (_e) {}

        return false;
    }

    _check() {
        if (this._destroyed)
            return;
        if (!this._settings.get_boolean('screenshare-privacy-enabled')) {
            if (this._active)
                this._setGuardActive(false);
            return;
        }
        const sharing = this._isSharingNow();
        if (sharing !== this._active)
            this._setGuardActive(sharing);
    }

    _setGuardActive(enable) {
        if (enable === this._active)
            return;
        this._active = enable;

        if (global._shelldeck)
            global._shelldeck.screenSharePrivacy = enable;

        if (enable) {
            // Oculta badges sensíveis via opacity=0 (resiste a atualizações de visible durante a apresentação)
            this._hiddenApplets = [];
            try {
                const mgr = global._shelldeck?.manager;
                for (const id of ['whatsapp', 'mail']) {
                    const ap = mgr?.applets?.find(a => a.appletId === id);
                    if (ap?._badge) {
                        ap._badge.opacity = 0;
                        this._hiddenApplets.push(ap);
                    }
                }
            } catch (_e) {}

            global._shelldeck?.livePill?.setTask?.('screenshare', {
                icon: 'video-display-symbolic',
                title: 'Compartilhando tela',
                meta: 'Privacidade ativa',
                progress: null,
                color: '#fca5a5',
            });
        } else {
            for (const ap of this._hiddenApplets) {
                try {
                    if (ap?._badge && !ap._destroyed)
                        ap._badge.opacity = 255;
                } catch (_e) {}
            }
            this._hiddenApplets = [];

            global._shelldeck?.livePill?.clearTask?.('screenshare', {
                icon: 'emblem-ok-symbolic',
                title: 'Compartilhamento encerrado',
                meta: 'Restaurado',
                color: '#6ee7b7',
            });
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._active)
            this._setGuardActive(false);
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.panel?.statusArea?.quickSettings?._remoteAccess?.disconnectObject(this); } catch (_e) {}
    }
}
