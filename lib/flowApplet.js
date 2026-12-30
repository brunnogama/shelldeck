// Applet ShellDeck Flow: compartilhamento contínuo de teclado e mouse entre PCs Fedora
// como se fossem monitores no mesmo computador (KVM nativo Wayland + Logitech MX Easy-Switch).
//
// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {switchRow} from './rows.js';

const EDGE_CHOICES = [
    {id: 'left', label: '← Esq'},
    {id: 'right', label: 'Dir →'},
    {id: 'top', label: '↑ Topo'},
    {id: 'bottom', label: '↓ Base'},
];

const MODE_CHOICES = [
    {id: 'kvm', label: 'KVM Rede (Padrão)'},
    {id: 'logitech', label: 'Logitech MX'},
];

function iconForLogitechKind(kind) {
    if (kind === 'mouse') return 'input-mouse-symbolic';
    if (kind === 'keyboard') return 'input-keyboard-symbolic';
    if (kind === 'camera') return 'camera-web-symbolic';
    return 'preferences-desktop-peripherals-symbolic';
}

export const FlowApplet = GObject.registerClass(
class FlowApplet extends Applet {
    _init(ctx, ext) {
        super._init('flow', 'ShellDeck Flow (Teclado & Mouse)');
        this._ctx = ctx;
        this._ext = ext;
        this._settings = ctx.settings;
        this._engine = global._shelldeck?.flow ?? null;
        this._destroyed = false;

        // Ícone + indicador compacto na barra superior
        this._barIcon = new St.Icon({
            icon_name: 'input-mouse-symbolic',
            icon_size: 15,
            style_class: 'system-status-icon',
        });
        this._iconBox.add_child(this._barIcon);

        this._barBadge = new St.Label({
            text: '',
            style_class: 'panel-status-text',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            style: 'font-size: 11px; font-weight: 700; margin-left: 3px;',
        });
        this._iconBox.add_child(this._barBadge);

        this.menu.box.add_style_class_name('meny-flow-menu');

        // Cartão Hero
        this._card = new MenuCard({
            iconName: 'input-mouse-symbolic',
            title: 'ShellDeck Flow',
            detail: 'KVM Wayland + Logitech MX',
            withSwitch: true,
        });
        this._card.connect('switch-clicked', () => {
            const next = !this._settings.get_boolean('flow-enabled');
            this._settings.set_boolean('flow-enabled', next);
            if (next)
                this._engine?.runHelper(['setup']);
        });
        this._card.addAction('view-refresh-symbolic', 'Buscar PCs na rede', () => {
            this._engine?.runHelper(['discover']);
        });
        this._card.addAction('preferences-system-symbolic', 'Ajustes do Flow', () => {
            this.menu.close(false);
            this._ctx.openPrefs?.();
        });
        this.menu.box.add_child(this._card);

        // Aviso de chave pareada (segurança HMAC-SHA256 obrigatória)
        this._keyWarnBtn = new St.Button({
            style_class: 'sd-flow-empty',
            label: '🔒 Defina a mesma chave pareada nos 2 PCs (clique para abrir Ajustes)',
            x_expand: true,
            can_focus: true,
            visible: false,
        });
        this._keyWarnBtn.connect('clicked', () => {
            this.menu.close(false);
            this._ctx.openPrefs?.();
        });
        this.menu.box.add_child(this._keyWarnBtn);

        // Seletor de Modo (KVM Rede vs Logitech MX Easy-Switch)
        this.menu.box.add_child(this._sectionTitle('MODO DE COMPARTILHAMENTO'));
        this._modeRow = new St.BoxLayout({style_class: 'sd-flow-seg-row', x_expand: true});
        this._modeBtns = new Map();
        for (const m of MODE_CHOICES) {
            const btn = new St.Button({
                style_class: 'sd-flow-seg-btn',
                label: m.label,
                x_expand: true,
                can_focus: true,
            });
            btn.connect('clicked', () => this._settings.set_string('flow-mode', m.id));
            this._modeBtns.set(m.id, btn);
            this._modeRow.add_child(btn);
        }
        this.menu.box.add_child(this._modeRow);

        // Posição do outro PC na mesa
        this.menu.box.add_child(this._sectionTitle('ONDE ESTÁ O OUTRO COMPUTADOR'));
        this._edgeRow = new St.BoxLayout({style_class: 'sd-flow-seg-row', x_expand: true});
        this._edgeBtns = new Map();
        for (const e of EDGE_CHOICES) {
            const btn = new St.Button({
                style_class: 'sd-flow-seg-btn',
                label: e.label,
                x_expand: true,
                can_focus: true,
            });
            btn.connect('clicked', () => this._settings.set_string('flow-edge', e.id));
            this._edgeBtns.set(e.id, btn);
            this._edgeRow.add_child(btn);
        }
        this.menu.box.add_child(this._edgeRow);

        // Computadores Fedora descobertos na rede
        this.menu.box.add_child(this._sectionTitle('COMPUTADORES NA REDE (SHELLDECK)'));
        this._peersBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-flow-list',
            x_expand: true,
        });
        this.menu.box.add_child(this._peersBox);

        // Botão de ação rápida: alternar foco agora
        this._switchNowBtn = new St.Button({
            style_class: 'sd-flow-primary-btn',
            label: 'Alternar para o outro computador agora',
            x_expand: true,
            can_focus: true,
        });
        this._switchNowBtn.connect('clicked', () => {
            this.menu.close(false);
            this._engine?.toggleSwitchNow();
        });
        this.menu.box.add_child(this._switchNowBtn);

        // Dispositivos Logitech detectados (MX Master 3, MX Keys, Brio 300...)
        this._logiTitle = this._sectionTitle('DISPOSITIVOS LOGITECH');
        this.menu.box.add_child(this._logiTitle);
        this._logiBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-flow-list',
            x_expand: true,
        });
        this.menu.box.add_child(this._logiBox);

        // Troca rápida de canal Easy-Switch (1 / 2 / 3)
        this._chanRow = new St.BoxLayout({style_class: 'sd-flow-seg-row', x_expand: true});
        for (const ch of [1, 2, 3]) {
            const btn = new St.Button({
                style_class: 'sd-flow-seg-btn',
                label: `Canal ${ch}`,
                x_expand: true,
                can_focus: true,
            });
            btn.connect('clicked', () => {
                this._engine?.runHelper(['switch-host', String(ch)]);
            });
            this._chanRow.add_child(btn);
        }
        this.menu.box.add_child(this._chanRow);

        // Opções rápidas
        this._clipRow = switchRow(
            'Sincronizar área de transferência',
            on => this._settings.set_boolean('flow-sync-clipboard', on),
            'Copia e cola texto ao atravessar a borda');
        this.menu.box.add_child(this._clipRow.actor);

        this._lockRow = switchRow(
            'Travar cursor nesta tela',
            on => this._settings.set_boolean('flow-edge-locked', on),
            'Pausa temporária do cruzamento de borda');
        this.menu.box.add_child(this._lockRow.actor);

        // Observa mudanças do FlowEngine e configurações
        this._unsubEngine = this._engine?.onStateChanged(st => this._render(st)) ?? null;
        this._settings.connectObject(
            'changed::flow-sync-clipboard', () => this._refresh(),
            'changed::flow-edge-locked', () => this._refresh(),
            'changed::flow-logitech-remote-channel', () => this._refresh(),
            this);

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._engine?.runHelper(['discover']);
                this._refresh();
            }
        });

        this._refresh();
    }

    _sectionTitle(text) {
        return new St.Label({
            text,
            style_class: 'sd-flow-section-title',
            x_expand: true,
        });
    }

    _refresh() {
        if (this._destroyed)
            return;
        if (!this._engine && global._shelldeck?.flow) {
            this._engine = global._shelldeck.flow;
            this._unsubEngine = this._engine.onStateChanged(st => this._render(st));
        }
        const st = this._engine ? this._engine.getState() : {
            enabled: this._settings.get_boolean('flow-enabled'),
            mode: this._settings.get_string('flow-mode') || 'kvm',
            edge: this._settings.get_string('flow-edge') || 'right',
            edgeLocked: this._settings.get_boolean('flow-edge-locked'),
            capturing: false,
            receiving: false,
            selectedPeer: null,
            status: {running: false, peers: [], logitech: []},
        };
        this._render(st);
    }

    _render(st) {
        if (this._destroyed)
            return;

        const enabled = Boolean(st.enabled);
        const mode = st.mode || 'kvm';
        const edge = st.edge || 'right';
        const peers = st.status?.peers ?? [];
        const logi = st.status?.logitech ?? [];
        const selected = st.selectedPeer;

        // Ícone e badge no painel superior
        this._barIcon.opacity = enabled ? 255 : 130;
        if (st.capturing && st.activeTarget) {
            this._barBadge.text = `→ ${st.activeTarget.name}`;
            this._barBadge.visible = true;
        } else if (st.receiving && st.receivingFrom) {
            this._barBadge.text = `← ${st.receivingFrom.name}`;
            this._barBadge.visible = true;
        } else if (enabled && st.edgeLocked) {
            this._barBadge.text = 'Travado';
            this._barBadge.visible = true;
        } else {
            this._barBadge.visible = false;
        }

        // Cartão Hero
        this._card.setSwitch(enabled);
        this._card.setActive(enabled);
        const hasKey = Boolean(st.hasKey);
        this._keyWarnBtn.visible = enabled && !hasKey;
        let detail = 'Desativado';
        if (enabled) {
            const modeLbl = mode === 'logitech' ? 'Logitech MX' : 'KVM Rede';
            if (!hasKey && mode === 'kvm')
                detail = 'Chave pareada pendente (abra Ajustes)';
            else if (st.capturing && st.activeTarget)
                detail = `Controlando ${st.activeTarget.name} (Ctrl+Alt+Esc volta)`;
            else if (st.receiving && st.receivingFrom)
                detail = `Recebendo controle de ${st.receivingFrom.name}`;
            else if (selected)
                detail = `${modeLbl} · Alvo: ${selected.name}`;
            else
                detail = `${modeLbl} · Buscando outro PC na LAN…`;
        }
        this._card.setDetail(detail);

        // Segmentos de modo e borda
        for (const [id, btn] of this._modeBtns) {
            if (id === mode)
                btn.add_style_pseudo_class('checked');
            else
                btn.remove_style_pseudo_class('checked');
        }
        for (const [id, btn] of this._edgeBtns) {
            if (id === edge)
                btn.add_style_pseudo_class('checked');
            else
                btn.remove_style_pseudo_class('checked');
        }

        // Lista de peers na rede
        this._peersBox.destroy_all_children();
        if (peers.length === 0) {
            const empty = new St.Label({
                text: 'Nenhum outro PC com ShellDeck Flow encontrado na rede.\nInstale/ative o ShellDeck no segundo Fedora.',
                style_class: 'sd-flow-empty',
                x_expand: true,
            });
            empty.clutter_text.line_wrap = true;
            this._peersBox.add_child(empty);
        } else {
            for (const p of peers) {
                const isSel = selected && selected.id === p.id;
                const row = new St.Button({
                    style_class: isSel ? 'sd-flow-peer-row selected' : 'sd-flow-peer-row',
                    x_expand: true,
                    can_focus: true,
                });
                const box = new St.BoxLayout({x_expand: true, style: 'spacing: 8px;'});
                box.add_child(new St.Icon({
                    icon_name: 'computer-symbolic',
                    icon_size: 16,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                const col = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                const nameLbl = new St.Label({
                    text: p.name,
                    style_class: 'sd-flow-peer-name',
                    x_expand: true,
                });
                nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                const subLbl = new St.Label({
                    text: `${p.ip} · ${p.os || 'Fedora'}`,
                    style_class: 'sd-flow-peer-sub',
                    x_expand: true,
                });
                col.add_child(nameLbl);
                col.add_child(subLbl);
                box.add_child(col);

                const badge = new St.Label({
                    text: isSel ? 'Ativo' : 'Usar',
                    style_class: isSel ? 'sd-flow-pill active' : 'sd-flow-pill',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                box.add_child(badge);
                row.set_child(box);
                row.connect('clicked', () => {
                    this._settings.set_string('flow-target-peer-id', p.id);
                    this._refresh();
                });
                this._peersBox.add_child(row);
            }
        }

        this._switchNowBtn.visible = enabled && ((Boolean(selected) && hasKey) || mode === 'logitech');
        if (st.capturing)
            this._switchNowBtn.label = 'Voltar foco para este PC';
        else if (selected)
            this._switchNowBtn.label = `Ir para ${selected.name} agora`;
        else
            this._switchNowBtn.label = `Trocar Logitech MX para Canal ${this._settings.get_int('flow-logitech-remote-channel')}`;

        // Lista de dispositivos Logitech
        this._logiBox.destroy_all_children();
        const hasLogi = logi.length > 0;
        this._logiTitle.visible = hasLogi;
        this._logiBox.visible = hasLogi;
        this._chanRow.visible = logi.some(d => d.can_switch_host);

        for (const d of logi) {
            const row = new St.BoxLayout({style_class: 'sd-flow-dev-row', x_expand: true});
            row.add_child(new St.Icon({
                icon_name: iconForLogitechKind(d.kind),
                icon_size: 15,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const name = new St.Label({
                text: d.name,
                style_class: 'sd-flow-dev-name',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(name);

            const parts = [];
            if (d.slot > 0)
                parts.push(`Slot ${d.slot}`);
            if (d.battery !== null && d.battery !== undefined)
                parts.push(`${d.charging ? '⚡' : ''}${d.battery}%`);
            else if (d.kind === 'camera')
                parts.push('USB');

            if (parts.length) {
                row.add_child(new St.Label({
                    text: parts.join(' · '),
                    style_class: 'sd-flow-dev-meta',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            this._logiBox.add_child(row);
        }

        // Switches rápidos
        this._clipRow.set(this._settings.get_boolean('flow-sync-clipboard'));
        this._lockRow.set(Boolean(st.edgeLocked));
    }

    destroy() {
        this._destroyed = true;
        this._unsubEngine?.();
        this._unsubEngine = null;
        this._settings?.disconnectObject(this);
        super.destroy();
    }
});
