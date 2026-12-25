// Menu de sessão moderno (estilo macOS / HyperOS):
// - Cabeçalho de perfil com foto real (AccountsService) + uptime ao vivo + atalhos rápidos
// - Grade 2×2 de ações de energia (Bloquear, Suspender, Reiniciar, Desligar)
// - Confirmação inline elegante dentro do menu (sem pop-up pesado do GNOME)
// - Card compacto "Sessão & Janelas (macOS)" com switch + salvar/restaurar
// - Sleep Timer ("Suspender / Desligar em 15m / 30m / 1h / 2h") com contagem regressiva
// - Rodapé em ícones: Timer, Apagar tela, Reiniciar na BIOS/UEFI e Sair da sessão
import AccountsService from 'gi://AccountsService';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';

import {Applet} from './applet.js';

function getInitials(name) {
    const parts = String(name || 'U').trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2)
        return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return (parts[0]?.slice(0, 2) || 'U').toUpperCase();
}

function formatUptime(totalSec) {
    if (!Number.isFinite(totalSec) || totalSec < 0) return '';
    const mins = Math.floor(totalSec / 60);
    const days = Math.floor(mins / 1440);
    const hrs = Math.floor((mins % 1440) / 60);
    const m = mins % 60;
    if (days > 0) return `${days}d ${hrs}h`;
    if (hrs > 0) return `${hrs}h ${m}m`;
    return `${Math.max(1, m)} min`;
}

