// Integração visual do diálogo oficial de senha do sistema (Polkit / PromptDialog)
// ao padrão UI Control Center Glass do ShellDeck:
//  - Nunca intercepta nem lê senhas (100% Polkit/PAM nativo do GNOME Shell).
//  - Aplica RoundedBlur real atrás do card do diálogo + classe CSS `sd-polkit-glass`
//    + animação suave de entrada, acompanhando posição/tamanho e limpando tudo ao fechar.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';

function findPromptDialog(root, maxDepth = 6) {
    if (!root) return null;
    const queue = [{actor: root, depth: 0}];
    while (queue.length > 0) {
        const {actor, depth} = queue.shift();
        try {
            if (actor.has_style_class_name?.('prompt-dialog'))
                return actor;
        } catch (_e) {}
        if (depth >= maxDepth) continue;
        let children = null;
        try {
            children = actor.get_children?.();
        } catch (_e) {}
        if (children) {
            for (const c of children)
                queue.push({actor: c, depth: depth + 1});
        }
    }
    return null;
}

export class PolkitGlassController {
    constructor() {
        this._addId = 0;
        this._tracked = new Map(); // modal -> entry
        this._pendingIds = new Set();
        this._destroyed = false;
    }

    enable() {
        this._destroyed = false;
        const group = Main.layoutManager?.modalDialogGroup;
        if (!group || this._addId) return;

        this._addId = group.connect('child-added', (_g, actor) => {
            this._inspectActor(actor);
        });

        try {
            for (const child of group.get_children())
                this._inspectActor(child);
        } catch (_e) {}
    }

    _inspectActor(modal) {
        if (this._destroyed || !modal || modal._sdPolkitBlur || modal.reactive === false)
            return;
        if (this._tracked.has(modal))
            return;

        const dialog = findPromptDialog(modal);
        if (dialog) {
            this._attach(modal, dialog);
            return;
        }

        // Alguns diálogos adicionam a classe `prompt-dialog` logo após o append no modalDialogGroup
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pendingIds.delete(id);
            if (this._destroyed || this._tracked.has(modal))
                return GLib.SOURCE_REMOVE;
            try {
                if (!modal.get_stage?.())
                    return GLib.SOURCE_REMOVE;
                const delayed = findPromptDialog(modal);
                if (delayed)
                    this._attach(modal, delayed);
            } catch (_e) {}
            return GLib.SOURCE_REMOVE;
        });
        this._pendingIds.add(id);
    }

    _attach(modal, dialog) {
        if (this._destroyed || this._tracked.has(modal))
            return;

        const owner = {};
        const entry = {
            modal,
            dialog,
            owner,
            blur: null,
            syncId: 0,
            animated: false,
        };
        this._tracked.set(modal, entry);

        try {
            dialog.add_style_class_name('sd-polkit-glass');
        } catch (_e) {}

        try {
            const blur = new RoundedBlur(modal, 22, {
                blurRadius: 30,
                brightness: 0.90,
                bindOpacity: true,
            });
            if (blur._root) blur._root._sdPolkitBlur = true;
            if (blur._sheen) blur._sheen._sdPolkitBlur = true;
            entry.blur = blur;
        } catch (e) {
            console.error(`[meny] polkitGlass blur: ${e.message}`);
        }

        const scheduleSync = () => {
            if (this._destroyed || !this._tracked.has(modal) || entry.syncId)
                return;
            entry.syncId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                entry.syncId = 0;
                this._syncLayout(entry);
                return GLib.SOURCE_REMOVE;
            });
        };

        try {
            dialog.connectObject(
                'notify::allocation', scheduleSync,
                'notify::visible', scheduleSync,
                'notify::mapped', scheduleSync,
                owner
            );
            modal.connectObject(
                'notify::visible', scheduleSync,
                'destroy', () => this._detach(modal),
                owner
            );
        } catch (_e) {}

        scheduleSync();
    }

    _syncLayout(entry) {
        if (this._destroyed || !entry) return;
        const {modal, dialog, blur} = entry;
        const group = Main.layoutManager?.modalDialogGroup;
        if (!modal || !dialog || !group) return;

        let visible = false;
        try {
            visible = Boolean(modal.visible && dialog.visible && dialog.mapped && modal.get_stage?.());
        } catch (_e) {
            return;
        }

        if (!visible) {
            try {
                if (blur?._root) blur._root.visible = false;
            } catch (_e) {}
            return;
        }

        // Animação sutil de entrada no padrão do UpdateDialog (1 vez por abertura)
        if (!entry.animated) {
            entry.animated = true;
            try {
                dialog.set_pivot_point(0.5, 0.5);
                dialog.set({scale_x: 0.96, scale_y: 0.96});
                dialog.ease({
                    scale_x: 1,
                    scale_y: 1,
                    duration: 180,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onComplete: () => {
                        if (!this._destroyed && this._tracked.has(modal))
                            this._syncLayout(entry);
                    },
                });
            } catch (_e) {}
        }

        if (!blur) return;
        try {
            const [dx, dy] = dialog.get_transformed_position();
            const [dw, dh] = dialog.get_transformed_size();
            const [gx, gy] = group.get_transformed_position();
            if (dw > 20 && dh > 20) {
                blur.layout(
                    Math.round(dx - gx),
                    Math.round(dy - gy),
                    Math.round(dw),
                    Math.round(dh)
                );
            }
        } catch (_e) {}
    }

    _detach(modal) {
        const entry = this._tracked.get(modal);
        if (!entry) return;
        this._tracked.delete(modal);

        if (entry.syncId) {
            try { GLib.source_remove(entry.syncId); } catch (_e) {}
            entry.syncId = 0;
        }
        try { entry.dialog?.disconnectObject?.(entry.owner); } catch (_e) {}
        try { entry.modal?.disconnectObject?.(entry.owner); } catch (_e) {}
        try { entry.dialog?.remove_style_class_name?.('sd-polkit-glass'); } catch (_e) {}
        if (entry.blur) {
            try { entry.blur.destroy(); } catch (_e) {}
            entry.blur = null;
        }
    }

    destroy() {
        this._destroyed = true;
        const group = Main.layoutManager?.modalDialogGroup;
        if (group && this._addId) {
            try { group.disconnect(this._addId); } catch (_e) {}
        }
        this._addId = 0;

        for (const id of this._pendingIds) {
            try { GLib.source_remove(id); } catch (_e) {}
        }
        this._pendingIds.clear();

        for (const modal of [...this._tracked.keys()])
            this._detach(modal);
        this._tracked.clear();
    }
}
