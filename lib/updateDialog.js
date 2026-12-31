// Janela flutuante NÃO-MODAL de atualização do sistema:
// - Nunca trava o uso do computador!
// - Clicar fora dela (ou em Minimizar) durante a atualização voa a janela até o ícone do Fedora
//   na barra superior, transformando o ícone em anel de progresso ao vivo.
// - Clicar no progresso do ícone do Fedora restaura a janela com animação suave.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import {RoundedBlur} from './blur.js';
import {UpdateTransaction, friendlyError} from './updates.js';

const REBOOT_HINT = /^(kernel|kernel-core|systemd|glibc|dbus-broker|linux-firmware|mesa-dri-drivers|gnome-shell)$/;
const LOGOUT_HINT = /^gnome-shell-extension-shelldeck$/;

let _activeTx = null;

export function hasActiveUpdate() {
    return _activeTx !== null;
}

export class UpdateDialog extends Signals.EventEmitter {
    /**
     * @param {UpdateChecker} checker
     * @param {Gio.Icon|null} logo ícone mostrado (animado) durante a atualização
     * @param {object} [opts] {anchorActor, onProgress}
     */
    constructor(checker, logo, opts = {}) {
        super();
        this._checker = checker;
        this._logo = logo;
        this._anchor = opts.anchorActor ?? null;
        this._onProgress = opts.onProgress ?? null;

        this._tx = null;
        this._txPhaseId = 0;
        this._txProgId = 0;
        this._destroyed = false;
        this._running = false;
        this._minimized = false;
        this._awaitingAuth = false;
        this._sawAuthModal = false;
        this._closedSilently = false;
        this._pendingRevealOnUnlock = false;
        this._phase = '';
        this._fraction = 0;
        this._statusText = '';
        this._simId = 0;
        this._stageCapId = 0;
        this._modalAddId = 0;
        this._modalRemId = 0;
        this._modalRevealId = 0;
        this._watchedModals = new Set();
        this._animating = false;

        this._wrap = null;
        this._blur = null;
        this._contentBox = null;
        this._btnRow = null;
        this._icon = null;
        this._title = null;
        this._track = null;
        this._fill = null;
        this._status = null;
        this._percent = null;

        this._buildWindow();
        this._showList();
    }

    get isRunning() {
        return this._running;
    }

    get isMinimized() {
        return this._minimized;
    }