function formatCountdown(remSec) {
    const s = Math.max(0, Math.ceil(remSec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m > 0) return `${m}m ${String(sec).padStart(2, '0')}s`;
    return `${sec}s`;
}

function formatShortCountdown(remSec) {
    const m = Math.max(1, Math.ceil(remSec / 60));
    if (m >= 60) {
        const h = Math.floor(m / 60);
        const rm = m % 60;
        return rm > 0 ? `${h}h${rm}` : `${h}h`;
    }
    return `${m}m`;
}

// Mantém o Sleep Timer ativo através de rebuilds do painel (S4)
let _sharedSleepTimer = null;

export const SessionApplet = GObject.registerClass(
class SessionApplet extends Applet {
    _init(ctx) {
        super._init('session', 'Sessão');
        this._ctx = ctx;
        this._actions = SystemActions.getDefault();
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._bindings = [];

        // Estado do usuário / avatar
        this._userName = GLib.get_user_name() || 'user';
        this._loadedAvatarPath = null;
        this._user = null;

        // Estado de confirmação inline e sleep timer
        this._pendingAction = null;
        this._timerAction = 'suspend'; // 'suspend' | 'poweroff'
        this._sleepTimer = null;       // {action, targetMs, warned}
        this._timerTickId = 0;
        this._timerMenuTickId = 0;
        this._screenOffTimerId = 0;
        this._uefiRevertId = 0;
        this._loginMgr = null;
        this._canFirmwareReboot = false;

        // Ícone da barra superior + micro-label do Sleep Timer (visível só quando ativo)
        const topBox = new St.BoxLayout({style_class: 'sd-sess-bar-box'});
        this._topIcon = new St.Icon({
            icon_name: 'system-shutdown-symbolic',
            style_class: 'system-status-icon',
            reactive: false,
        });
        this._timerPill = new St.Label({
            text: '',
            style_class: 'sd-sess-bar-timer',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        topBox.add_child(this._topIcon);
        topBox.add_child(this._timerPill);
        this._iconBox.add_child(topBox);

        this.menu.box.add_style_class_name('sd-sess-menu');

        // 1) Cabeçalho de perfil com foto do usuário + uptime + ícones rápidos
        this._buildProfileHeader();

        // 2) Grade 2×2 de ações de energia (Bloquear, Suspender, Reiniciar, Desligar)
        this._buildPowerGrid();

        // 3) Confirmação inline elegante (oculta até clicar em Reiniciar/Desligar/Sair/UEFI)
        this._buildConfirmBar();

        // 4) Card compacto "Sessão & Janelas (estilo macOS)"
        if (this._ctx?.settings)
            this._buildSessionCard();

        // 5) Banner de timer ativo + gaveta "Dormir / Desligar em…"
        this._buildTimerSection();

        // 6) Rodapé minimalista em ícones (Timer, Apagar tela | BIOS/UEFI, Sair)
        this._buildFooterBar();

        // Cancela confirmação inline ao fechar o menu e gerencia tick de 1 s só com menu aberto
        this.menu.connect('open-state-changed', (_m, open) => {
            if (!open) {
                this._hideConfirm();
                this._stopMenuTimerTick();
                if (this._footerHint) this._footerHint.text = '';
            } else {
                this._startMenuTimerTick();
            }
        });

        this._initUserAccount();
        this._probeFirmwareReboot();
        this._actions.forceUpdate();
        try {
            this._loginMgr = LoginManager.getLoginManager();
            this._loginMgr.connectObject('prepare-for-shutdown', (_lm, starting) => {
                // O logind confirmou o reinício — cancela o watchdog para preservar o flag UEFI (S1)
                if (starting && this._uefiRevertId) {
                    GLib.source_remove(this._uefiRevertId);
                    this._uefiRevertId = 0;
                }
            }, this);
        } catch (_e) {}
        // Restaura Sleep Timer em andamento após rebuild do painel (S4)
        if (_sharedSleepTimer && _sharedSleepTimer.targetMs > Date.now()) {
            this._sleepTimer = _sharedSleepTimer;
            this._attachSleepTimerTick();
        } else {
            _sharedSleepTimer = null;
        }
    }

    // ── Helpers de UI ────────────────────────────────────────────────────
    _bindHint(actor, label) {
        actor.connect('enter-event', () => {
            if (this._footerHint) this._footerHint.text = label;
            return Clutter.EVENT_PROPAGATE;
        });
        actor.connect('leave-event', () => {
            if (this._footerHint && this._footerHint.text === label)
                this._footerHint.text = '';
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _makeIconBtn(iconName, hintLabel, onClick, extraClass = '') {
        const btn = new St.Button({
            style_class: `button sd-sess-ico-btn${extraClass ? ` ${extraClass}` : ''}`,
            can_focus: true,
            accessible_name: hintLabel,
            child: new St.Icon({icon_name: iconName, icon_size: 15}),
        });
        btn.connect('clicked', onClick);
        this._bindHint(btn, hintLabel);
        return btn;
    }

    _bindActionVisible(prop, actor) {
        if (!prop || !actor) return;
        const b = this._actions.bind_property(prop, actor, 'visible', GObject.BindingFlags.SYNC_CREATE);
        if (b) this._bindings.push(b);
    }

    // ── 1) Cabeçalho com Foto Real do Usuário + Uptime ───────────────────
    _buildProfileHeader() {
        const hdr = new St.BoxLayout({style_class: 'sd-sess-hero', x_expand: true});

        const initial = getInitials(GLib.get_real_name() || this._userName);
        this._avatarWrap = new St.Bin({
            style_class: 'sd-sess-avatar',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Label({
                text: initial,
                style_class: 'sd-sess-avatar-initials',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        hdr.add_child(this._avatarWrap);

        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-sess-hero-col',
        });
        this._nameLbl = new St.Label({
            text: GLib.get_real_name() || this._userName,
            style_class: 'sd-sess-name',
        });
        this._nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(this._nameLbl);

        this._subLbl = new St.Label({
            text: `@${this._userName}`,
            style_class: 'sd-sess-sub',
        });
        this._subLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(this._subLbl);
        hdr.add_child(col);

        const quickActs = new St.BoxLayout({
            style_class: 'sd-sess-hero-acts',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const cfgBtn = this._makeIconBtn('emblem-system-symbolic', 'Configurações', () => {
            this.menu.close(false);
            this._launch('gnome-control-center');
        });
        const switchBtn = this._makeIconBtn('system-switch-user-symbolic', 'Trocar usuário', () => {
            this.menu.close(false);
            this._actions.activateSwitchUser();
        });
        this._bindActionVisible('can-switch-user', switchBtn);

        quickActs.add_child(cfgBtn);
        quickActs.add_child(switchBtn);
        hdr.add_child(quickActs);

        this.addWidget(hdr);
    }

    _initUserAccount() {
        try {
            const mgr = AccountsService.UserManager.get_default();
            this._user = mgr.get_user(this._userName);
            this._user?.connectObject(
                'notify::is-loaded', () => this._syncUserHeader(),
                'changed', () => this._syncUserHeader(),
                this
            );
            this._syncUserHeader();
        } catch (_e) {}
    }

    _syncUserHeader() {
        if (this._destroyed || !this._nameLbl) return;
        const real = this._user?.get_real_name?.();
        const name = (real && real.trim()) ? real.trim() : (GLib.get_real_name() || this._userName);
        this._nameLbl.text = name;

        const iconFile = this._user?.get_icon_file?.();
        if (iconFile && iconFile !== this._loadedAvatarPath && GLib.file_test(iconFile, GLib.FileTest.IS_REGULAR)) {
            this._loadedAvatarPath = iconFile;
            // Escapa ", ' e () para nunca quebrar a sintaxe CSS url("...") (S5)
            const uri = Gio.File.new_for_path(iconFile)
                .get_uri()
                .replace(/["'()]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
            const photo = new St.Widget({
                style_class: 'sd-sess-avatar-photo',
                width: 44,
                height: 44,
                style: `background-image: url("${uri}"); background-size: cover;`,
            });
            this._avatarWrap.set_child(photo);
        }
    }

    _refreshUptime() {
        if (this._destroyed) return;
        try {
            const f = Gio.File.new_for_path('/proc/uptime');
            f.load_contents_async(this._cancellable, (file, res) => {
                if (this._destroyed) return;
                try {
                    const [, bytes] = file.load_contents_finish(res);
                    const secs = parseFloat(new TextDecoder().decode(bytes).trim().split(/\s+/)[0]);
                    const up = formatUptime(secs);
                    this._subLbl.text = up ? `@${this._userName} · ligado há ${up}` : `@${this._userName}`;
                } catch (_e) {}
            });
        } catch (_e) {}
    }

    // ── 2) Grade 2×2 de Ações de Energia ─────────────────────────────────
    _makePowerTile(iconName, label, styleVariant, onClick) {
        const inner = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-sess-tile-inner',
        });
        inner.add_child(new St.Icon({icon_name: iconName, icon_size: 20}));
        inner.add_child(new St.Label({
            text: label,
            style_class: 'sd-sess-tile-lbl',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        const btn = new St.Button({
            style_class: `button sd-sess-tile ${styleVariant}`,
            can_focus: true,
            x_expand: true,
            child: inner,
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    _buildPowerGrid() {
        const r1 = new St.BoxLayout({style_class: 'sd-sess-grid-row', x_expand: true});
        r1.layout_manager.homogeneous = true;

        const lockTile = this._makePowerTile('system-lock-screen-symbolic', 'Bloquear', 'sd-sess-tile-lock', () => {
            this._hideConfirm();
            this.menu.close(false);
            this._actions.activateLockScreen();
        });
        this._bindActionVisible('can-lock-screen', lockTile);

        const suspendTile = this._makePowerTile('media-playback-pause-symbolic', 'Suspender', 'sd-sess-tile-suspend', () => {
            this._hideConfirm();
            this.menu.close(false);
            this._actions.activateSuspend();
        });
        this._bindActionVisible('can-suspend', suspendTile);

        r1.add_child(lockTile);
        r1.add_child(suspendTile);
        this.addWidget(r1);

        const r2 = new St.BoxLayout({style_class: 'sd-sess-grid-row', x_expand: true});
        r2.layout_manager.homogeneous = true;

        const rebootTile = this._makePowerTile('system-reboot-symbolic', 'Reiniciar', 'sd-sess-tile-reboot', () => {
            this._askConfirm({
                id: 'reboot',
                title: 'Reiniciar o computador?',
                confirmLabel: 'Reiniciar',
                tone: 'warn',
                saveBefore: true,
                run: () => this._execPowerQuit('--reboot', () => this._actions.activateRestart()),
            });
        });
        this._bindActionVisible('can-restart', rebootTile);

        const powerTile = this._makePowerTile('system-shutdown-symbolic', 'Desligar', 'sd-sess-tile-power', () => {
            this._askConfirm({
                id: 'poweroff',
                title: 'Desligar o computador?',
                confirmLabel: 'Desligar',
                tone: 'danger',
                saveBefore: true,
                run: () => this._execPowerQuit('--power-off', () => this._actions.activatePowerOff()),
            });
        });
        this._bindActionVisible('can-power-off', powerTile);

        r2.add_child(rebootTile);
        r2.add_child(powerTile);
        this.addWidget(r2);
    }

    // ── 3) Confirmação Inline Elegante ───────────────────────────────────
    _buildConfirmBar() {
        this._confirmBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-sess-confirm',
            x_expand: true,
            visible: false,
        });
        this._confirmTitle = new St.Label({text: '', style_class: 'sd-sess-confirm-title'});
        this._confirmSub = new St.Label({text: '', style_class: 'sd-sess-confirm-sub'});
        this._confirmSub.clutter_text.line_wrap = true;
        this._confirmBox.add_child(this._confirmTitle);
        this._confirmBox.add_child(this._confirmSub);

        const row = new St.BoxLayout({style_class: 'sd-sess-confirm-acts', x_expand: true});
        row.layout_manager.homogeneous = true;

        const cancelBtn = new St.Button({
            label: 'Cancelar',
            style_class: 'button sd-sess-pill',
            can_focus: true,
            x_expand: true,
        });
        cancelBtn.connect('clicked', () => this._hideConfirm());

        this._confirmOkBtn = new St.Button({
            label: 'Confirmar',
            style_class: 'button sd-sess-pill sd-sess-confirm-danger',
            can_focus: true,
            x_expand: true,
        });
        this._confirmOkBtn.connect('clicked', () => {
            const act = this._pendingAction;
            this._hideConfirm();
            if (!act) return;
            this.menu.close(false);
            if (act.saveBefore)
                this._saveWindowsBeforeQuit();
            act.run();
        });

        row.add_child(cancelBtn);
        row.add_child(this._confirmOkBtn);
        this._confirmBox.add_child(row);
        this.addWidget(this._confirmBox);
    }

    _askConfirm(spec) {
        if (this._pendingAction?.id === spec.id && this._confirmBox.visible) {
            this._hideConfirm();
            return;
        }
        this._pendingAction = spec;
        this._confirmTitle.text = spec.title;
        const willSave = spec.saveBefore && this._ctx?.settings?.get_boolean('session-restore-enabled');
        this._confirmSub.text = spec.subtitle
            || (willSave ? 'Suas janelas abertas serão salvas automaticamente.' : 'Confirme para continuar.');
        this._confirmOkBtn.label = spec.confirmLabel || 'Confirmar';
        this._confirmOkBtn.remove_style_class_name('sd-sess-confirm-danger');
        this._confirmOkBtn.remove_style_class_name('sd-sess-confirm-warn');
        this._confirmOkBtn.add_style_class_name(spec.tone === 'warn' ? 'sd-sess-confirm-warn' : 'sd-sess-confirm-danger');
        this._confirmBox.visible = true;
    }

    _hideConfirm() {
        this._pendingAction = null;
        if (this._confirmBox)
            this._confirmBox.visible = false;
    }

    _saveWindowsBeforeQuit() {
        if (!this._ctx?.settings?.get_boolean('session-restore-enabled'))
            return;
        try {
            global._shelldeck?.sessionRestore?.saveSession?.(false, {allowEmpty: true});
            global._shelldeck?.sessionRestore?.freezeAutoSave?.(60_000);
        } catch (_e) {}
    }

    _execPowerQuit(flag, fallbackFn, onFailure = null) {
        try {
            const proc = Gio.Subprocess.new(['gnome-session-quit', flag, '--no-prompt'], Gio.SubprocessFlags.NONE);
            proc.wait_check_async(null, (p, res) => {
                try {
                    p.wait_check_finish(res);
                } catch (_e) {
                    if (onFailure) {
                        onFailure();
                    } else {
                        try { fallbackFn?.(); } catch (_e2) {}
                    }
                }
            });
        } catch (_e) {
            if (onFailure) {
                onFailure();
            } else {
                try { fallbackFn?.(); } catch (_e2) {}
            }
        }
    }

    _clearFirmwareReboot() {
        if (this._uefiRevertId) {
            GLib.source_remove(this._uefiRevertId);
            this._uefiRevertId = 0;
        }
        try { this._loginMgr?.disconnectObject(this); } catch (_e) {}
        this._loginMgr = null;
        try {
            Gio.DBus.system.call(
                'org.freedesktop.login1',
                '/org/freedesktop/login1',
                'org.freedesktop.login1.Manager',
                'SetRebootToFirmwareSetup',
                new GLib.Variant('(b)', [false]),
                null,
                Gio.DBusCallFlags.NONE,
                3000,
                null,
                () => {}
            );
        } catch (_e) {}
    }

    _rebootToFirmware() {
        try {
            Gio.DBus.system.call(
                'org.freedesktop.login1',
                '/org/freedesktop/login1',
                'org.freedesktop.login1.Manager',
                'SetRebootToFirmwareSetup',
                new GLib.Variant('(b)', [true]),
                null,
                Gio.DBusCallFlags.NONE,
                5000,
                this._cancellable,
                (conn, res) => {
                    if (this._destroyed) return;
                    try {
                        conn.call_finish(res);
                        // Se o reinício falhar, for cancelado ou bloqueado por inibidor, desfaz o flag UEFI após 60 s (S1)
                        if (this._uefiRevertId)
                            GLib.source_remove(this._uefiRevertId);
                        this._uefiRevertId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
                            this._uefiRevertId = 0;
                            this._clearFirmwareReboot();
                            return GLib.SOURCE_REMOVE;
                        });
                        this._execPowerQuit('--reboot', null, () => this._clearFirmwareReboot());
                    } catch (e) {
                        Main.notify('BIOS / UEFI', `Não foi possível agendar reinício para UEFI: ${e.message}`);
                    }
                }
            );
        } catch (e) {
            Main.notify('BIOS / UEFI', `Erro ao acessar logind: ${e.message}`);
        }
    }

    _probeFirmwareReboot() {
        try {
            Gio.DBus.system.call(
                'org.freedesktop.login1',
                '/org/freedesktop/login1',
                'org.freedesktop.login1.Manager',
                'CanRebootToFirmwareSetup',
                null,
                new GLib.VariantType('(s)'),
                Gio.DBusCallFlags.NONE,
                3000,
                this._cancellable,
                (conn, res) => {
                    if (this._destroyed) return;
                    try {
                        const [ans] = conn.call_finish(res).deepUnpack();
                        this._canFirmwareReboot = ans === 'yes' || ans === 'challenge';
                        if (this._uefiBtn)
                            this._uefiBtn.visible = this._canFirmwareReboot;
                    } catch (_e) {}
                }
            );
        } catch (_e) {}
    }

    // ── 4) Card Compacto "Sessão & Janelas (estilo macOS)" ───────────────
    _buildSessionCard() {
        const card = new St.BoxLayout({style_class: 'sd-sess-card', x_expand: true});

        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        col.add_child(new St.Label({text: 'Reabrir janelas', style_class: 'sd-sess-card-title'}));
        this._sessCountLbl = new St.Label({text: '', style_class: 'sd-sess-card-sub'});
        col.add_child(this._sessCountLbl);
        card.add_child(col);

        const saveBtn = this._makeIconBtn('document-save-symbolic', 'Salvar janelas agora', () => {
            try { global._shelldeck?.sessionRestore?.saveSession?.(true); } catch (_e) {}
            this._syncSessionCard();
        }, 'sd-sess-mini-ico');

        const restoreBtn = this._makeIconBtn('view-refresh-symbolic', 'Restaurar janelas', () => {
            this.menu.close(false);
            try { global._shelldeck?.sessionRestore?.restoreSession?.(true); } catch (_e) {}
        }, 'sd-sess-mini-ico');

        this._reopenSw = new PopupMenu.Switch(this._ctx.settings.get_boolean('session-restore-enabled'));
        const swBtn = new St.Button({
            style_class: 'meny-card-switch',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Reabrir janelas ao reiniciar',
            child: this._reopenSw,
        });
        swBtn.connect('clicked', () => {
            const next = !this._reopenSw.state;
            this._reopenSw.state = next;
            this._ctx.settings.set_boolean('session-restore-enabled', next);
            this._syncSessionCard();
        });
        this._ctx.settings.connectObject('changed::session-restore-enabled', () => {
            if (this._destroyed) return;
            this._reopenSw.state = this._ctx.settings.get_boolean('session-restore-enabled');
            this._syncSessionCard();
        }, this);

        card.add_child(saveBtn);
        card.add_child(restoreBtn);
        card.add_child(swBtn);
        this.addWidget(card);
        this._syncSessionCard();
    }

    _syncSessionCard() {
        if (!this._sessCountLbl || this._destroyed) return;
        const on = this._ctx?.settings?.get_boolean('session-restore-enabled');
        let count = 0;
        try {
            const sr = global._shelldeck?.sessionRestore;
            count = sr?.getLiveCount ? sr.getLiveCount() : (sr?.getSavedCount?.() ?? 0);
        } catch (_e) {}
        if (!on)
            this._sessCountLbl.text = 'Desativado ao reiniciar';
        else
            this._sessCountLbl.text = count > 0
                ? `${count} ${count === 1 ? 'janela aberta' : 'janelas abertas'} (salva ao reiniciar)`
                : 'Nenhuma janela aberta';
    }

    // ── 5) Sleep Timer ("Suspender / Desligar em…") ──────────────────────
    _buildTimerSection() {
        // Banner ativo quando há contagem regressiva em andamento
        this._timerBanner = new St.BoxLayout({
            style_class: 'sd-sess-timer-banner',
            x_expand: true,
            visible: false,
        });
        this._timerBanner.add_child(new St.Icon({
            icon_name: 'alarm-symbolic',
            icon_size: 14,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._timerBannerLbl = new St.Label({
            text: '',
            style_class: 'sd-sess-timer-lbl',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const cancelTimerBtn = this._makeIconBtn('window-close-symbolic', 'Cancelar timer', () => {
            this._cancelSleepTimer(true);
        }, 'sd-sess-mini-ico');
        this._timerBanner.add_child(this._timerBannerLbl);
        this._timerBanner.add_child(cancelTimerBtn);
        this.addWidget(this._timerBanner);

        // Gaveta de configuração do Sleep Timer (alternada pelo ícone de relógio no rodapé)
        this._timerDrawer = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-sess-timer-drawer',
            x_expand: true,
            visible: false,
        });
        const modeRow = new St.BoxLayout({style_class: 'sd-sess-pill-row', x_expand: true});
        modeRow.layout_manager.homogeneous = true;
        this._modeBtns = new Map();
        for (const [id, lbl] of [['suspend', 'Suspender'], ['poweroff', 'Desligar']]) {
            const b = new St.Button({
                label: lbl,
                style_class: 'button sd-sess-pill',
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                this._timerAction = id;
                this._syncTimerModeBtns();
            });
            modeRow.add_child(b);
            this._modeBtns.set(id, b);
        }
        this._timerDrawer.add_child(modeRow);
        this._syncTimerModeBtns();

        const durRow = new St.BoxLayout({style_class: 'sd-sess-pill-row', x_expand: true});
        durRow.layout_manager.homogeneous = true;
        for (const [mins, lbl] of [[15, '15m'], [30, '30m'], [60, '1h'], [120, '2h']]) {
            const b = new St.Button({
                label: lbl,
                style_class: 'button sd-sess-pill',
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => this._startSleepTimer(this._timerAction, mins));
            durRow.add_child(b);
        }
        this._timerDrawer.add_child(durRow);
        this.addWidget(this._timerDrawer);
    }

    _syncTimerModeBtns() {
        for (const [id, b] of this._modeBtns ?? []) {
            if (id === this._timerAction)
                b.add_style_class_name('sd-sess-pill-on');
            else
                b.remove_style_class_name('sd-sess-pill-on');
        }
    }

    _canRunTimerAction(action) {
        this._actions.forceUpdate();
        return action === 'poweroff' ? Boolean(this._actions.can_power_off) : Boolean(this._actions.can_suspend);
    }

    _attachSleepTimerTick() {
        if (this._timerTickId) {
            GLib.source_remove(this._timerTickId);
            this._timerTickId = 0;
        }
        this._syncTimerBtnState();
        this._updateTimerDisplay();
        if (!this._sleepTimer || this._destroyed) return;

        this._timerTickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
            if (this._destroyed || !this._sleepTimer) {
                this._timerTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._tickSleepTimer();
            return this._sleepTimer ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        });
        if (this.menu.isOpen)
            this._startMenuTimerTick();
    }

    _startSleepTimer(action, minutes) {
        if (!this._canRunTimerAction(action)) {
            Main.notify('Timer de energia', action === 'poweroff'
                ? 'Desligar não está disponível nesta sessão.'
                : 'Suspender não está disponível nesta sessão.');
            return;
        }
        this._cancelSleepTimer(false);
        const targetMs = Date.now() + minutes * 60_000;
        this._sleepTimer = {action, targetMs, warned: false};
        _sharedSleepTimer = this._sleepTimer;
        this._timerDrawer.visible = false;
        this._attachSleepTimerTick();

        const verb = action === 'poweroff' ? 'Desligar' : 'Suspender';
        const dur = minutes >= 60 ? `${minutes / 60}h` : `${minutes} min`;
        Main.notify('Timer de energia agendado', `${verb} automaticamente em ${dur}.`);
    }

    _cancelSleepTimer(notify = false, clearShared = true) {
        const had = Boolean(this._sleepTimer);
        this._sleepTimer = null;
        if (clearShared)
            _sharedSleepTimer = null;
        if (this._timerTickId) {
            GLib.source_remove(this._timerTickId);
            this._timerTickId = 0;
        }
        this._stopMenuTimerTick();
        this._syncTimerBtnState();
        this._updateTimerDisplay();
        if (had && notify)
            Main.notify('Timer de energia', 'Agendamento cancelado.');
    }

    _startMenuTimerTick() {
        this._stopMenuTimerTick();
        if (!this._sleepTimer || this._destroyed) return;
        this._timerMenuTickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (this._destroyed || !this._sleepTimer || !this.menu.isOpen) {
                this._timerMenuTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._tickSleepTimer();
            return this._sleepTimer ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        });
    }

    _stopMenuTimerTick() {
        if (this._timerMenuTickId) {
            GLib.source_remove(this._timerMenuTickId);
            this._timerMenuTickId = 0;
        }
    }

    _tickSleepTimer() {
        if (!this._sleepTimer || this._destroyed) return;
        const remSec = (this._sleepTimer.targetMs - Date.now()) / 1000;

        // Se o prazo venceu durante uma suspensão (remSec < -30 s), cancela e avisa em vez de desligar de surpresa (S2)
        if (remSec < -30) {
            this._cancelSleepTimer(false, true);
            if (!Main.sessionMode.isLocked)
                Main.notify('Timer de energia expirado', 'O prazo venceu durante a suspensão; nenhuma ação foi executada.');
            return;
        }

        // Garante que o aviso de 1 minuto sempre ocorra antes de executar (S2)
        if (remSec <= 60 && !this._sleepTimer.warned) {
            this._sleepTimer.warned = true;
            if (remSec <= 0)
                this._sleepTimer.targetMs = Date.now() + 60_000;
            if (!Main.sessionMode.isLocked) {
                const verb = this._sleepTimer.action === 'poweroff' ? 'desligar' : 'suspender';
                Main.notify('Timer de energia (1 minuto)', `O computador vai ${verb} em menos de 1 minuto. Abra o menu Sessão para cancelar.`);
            }
            this._updateTimerDisplay();
            return;
        }

        if (remSec <= 0) {
            const action = this._sleepTimer.action;
            this._cancelSleepTimer(false, true);
            this.menu.close(false);
            if (!this._canRunTimerAction(action)) {
                if (!Main.sessionMode.isLocked)
                    Main.notify('Timer de energia', 'A ação agendada não está disponível no momento.');
                return;
            }
            if (action === 'poweroff') {
                this._saveWindowsBeforeQuit();
                this._execPowerQuit('--power-off', () => this._actions.activatePowerOff());
            } else {
                this._actions.activateSuspend();
            }
            return;
        }
        this._updateTimerDisplay();
    }

    _updateTimerDisplay() {
        if (this._destroyed) return;
        if (!this._sleepTimer) {
            if (this._timerBanner) this._timerBanner.visible = false;
            if (this._timerPill) {
                this._timerPill.text = '';
                this._timerPill.visible = false;
            }
            return;
        }
        const remSec = Math.max(0, (this._sleepTimer.targetMs - Date.now()) / 1000);
        const verb = this._sleepTimer.action === 'poweroff' ? 'Desligar em' : 'Suspender em';
        if (this._timerBannerLbl)
            this._timerBannerLbl.text = `${verb} ${formatCountdown(remSec)}`;
        if (this._timerBanner)
            this._timerBanner.visible = true;
        if (this._timerPill) {
            this._timerPill.text = formatShortCountdown(remSec);
            this._timerPill.visible = true;
        }
    }

    _syncTimerBtnState() {
        if (!this._timerBtn) return;
        if (this._sleepTimer)
            this._timerBtn.add_style_class_name('sd-sess-ico-active');
        else
            this._timerBtn.remove_style_class_name('sd-sess-ico-active');
        if (this._timerDrawer?.visible)
            this._timerBtn.add_style_pseudo_class('checked');
        else
            this._timerBtn.remove_style_pseudo_class('checked');
    }

    // ── 6) Rodapé em Ícones Extras ───────────────────────────────────────
    _buildFooterBar() {
        const bar = new St.BoxLayout({style_class: 'sd-sess-footer', x_expand: true});

        this._timerBtn = this._makeIconBtn('alarm-symbolic', 'Dormir em…', () => {
            this._timerDrawer.visible = !this._timerDrawer.visible;
            this._syncTimerBtnState();
        });
        const screenOffBtn = this._makeIconBtn('preferences-desktop-screensaver-symbolic', 'Apagar tela', () => {
            this._hideConfirm();
            this.menu.close(false);
            this._turnOffScreen();
        });
        bar.add_child(this._timerBtn);
        bar.add_child(screenOffBtn);

        this._footerHint = new St.Label({
            text: '',
            style_class: 'sd-sess-footer-hint',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._footerHint.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        bar.add_child(this._footerHint);

        this._uefiBtn = this._makeIconBtn('computer-symbolic', 'BIOS / UEFI', () => {
            this._askConfirm({
                id: 'uefi',
                title: 'Reiniciar para BIOS / UEFI?',
                subtitle: 'O computador reiniciará direto na tela de firmware.',
                confirmLabel: 'Ir para UEFI',
                tone: 'warn',
                saveBefore: true,
                run: () => this._rebootToFirmware(),
            });
        });
        this._uefiBtn.visible = this._canFirmwareReboot;

        const logoutBtn = this._makeIconBtn('system-log-out-symbolic', 'Sair da sessão', () => {
            this._askConfirm({
                id: 'logout',
                title: 'Encerrar a sessão?',
                confirmLabel: 'Sair',
                tone: 'warn',
                saveBefore: true,
                run: () => this._execPowerQuit('--logout', () => this._actions.activateLogout()),
            });
        });
        this._bindActionVisible('can-logout', logoutBtn);

        bar.add_child(this._uefiBtn);
        bar.add_child(logoutBtn);
        this.addWidget(bar);
    }

    _turnOffScreen() {
        if (this._screenOffTimerId) {
            GLib.source_remove(this._screenOffTimerId);
            this._screenOffTimerId = 0;
        }
        // Pequeno atraso para o clique/movimento do próprio botão não acordar a tela na hora
        this._screenOffTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._screenOffTimerId = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            try {
                Gio.DBus.session.call(
                    'org.gnome.Mutter.DisplayConfig',
                    '/org/gnome/Mutter/DisplayConfig',
                    'org.freedesktop.DBus.Properties',
                    'Set',
                    new GLib.Variant('(ssv)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode', new GLib.Variant('i', 1)]),
                    null,
                    Gio.DBusCallFlags.NONE,
                    2000,
                    this._cancellable,
                    () => {}
                );
            } catch (_e) {}
            return GLib.SOURCE_REMOVE;
        });
    }

    onOpen() {
        this._actions.forceUpdate();
        this._syncUserHeader();
        this._refreshUptime();
        this._syncSessionCard();
        this._updateTimerDisplay();
    }

    setLocked(locked) {
        if (locked) {
            this._hideConfirm();
            try { this.menu?.close?.(false); } catch (_e) {}
        }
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
        this._destroyed = true;
        try { this._cancellable?.cancel(); } catch (_e) {}
        // Preserva _sharedSleepTimer durante rebuilds do painel; limpa apenas timers locais da instância (S4)
        this._cancelSleepTimer(false, false);
        if (this._screenOffTimerId) {
            GLib.source_remove(this._screenOffTimerId);
            this._screenOffTimerId = 0;
        }
        if (this._uefiRevertId) {
            GLib.source_remove(this._uefiRevertId);
            this._uefiRevertId = 0;
        }
        try { this._loginMgr?.disconnectObject(this); } catch (_e) {}
        this._loginMgr = null;
        for (const b of this._bindings) {
            try { b.unbind(); } catch (_e) {}
        }
        this._bindings = [];
        try { this._user?.disconnectObject(this); } catch (_e) {}
        this._user = null;
        try { this._ctx?.settings?.disconnectObject(this); } catch (_e) {}
        super.destroy();
    }
});
