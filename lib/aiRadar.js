// Radar de Agentes IA & Builds na Live Pill (#12):
// Monitora janelas em segundo plano de Claude, Antigravity, VSCode, Terminal e Podman/Docker.
// Quando detecta um build/execução em andamento em segundo plano, exibe pulso discreto na Live Pill
// com clique direto para a janela e alerta sutil ao concluir.
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const POLL_SECS = 3;
const AI_WMCLASS_RE = /^(?:antigravity|claude|cursor|code|code-oss|ptyxis|org\.gnome\.ptyxis|gnome-terminal|konsole|alacritty|kitty|wezterm)/i;
const BUSY_TITLE_RE = /(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒]|\bbuilding\b|\bcompiling\b|\bgenerating\b|\bcompilando\b|\binstalando\b)/i;

export class AiRadarController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;
        this._pollId = 0;
        this._activeKey = null;
        this._activeWin = null;
        this._activeLabel = '';
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked)
            this._clearRadar(false);
    }

    enable() {
        this._destroyed = false;
        this._settings.connectObject('changed::ai-radar-enabled', () => {
            if (!this._settings.get_boolean('ai-radar-enabled'))
                this._clearRadar(false);
        }, this);

        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, POLL_SECS, () => {
            if (this._destroyed) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._scan();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _scan() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked ||
            !this._settings.get_boolean('ai-radar-enabled'))
            return;

        const focused = global.display.get_focus_window();

        // Se o usuário acabou de focar a janela que estava sendo monitorada, limpa o radar em silêncio (não dispara "concluído" falso)
        if (this._activeWin && this._activeWin === focused) {
            this._clearRadar(false);
            return;
        }

        let busyHit = null;
        try {
            for (const actor of global.get_window_actors()) {
                const win = actor.get_meta_window?.();
                if (!win || win === focused) continue;
                const wmClass = String(win.get_wm_class?.() || '');
                const title = String(win.get_title?.() || '');
                if (!AI_WMCLASS_RE.test(wmClass))
                    continue;
                if (BUSY_TITLE_RE.test(title)) {
                    const label = /claude/i.test(wmClass) ? 'Claude'
                        : (/antigravity/i.test(wmClass) ? 'Antigravity'
                            : (wmClass || 'Build'));
                    busyHit = {win, label, key: `${wmClass}|${win.get_id?.() ?? 0}`};
                    break;
                }
            }
        } catch (_e) {}

        if (busyHit) {
            if (busyHit.key === this._activeKey)
                return; // Evita chamar setTask/_sync() repetidamente a cada 3s para a mesma janela
            this._activeKey = busyHit.key;
            this._activeWin = busyHit.win;
            this._activeLabel = busyHit.label;
            const targetWin = busyHit.win;
            global._shelldeck?.livePill?.setTask?.('ai-radar', {
                icon: 'utilities-terminal-symbolic',
                title: `${busyHit.label}`,
                meta: 'Em andamento…',
                progress: null,
                color: '#c4b5fd',
                onClick: () => {
                    try { Main.activateWindow(targetWin); } catch (_e) {}
                },
            });
        } else if (this._activeKey) {
            const doneLabel = this._activeLabel || 'Tarefa IA/Dev';
            this._clearRadar(true, doneLabel);
        }
    }

    _clearRadar(notifyDone = false, label = '') {
        this._activeKey = null;
        this._activeWin = null;
        this._activeLabel = '';
        global._shelldeck?.livePill?.clearTask?.('ai-radar', notifyDone ? {
            icon: 'emblem-ok-symbolic',
            title: `${label} concluído`,
            meta: 'Pronto',
            color: '#6ee7b7',
        } : null);
    }

    destroy() {
        this._destroyed = true;
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        this._clearRadar(false);
        try { this._settings?.disconnectObject(this); } catch (_e) {}
    }
}
