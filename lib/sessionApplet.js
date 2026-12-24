// Menu de sessão: bloquear, suspender, reiniciar, desligar, sair etc.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';

export const SessionApplet = GObject.registerClass(
class SessionApplet extends Applet {
    _init(ctx) {
        super._init('session', 'Sessão');
        this._ctx = ctx;
        this._actions = SystemActions.getDefault();
        this.setFallbackIcon('system-shutdown-symbolic');

        const card = this.addWidget(new MenuCard({
            iconName: 'system-shutdown-symbolic',
            title: GLib.get_real_name() || GLib.get_user_name(),
            detail: 'Sessão',
        }));
        card.setDetail(GLib.get_user_name());

        const act = (fn, saveBefore = false) => () => {
            this.menu.close(false);
            if (saveBefore && this._ctx?.settings?.get_boolean('session-restore-enabled')) {
                try {
                    global._shelldeck?.sessionRestore?.saveSession?.(false);
                    global._shelldeck?.sessionRestore?.freezeAutoSave?.(60_000);
                } catch (_e) {}
            }
            fn();
        };

        // Chave estilo macOS: "Reabrir janelas ao reiniciar" + ações rápidas de salvar/restaurar
        if (this._ctx?.settings) {
            const reopenItem = new PopupMenu.PopupSwitchMenuItem(
                'Reabrir janelas ao reiniciar',
                this._ctx.settings.get_boolean('session-restore-enabled')
            );
            reopenItem.connect('toggled', (_it, state) => {
                this._ctx.settings.set_boolean('session-restore-enabled', state);
            });
            this._ctx.settings.connectObject('changed::session-restore-enabled', () => {
                reopenItem.setToggleState(this._ctx.settings.get_boolean('session-restore-enabled'));
            }, this);
            this.menu.addMenuItem(reopenItem);

            const saveNow = new PopupMenu.PopupImageMenuItem('Salvar janelas agora', 'document-save-symbolic');
            saveNow.connect('activate', act(() => global._shelldeck?.sessionRestore?.saveSession?.(true)));
            this.menu.addMenuItem(saveNow);

            const restoreNow = new PopupMenu.PopupImageMenuItem('Restaurar janelas salvas', 'view-refresh-symbolic');
            restoreNow.connect('activate', act(() => global._shelldeck?.sessionRestore?.restoreSession?.(true)));
            this.menu.addMenuItem(restoreNow);
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        const entries = [
            ['Bloquear tela', 'system-lock-screen-symbolic', 'can-lock-screen', false,
                () => this._actions.activateLockScreen()],
            ['Configurações', 'emblem-system-symbolic', null, false,
                () => this._launch('gnome-control-center')],
            null,
            ['Suspender', 'media-playback-pause-symbolic', 'can-suspend', false,
                () => this._actions.activateSuspend()],
            ['Reiniciar…', 'system-reboot-symbolic', 'can-restart', true,
                () => this._actions.activateRestart()],
            ['Desligar…', 'system-shutdown-symbolic', 'can-power-off', true,
                () => this._actions.activatePowerOff()],
            null,
            ['Trocar de usuário…', 'system-switch-user-symbolic', 'can-switch-user', false,
                () => this._actions.activateSwitchUser()],
            ['Sair…', 'system-log-out-symbolic', 'can-logout', true,
                () => this._actions.activateLogout()],
        ];

        this._items = [];
        for (const entry of entries) {
            if (!entry) {
                this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                continue;
            }
            const [label, icon, prop, saveBefore, fn] = entry;
            const item = new PopupMenu.PopupImageMenuItem(label, icon);
            item.connect('activate', act(fn, saveBefore));
            if (prop) {
                this._actions.bind_property(prop, item, 'visible',
                    GObject.BindingFlags.SYNC_CREATE);
            }
            this.menu.addMenuItem(item);
            this._items.push(item);
        }
        this._actions.forceUpdate();
    }

    // as permissões (suspender, desligar...) são consultadas ao abrir
    onOpen() {
        this._actions.forceUpdate();
    }

    _launch(cmd) {
        try {
            Gio.AppInfo.create_from_commandline(cmd, null,
                Gio.AppInfoCreateFlags.NONE).launch([], null);
        } catch (e) {
            console.error(`[meny] ${cmd}: ${e}`);
        }
    }

    destroy() {
        try { this._ctx?.settings?.disconnectObject(this); } catch (_e) {}
        super.destroy();
    }
});
