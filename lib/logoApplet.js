// Menu do logo (Logo Menu + Fedora Update Indicator, unificados): atalhos do
// sistema e verificação/instalação de atualizações. Com atualização
// disponível, o logo pulsa e ganha um ponto.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import Meta from 'gi://Meta';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {SelectionWindow} from './forceQuit.js';
import {UpdateDialog, hasActiveUpdate} from './updateDialog.js';

function launchFirst(ids) {
    for (const id of ids) {
        const info = GioUnix.DesktopAppInfo.new(id);
        if (info) {
            info.launch([], global.create_app_launch_context(0, -1));
            return true;
        }
    }
    console.error(`[meny] nenhum destes aplicativos foi encontrado: ${ids.join(', ')}`);
    return false;
}

export const LogoApplet = GObject.registerClass(
class LogoApplet extends Applet {
    _init(ctx) {
        super._init('logo', 'Menu do sistema');
        this._ctx = ctx;
        this._checker = ctx.updates;
        this.defaultBox = 'left';

        const file = ctx.extensionDir.get_child('assets').get_child('fedora-logo-symbolic.svg');
        this._logoIcon = file.query_exists(null) ? new Gio.FileIcon({file}) : null;

        // logo + ponto de "atualização disponível"
        this._icon = new St.Icon({
            style_class: 'system-status-icon',
            icon_size: ctx.settings.get_int('logo-icon-size'),
        });
        ctx.settings.connectObject('changed::logo-icon-size',
            () => (this._icon.icon_size = ctx.settings.get_int('logo-icon-size')), this);
        // sempre o logo do Fedora empacotado (nunca 'start-here', que alguns temas de ícones trocam pelo da Apple)
        if (this._logoIcon)
            this._icon.gicon = this._logoIcon;
        this._dot = new St.Widget({
            style_class: 'painel-mail-badge painel-mail-badge-dot',
            width: 8, height: 8, x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        this._dot.translation_x = -1;
        this._dot.translation_y = 2;
        const stack = new St.Widget({layout_manager: new Clutter.BinLayout()});
        stack.add_child(this._icon);
        stack.add_child(this._dot);

        // Anel de progresso que substitui o ícone do Fedora durante atualizações do sistema
        this._updActive = false;
        this._updFrac = 0;
        this._updRing = new St.DrawingArea({
            width: 22,
            height: 22,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._updRing.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                const cx = w / 2, cy = h / 2, r = 8;
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.setLineWidth(2.4);
                cr.setSourceRGBA(1, 1, 1, 0.22);
                cr.arc(cx, cy, r, 0, Math.PI * 2);
                cr.stroke();

                const p = Math.max(0.05, Math.min(1, this._updFrac));
                const start = -Math.PI / 2;
                cr.setSourceRGBA(0.32, 0.86, 1.0, 0.98);
                cr.arc(cx, cy, r, start, start + Math.PI * 2 * p);
                cr.stroke();

                // Ponto central pulsante
                cr.arc(cx, cy, 2.2, 0, Math.PI * 2);
                cr.setSourceRGBA(1, 1, 1, 0.95);
                cr.fill();
            } finally {
                cr.$dispose();
            }
        });
        this._updPctLbl = new St.Label({
            text: '',
            style_class: 'sd-logo-upd-pct',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        stack.add_child(this._updRing);
        this._logoStack = stack;
        this._iconBox.add_child(stack);
        this._iconBox.add_child(this._updPctLbl);

        this._buildMenu();
        this._checker.connectObject(
            'changed', () => this._sync(),
            'new-updates', (_c, count) => this._showUpdateTooltip(count),
            this);
        this._sync();

        // Clique esquerdo enquanto a atualização está minimizada restaura a janela direto;
        // clique do meio abre/fecha a visão geral
        this._restoringUpdClick = false;
        this.onStageEvent(event => {
            const tp = event.type();
            if (tp === Clutter.EventType.BUTTON_PRESS) {
                const btn = event.get_button();
                if (btn === 2) {
                    Main.overview.toggle();
                    return Clutter.EVENT_STOP;
                }
                if (btn === 1 && this._updateDialog?.isRunning && this._updateDialog?.isMinimized) {
                    this._restoringUpdClick = true;
                    try { this._clickGesture?.cancel?.(); } catch (_e) {}
                    this.menu.close(false);
                    this._updateDialog.restoreFromLogo();
                    return Clutter.EVENT_STOP;
                }
            } else if (tp === Clutter.EventType.BUTTON_RELEASE && event.get_button() === 1 && this._restoringUpdClick) {
                this._restoringUpdClick = false;
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _buildMenu() {
        this._content.add_style_class_name('sd-logo-menu');
        this.menu.box.add_style_class_name('sd-sess-menu');

        // 1) Hero Card Fedora (badge circular + título + status + Sobre + Ajustes do ShellDeck)
        this._card = this.addWidget(new MenuCard({title: this._titleText(), detail: ''}));
        this._card._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._ctx.settings.connectObject('changed::logo-title',
            () => this._card.setTitle(this._titleText()), this);
        if (this._logoIcon)
            this._card.setIcon(this._logoIcon);

        this._card.addAction('computer-symbolic', 'Sobre este sistema', () => {
            this.menu.close(false);
            this._spawn(['gnome-control-center', 'system', 'about']);
        });
        if (this._ctx.openPrefs) {
            this._card.addAction('preferences-system-symbolic', 'Configurações do ShellDeck', () => {
                this.menu.close(false);
                this._ctx.openPrefs?.();
            });
        }

        // 2) Card de Atualizações do Sistema
        this._updCard = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-cc-box',
            x_expand: true,
        });
        const updTop = new St.BoxLayout({style_class: 'sd-sess-hero-acts', x_expand: true});
        updTop.add_child(new St.Bin({
            style_class: 'sd-cc-ico-badge',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'software-update-available-symbolic', icon_size: 15}),
        }));
        const updCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        updCol.add_child(new St.Label({text: 'Atualizações', style_class: 'sd-cc-title'}));
        this._updSubLbl = new St.Label({text: 'Verificando…', style_class: 'sd-cc-sub'});
        this._updSubLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        updCol.add_child(this._updSubLbl);
        updTop.add_child(updCol);

        this._checkBtn = new St.Button({
            style_class: 'button sd-card-ico-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Verificar atualizações',
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 14}),
        });
        this._checkBtn.connect('clicked', () => this._checker.check(true));
        updTop.add_child(this._checkBtn);

        this._updateBtn = new St.Button({
            label: 'Atualizar',
            style_class: 'button sd-cc-pill sd-cc-pill-on',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._updateBtn.connect('clicked', () => this._openUpdates());
        updTop.add_child(this._updateBtn);
        this._updCard.add_child(updTop);
        this.addWidget(this._updCard);

        // 3) Grade 2×2 de Atalhos Principais (estilo Control Center Glass)
        const makeTile = (iconName, label, variant, fn) => {
            const inner = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-sess-tile-inner',
            });
            inner.add_child(new St.Icon({icon_name: iconName, icon_size: 18}));
            const lbl = new St.Label({text: label, style_class: 'sd-sess-tile-lbl', x_align: Clutter.ActorAlign.CENTER});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            inner.add_child(lbl);
            const b = new St.Button({
                style_class: `button sd-sess-tile ${variant}`,
                can_focus: true,
                x_expand: true,
                child: inner,
            });
            b.connect('clicked', () => {
                this.menu.close(false);
                fn();
            });
            return b;
        };

        const g1 = new St.BoxLayout({style_class: 'sd-sess-grid-row', x_expand: true});
        g1.layout_manager.homogeneous = true;
        g1.add_child(makeTile('emblem-system-symbolic', 'Configurações', 'sd-sess-tile-lock',
            () => launchFirst(['org.gnome.Settings.desktop'])));
        g1.add_child(makeTile('utilities-terminal-symbolic', 'Terminal', 'sd-sess-tile-suspend',
            () => launchFirst(['org.gnome.Ptyxis.desktop', 'org.gnome.Console.desktop', 'org.gnome.Terminal.desktop'])));
        this.addWidget(g1);

        const g2 = new St.BoxLayout({style_class: 'sd-sess-grid-row', x_expand: true});
        g2.layout_manager.homogeneous = true;
        g2.add_child(makeTile('utilities-system-monitor-symbolic', 'Monitor', 'sd-sess-tile-lock',
            () => launchFirst(['io.missioncenter.MissionCenter.desktop', 'org.gnome.SystemMonitor.desktop', 'gnome-system-monitor.desktop'])));
        g2.add_child(makeTile('system-software-install-symbolic', 'Programas', 'sd-sess-tile-suspend',
            () => launchFirst(['org.gnome.Software.desktop'])));
        this.addWidget(g2);

        // 4) Ações rápidas em pílulas (Captura, Gravar, Extensões, Forçar fechar)
        const makeMiniPill = (iconName, label, fn, extra = '') => {
            const inner = new St.BoxLayout({style_class: 'painel-link-box', x_align: Clutter.ActorAlign.CENTER});
            inner.add_child(new St.Icon({icon_name: iconName, icon_size: 13}));
            const lbl = new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            inner.add_child(lbl);
            const b = new St.Button({
                style_class: `button sd-cc-pill${extra ? ` ${extra}` : ''}`,
                can_focus: true,
                x_expand: true,
                child: inner,
            });
            b.connect('clicked', () => {
                this.menu.close(false);
                fn();
            });
            return b;
        };

        const p1 = new St.BoxLayout({style_class: 'sd-cc-pill-row', x_expand: true});
        p1.layout_manager.homogeneous = true;
        p1.add_child(makeMiniPill('applets-screenshooter-symbolic', 'Capturar tela', () => this._screenshotUI(false)));
        p1.add_child(makeMiniPill('media-record-symbolic', 'Gravar tela', () => this._screenshotUI(true)));
        this.addWidget(p1);

        const p2 = new St.BoxLayout({style_class: 'sd-cc-pill-row', x_expand: true});
        p2.layout_manager.homogeneous = true;
        p2.add_child(makeMiniPill('application-x-addon-symbolic', 'Extensões',
            () => launchFirst(['com.mattjakeman.ExtensionManager.desktop', 'org.gnome.Extensions.desktop'])));
        p2.add_child(makeMiniPill('process-stop-symbolic', 'Forçar fechar',
            () => this._forceQuit(), 'sd-card-ico-btn-danger'));
        this.addWidget(p2);

        // 5) Energia / Tela: Sempre ativo (Caffeine) em bloco próprio, fora de Atualizações
        const cafBox = new St.BoxLayout({
            style_class: 'sd-cc-box',
            x_expand: true,
        });
        const cafRow = new St.BoxLayout({style_class: 'sd-sess-hero-acts', x_expand: true});
        cafRow.add_child(new St.Icon({
            icon_name: 'weather-clear-symbolic',
            icon_size: 14,
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 210,
        }));
        cafRow.add_child(new St.Label({
            text: 'Sempre ativo (não suspender)',
            style_class: 'sd-cc-sub',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const cafSw = new PopupMenu.Switch(this._ctx.settings.get_boolean('caffeine-always'));
        const cafBtn = new St.Button({
            style_class: 'meny-card-switch',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Sempre ativo (não suspender)',
            child: cafSw,
        });
        cafBtn.connect('clicked', () => {
            const next = !this._ctx.settings.get_boolean('caffeine-always');
            this._ctx.settings.set_boolean('caffeine-always', next);
            cafSw.state = next;
        });
        this._ctx.settings.connectObject('changed::caffeine-always',
            () => (cafSw.state = this._ctx.settings.get_boolean('caffeine-always')), this);
        cafRow.add_child(cafBtn);
        cafBox.add_child(cafRow);
        this.addWidget(cafBox);

        // 6) Rodapé minimalista em ícones (Atividades, Grade de apps | micro-dica | Sobre, ShellDeck)
        const foot = new St.BoxLayout({style_class: 'sd-cc-footer', x_expand: true});
        this._footHint = new St.Label({
            text: '',
            style_class: 'sd-cc-footer-hint',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._footHint.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        const mkFoot = (ico, hint, fn) => {
            const b = new St.Button({
                style_class: 'button sd-card-ico-btn',
                can_focus: true,
                accessible_name: hint,
                child: new St.Icon({icon_name: ico, icon_size: 15}),
            });
            b.connect('clicked', () => {
                this.menu.close(false);
                fn();
            });
            b.connect('enter-event', () => {
                if (this._footHint) this._footHint.text = hint;
                return Clutter.EVENT_PROPAGATE;
            });
            b.connect('leave-event', () => {
                if (this._footHint && this._footHint.text === hint) this._footHint.text = '';
                return Clutter.EVENT_PROPAGATE;
            });
            return b;
        };

        foot.add_child(mkFoot('view-fullscreen-symbolic', 'Atividades', () => Main.overview.toggle()));
        foot.add_child(mkFoot('view-app-grid-symbolic', 'Aplicativos', () => this._showAppGrid()));
        foot.add_child(this._footHint);
        foot.add_child(mkFoot('help-about-symbolic', 'Sobre o sistema', () => this._spawn(['gnome-control-center', 'system', 'about'])));
        if (this._ctx.openPrefs)
            foot.add_child(mkFoot('emblem-system-symbolic', 'ShellDeck', () => this._ctx.openPrefs?.()));
        this.addWidget(foot);
    }

    // nome do cartão: o que você definiu ou o do sistema sem a edição ("Fedora Linux 45")
    _titleText() {
        const custom = this._ctx.settings.get_string('logo-title').trim();
        if (custom)
            return custom;
        let name = 'Fedora Linux';
        try {
            name = GLib.get_os_info('PRETTY_NAME') ?? name;
        } catch (_e) {
            // mantém o padrão
        }
        return name.replace(/\s*\(.*\)\s*$/, '');
    }

    _spawn(argv) {
        try {
            Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        } catch (e) {
            console.error(`[meny] ${argv[0]}: ${e.message}`);
        }
    }

    // captura/gravação de tela (interface própria do GNOME)
    _screenshotUI(record) {
        const laters = global.compositor.get_laters();
        laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            const p = record ? Main.screenshotUI.open(1) : Main.screenshotUI.open();
            p.catch(logError);
            return GLib.SOURCE_REMOVE;
        });
    }

    _showAppGrid() {
        Main.overview.dash.showAppsButton.checked = true;
        Main.overview.show();
        Main.overview.dash.showAppsButton.checked = true;
    }

    _forceQuit() {
        this._selection?.stop();
        this._selection = new SelectionWindow();
        this._selection.connect('stop', () => (this._selection = null));
    }

    _openUpdates() {
        this.menu.close(false);
        if (this._updateDialog?.isRunning) {
            if (this._updateDialog.isMinimized)
                this._updateDialog.restoreFromLogo();
            return;
        }
        if (hasActiveUpdate()) {
            Main.notify('Atualização em andamento', 'Já existe uma atualização do sistema em execução em segundo plano.');
            return;
        }
        this._updateDialog?.close?.();
        this._updateDialog = new UpdateDialog(this._checker, this._logoIcon, {
            anchorActor: this._logoStack ?? this,
            onProgress: (active, frac) => this._setUpdateRing(active, frac),
        });
        this._updateDialog.connect?.('closed', () => {
            this._updateDialog = null;
            this._setUpdateRing(false, 0);
        });
        this._updateDialog.open();
    }

    _setUpdateRing(active, frac) {
        if (this._destroyed || !this._updRing)
            return;
        this._updActive = Boolean(active);
        this._updFrac = Math.max(0, Math.min(1, frac || 0));
        if (this._updActive) {
            this._animate(false);
            this._icon.visible = false;
            this._dot.visible = false;
            this._updRing.visible = true;
            this._updPctLbl.text = `${Math.round(this._updFrac * 100)}%`;
            this._updPctLbl.visible = true;
            this._updRing.queue_repaint();
        } else {
            this._updRing.visible = false;
            this._updPctLbl.visible = false;
            this._icon.visible = true;
            this._sync();
        }
    }

    // estado das atualizações → texto, botões e animação do logo
    _sync() {
        const c = this._checker;
        let detail;
        if (c.checking)
            detail = 'Verificando atualizações…';
        else if (c.error)
            detail = 'Não foi possível verificar';
        else if (c.count > 0)
            detail = `${c.count} ${c.count > 1 ? 'atualizações disponíveis' : 'atualização disponível'}`;
        else if (c.lastCheck)
            detail = `Sistema em dia · verificado às ${c.lastCheck.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'})}`;
        else
            detail = 'Ainda não verificado';
        this._card.setDetail(detail);
        this._card.setActive(c.count > 0 || this._updActive);
        if (this._updSubLbl) {
            this._updSubLbl.text = c.checking ? 'Verificando…' : c.error ? 'Erro ao verificar' : c.count > 0
                ? `${c.count} disponíve${c.count > 1 ? 'is' : 'l'}` : c.lastCheck ? 'Sistema em dia' : 'Clique em ↻ para verificar';
        }
        if (this._updCard) {
            if (c.count > 0) this._updCard.add_style_class_name('sd-cc-row-active');
            else this._updCard.remove_style_class_name('sd-cc-row-active');
        }

        this._checkBtn.reactive = !c.checking;
        this._checkBtn.opacity = c.checking ? 120 : 255;
        this._updateBtn.label = this._updateDialog?.isRunning ? 'Ver progresso' : 'Atualizar';
        this._updateBtn.visible = c.count > 0 || Boolean(this._updateDialog?.isRunning);

        const has = c.count > 0;
        if (!this._updActive) {
            this._dot.visible = has;
            this._animate(has);
        }
    }

    _animate(on) {
        if (!!this._animating === on)
            return;
        this._animating = on;
        this._icon.remove_all_transitions();
        this._dot.remove_all_transitions();
        if (!on) {
            this._icon.set({opacity: 255, scale_x: 1, scale_y: 1});
            return;
        }
        // logo animado: respira (opacidade + leve zoom) enquanto há atualização
        this._icon.set_pivot_point(0.5, 0.5);
        this._icon.ease({
            opacity: 120, scale_x: 0.82, scale_y: 0.82,
            duration: 950, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            repeatCount: -1, autoReverse: true,
        });
        this._dot.ease({
            opacity: 90, duration: 700, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            repeatCount: -1, autoReverse: true,
        });
    }

    onOpen() {
        this._hideUpdateTooltip();
        if (this._footHint) this._footHint.text = '';
        this._sync();
    }

    _showUpdateTooltip(count) {
        if (!count || this.menu.isOpen)
            return;
        this._hideUpdateTooltip();

        const tip = new St.BoxLayout({
            style_class: 'popup-menu-content quick-settings painel-menu meny-update-tip',
            reactive: true,
        });
        const btn = new St.Button({
            style_class: 'meny-disk-main',
            can_focus: true,
            x_expand: true,
        });
        const row = new St.BoxLayout({style_class: 'meny-clip-inner'});
        row.add_child(new St.Icon({
            icon_name: 'software-update-available-symbolic',
            icon_size: 20,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'color: #38e8ff;',
        }));
        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-info'});
        col.add_child(new St.Label({
            text: `${count} ${count > 1 ? 'atualizações disponíveis' : 'atualização disponível'}`,
            style_class: 'agenda-title',
        }));
        col.add_child(new St.Label({
            text: 'Clique para atualizar o sistema',
            style_class: 'agenda-when',
        }));
        row.add_child(col);
        btn.set_child(row);
        btn.connect('clicked', () => {
            this._hideUpdateTooltip();
            this._openUpdates();
        });
        tip.add_child(btn);

        const close = new St.Button({
            style_class: 'icon-button flat painel-mail-action',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Fechar aviso',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
        });
        close.connect('clicked', () => this._hideUpdateTooltip(true));
        tip.add_child(close);

        Main.layoutManager.addTopChrome(tip, {affectsStruts: false, trackFullscreen: false});
        this._updateTip = tip;

        const [bx] = this.get_transformed_position();
        const [, py] = Main.panel.get_transformed_position();
        const mon = Main.layoutManager.primaryMonitor;
        const x = Math.max(mon.x + 8, Math.min(bx, mon.x + mon.width - 280));
        tip.set_position(Math.round(x), Math.round(py + Main.panel.height + 6));
        tip.set({opacity: 0, translation_y: -8});
        tip.ease({opacity: 255, translation_y: 0, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD});

        this._tipHideId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            this._tipHideId = 0;
            this._hideUpdateTooltip(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideUpdateTooltip(animate = false) {
        if (this._tipHideId) {
            GLib.source_remove(this._tipHideId);
            this._tipHideId = 0;
        }
        const tip = this._updateTip;
        if (!tip)
            return;
        this._updateTip = null;
        if (animate) {
            tip.ease({
                opacity: 0, translation_y: -8, duration: 160,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => tip.destroy(),
            });
        } else {
            tip.destroy();
        }
    }

    setLocked(locked) {
        try { this._updateDialog?.setLocked?.(locked); } catch (_e) {}
    }

    destroy() {
        this._destroyed = true;
        this._hideUpdateTooltip(false);
        try { this._updateDialog?.close?.(); } catch (_e) {}
        this._updateDialog = null;
        this._checker?.disconnectObject(this);
        this._selection?.stop();
        this._icon?.remove_all_transitions();
        this._dot?.remove_all_transitions();
        super.destroy();
    }
});
