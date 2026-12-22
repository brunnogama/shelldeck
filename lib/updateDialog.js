// Janela (estilo GNOME) de atualização do sistema: lista o que vai ser
// atualizado e, depois do OK, mostra o progresso com animação.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

import {UpdateTransaction, friendlyError} from './updates.js';

const REBOOT_HINT = /^(kernel|kernel-core|systemd|glibc|dbus-broker|linux-firmware|mesa-dri-drivers|gnome-shell)$/;

export const UpdateDialog = GObject.registerClass(
class UpdateDialog extends ModalDialog.ModalDialog {
    /**
     * @param {UpdateChecker} checker
     * @param {Gio.Icon|null} logo ícone mostrado (animado) durante a atualização
     */
    _init(checker, logo) {
        super._init({styleClass: 'meny-update-dialog', destroyOnClose: true});
        this._checker = checker;
        this._logo = logo;
        this._tx = null;
        this._showList();
    }

    // ---------------- 1) lista do que vai ser atualizado ----------------
    _showList() {
        this._reset();
        const pkgs = this._checker.packages;

        const content = new Dialog.MessageDialogContent({
            title: pkgs.length ? 'Atualizações disponíveis' : 'Sistema em dia',
            description: pkgs.length
                ? `${pkgs.length} pacote${pkgs.length > 1 ? 's' : ''} será${pkgs.length > 1 ? 'ão' : ''} atualizado${pkgs.length > 1 ? 's' : ''}. ` +
                  'O processo pede a sua senha e pode levar alguns minutos.'
                : 'Não há nada para atualizar agora.',
        });
        this.contentLayout.add_child(content);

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
            this.contentLayout.add_child(scroll);

            if (pkgs.some(p => REBOOT_HINT.test(p.name))) {
                this.contentLayout.add_child(new St.Label({
                    text: 'Inclui componentes centrais (kernel, systemd, gnome-shell…): reiniciar depois é recomendado.',
                    style_class: 'meny-update-hint',
                }));
            }
        }

        const buttons = [{label: 'Cancelar', action: () => this.close(), key: Clutter.KEY_Escape}];
        if (pkgs.length)
            buttons.push({label: 'Atualizar', action: () => this._start(), default: true});
        this.setButtons(buttons);
    }

    // ---------------- 2) progresso animado ----------------
    _buildProgressView() {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'meny-update-progress',
            x_expand: true,
        });
        this._icon = new St.Icon({
            icon_size: 72,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'meny-update-logo',
        });
        if (this._logo)
            this._icon.gicon = this._logo;
        else
            this._icon.icon_name = 'software-update-available-symbolic';
        box.add_child(this._icon);
        this._pulse(true);

        this._title = new St.Label({
            text: 'Preparando a atualização…',
            style_class: 'meny-update-title',
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._title);

        // barra de progresso: trilho + preenchimento animado
        this._track = new St.Widget({style_class: 'meny-update-track', x_expand: true, height: 8});
        this._fill = new St.Widget({style_class: 'meny-update-fill', height: 8, width: 0});
        this._track.add_child(this._fill);
        box.add_child(this._track);

        this._status = new St.Label({
            text: '',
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
            opacity: 110,
            duration: 900,
            mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            repeatCount: -1,
            autoReverse: true,
        });
    }

    _setProgress(fraction, text) {
        const f = Math.max(0, Math.min(1, fraction));
        const width = Math.round(this._track.width * f);
        this._fill.remove_all_transitions();
        this._fill.ease({width, duration: 350, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._percent.text = `${Math.round(f * 100)}%`;
        if (text)
            this._status.text = text;
    }

    _reset() {
        this.contentLayout.destroy_all_children();
        this._icon = this._track = this._fill = null;
    }

    async _start() {
        this._reset();
        this.contentLayout.add_child(this._buildProgressView());
        this.setButtons([{label: 'Cancelar', action: () => this._tx?.cancel(), key: Clutter.KEY_Escape}]);

        this._tx = new UpdateTransaction();
        const titles = {
            autorizando: 'Aguardando a senha de administrador…',
            metadados: 'Lendo os repositórios…',
            resolvendo: 'Calculando as atualizações…',
            baixando: 'Baixando os pacotes…',
            verificando: 'Verificando os pacotes…',
            instalando: 'Instalando as atualizações…',
        };
        this._tx.connect('phase', (_t, phase) => {
            this._title.text = titles[phase] ?? 'Atualizando…';
            if (phase === 'instalando')
                this.setButtons([]); // não dá para cancelar no meio da instalação
        });
        this._tx.connect('progress', (_t, fraction, text) => this._setProgress(fraction, text));

        try {
            await this._tx.run();
            this._done(true);
        } catch (e) {
            console.error(`[meny] atualização: ${e.message}`);
            this._done(false, friendlyError(e.message));
        }
    }

    // ---------------- 3) resultado ----------------
    _done(ok, message = '') {
        this._pulse(false);
        this._checker.check(true).catch(() => {});
        this._reset();
        const needsReboot = ok && this._checker.packages.some(p => REBOOT_HINT.test(p.name));
        this.contentLayout.add_child(new Dialog.MessageDialogContent({
            title: ok ? 'Atualização concluída' : 'Não foi possível atualizar',
            description: ok
                ? (needsReboot ? 'Tudo certo. Reinicie o computador para usar os componentes novos.' : 'Tudo certo: o sistema está atualizado.')
                : (message === 'Cancelado' ? 'A atualização foi cancelada.' : message),
        }));
        const buttons = [{label: 'Fechar', action: () => this.close(), key: Clutter.KEY_Escape, default: !needsReboot}];
        if (needsReboot) {
            buttons.push({
                label: 'Reiniciar agora',
                default: true,
                action: () => {
                    Gio.Subprocess.new(['gnome-session-quit', '--reboot'], Gio.SubprocessFlags.NONE);
                    this.close();
                },
            });
        }
        this.setButtons(buttons);
    }

    // Só para testes visuais: percorre as etapas sem tocar no sistema.
    simulate() {
        this._reset();
        this.contentLayout.add_child(this._buildProgressView());
        this.setButtons([{label: 'Cancelar', action: () => this.close()}]);
        const steps = [
            ['Lendo os repositórios…', 0.02, ''], ['Calculando as atualizações…', 0.06, ''],
            ['Baixando os pacotes…', 0.2, 'Baixando… 120 de 640 MB'], ['Baixando os pacotes…', 0.4, 'Baixando… 520 de 640 MB'],
            ['Verificando os pacotes…', 0.48, ''], ['Instalando as atualizações…', 0.7, 'Instalando kernel-core-6.20.1'],
            ['Instalando as atualizações…', 0.95, 'Instalando glibc-2.43'],
        ];
        let i = 0;
        const tick = () => {
            if (!this._icon || i >= steps.length)
                return GLib.SOURCE_REMOVE;
            const [t, f, s] = steps[i++];
            this._title.text = t;
            this._setProgress(f, s);
            return GLib.SOURCE_CONTINUE;
        };
        this._simId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 900, tick);
        tick();
    }

    close() {
        if (this._simId)
            GLib.source_remove(this._simId);
        this._simId = 0;
        this._icon?.remove_all_transitions();
        super.close();
    }
});
