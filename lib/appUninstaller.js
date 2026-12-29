// Desinstalador Fácil de Aplicativos (incorpora shell-easy-uninstaller@lsantiagoba):
// - Detecta automaticamente RPM/DNF (Fedora), Flatpak (usuário ou sistema), Snap, APT ou .desktop local.
// - Janela flutuante no padrão gnome-blur do ShellDeck (RoundedBlur):
//   1. Tela de confirmação + senha de administrador (quando necessário).
//   2. Animação suave de progresso em tempo real acompanhando a desinstalação.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';

const DEC = new TextDecoder();
const ENC = new TextEncoder();

let _activeDialog = null;

function runCmdCapture(argv) {
    return new Promise(resolve => {
        try {
            const proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, out, err] = p.communicate_utf8_finish(res);
                    resolve({
                        ok: p.get_successful(),
                        status: p.get_exit_status(),
                        stdout: (out || '').trim(),
                        stderr: (err || '').trim(),
                    });
                } catch (e) {
                    resolve({ok: false, status: -1, stdout: '', stderr: e.message || ''});
                }
            });
        } catch (e) {
            resolve({ok: false, status: -1, stdout: '', stderr: e.message || ''});
        }
    });
}

function readExecLine(desktopPath) {
    try {
        const [ok, bytes] = GLib.file_get_contents(desktopPath);
        if (!ok) return '';
        const text = DEC.decode(bytes);
        const m = text.match(/^Exec=(.+)$/m);
        return m ? m[1].trim() : '';
    } catch (_e) {
        return '';
    }
}

async function detectPackageInfo(app) {
    const appInfo = app?.get_app_info?.();
    const desktopPath = appInfo?.get_filename?.() || '';
    const appId = (app?.get_id?.() || '').replace(/\.desktop$/, '');
    const execLine = desktopPath ? readExecLine(desktopPath) : '';

    // 1. Flatpak (apenas apps exportados oficialmente pelo Flatpak — nunca web apps em ~/.local/share/applications/)
    const userAppsDir = GLib.build_filenamev([GLib.get_user_data_dir(), 'applications']);
    const isUserShortcut = Boolean(desktopPath && desktopPath.startsWith(userAppsDir));
    const isFlatpakExport = Boolean(desktopPath && desktopPath.includes('/flatpak/'));
    const flatpakMatch = !isUserShortcut
        ? execLine.match(/flatpak\s+run\b[^\n]*?\b([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2,})/)
        : null;
    if (isFlatpakExport || flatpakMatch) {
        const refId = flatpakMatch?.[1] || appId;
        const isUser = desktopPath.includes('/.local/share/flatpak/') || desktopPath.startsWith(GLib.get_home_dir());
        return {
            kind: 'flatpak',
            badge: isUser ? 'Flatpak (usuário)' : 'Flatpak',
            pkgName: refId,
            needsRoot: !isUser,
            argv: ['flatpak', 'uninstall', '-y', '--noninteractive', ...(isUser ? ['--user'] : ['--system']), refId],
        };
    }

    // 2. Snap
    if (desktopPath.includes('/var/lib/snapd/') || desktopPath.includes('/snap/')) {
        const base = GLib.path_get_basename(desktopPath).replace(/\.desktop$/, '');
        const snapName = base.split('_')[0] || appId;
        return {
            kind: 'snap',
            badge: 'Snap',
            pkgName: snapName,
            needsRoot: true,
            argv: ['snap', 'remove', snapName],
        };
    }

    // 3. RPM / DNF (Fedora / RHEL)
    if (desktopPath && GLib.find_program_in_path('rpm')) {
        const r = await runCmdCapture(['rpm', '-qf', '--qf', '%{NAME}\n', desktopPath]);
        if (r.ok && r.stdout && !r.stdout.includes('is not owned')) {
            const pkg = r.stdout.split('\n')[0].trim();
            const dnfBin = GLib.find_program_in_path('dnf5') || GLib.find_program_in_path('dnf') || 'dnf';
            let extraDeps = [];
            let previewFailed = true;
            try {
                const txRes = await runCmdCapture(['env', 'LC_ALL=C', dnfBin, '-C', 'remove', '--assumeno', pkg]);
                const text = `${txRes.stdout}\n${txRes.stderr}`;
                let inRem = false;
                let sawSection = false;
                const found = new Set();
                for (const line of text.split('\n')) {
                    const trimmed = line.trim();
                    if (/^Removing(\s+dependent packages|\s+unused dependencies)?:/i.test(trimmed)) {
                        inRem = true;
                        sawSection = true;
                        continue;
                    }
                    if (/^Transaction Summary/i.test(trimmed)) {
                        sawSection = true;
                        inRem = false;
                        continue;
                    }
                    if (inRem) {
                        if (!trimmed || /^Operation aborted/i.test(trimmed) || /^=+/.test(trimmed)) {
                            inRem = false;
                            continue;
                        }
                        if (/^\s+/.test(line)) {
                            const name = trimmed.split(/\s+/)[0];
                            if (name && name !== pkg && !/^Package$/i.test(name))
                                found.add(name);
                        }
                    }
                }
                extraDeps = [...found];
                previewFailed = !sawSection;
            } catch (_e) {
                previewFailed = true;
            }
            return {
                kind: 'rpm',
                badge: 'RPM / DNF',
                pkgName: pkg,
                extraDeps,
                previewFailed,
                needsRoot: true,
                argv: [dnfBin, 'remove', '-y', pkg],
            };
        }
    }

    // 4. DEB / APT (fallback)
    if (desktopPath && GLib.find_program_in_path('dpkg')) {
        const r = await runCmdCapture(['dpkg', '-S', desktopPath]);
        if (r.ok && r.stdout.includes(':')) {
            const pkg = r.stdout.split(':')[0].trim();
            return {
                kind: 'apt',
                badge: 'APT',
                pkgName: pkg,
                needsRoot: true,
                argv: ['apt-get', 'remove', '-y', pkg],
            };
        }
    }

    // 5. Atalho .desktop local do usuário
    const userApps = GLib.build_filenamev([GLib.get_user_data_dir(), 'applications']);
    if (desktopPath && desktopPath.startsWith(userApps)) {
        const base = GLib.path_get_basename(desktopPath);
        const shadowsSystem = GLib.file_test(`/usr/share/applications/${base}`, GLib.FileTest.EXISTS);
        return {
            kind: 'local',
            badge: shadowsSystem ? 'Atalho personalizado' : 'Atalho local',
            pkgName: base,
            desktopPath,
            shadowsSystem,
            needsRoot: false,
            argv: null,
        };
    }

    return {
        kind: 'unknown',
        badge: 'Desconhecido',
        pkgName: appId || 'aplicativo',
        desktopPath,
        needsRoot: false,
        argv: null,
    };
}