    _buildWindow() {
        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-update-win',
            reactive: true,
            visible: false,
        });

        // Cabeçalho discreto com título + botão minimizar/fechar
        const hdr = new St.BoxLayout({style_class: 'sd-update-hdr', x_expand: true});
        const hdrIcon = new St.Icon({icon_size: 16, y_align: Clutter.ActorAlign.CENTER});
        if (this._logo) hdrIcon.gicon = this._logo;
        else hdrIcon.icon_name = 'software-update-available-symbolic';
        hdr.add_child(hdrIcon);
        hdr.add_child(new St.Label({
            text: 'Atualização do sistema',
            style_class: 'sd-update-hdr-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        this._minBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            accessible_name: 'Minimizar para o ícone do Fedora',
            visible: false,
            child: new St.Icon({icon_name: 'window-minimize-symbolic', icon_size: 13}),
        });
        this._minBtn.connect('clicked', () => this.minimizeToLogo());
        hdr.add_child(this._minBtn);

        this._hdrCloseBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            accessible_name: 'Fechar',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
        });
        this._hdrCloseBtn.connect('clicked', () => {
            if (this._running)
                this.minimizeToLogo();
            else
                this.close();
        });
        hdr.add_child(this._hdrCloseBtn);
        wrap.add_child(hdr);

        this._contentBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-update-body',
            x_expand: true,
        });
        wrap.add_child(this._contentBox);

        this._btnRow = new St.BoxLayout({
            style_class: 'sd-update-actions',
            x_expand: true,
        });
        this._btnRow.layout_manager.homogeneous = true;
        wrap.add_child(this._btnRow);

        // Registra como chrome (para receber eventos/cliques na região de entrada do stage)
        // e posiciona ABAIXO do modalDialogGroup para que o Polkit sempre fique na frente.
        const lm = Main.layoutManager;
        lm.addChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        if (lm.modalDialogGroup && lm.modalDialogGroup.get_parent() === lm.uiGroup)
            lm.uiGroup.set_child_below_sibling(wrap, lm.modalDialogGroup);
        this._wrap = wrap;
    }

    _centerGeometry() {
        const mon = Main.layoutManager.primaryMonitor ?? {x: 0, y: 0, width: global.stage.width, height: global.stage.height};
        const w = 440;
        this._wrap.width = w;
        const [, natH] = this._wrap.get_preferred_height(w);
        const h = Math.max(190, Math.min(Math.round(mon.height * 0.72), Math.round(natH)));
        const x = Math.round(mon.x + (mon.width - w) / 2);
        const y = Math.round(mon.y + (mon.height - h) / 2);
        return {x, y, w, h};
    }

    _anchorPoint() {
        if (this._anchor?.get_stage?.()) {
            const [ax, ay] = this._anchor.get_transformed_position();
            const [aw, ah] = this._anchor.get_transformed_size();
            return {x: Math.round(ax + aw / 2), y: Math.round(ay + ah / 2)};
        }
        const mon = Main.layoutManager.primaryMonitor ?? {x: 0, y: 0};
        return {x: mon.x + 24, y: mon.y + 16};
    }

    _layoutCenter() {
        if (!this._wrap || this._destroyed || this._minimized || this._awaitingAuth || Main.sessionMode.isLocked) return;
        const {x, y, w, h} = this._centerGeometry();
        this._wrap.set_position(x, y);
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        try {
            this._blur = new RoundedBlur(this._wrap, 20, {blurRadius: 28, brightness: 0.90});
            this._blur.layout(x, y, w, h);
            // mantém o blur colado ao card real quando o conteúdo muda de tamanho
            this._blurAllocOwner ??= {};
            this._wrap.disconnectObject(this._blurAllocOwner);
            this._wrap.connectObject('notify::allocation', () => {
                if (!this._blur || !this._wrap?.get_stage())
                    return;
                const [bx, by] = this._wrap.get_position();
                const [bw, bh] = this._wrap.get_size();
                if (bw > 0 && bh > 0)
                    this._blur.layout(bx, by, bw, bh);
            }, this._blurAllocOwner);
        } catch (_e) {}
    }

    _connectOutsideClick() {
        if (this._stageCapId) return;
        this._stageCapId = global.stage.connect('captured-event', (_s, ev) => {
            if (this._destroyed || !this._wrap?.visible || this._minimized || this._awaitingAuth || this._animating)
                return Clutter.EVENT_PROPAGATE;
            if (Main.sessionMode.isLocked)
                return Clutter.EVENT_PROPAGATE;
            const tp = ev.type();
            if (tp === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                if (this._running)
                    this.minimizeToLogo();
                else
                    this.close();
                return Clutter.EVENT_STOP;
            }
            if (tp === Clutter.EventType.BUTTON_PRESS) {
                const [ex, ey] = ev.get_coords();
                const [wx, wy] = this._wrap.get_transformed_position();
                const [ww, wh] = this._wrap.get_transformed_size();
                if (ex < wx || ex > wx + ww || ey < wy || ey > wy + wh) {
                    if (this._running)
                        this.minimizeToLogo();
                    else
                        this.close();
                    // Propaga o clique para não travar o app onde o usuário clicou!
                    return Clutter.EVENT_PROPAGATE;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _disconnectOutsideClick() {
        if (this._stageCapId) {
            try { global.stage.disconnect(this._stageCapId); } catch (_e) {}
            this._stageCapId = 0;
        }
    }

    _hasActiveModalDialog() {
        const group = Main.layoutManager?.modalDialogGroup;
        if (!group) return false;
        try {
            return group.get_children().some(c => c && c.visible && c.reactive !== false && !c._sdPolkitBlur);
        } catch (_e) {
            return false;
        }
    }

    _scheduleRevealAfterModal() {
        if (this._modalRevealId) {
            GLib.source_remove(this._modalRevealId);
            this._modalRevealId = 0;
        }
        // Pequeno atraso para evitar flash caso o usuário tenha cancelado a senha no Polkit
        // e a rejeição D-Bus chegue alguns milissegundos depois do modal fechar.
        this._modalRevealId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            this._modalRevealId = 0;
            if (!this._destroyed && this._running && this._awaitingAuth && !this._hasActiveModalDialog())
                this._revealAfterAuth();
            return GLib.SOURCE_REMOVE;
        });
    }

    _connectModalWatch() {
        const group = Main.layoutManager?.modalDialogGroup;
        if (!group || this._modalAddId) return;
        this._modalAddId = group.connect('child-added', (_g, actor) => {
            if (this._destroyed || !this._running)
                return;
            if (!actor || actor._sdPolkitBlur || actor.reactive === false)
                return;
            this._sawAuthModal = true;
            if (this._minimized)
                return;
            if (!this._watchedModals.has(actor)) {
                this._watchedModals.add(actor);
                try {
                    actor.connectObject(
                        'notify::visible', () => {
                            if (!actor.visible && this._awaitingAuth && !this._hasActiveModalDialog())
                                this._scheduleRevealAfterModal();
                        },
                        'destroy', () => {
                            this._watchedModals.delete(actor);
                        },
                        this
                    );
                } catch (_e) {}
            }
            if (this._modalRevealId) {
                GLib.source_remove(this._modalRevealId);
                this._modalRevealId = 0;
            }
            if (!this._awaitingAuth) {
                // Recolhe suavemente a janela de atualização enquanto o diálogo de senha do Polkit está na tela
                this._hideForAuth();
            }
        });
        this._modalRemId = group.connect('child-removed', (_g, actor) => {
            if (actor && this._watchedModals.has(actor)) {
                try { actor.disconnectObject(this); } catch (_e) {}
                this._watchedModals.delete(actor);
            }
            if (this._destroyed || !this._running || !this._awaitingAuth)
                return;
            if (!this._hasActiveModalDialog())
                this._scheduleRevealAfterModal();
        });
    }

    _disconnectModalWatch() {
        if (this._modalRevealId) {
            GLib.source_remove(this._modalRevealId);
            this._modalRevealId = 0;
        }
        for (const actor of this._watchedModals) {
            try { actor.disconnectObject(this); } catch (_e) {}
        }
        this._watchedModals.clear();
        const group = Main.layoutManager?.modalDialogGroup;
        if (group && this._modalAddId) {
            try { group.disconnect(this._modalAddId); } catch (_e) {}
        }
        if (group && this._modalRemId) {
            try { group.disconnect(this._modalRemId); } catch (_e) {}
        }
        this._modalAddId = 0;
        this._modalRemId = 0;
    }

    open() {
        if (this._destroyed || !this._wrap || Main.sessionMode.isLocked) return;
        this._minimized = false;
        this._wrap.remove_all_transitions();
        this._wrap.visible = true;
        this._layoutCenter();
        this._connectOutsideClick();
        this._wrap.set_pivot_point(0.5, 0.5);
        this._wrap.set({opacity: 0, scale_x: 0.94, scale_y: 0.94, translation_x: 0, translation_y: 0});
        this._wrap.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 210,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    // Voa a janela suavemente até o ícone do Fedora e transforma o ícone em progresso
    minimizeToLogo() {
        if (this._destroyed || !this._wrap || this._minimized || this._animating)
            return;
        this._minimized = true;
        this._animating = true;
        this._disconnectOutsideClick();
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }

        const [wx, wy] = this._wrap.get_position();
        const [ww, wh] = this._wrap.get_size();
        const target = this._anchorPoint();
        const dx = target.x - (wx + ww / 2);
        const dy = target.y - (wy + wh / 2);

        this._wrap.remove_all_transitions();
        this._wrap.set_pivot_point(0.5, 0.5);
        this._wrap.ease({
            translation_x: dx,
            translation_y: dy,
            scale_x: 0.12,
            scale_y: 0.12,
            opacity: 0,
            duration: 330,
            mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
            onStopped: () => {
                this._animating = false;
            },
            onComplete: () => {
                this._animating = false;
                if (this._destroyed || !this._wrap) return;
                this._wrap.visible = false;
                this._wrap.set({translation_x: 0, translation_y: 0, scale_x: 1, scale_y: 1, opacity: 255});
                this._emitProgress(true);
            },
        });
        // Já ativa o anel de progresso no ícone do Fedora durante o pouso
        this._emitProgress(true);
    }

    // Expande a janela de volta a partir do ícone do Fedora
    restoreFromLogo() {
        if (this._destroyed || !this._wrap || !this._minimized || this._animating)
            return;
        this._minimized = false;
        this._animating = true;
        const {x, y, w, h} = this._centerGeometry();
        this._wrap.set_position(x, y);
        const target = this._anchorPoint();
        const dx = target.x - (x + w / 2);
        const dy = target.y - (y + h / 2);

        this._wrap.visible = true;
        this._wrap.remove_all_transitions();
        this._wrap.set_pivot_point(0.5, 0.5);
        this._wrap.set({
            translation_x: dx,
            translation_y: dy,
            scale_x: 0.14,
            scale_y: 0.14,
            opacity: 0,
        });
        this._wrap.ease({
            translation_x: 0,
            translation_y: 0,
            scale_x: 1,
            scale_y: 1,
            opacity: 255,
            duration: 300,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => {
                this._animating = false;
            },
            onComplete: () => {
                this._animating = false;
                if (this._destroyed || !this._wrap) return;
                this._layoutCenter();
                this._connectOutsideClick();
                if (this._track && this._fill) {
                    const fw = Math.round(this._track.width * this._fraction);
                    this._fill.width = fw;
                }
            },
        });
    }

    _emitProgress(active) {
        try {
            this._onProgress?.(active, this._fraction, this._statusText, this._phase);
        } catch (_e) {}
    }

    _setButtons(defs) {
        this._btnRow.destroy_all_children();
        this._btnRow.visible = defs.length > 0;
        for (const d of defs) {
            const b = new St.Button({
                label: d.label,
                style_class: d.primary ? 'button sd-print-btn sd-print-btn-primary' : 'button sd-print-btn',
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', d.action);
            this._btnRow.add_child(b);
        }
    }

    _reset() {
        this._contentBox.destroy_all_children();
        this._icon = this._title = this._track = this._fill = this._status = this._percent = null;
    }

    // ---------------- 1) lista do que vai ser atualizado ----------------
    _showList() {
        this._reset();
        this._minBtn.visible = false;
        const pkgs = this._checker.packages;

        this._contentBox.add_child(new St.Label({
            text: pkgs.length ? 'Atualizações disponíveis' : 'Sistema em dia',
            style_class: 'meny-update-title',
        }));
        const desc = new St.Label({
            text: pkgs.length
                ? `${pkgs.length} pacote${pkgs.length > 1 ? 's' : ''} será${pkgs.length > 1 ? 'ão' : ''} atualizado${pkgs.length > 1 ? 's' : ''}. ` +
                  'Você poderá continuar usando o computador normalmente enquanto atualiza.'
                : 'Não há nada para atualizar agora.',
            style_class: 'meny-update-status',
        });
        desc.clutter_text.line_wrap = true;
        this._contentBox.add_child(desc);

        if (pkgs.length) {
            const list = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'meny-update-list-box',
                x_expand: true,
            });
            for (const p of pkgs) {
                const row = new St.BoxLayout({style_class: 'meny-update-row', x_expand: true});
                const name = new St.Label({text: p.name, x_expand: true, style_class: 'meny-update-name'});
                name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(name);
                row.add_child(new St.Label({text: p.version, style_class: 'meny-update-version'}));
                list.add_child(row);
            }
            const scroll = new St.ScrollView({
                style_class: 'meny-update-list vfade',
                x_expand: true,
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.AUTOMATIC,
                child: list,
            });
            this._contentBox.add_child(scroll);

            if (pkgs.some(p => REBOOT_HINT.test(p.name))) {
                const hint = new St.Label({
                    text: 'Inclui componentes centrais (kernel, systemd, gnome-shell…): reiniciar depois é recomendado.',
                    style_class: 'meny-update-hint',
                });
                hint.clutter_text.line_wrap = true;
                this._contentBox.add_child(hint);
            }
        }

        const buttons = [{label: 'Cancelar', action: () => this.close()}];
        if (pkgs.length)
            buttons.push({label: 'Atualizar', action: () => this._start(), primary: true});
        this._setButtons(buttons);
    }

    // ---------------- 2) progresso animado ----------------
    _buildProgressView() {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'meny-update-progress',
            x_expand: true,
        });
        this._icon = new St.Icon({
            icon_size: 64,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'meny-update-logo',
        });
        if (this._logo) this._icon.gicon = this._logo;
        else this._icon.icon_name = 'software-update-available-symbolic';
        box.add_child(this._icon);
        this._pulse(true);

        this._title = new St.Label({
            text: 'Preparando a atualização…',
            style_class: 'meny-update-title',
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._title);

        this._track = new St.Widget({style_class: 'meny-update-track', x_expand: true, height: 8});
        this._fill = new St.Widget({style_class: 'meny-update-fill', height: 8, width: 0});
        this._track.add_child(this._fill);
        box.add_child(this._track);

        this._status = new St.Label({
            text: 'Clique fora para continuar usando o PC (fica no ícone do Fedora)',
            style_class: 'meny-update-status',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._status.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        box.add_child(this._status);
        this._percent = new St.Label({text: '0%', style_class: 'meny-update-percent', x_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._percent);
        return box;
    }

    _pulse(on) {
        this._icon?.remove_all_transitions();
        if (!on) {
            this._icon?.set_opacity(255);
            return;
        }
        this._icon.ease({
            opacity: 115,
            duration: 900,
            mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            repeatCount: -1,
            autoReverse: true,
        });
    }

    _setProgress(fraction, text) {
        const f = Math.max(0, Math.min(1, fraction));
        this._fraction = f;
        if (text) this._statusText = text;
        if (this._track && this._fill) {
            const width = Math.round(this._track.width * f);
            this._fill.remove_all_transitions();
            this._fill.ease({width, duration: 320, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
        if (this._percent)
            this._percent.text = `${Math.round(f * 100)}%`;
        if (this._status && text)
            this._status.text = text;
        this._emitProgress(true);
    }

    _hideForAuth() {
        this._awaitingAuth = true;
        this._disconnectOutsideClick();
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (!this._wrap) return;
        this._wrap.remove_all_transitions();
        this._wrap.ease({
            opacity: 0,
            scale_x: 0.95,
            scale_y: 0.95,
            duration: 140,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._destroyed || !this._wrap) return;
                if (this._awaitingAuth)
                    this._wrap.visible = false;
            },
        });
    }

    _revealAfterAuth() {
        if (!this._awaitingAuth) return;
        this._awaitingAuth = false;
        if (this._destroyed || !this._wrap || this._minimized) return;
        if (Main.sessionMode.isLocked) {
            this._pendingRevealOnUnlock = true;
            return;
        }
        this.open();
    }

    async _start() {
        if (_activeTx) {
            Main.notify('Atualização em andamento', 'Já existe uma atualização do sistema em execução.');
            return;
        }
        this._running = true;
        this._sawAuthModal = false;
        this._closedSilently = false;
        this._phase = 'metadados';
        this._fraction = 0;
        this._statusText = 'Atualizando os repositórios…';
        this._minBtn.visible = true;
        this._reset();
        this._contentBox.add_child(this._buildProgressView());
        this._setButtons([
            {label: 'Minimizar', action: () => this.minimizeToLogo(), primary: true},
            {label: 'Cancelar', action: () => this._tx?.cancel()},
        ]);
        this._layoutCenter();
        this._connectModalWatch();
        this._emitProgress(true);

        const expectedCount = this._checker.packages.length;
        const tx = new UpdateTransaction({expectedCount});
        this._tx = tx;
        _activeTx = tx;
        const titles = {
            metadados: 'Lendo os repositórios…',
            resolvendo: 'Calculando as atualizações…',
            baixando: 'Baixando os pacotes…',
            verificando: 'Verificando os pacotes…',
            instalando: 'Instalando as atualizações…',
        };
        this._txPhaseId = tx.connect('phase', (_t, phase) => {
            if (this._destroyed) return;
            this._phase = phase;
            if (this._awaitingAuth && !this._hasActiveModalDialog())
                this._revealAfterAuth();
            if (this._title)
                this._title.text = titles[phase] ?? 'Atualizando…';
            if (phase === 'instalando')
                this._setButtons([{label: 'Minimizar', action: () => this.minimizeToLogo(), primary: true}]);
            this._emitProgress(true);
        });
        this._txProgId = tx.connect('progress', (_t, fraction, text) => {
            if (!this._destroyed)
                this._setProgress(fraction, text);
        });

        let succeeded = false;
        let errMsg = '';
        try {
            await tx.run();
            succeeded = true;
            if (!this._destroyed)
                this._done(true, '', tx.installedNames);
        } catch (e) {
            errMsg = friendlyError(e.message);
            console.error(`[meny] atualização: ${e.message}`);
            if (!this._destroyed)
                this._done(false, errMsg);
        } finally {
            if (_activeTx === tx)
                _activeTx = null;
            this._disconnectModalWatch();
            this._detachTx();
            if (this._destroyed && !this._closedSilently) {
                try { this._checker?.check?.(true)?.catch?.(() => {}); } catch (_e) {}
                if (!Main.sessionMode.isLocked) {
                    if (succeeded)
                        Main.notify('Atualização concluída', 'O sistema foi atualizado em segundo plano.');
                    else if (errMsg && errMsg !== 'Cancelado')
                        Main.notify('Atualização do sistema', errMsg);
                }
            }
        }
    }

    _detachTx() {
        if (!this._tx) return;
        if (this._txPhaseId) {
            try { this._tx.disconnect(this._txPhaseId); } catch (_e) {}
            this._txPhaseId = 0;
        }
        if (this._txProgId) {
            try { this._tx.disconnect(this._txProgId); } catch (_e) {}
            this._txProgId = 0;
        }
        this._tx = null;
    }

    // ---------------- 3) resultado ----------------
    _done(ok, message = '', installedNames = []) {
        const wasAwaitingAuth = this._awaitingAuth || this._sawAuthModal;
        this._awaitingAuth = false;
        this._sawAuthModal = false;
        this._running = false;
        this._phase = '';
        this._minBtn.visible = false;
        this._pulse(false);
        this._emitProgress(false);
        // Se o usuário cancelou a senha no Polkit, fecha limpo sem abrir janela de erro nem notificação extra
        if (!ok && wasAwaitingAuth && /cancelad|sem autoriza|autoriza[çc][ãa]o negada/i.test(message)) {
            this._closedSilently = true;
            this.close();
            return;
        }
        const checkedNames = installedNames.length
            ? installedNames
            : this._checker.packages.map(p => p.name);
        const needsReboot = ok && checkedNames.some(n => REBOOT_HINT.test(n));
        const needsLogout = ok && !needsReboot && checkedNames.some(n => LOGOUT_HINT.test(n));
        this._checker.check(true).catch(() => {});

        this._reset();
        this._contentBox.add_child(new St.Label({
            text: ok ? 'Atualização concluída' : 'Não foi possível atualizar',
            style_class: 'meny-update-title',
        }));
        const desc = new St.Label({
            text: ok
                ? (needsReboot
                    ? 'Tudo certo. Reinicie o computador para usar os componentes novos.'
                    : (needsLogout
                        ? 'ShellDeck atualizado! Saia da sessão e entre novamente para ativar a nova versão no Wayland.'
                        : 'Tudo certo: o sistema está atualizado.'))
                : (message === 'Cancelado' ? 'A atualização foi cancelada.' : message),
            style_class: 'meny-update-status',
        });
        desc.clutter_text.line_wrap = true;
        this._contentBox.add_child(desc);

        const buttons = [{label: 'Fechar', action: () => this.close(), primary: !needsReboot && !needsLogout}];
        if (needsLogout) {
            buttons.push({
                label: 'Sair da sessão',
                primary: true,
                action: () => {
                    try {
                        global._shelldeck?.sessionRestore?.saveSession?.(false, {allowEmpty: true});
                        global._shelldeck?.sessionRestore?.freezeAutoSave?.(60_000);
                    } catch (_e) {}
                    try {
                        Gio.Subprocess.new(['gnome-session-quit', '--logout', '--no-prompt'], Gio.SubprocessFlags.NONE);
                    } catch (e) {
                        console.error(`[meny] update logout: ${e.message}`);
                        try {
                            Gio.DBus.session.call(
                                'org.gnome.SessionManager', '/org/gnome/SessionManager',
                                'org.gnome.SessionManager', 'Logout',
                                new GLib.Variant('(u)', [1]), null,
                                Gio.DBusCallFlags.NONE, 5000, null, null);
                        } catch (_e2) {
                            Main.notify('Encerrar sessão', 'Não foi possível sair da sessão automaticamente.');
                        }
                    }
                    this.close();
                },
            });
        }
        if (needsReboot) {
            buttons.push({
                label: 'Reiniciar agora',
                primary: true,
                action: () => {
                    try {
                        global._shelldeck?.sessionRestore?.saveSession?.(false, {allowEmpty: true});
                        global._shelldeck?.sessionRestore?.freezeAutoSave?.(60_000);
                    } catch (_e) {}
                    try {
                        Gio.Subprocess.new(['gnome-session-quit', '--reboot', '--no-prompt'], Gio.SubprocessFlags.NONE);
                    } catch (e) {
                        console.error(`[meny] update reboot: ${e.message}`);
                        Main.notify('Reinicialização', 'Não foi possível iniciar o reinício automático.');
                    }
                    this.close();
                },
            });
        }
        this._setButtons(buttons);

        // Se a tela estiver bloqueada, adia exibição para o desbloqueio (nunca aparece sobre unlock-dialog)
        if (Main.sessionMode.isLocked) {
            this._pendingRevealOnUnlock = !ok || needsReboot || needsLogout || !this._minimized;
            if (!this._pendingRevealOnUnlock)
                this.close();
            return;
        }

        // Se estava minimizada no ícone do Fedora, avisa ou reabre suavemente
        if (this._minimized) {
            if (!ok || needsReboot || needsLogout) {
                this.restoreFromLogo();
            } else {
                Main.notify('Atualização concluída', 'Tudo certo: o sistema está atualizado.');
                this.close();
            }
        } else if (wasAwaitingAuth || !this._wrap?.visible) {
            this.open();
        } else {
            this._layoutCenter();
        }
    }

    setLocked(locked) {
        if (this._destroyed || !this._wrap) return;
        if (locked) {
            this._wasVisBeforeLock = this._wrap.visible && !this._minimized && !this._awaitingAuth;
            this._wrap.visible = false;
            if (this._blur?._root) this._blur._root.visible = false;
        } else if (this._pendingRevealOnUnlock) {
            this._pendingRevealOnUnlock = false;
            this._wasVisBeforeLock = false;
            if (this._minimized)
                this.restoreFromLogo();
            else if (!this._awaitingAuth)
                this.open();
        } else if (this._wasVisBeforeLock && !this._minimized && !this._awaitingAuth) {
            this._wasVisBeforeLock = false;
            this._wrap.visible = true;
            if (this._blur?._root) this._blur._root.visible = true;
            this._layoutCenter();
        }
    }

    close() {
        if (this._destroyed) return;
        this._destroyed = true;
        this._running = false;
        this._minimized = false;
        this._awaitingAuth = false;
        this._pendingRevealOnUnlock = false;
        this._detachTx();
        this._emitProgress(false);
        if (this._simId) { GLib.source_remove(this._simId); this._simId = 0; }
        this._disconnectModalWatch();
        this._disconnectOutsideClick();
        this._icon?.remove_all_transitions();
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
        this.emit('closed');
    }
}
