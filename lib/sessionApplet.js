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
    _init(_ctx) {
        super._init('session', 'Sessão');
        this._actions = SystemActions.getDefault();
        this.setFallbackIcon('system-shutdown-symbolic');

        const card = this.addWidget(new MenuCard({
            iconName: 'system-shutdown-symbolic',
            title: GLib.get_real_name() || GLib.get_user_name(),
            detail: 'Sessão',
        }));
        card.setDetail(GLib.get_user_name());

        const act = (fn) => () => {
            this.menu.close(false);
            fn();
        };
        const entries = [
            ['Bloquear tela', 'system-lock-screen-symbolic', 'can-lock-screen',
                () => this._actions.activateLockScreen()],
            ['Configurações', 'emblem-system-symbolic', null,
                () => this._launch('gnome-control-center')],
            null,
            ['Suspender', 'media-playback-pause-symbolic', 'can-suspend',
                () => this._actions.activateSuspend()],
            ['Reiniciar…', 'system-reboot-symbolic', 'can-restart',
                () => this._actions.activateRestart()],
            ['Desligar…', 'system-shutdown-symbolic', 'can-power-off',
                () => this._actions.activatePowerOff()],
            null,
            ['Trocar de usuário…', 'system-switch-user-symbolic', 'can-switch-user',
                () => this._actions.activateSwitchUser()],
            ['Sair…', 'system-log-out-symbolic', 'can-logout',
                () => this._actions.activateLogout()],
        ];

        this._items = [];
        for (const entry of entries) {
            if (!entry) {
                this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                continue;
            }
            const [label, icon, prop, fn] = entry;
            const item = new PopupMenu.PopupImageMenuItem(label, icon);
            item.connect('activate', act(fn));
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
});