function verifySudoPassword(password) {
    return new Promise(resolve => {
        try {
            const proc = Gio.Subprocess.new(
                ['sudo', '-S', '-k', '-p', '', '-v'],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_async(GLib.Bytes.new(ENC.encode(`${password}\n`)), null, (p, res) => {
                try {
                    const [, , errBytes] = p.communicate_finish(res);
                    const errText = errBytes ? DEC.decode(errBytes.get_data() || new Uint8Array()).trim() : '';
                    resolve({ok: p.get_successful(), stderr: errText});
                } catch (e) {
                    resolve({ok: false, stderr: e.message || ''});
                }
            });
        } catch (e) {
            resolve({ok: false, stderr: e.message || ''});
        }
    });
}

export class AppUninstallerDialog {
    constructor(app, onSuccess = null) {
        this._app = app;
        this._appName = app?.get_name?.() || app?.get_id?.() || 'Aplicativo';
        this._onSuccess = onSuccess;
        this._destroyed = false;
        this._running = false;
        this._pkgInfo = null;
        this._proc = null;
        this._grab = null;
        this._simId = 0;
        this._autoCloseId = 0;
        this._pulseId = 0;
        this._fraction = 0;
        this._blur = null;
        this._wrap = null;
        this._backdrop = null;
        this._stageKeyId = 0;
        this._sessionModeId = 0;
    }

    async open() {
        if (Main.sessionMode.isLocked)
            return;
        if (_activeDialog) {
            try { _activeDialog.destroy(); } catch (_e) {}
        }
        _activeDialog = this;
        this._buildShell();
        this._showLoading();
        this._positionAndShow();

        const info = await detectPackageInfo(this._app);
        if (this._destroyed) return;
        this._pkgInfo = info;
        if (info.kind === 'unknown')
            this._showUnsupported();
        else
            this._showAuthPhase();
    }

    _buildShell() {
        // Backdrop sutil para cliques fora fecharem (quando não estiver desinstalando)
        this._backdrop = new St.Widget({
            style_class: 'sd-uninst-backdrop',
            reactive: true,
            visible: false,
        });
        this._backdrop.connect('button-press-event', () => {
            if (!this._running)
                this.destroy();
            return Clutter.EVENT_STOP;
        });
        Main.layoutManager.addTopChrome(this._backdrop, {affectsStruts: false, trackFullscreen: false});

        this._wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-uninst-win',
            reactive: true,
            visible: false,
        });

        const hdr = new St.BoxLayout({style_class: 'sd-uninst-hdr', x_expand: true});
        hdr.add_child(new St.Icon({
            icon_name: 'user-trash-symbolic',
            icon_size: 16,
            style: 'color: #ff6961;',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        hdr.add_child(new St.Label({
            text: 'Desinstalar aplicativo',
            style_class: 'sd-uninst-hdr-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._closeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            accessible_name: 'Fechar',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        this._closeBtn.connect('clicked', () => {
            if (!this._running)
                this.destroy();
        });
        hdr.add_child(this._closeBtn);
        this._wrap.add_child(hdr);

        this._body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-uninst-body',
            x_expand: true,
        });
        this._wrap.add_child(this._body);

        Main.layoutManager.addTopChrome(this._wrap, {affectsStruts: false, trackFullscreen: false});

        try {
            this._blur = new RoundedBlur(this._wrap, 20, {blurRadius: 34, brightness: 0.84});
        } catch (_e) {}

        this._wrap.connect('notify::allocation', () => this._syncBlur());

        try {
            this._grab = Main.pushModal(this._wrap, {actionMode: Main.ActionMode?.POPUP ?? 0});
        } catch (_e) {
            this._grab = null;
        }
        this._sessionModeId = Main.sessionMode.connect('updated', () => {
            if (this._destroyed) return;
            if (Main.sessionMode.isLocked) {
                if (!this._running) {
                    this.destroy();
                    return;
                }
                // Durante desinstalação em andamento: apenas oculta a UI e libera modal sem matar o processo/pipes
                if (this._grab) {
                    try { Main.popModal(this._grab); } catch (_e) {}
                    this._grab = null;
                }
                if (this._backdrop) this._backdrop.visible = false;
                if (this._wrap) this._wrap.visible = false;
                if (this._blur?._root) this._blur._root.visible = false;
            } else if (this._wrap && !this._wrap.visible) {
                if (this._backdrop) this._backdrop.visible = true;
                this._wrap.visible = true;
                if (this._blur?._root) this._blur._root.visible = true;
                this._syncBlur();
                if (!this._grab) {
                    try {
                        this._grab = Main.pushModal(this._wrap, {actionMode: Main.ActionMode?.POPUP ?? 0});
                    } catch (_e) {
                        this._grab = null;
                    }
                }
            }
        });
        this._stageKeyId = global.stage.connect('key-press-event', (_a, ev) => {
            if (this._destroyed) return Clutter.EVENT_PROPAGATE;
            if (ev.get_key_symbol() === Clutter.KEY_Escape && !this._running) {
                this.destroy();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _syncBlur() {
        if (!this._blur || !this._wrap?.get_stage()) return;
        const [x, y] = this._wrap.get_position();
        const [w, h] = this._wrap.get_size();
        if (w > 0 && h > 0)
            this._blur.layout(x, y, w, h);
    }

    _positionAndShow() {
        const mon = Main.layoutManager.primaryMonitor;
        if (mon) {
            this._backdrop.set_position(mon.x, mon.y);
            this._backdrop.set_size(mon.width, mon.height);
        }
        this._backdrop.visible = true;
        this._wrap.visible = true;
        this._centerWrap();

        this._wrap.set({opacity: 0, scale_x: 0.94, scale_y: 0.94});
        this._wrap.set_pivot_point(0.5, 0.5);
        this._wrap.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 180,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => this._syncBlur(),
        });
    }

    _centerWrap() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon || !this._wrap) return;
        const [, natW] = this._wrap.get_preferred_width(-1);
        const [, natH] = this._wrap.get_preferred_height(natW);
        const w = Math.max(380, Math.min(440, natW));
        const h = Math.max(180, natH);
        this._wrap.set_width(w);
        this._wrap.set_position(
            Math.round(mon.x + (mon.width - w) / 2),
            Math.round(mon.y + (mon.height - h) / 2)
        );
        this._syncBlur();
    }

    _makeAppHeader() {
        const row = new St.BoxLayout({style_class: 'sd-uninst-app-row', x_expand: true});
        const iconBin = new St.Bin({style_class: 'sd-uninst-icon-bin', y_align: Clutter.ActorAlign.CENTER});
        try {
            iconBin.set_child(this._app.create_icon_texture(44));
        } catch (_e) {
            iconBin.set_child(new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 40}));
        }
        this._appIconBin = iconBin;
        row.add_child(iconBin);

        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 3px;',
        });
        const nameLbl = new St.Label({text: this._appName, style_class: 'sd-uninst-app-name'});
        nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(nameLbl);

        if (this._pkgInfo) {
            const metaRow = new St.BoxLayout({style: 'spacing: 6px;'});
            metaRow.add_child(new St.Label({
                text: this._pkgInfo.badge,
                style_class: 'sd-uninst-badge',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const pkgLbl = new St.Label({
                text: this._pkgInfo.pkgName,
                style_class: 'sd-uninst-pkg',
                y_align: Clutter.ActorAlign.CENTER,
                x_expand: true,
            });
            pkgLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            metaRow.add_child(pkgLbl);
            col.add_child(metaRow);
        }
        row.add_child(col);
        return row;
    }

    _showLoading() {
        this._body.destroy_all_children();
        this._body.add_child(this._makeAppHeader());
        this._body.add_child(new St.Label({
            text: 'Identificando pacote instalado…',
            style_class: 'sd-uninst-sub',
        }));
    }

    _showUnsupported() {
        this._body.destroy_all_children();
        this._body.add_child(this._makeAppHeader());
        const msg = new St.Label({
            text: 'Não foi possível identificar o gerenciador de pacotes deste aplicativo (RPM, Flatpak, Snap ou APT).',
            style_class: 'sd-uninst-sub',
        });
        msg.clutter_text.line_wrap = true;
        this._body.add_child(msg);

        const btns = new St.BoxLayout({style_class: 'sd-uninst-btns', x_expand: true, x_align: Clutter.ActorAlign.END});
        const okBtn = new St.Button({label: 'Fechar', style_class: 'button sd-uninst-btn', can_focus: true});
        okBtn.connect('clicked', () => this.destroy());
        btns.add_child(okBtn);
        this._body.add_child(btns);
        this._centerWrap();
    }

    _showAuthPhase() {
        this._body.destroy_all_children();
        this._body.add_child(this._makeAppHeader());

        let infoTxt = this._pkgInfo.needsRoot
            ? 'Digite sua senha de administrador para remover este aplicativo do sistema.'
            : (this._pkgInfo.kind === 'local'
                ? (this._pkgInfo.shadowsSystem
                    ? 'Atenção: este é apenas um atalho local personalizado. O pacote do sistema continuará instalado.'
                    : 'Este aplicativo é um atalho local do usuário. Confirme para removê-lo.')
                : 'Este aplicativo Flatpak está instalado apenas para o seu usuário. Confirme para desinstalar.');
        if (this._pkgInfo.previewFailed) {
            infoTxt = `⚠ Não foi possível simular a remoção do pacote "${this._pkgInfo.pkgName}" via DNF. Por segurança, a desinstalação direta foi bloqueada — use o terminal (sudo dnf remove ${this._pkgInfo.pkgName}) para conferir a transação.`;
        } else if (this._pkgInfo.extraDeps?.length) {
            const sample = this._pkgInfo.extraDeps.slice(0, 6).join(', ');
            const more = this._pkgInfo.extraDeps.length > 6 ? ` (+${this._pkgInfo.extraDeps.length - 6})` : '';
            infoTxt += `\n\n⚠ Atenção: remover "${this._pkgInfo.pkgName}" também pode afetar ${this._pkgInfo.extraDeps.length} pacote(s) dependente(s): ${sample}${more}.`;
        }
        const desc = new St.Label({text: infoTxt, style_class: 'sd-uninst-sub'});
        desc.clutter_text.line_wrap = true;
        this._body.add_child(desc);

        this._passEntry = null;
        if (this._pkgInfo.needsRoot && !this._pkgInfo.previewFailed) {
            this._passEntry = new St.PasswordEntry({
                style_class: 'sd-uninst-entry',
                hint_text: 'Senha de administrador…',
                can_focus: true,
                x_expand: true,
            });
            this._body.add_child(this._passEntry);
        }

        this._errLbl = new St.Label({
            text: '',
            style_class: 'sd-uninst-err',
            visible: false,
        });
        this._errLbl.clutter_text.line_wrap = true;
        this._body.add_child(this._errLbl);

        const btns = new St.BoxLayout({style_class: 'sd-uninst-btns', x_expand: true, x_align: Clutter.ActorAlign.END});
        const cancelBtn = new St.Button({
            label: 'Cancelar',
            style_class: 'button sd-uninst-btn',
            can_focus: true,
        });
        cancelBtn.connect('clicked', () => this.destroy());

        this._submitBtn = new St.Button({
            label: 'Desinstalar',
            style_class: 'button sd-uninst-btn sd-uninst-btn-danger',
            can_focus: !this._pkgInfo.previewFailed,
            reactive: !this._pkgInfo.previewFailed,
            opacity: this._pkgInfo.previewFailed ? 110 : 255,
        });

        const doSubmit = () => this._handleConfirm();
        this._submitBtn.connect('clicked', doSubmit);
        if (this._passEntry) {
            this._passEntry.clutter_text.connect('activate', doSubmit);
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                if (!this._destroyed)
                    this._passEntry?.grab_key_focus?.();
                return GLib.SOURCE_REMOVE;
            });
        }

        btns.add_child(cancelBtn);
        btns.add_child(this._submitBtn);
        this._body.add_child(btns);
        this._centerWrap();
    }

    _shakeEntry() {
        if (!this._passEntry) return;
        this._passEntry.ease({
            translation_x: -8,
            duration: 55,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (this._destroyed || !this._passEntry) return;
                this._passEntry.ease({
                    translation_x: 8,
                    duration: 55,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => {
                        if (this._destroyed || !this._passEntry) return;
                        this._passEntry.ease({
                            translation_x: 0,
                            duration: 55,
                            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        });
                    },
                });
            },
        });
    }

    async _handleConfirm() {
        if (this._running || this._destroyed) return;
        let password = '';
        if (this._pkgInfo.needsRoot) {
            password = this._passEntry?.get_text?.() ?? '';
            if (!password) {
                this._errLbl.text = 'Informe sua senha para continuar.';
                this._errLbl.visible = true;
                this._shakeEntry();
                this._passEntry?.grab_key_focus?.();
                this._centerWrap();
                return;
            }
            this._submitBtn.reactive = false;
            this._submitBtn.label = 'Verificando…';
            this._errLbl.visible = false;

            const check = await verifySudoPassword(password);
            if (this._destroyed) return;
            if (!check.ok) {
                this._submitBtn.reactive = true;
                this._submitBtn.label = 'Desinstalar';
                this._errLbl.text = 'Senha incorreta. Tente novamente.';
                this._errLbl.visible = true;
                if (this._passEntry) {
                    this._passEntry.set_text('');
                    this._passEntry.grab_key_focus?.();
                }
                this._shakeEntry();
                this._centerWrap();
                return;
            }
        }

        this._startUninstall(password);
    }

    _showProgressPhase() {
        this._body.destroy_all_children();
        this._body.add_child(this._makeAppHeader());

        const statusRow = new St.BoxLayout({x_expand: true, style: 'spacing: 8px;'});
        this._statusLbl = new St.Label({
            text: `Preparando remoção de ${this._appName}…`,
            style_class: 'sd-uninst-status',
            x_expand: true,
        });
        this._statusLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._pctLbl = new St.Label({
            text: '5%',
            style_class: 'sd-uninst-pct',
        });
        statusRow.add_child(this._statusLbl);
        statusRow.add_child(this._pctLbl);
        this._body.add_child(statusRow);

        this._track = new St.Widget({
            style_class: 'sd-uninst-track',
            x_expand: true,
            clip_to_allocation: true,
        });
        this._fill = new St.Widget({
            style_class: 'sd-uninst-fill',
            width: 18,
        });
        this._track.add_child(this._fill);
        this._body.add_child(this._track);

        this._footerBox = new St.BoxLayout({
            style_class: 'sd-uninst-btns',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            visible: false,
        });
        this._body.add_child(this._footerBox);
        this._centerWrap();

        this._setProgress(0.06);
        this._startPulse();
        this._startProgressTicker();
    }

    _setProgress(frac) {
        const clamped = Math.max(0, Math.min(1, frac));
        if (clamped < this._fraction && clamped < 1) return;
        this._fraction = clamped;
        if (this._pctLbl)
            this._pctLbl.text = `${Math.round(clamped * 100)}%`;
        if (this._track && this._fill) {
            const trackW = Math.max(this._track.width || 340, 260);
            const targetW = Math.max(12, Math.round(trackW * clamped));
            this._fill.ease({
                width: targetW,
                duration: 240,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    _startPulse() {
        if (this._pulseId) return;
        let dim = false;
        this._pulseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
            if (this._destroyed || !this._running || !this._appIconBin) {
                this._pulseId = 0;
                return GLib.SOURCE_REMOVE;
            }
            dim = !dim;
            this._appIconBin.ease({
                opacity: dim ? 150 : 255,
                scale_x: dim ? 0.92 : 1.0,
                scale_y: dim ? 0.92 : 1.0,
                duration: 650,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            });
            return GLib.SOURCE_CONTINUE;
        });
    }

    _startProgressTicker() {
        if (this._simId) return;
        this._simId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 320, () => {
            if (this._destroyed || !this._running) {
                this._simId = 0;
                return GLib.SOURCE_REMOVE;
            }
            // Avança suavemente até 92% enquanto o gerenciador trabalha em segundo plano
            if (this._fraction < 0.92) {
                const step = (0.93 - this._fraction) * 0.09;
                this._setProgress(Math.min(0.92, this._fraction + Math.max(0.008, step)));
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _parseLineProgress(line) {
        if (!line || this._destroyed) return;
        const low = line.toLowerCase();
        const pctM = line.match(/(\d{1,3})%/);
        if (pctM) {
            const p = Math.min(95, Math.max(5, parseInt(pctM[1], 10)));
            this._setProgress(p / 100);
        }
        if (/resolving|resolvendo|dependencies|depend/.test(low)) {
            this._statusLbl.text = 'Resolvendo dependências…';
            this._setProgress(0.24);
        } else if (/removing|erasing|removendo|apagando|uninstalling|desinstalando/.test(low)) {
            this._statusLbl.text = `Removendo ${this._pkgInfo.pkgName}…`;
            this._setProgress(0.55);
        } else if (/cleanup|limpando|running scriptlet|executando|verifying|verificando/.test(low)) {
            this._statusLbl.text = 'Limpando arquivos e metadados…';
            this._setProgress(0.82);
        }
    }

    async _startUninstall(password) {
        this._running = true;
        if (this._closeBtn) this._closeBtn.visible = false;
        this._showProgressPhase();

        // Caso especial: atalho local .desktop
        if (this._pkgInfo.kind === 'local' && this._pkgInfo.desktopPath) {
            try {
                this._statusLbl.text = 'Removendo atalho local…';
                this._setProgress(0.6);
                const f = Gio.File.new_for_path(this._pkgInfo.desktopPath);
                f.delete(null);
                this._finish(true, `${this._appName} removido com sucesso!`);
            } catch (e) {
                this._finish(false, e.message || 'Falha ao remover atalho local.');
            }
            return;
        }

        const argv = this._pkgInfo.needsRoot
            ? ['sudo', '-S', '-p', '', ...this._pkgInfo.argv]
            : this._pkgInfo.argv;

        try {
            const flags = Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_PIPE |
                (this._pkgInfo.needsRoot ? Gio.SubprocessFlags.STDIN_PIPE : Gio.SubprocessFlags.NONE);
            this._proc = Gio.Subprocess.new(argv, flags);

            if (this._pkgInfo.needsRoot && password) {
                const stdin = this._proc.get_stdin_pipe();
                try {
                    stdin.write_all(ENC.encode(`${password}\n`), null);
                    stdin.close(null);
                } catch (_e) {}
            }

            const readStream = (stream, errBucket) => {
                if (!stream) return;
                const data = new Gio.DataInputStream({base_stream: stream});
                const loop = () => {
                    data.read_line_async(GLib.PRIORITY_DEFAULT, null, (s, res) => {
                        try {
                            const [bytes] = s.read_line_finish(res);
                            if (bytes === null) return;
                            const line = DEC.decode(bytes).trim();
                            if (line) {
                                this._parseLineProgress(line);
                                if (errBucket) errBucket.push(line);
                            }
                            if (!this._destroyed)
                                loop();
                        } catch (_e) {}
                    });
                };
                loop();
            };

            const stderrLines = [];
            readStream(this._proc.get_stdout_pipe(), null);
            readStream(this._proc.get_stderr_pipe(), stderrLines);

            this._proc.wait_check_async(null, (p, res) => {
                if (this._destroyed) return;
                try {
                    p.wait_check_finish(res);
                    this._finish(true, `${this._appName} desinstalado com sucesso!`);
                } catch (_e) {
                    const lastErr = stderrLines.filter(Boolean).slice(-2).join(' · ');
                    this._finish(false, lastErr || 'Não foi possível concluir a desinstalação.');
                }
            });
        } catch (e) {
            this._finish(false, e.message || 'Falha ao iniciar o desinstalador.');
        }
    }

    _finish(ok, message) {
        if (this._destroyed) return;
        this._running = false;
        this._proc = null;
        if (this._simId) {
            GLib.source_remove(this._simId);
            this._simId = 0;
        }
        if (this._pulseId) {
            GLib.source_remove(this._pulseId);
            this._pulseId = 0;
        }
        if (this._appIconBin)
            this._appIconBin.set({opacity: 255, scale_x: 1, scale_y: 1});
        if (this._closeBtn)
            this._closeBtn.visible = true;

        this._setProgress(ok ? 1 : this._fraction);
        if (this._fill)
            this._fill.add_style_class_name(ok ? 'sd-uninst-fill-ok' : 'sd-uninst-fill-err');
        if (this._statusLbl)
            this._statusLbl.text = message;
        if (this._pctLbl)
            this._pctLbl.text = ok ? '100%' : 'Erro';

        this._footerBox.destroy_all_children();
        const closeBtn = new St.Button({
            label: 'Fechar',
            style_class: `button sd-uninst-btn${ok ? ' sd-uninst-btn-ok' : ''}`,
            can_focus: true,
        });
        closeBtn.connect('clicked', () => this.destroy());
        this._footerBox.add_child(closeBtn);
        this._footerBox.visible = true;
        this._centerWrap();

        if (ok) {
            try { this._onSuccess?.(); } catch (_e) {}
            this._autoCloseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2800, () => {
                this._autoCloseId = 0;
                this.destroy();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        if (_activeDialog === this)
            _activeDialog = null;

        for (const idProp of ['_simId', '_autoCloseId', '_pulseId']) {
            if (this[idProp]) {
                GLib.source_remove(this[idProp]);
                this[idProp] = 0;
            }
        }
        if (this._sessionModeId) {
            try { Main.sessionMode.disconnect(this._sessionModeId); } catch (_e) {}
            this._sessionModeId = 0;
        }
        if (this._stageKeyId) {
            try { global.stage.disconnect(this._stageKeyId); } catch (_e) {}
            this._stageKeyId = 0;
        }
        if (this._grab) {
            try { Main.popModal(this._grab); } catch (_e) {}
            this._grab = null;
        }
        try { this._blur?.destroy(); } catch (_e) {}
        this._blur = null;
        try { this._wrap?.destroy(); } catch (_e) {}
        this._wrap = null;
        try { this._backdrop?.destroy(); } catch (_e) {}
        this._backdrop = null;
    }
}

export function openAppUninstaller(app, onSuccess = null) {
    const dlg = new AppUninstallerDialog(app, onSuccess);
    dlg.open().catch(e => {
        console.error(`[meny] appUninstaller: ${e.message}`);
        dlg.destroy();
    });
    return dlg;
}

export function destroyActiveUninstaller() {
    if (_activeDialog) {
        try { _activeDialog.destroy(); } catch (_e) {}
        _activeDialog = null;
    }
}
