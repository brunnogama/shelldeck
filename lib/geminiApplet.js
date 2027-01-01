// Applet Gemini da barra superior: aciona o overlay flutuante moderno (GeminiOverlay)
// compartilhado com o ícone do Gemini na Dock, mantendo histórico e animações sincronizados.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Applet} from './applet.js';

export const GeminiApplet = GObject.registerClass(
class GeminiApplet extends Applet {
    _init(ctx) {
        super._init('gemini', 'Gemini');
        this._settings = ctx.settings;
        this._extensionDir = ctx.extensionDir;
        this._destroyed = false;
        this._pulseId = 0;
        this._listener = null;
        this._hovered = false;
        this._active = false;

        const colorFile = this._extensionDir?.get_child('icons')?.get_child('gemini-sparkle.svg');
        const symFile = this._extensionDir?.get_child('icons')?.get_child('gemini-symbolic.svg');
        this._giconColor = colorFile?.query_exists(null)
            ? Gio.FileIcon.new(colorFile)
            : Gio.ThemedIcon.new('starred-symbolic');
        this._giconSym = symFile?.query_exists(null)
            ? Gio.FileIcon.new(symFile)
            : Gio.ThemedIcon.new('starred-symbolic');

        const stack = new St.Widget({layout_manager: new Clutter.BinLayout()});
        this._barIcon = new St.Icon({
            gicon: this._giconSym,
            icon_size: 17,
            style_class: 'system-status-icon sd-gemini-bar-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._barIcon.set_pivot_point(0.5, 0.5);
        this._readyDot = new St.Widget({
            style_class: 'sd-gemini-ready-dot',
            visible: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
        });
        stack.add_child(this._barIcon);
        stack.add_child(this._readyDot);
        this._iconBox.add_child(stack);
        // Sem item visível o PopupMenu não abre; o contêiner da base aparecia como uma cápsula vazia.
        this._content.visible = false;

        // Hover / ativo: ícone branco simbólico no padrão da barra, colorido ao passar o mouse ou abrir
        this.connect('enter-event', () => {
            this._hovered = true;
            this._syncIconColor();
            return Clutter.EVENT_PROPAGATE;
        });
        this.connect('leave-event', () => {
            this._hovered = false;
            this._syncIconColor();
            return Clutter.EVENT_PROPAGATE;
        });

        // Clique na barra superior (o PopupMenu fica vazio de propósito, então escutamos o clickGesture diretamente!)
        this._clickGesture.connect('recognize', () => {
            if (!this._destroyed)
                this._getOverlay()?.toggle(this);
        });

        // Conecta ao estado do GeminiOverlay compartilhado
        this._listener = st => {
            if (this._destroyed) return;
            this._active = Boolean(st.open || st.busy);
            this._syncIconColor();
            this._readyDot.visible = Boolean(st.unread);
            if (st.busy)
                this._startPulse();
            else
                this._stopPulse();
        };
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed)
                this._getOverlay()?.addListener(this._listener);
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncIconColor() {
        if (this._destroyed || !this._barIcon) return;
        this._barIcon.gicon = (this._hovered || this._active) ? this._giconColor : this._giconSym;
    }

    _getOverlay() {
        return global._shelldeck?.gemini ?? null;
    }

    _startPulse() {
        if (this._pulseId) return;
        let up = true;
        this._pulseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 620, () => {
            if (this._destroyed || !this._barIcon?.get_stage()) {
                this._pulseId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._barIcon.ease({
                opacity: up ? 140 : 255,
                scale_x: up ? 1.15 : 1,
                scale_y: up ? 1.15 : 1,
                duration: 560,
                mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            });
            up = !up;
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPulse() {
        if (this._pulseId) {
            GLib.source_remove(this._pulseId);
            this._pulseId = 0;
        }
        if (this._barIcon && !this._destroyed) {
            this._barIcon.remove_all_transitions();
            this._barIcon.set({opacity: 255, scale_x: 1, scale_y: 1});
        }
    }

    destroy() {
        this._destroyed = true;
        this._stopPulse();
        if (this._listener) {
            try { this._getOverlay()?.removeListener(this._listener); } catch (_e) {}
            this._listener = null;
        }
        super.destroy();
    }
});
