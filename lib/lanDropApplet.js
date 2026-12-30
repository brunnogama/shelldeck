// Applet LAN Drop (Fedora ↔ Fedora): descoberta automática na rede local,
// envio de qualquer arquivo/pasta por clique, drag-and-drop no ícone ou menu de contexto do Nautilus.
// Motor em segundo plano: lib/shelldeck_drop.py (monitora ~/.cache/shelldeck/drop/status.json via Gio.FileMonitor).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {switchRow} from './rows.js';

const PORTAL_BUS = 'org.freedesktop.portal.Desktop';
const PORTAL_PATH = '/org/freedesktop/portal/desktop';
const PORTAL_FC_IFACE = 'org.freedesktop.portal.FileChooser';
const PORTAL_REQ_IFACE = 'org.freedesktop.portal.Request';

function fmtSize(b) {
    if (!Number.isFinite(b) || b < 0)
        return '0 B';
    if (b < 1024)
        return `${Math.round(b)} B`;
    if (b < 1048576)
        return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1073741824)
        return `${(b / 1048576).toFixed(1)} MB`;
    return `${(b / 1073741824).toFixed(2)} GB`;
}

function formatAgo(ts) {
    if (!ts)
        return '';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - Math.floor(ts));
    if (diff < 60)
        return 'agora';
    if (diff < 3600)
        return `há ${Math.floor(diff / 60)} min`;
    if (diff < 86400)
        return `há ${Math.floor(diff / 3600)} h`;
    return `há ${Math.floor(diff / 86400)} d`;
}

export const LanDropApplet = GObject.registerClass(
class LanDropApplet extends Applet {
    _init(ctx, ext) {
        super._init('landrop', 'Transferência LAN');
        this._ctx = ctx;
        this._ext = ext;
        this._settings = ctx.settings;
        this._destroyed = false;
        this._status = {};
        this._lastRecentId = null;
        this._liveTaskIds = new Set();
        this._hasPendingPill = false;
        this._pendingNotifs = new Map();
        this._helperPath = ctx.extensionDir.get_child('lib').get_child('shelldeck_drop.py').get_path();
        this._cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'drop']);
        this._statusPath = GLib.build_filenamev([this._cacheDir, 'status.json']);

        // Ícone + badge dinâmico na barra superior
        this._barIcon = new St.Icon({
            icon_name: 'send-to-symbolic',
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

        // Cartão Hero
        this.menu.box.add_style_class_name('meny-landrop-menu');
        this._card = new MenuCard({
            iconName: 'send-to-symbolic',
            title: 'Transferência LAN',
            detail: 'Iniciando descoberta…',
            withSwitch: true,
        });
        this._card.connect('switch-clicked', () => {
            const running = Boolean(this._status.running);
            this._runHelper([running ? 'stop' : 'setup']);
        });
        this._refreshBtn = this._card.addAction('view-refresh-symbolic', 'Buscar máquinas na rede', () => {
            this._runHelper(['discover']);
        });
        this._card.addAction('folder-open-symbolic', 'Abrir pasta de arquivos recebidos', () => {
            this.menu.close(false);
            const dir = this._status.save_dir
                || GLib.build_filenamev([GLib.get_home_dir(), 'Downloads', 'ShellDeck Drop']);
            try { GLib.mkdir_with_parents(dir, 0o755); } catch (_e) {}
            try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(dir).get_uri(), null); } catch (_e) {}
        });
        this._card.addAction('emblem-system-symbolic', 'Configurações do LAN Drop', () => {
            this.menu.close(false);
            this._ext?.openPreferences?.();
        });
        this.addWidget(this._card);

        // Seção: Pedidos pendentes (quando aceite automático está desligado)
        this._pendingSection = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-box',
            visible: false,
        });
        this._pendingSection.add_child(new St.Label({
            text: 'Aguardando aprovação',
            style_class: 'sd-clima-sec-lbl',
        }));
        this._pendingBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._pendingSection.add_child(this._pendingBox);
        this.addWidget(this._pendingSection);

        // Seção: Transferências em andamento
        this._activeSection = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-box',
            visible: false,
        });
        this._activeSection.add_child(new St.Label({
            text: 'Transferências em andamento',
            style_class: 'sd-clima-sec-lbl',
        }));
        this._activeBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._activeSection.add_child(this._activeBox);
        this.addWidget(this._activeSection);

        // Seção: Máquinas detectadas na rede
        this._peersSection = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-box',
        });
        this._peersSection.add_child(new St.Label({
            text: 'Computadores na rede local',
            style_class: 'sd-clima-sec-lbl',
        }));
        this._peersBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._peersSection.add_child(this._peersBox);
        this.addWidget(this._peersSection);

        // Aceite automático rápido
        this._autoRow = switchRow('Aceitar arquivos automaticamente', val => {
            this._runHelper(['set-auto-accept', val ? 'true' : 'false']);
        });
        this.addWidget(this._autoRow.actor);

        // Dica opcional para menu direto no Nautilus (nautilus-python)
        this._nautilusTip = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-box',
            visible: false,
        });
        const tipLbl = new St.Label({
            text: 'Nautilus: use Clique direito → Scripts → Enviar para. Para menu direto no clique direito, instale nautilus-python.',
            style_class: 'casa-state',
        });
        tipLbl.clutter_text.line_wrap = true;
        this._nautilusTip.add_child(tipLbl);
        const copyBtn = new St.Button({
            label: 'Copiar: sudo dnf install nautilus-python',
            style_class: 'button sd-cc-pill',
            can_focus: true,
            x_expand: true,
        });
        copyBtn.connect('clicked', () => {
            St.Clipboard.get_default().set_text(
                St.ClipboardType.CLIPBOARD,
                'sudo dnf install nautilus-python && nautilus -q'
            );
            Main.notify('Transferência LAN', 'Comando copiado para a área de transferência.');
        });
        this._nautilusTip.add_child(copyBtn);
        this.addWidget(this._nautilusTip);

        // Seção: Recentes
        this._recentSection = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-box',
            visible: false,
        });
        const recHead = new St.BoxLayout({x_expand: true});
        recHead.add_child(new St.Label({
            text: 'Recentes',
            style_class: 'sd-clima-sec-lbl',
            x_expand: true,
        }));
        const clearBtn = new St.Button({
            label: 'Limpar',
            style_class: 'button sd-cc-pill',
            can_focus: true,
        });
        clearBtn.connect('clicked', () => this._runHelper(['clear-recent']));
        recHead.add_child(clearBtn);
        this._recentSection.add_child(recHead);

        this._recentBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._recentSection.add_child(this._recentBox);
        this.addWidget(this._recentSection);

        this._setupFileDrop();
        this._watchStatusFile();
        this._bootstrap();
    }

    _bootstrap() {
        // Lê status inicial e garante o serviço ativo se ainda não estiver rodando
        this._refreshStatus(() => {
            if (!this._destroyed && !this._status.running && this._settings?.get_boolean('landrop-autostart'))
                this._runHelper(['setup']);
        });
    }

    _watchStatusFile() {
        try {
            GLib.mkdir_with_parents(this._cacheDir, 0o755);
            const dir = Gio.File.new_for_path(this._cacheDir);
            this._monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._monitor.connect('changed', (_m, file) => {
                if (this._destroyed)
                    return;
                if (file?.get_basename?.() === 'status.json')
                    this._readStatusFast();
            });
        } catch (_e) {}
    }

    _readStatusFast() {
        if (this._destroyed)
            return;
        try {
            const f = Gio.File.new_for_path(this._statusPath);
            f.load_contents_async(null, (file, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [ok, bytes] = file.load_contents_finish(res);
                    if (!ok)
                        return;
                    const parsed = JSON.parse(new TextDecoder().decode(bytes));
                    this._applyStatus(parsed);
                } catch (_e) {}
            });
        } catch (_e) {}
    }

    _refreshStatus(cb = null) {
        if (this._destroyed)
            return;
        try {
            const proc = Gio.Subprocess.new(
                ['python3', this._helperPath, 'status'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    const parsed = JSON.parse(out || '{}');
                    this._applyStatus(parsed);
                } catch (_e) {}
                cb?.();
            });
        } catch (_e) {
            cb?.();
        }
    }

    _runHelper(args, onDone = null) {
        if (this._destroyed)
            return;
        try {
            const proc = Gio.Subprocess.new(
                ['python3', this._helperPath, ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [, out, err] = p.communicate_utf8_finish(res);
                    if (!p.get_successful() && (err || out))
                        Main.notify('Transferência LAN', (err || out).trim());
                } catch (_e) {}
                this._refreshStatus();
                onDone?.();
            });
        } catch (e) {
            Main.notify('Transferência LAN', e.message);
        }
    }

    _applyStatus(st) {
        const prevRecent = this._lastRecentId;
        this._status = st || {};

        const active = this._status.active ?? [];
        const pending = this._status.pending ?? [];
        const recent = this._status.recent ?? [];
        this._syncPendingNotifications(pending);
        const lp = global._shelldeck?.livePill;

        // Sincroniza progresso ao vivo na Ilha Dinâmica (Live Pill) da topbar para envio e recebimento
        if (lp) {
            const curIds = new Set();
            for (const a of active) {
                if (!a?.id)
                    continue;
                curIds.add(a.id);
                const frac = a.total_bytes > 0
                    ? Math.max(0, Math.min(1, a.done_bytes / a.total_bytes))
                    : null;
                const pct = frac !== null ? `${Math.round(frac * 100)}%` : '…';
                const spd = a.speed_bps > 0 ? ` · ${fmtSize(a.speed_bps)}/s` : '';
                const isSend = a.direction === 'send';
                lp.setTask?.(`landrop-${a.id}`, {
                    icon: isSend ? 'go-up-symbolic' : 'go-down-symbolic',
                    title: isSend ? `Enviando → ${a.peer_name}` : `Recebendo ← ${a.peer_name}`,
                    meta: `${a.label} · ${pct}${spd}`,
                    progress: frac,
                    color: isSend ? '#64d2ff' : '#30d158',
                    onClick: () => this.menu?.open?.(true),
                });
                this._liveTaskIds.add(a.id);
            }

            // Finaliza tarefas que saíram de `active` com flash de conclusão/erro
            const flashedIds = new Set();
            for (const oldId of [...this._liveTaskIds]) {
                if (curIds.has(oldId))
                    continue;
                this._liveTaskIds.delete(oldId);
                const rec = recent.find(r => r.id === oldId);
                let flash = null;
                if (rec) {
                    flashedIds.add(rec.id);
                    flash = this._buildDoneFlash(rec);
                }
                lp.clearTask?.(`landrop-${oldId}`, flash);
            }

            // Pedidos aguardando aprovação manual (quando aceite automático está desligado)
            if (pending.length > 0) {
                const p = pending[0];
                lp.setTask?.('landrop-pending', {
                    icon: 'mail-unread-symbolic',
                    title: `${p.from_name} quer enviar`,
                    meta: `${p.first_name} · ${fmtSize(p.total_bytes)} · Clique para aceitar`,
                    progress: null,
                    color: '#ffd60a',
                    onClick: () => this.menu?.open?.(true),
                });
                this._hasPendingPill = true;
            } else if (this._hasPendingPill) {
                this._hasPendingPill = false;
                lp.clearTask?.('landrop-pending');
            }

            // Transferências ultra-rápidas (arquivos pequenos) que concluíram antes de aparecer em `active`
            const latestRec = recent[0];
            if (latestRec?.id && prevRecent !== null && latestRec.id !== prevRecent && !flashedIds.has(latestRec.id)) {
                const fl = this._buildDoneFlash(latestRec);
                if (fl)
                    lp.flash?.(fl.icon, fl.title, fl.meta, fl.color, fl.secs);
            }
        }

        // Dispara animação na dock quando um novo arquivo é recebido
        const latestRec = recent[0];
        if (latestRec?.id) {
            if (prevRecent !== null && latestRec.id !== prevRecent
                && latestRec.direction === 'receive' && latestRec.status === 'ok') {
                try { global._shelldeck?.playDownloadFly?.(null); } catch (_e) {}
            }
            this._lastRecentId = latestRec.id;
        } else if (prevRecent === null) {
            this._lastRecentId = '';
        }

        this._render();
    }

    _buildDoneFlash(rec) {
        if (!rec)
            return null;
        if (rec.status === 'ok') {
            const isSend = rec.direction === 'send';
            return {
                icon: 'emblem-ok-symbolic',
                title: isSend ? `Enviado → ${rec.peer_name}` : `Recebido ← ${rec.peer_name}`,
                meta: `${rec.label} (${fmtSize(rec.total_bytes)})`,
                color: '#30d158',
                secs: 4,
            };
        }
        if (rec.status === 'cancelled') {
            return {
                icon: 'process-stop-symbolic',
                title: 'Transferência cancelada',
                meta: rec.label || '',
                color: '#ff9f0a',
                secs: 3,
            };
        }
        return {
            icon: 'dialog-warning-symbolic',
            title: 'Falha na transferência',
            meta: rec.error || rec.label || '',
            color: '#ff453a',
            secs: 5,
        };
    }

    _render() {
        if (this._destroyed)
            return;
        const st = this._status;
        const running = Boolean(st.running);
        const peers = st.peers ?? [];
        const active = st.active ?? [];
        const pending = st.pending ?? [];
        const recent = st.recent ?? [];

        // Indicador da barra superior
        if (active.length > 0) {
            const a = active[0];
            const pct = a.total_bytes > 0
                ? Math.min(100, Math.round((a.done_bytes / a.total_bytes) * 100))
                : 0;
            this._barIcon.icon_name = a.direction === 'send'
                ? 'go-up-symbolic' : 'go-down-symbolic';
            this._barBadge.text = `${pct}%`;
            this._barBadge.visible = true;
        } else if (pending.length > 0) {
            this._barIcon.icon_name = 'mail-unread-symbolic';
            this._barBadge.text = `${pending.length}`;
            this._barBadge.visible = true;
        } else {
            this._barIcon.icon_name = running ? 'send-to-symbolic' : 'network-offline-symbolic';
            this._barBadge.text = peers.length > 0 ? `${peers.length}` : '';
            this._barBadge.visible = running && peers.length > 0;
        }

        // Cartão Hero
        const ip = (st.local_ips ?? [])[0] || '';
        const myName = st.device_name || 'Este PC';
        this._card.setSwitch(running);
        if (!running) {
            this._card.setTitle('Transferência LAN');
            this._card.setDetail('Pausado · Ative para detectar PCs');
        } else if (active.length > 0) {
            this._card.setTitle('Transferência LAN');
            this._card.setDetail(`Em andamento · ${myName}${ip ? ` (${ip})` : ''}`);
        } else {
            const countTxt = peers.length === 0
                ? 'Procurando PCs…'
                : (peers.length === 1 ? '1 PC online' : `${peers.length} PCs online`);
            this._card.setTitle('Transferência LAN');
            this._card.setDetail(`${countTxt}${ip ? ` · ${ip}` : ''}`);
        }

        this._autoRow.set(Boolean(st.auto_accept));
        this._nautilusTip.visible = running && !st.nautilus_python;

        if (!this.menu?.isOpen)
            return;

        this._renderPending(pending);
        this._renderActive(active);
        this._renderPeers(peers, running);
        this._renderRecent(recent);
    }

    _renderPending(pending) {
        this._pendingBox.destroy_all_children();
        this._pendingSection.visible = pending.length > 0;
        for (const p of pending) {
            const box = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                style_class: 'sd-cc-row',
                style: 'spacing: 6px;',
            });
            box.add_child(new St.Label({
                text: `${p.from_name} quer enviar ${p.file_count} item(ns)`,
                style_class: 'sd-cc-title',
            }));
            box.add_child(new St.Label({
                text: `${p.first_name} · ${fmtSize(p.total_bytes)}`,
                style_class: 'casa-state',
            }));
            const btns = new St.BoxLayout({x_expand: true, style: 'spacing: 6px;'});
            const acc = new St.Button({label: 'Aceitar', style_class: 'button sd-cc-pill sd-cc-pill-on', can_focus: true, x_expand: true});
            acc.connect('clicked', () => this._runHelper(['accept', p.id]));
            const always = new St.Button({label: 'Sempre', style_class: 'button sd-cc-pill', can_focus: true});
            always.connect('clicked', () => this._runHelper(['accept', p.id, 'always']));
            const dec = new St.Button({label: 'Recusar', style_class: 'button sd-cc-pill', can_focus: true});
            dec.connect('clicked', () => this._runHelper(['decline', p.id]));
            btns.add_child(acc);
            btns.add_child(always);
            btns.add_child(dec);
            box.add_child(btns);
            this._pendingBox.add_child(box);
        }
    }

    _renderActive(active) {
        this._activeBox.destroy_all_children();
        this._activeSection.visible = active.length > 0;
        for (const a of active) {
            const pct = a.total_bytes > 0
                ? Math.min(100, Math.round((a.done_bytes / a.total_bytes) * 100))
                : 0;
            const dirTxt = a.direction === 'send' ? `Enviando → ${a.peer_name}` : `Recebendo ← ${a.peer_name}`;
            const speedTxt = a.speed_bps > 0 ? ` · ${fmtSize(a.speed_bps)}/s` : '';

            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row'});
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const title = new St.Label({text: `${dirTxt}: ${a.label}`, style_class: 'sd-cc-title', x_expand: true});
            title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(title);
            col.add_child(new St.Label({
                text: `${pct}% · ${fmtSize(a.done_bytes)} / ${fmtSize(a.total_bytes)}${speedTxt}`,
                style_class: 'casa-state',
            }));
            row.add_child(col);

            const cancelBtn = new St.Button({
                style_class: 'button sd-cc-pill',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: 'Cancelar transferência',
                child: new St.Icon({icon_name: 'process-stop-symbolic', icon_size: 14}),
            });
            cancelBtn.connect('clicked', () => this._runHelper(['cancel', a.id]));
            row.add_child(cancelBtn);
            this._activeBox.add_child(row);
        }
    }

    _renderPeers(peers, running) {
        this._peersBox.destroy_all_children();
        if (!running) {
            this._peersBox.add_child(new St.Label({
                text: 'Serviço pausado.',
                style_class: 'casa-state',
            }));
            return;
        }
        if (!peers.length) {
            const lbl = new St.Label({
                text: 'Nenhum outro computador detectado ainda. Instale o ShellDeck no outro Fedora na mesma rede Wi-Fi/cabo.',
                style_class: 'casa-state',
            });
            lbl.clutter_text.line_wrap = true;
            this._peersBox.add_child(lbl);
            return;
        }

        for (const peer of peers) {
            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row'});
            row.add_child(new St.Bin({
                style_class: 'sd-cc-ico-badge',
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({icon_name: 'computer-symbolic', icon_size: 16}),
            }));

            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const nameLbl = new St.Label({text: peer.name || peer.ip, style_class: 'sd-cc-title', x_expand: true});
            nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(nameLbl);
            col.add_child(new St.Label({
                text: `${peer.ip} · ${peer.os || 'Fedora'}`,
                style_class: 'casa-state',
            }));
            row.add_child(col);

            const sendFileBtn = new St.Button({
                label: 'Enviar',
                style_class: 'button sd-cc-pill sd-cc-pill-on',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            sendFileBtn.connect('clicked', () => this._pickAndSendToPeer(peer, false));
            row.add_child(sendFileBtn);

            const sendDirBtn = new St.Button({
                style_class: 'button sd-cc-pill',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: `Enviar pasta para ${peer.name}`,
                child: new St.Icon({icon_name: 'folder-new-symbolic', icon_size: 14}),
            });
            sendDirBtn.connect('clicked', () => this._pickAndSendToPeer(peer, true));
            row.add_child(sendDirBtn);

            this._peersBox.add_child(row);
        }
    }

    _renderRecent(recent) {
        this._recentBox.destroy_all_children();
        this._recentSection.visible = recent.length > 0;
        for (const item of recent.slice(0, 6)) {
            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row'});
            const ico = item.status !== 'ok'
                ? 'dialog-warning-symbolic'
                : (item.direction === 'send' ? 'go-up-symbolic' : 'go-down-symbolic');
            row.add_child(new St.Bin({
                style_class: 'sd-cc-ico-badge',
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({icon_name: ico, icon_size: 14}),
            }));

            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const lbl = new St.Label({text: item.label || 'Arquivo', style_class: 'sd-cc-title', x_expand: true});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(lbl);
            const dirWord = item.direction === 'send' ? `→ ${item.peer_name}` : `← ${item.peer_name}`;
            const detail = item.status !== 'ok'
                ? `${dirWord} · ${item.error || 'Falhou'}`
                : `${dirWord} · ${fmtSize(item.total_bytes)} · ${formatAgo(item.timestamp)}`;
            col.add_child(new St.Label({text: detail, style_class: 'casa-state'}));
            row.add_child(col);

            if (item.direction === 'receive' && item.status === 'ok' && (item.path || item.save_dir)) {
                const openBtn = new St.Button({
                    style_class: 'button sd-cc-pill',
                    can_focus: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    accessible_name: 'Abrir arquivo recebido',
                    child: new St.Icon({icon_name: 'folder-open-symbolic', icon_size: 14}),
                });
                openBtn.connect('clicked', () => {
                    this.menu.close(false);
                    const target = item.path && GLib.file_test(item.path, GLib.FileTest.EXISTS)
                        ? item.path : item.save_dir;
                    if (target) {
                        try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(target).get_uri(), null); } catch (_e) {}
                    }
                });
                row.add_child(openBtn);
            }
            this._recentBox.add_child(row);
        }
    }

    // ---------------- Seletor de arquivos via XDG Desktop Portal ----------------
    async _pickAndSendToPeer(peer, directory = false) {
        this.menu.close(false);
        const paths = await this._openPortalFileChooser(peer.name || peer.ip, directory);
        if (!paths.length || this._destroyed)
            return;
        this._runHelper(['send', peer.id || peer.ip, ...paths]);
    }

    _openPortalFileChooser(peerName, directory = false) {
        return new Promise(resolve => {
            try {
                const token = `sd_drop_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
                const sender = Gio.DBus.session.get_unique_name().replace(/^:/, '').replace(/\./g, '_');
                const reqPath = `/org/freedesktop/portal/desktop/request/${sender}/${token}`;
                let finished = false;
                let subId = 0;
                let tid = 0;

                const done = list => {
                    if (finished) return;
                    finished = true;
                    if (subId) {
                        try { Gio.DBus.session.signal_unsubscribe(subId); } catch (_e) {}
                        subId = 0;
                    }
                    if (tid) {
                        GLib.source_remove(tid);
                        tid = 0;
                    }
                    resolve(list);
                };

                tid = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 120, () => {
                    tid = 0;
                    done([]);
                    return GLib.SOURCE_REMOVE;
                });

                subId = Gio.DBus.session.signal_subscribe(
                    PORTAL_BUS,
                    PORTAL_REQ_IFACE,
                    'Response',
                    reqPath,
                    null,
                    Gio.DBusSignalFlags.NONE,
                    (_conn, _sender, _path, _iface, _sig, params) => {
                        try {
                            const [response, results] = params.recursiveUnpack();
                            if (response === 0 && Array.isArray(results?.uris)) {
                                const paths = results.uris
                                    .map(u => {
                                        try { return Gio.File.new_for_uri(u).get_path(); } catch (_e) { return null; }
                                    })
                                    .filter(Boolean);
                                done(paths);
                                return;
                            }
                        } catch (_e) {}
                        done([]);
                    }
                );

                const opts = {
                    handle_token: new GLib.Variant('s', token),
                    multiple: new GLib.Variant('b', true),
                    directory: new GLib.Variant('b', Boolean(directory)),
                    accept_label: new GLib.Variant('s', `Enviar para ${peerName}`),
                };

                Gio.DBus.session.call(
                    PORTAL_BUS,
                    PORTAL_PATH,
                    PORTAL_FC_IFACE,
                    'OpenFile',
                    new GLib.Variant('(ssa{sv})', [
                        '',
                        directory ? `Enviar pasta para ${peerName}` : `Enviar arquivos para ${peerName}`,
                        opts,
                    ]),
                    null,
                    Gio.DBusCallFlags.NONE,
                    -1,
                    null,
                    (conn, res) => {
                        try { conn.call_finish(res); } catch (_e) { done([]); }
                    }
                );
            } catch (_e) {
                resolve([]);
            }
        });
    }

    // ---------------- Drag-and-Drop de arquivos direto no ícone da barra ----------------
    _setupFileDrop() {
        const dnd = global.backend?.get_dnd?.();
        if (!dnd)
            return;
        this._dnd = dnd;
        this._dndOver = false;
        this._dndFiles = null;
        this._dndPendingDrop = false;

        dnd.connectObject(
            'dnd-enter', () => {
                this._dndOver = false;
                this._dndFiles = null;
                this._dndPendingDrop = false;
            },
            'dnd-position-change', (_d, x, y) => this._onDndMove(x, y),
            'dnd-leave', () => this._onDndLeave(),
            this);
    }

    _pointOverMe(x, y) {
        if (!this.mapped || !this.visible)
            return false;
        const [ax, ay] = this.get_transformed_position();
        const [aw, ah] = this.get_transformed_size();
        const pad = 10;
        return x >= ax - pad && x <= ax + aw + pad && y >= ay - pad && y <= ay + ah + pad;
    }

    _onDndMove(x, y) {
        const over = this._pointOverMe(x, y);
        if (over === this._dndOver)
            return;
        if (over) {
            const sel = global.display.get_selection();
            const mimes = sel?.get_mimetypes(Meta.SelectionType.SELECTION_DND) ?? [];
            const mime = ['text/uri-list', 'x-special/gnome-copied-files'].find(m => mimes.includes(m));
            if (!mime)
                return;
            this._dndOver = true;
            this.add_style_class_name('meny-drop-hover');
            this._barIcon.set_pivot_point(0.5, 0.5);
            this._barIcon.ease({scale_x: 1.25, scale_y: 1.25, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            this._showDropHint();
            this._readDndUris(sel, mime);
        } else {
            this._clearDndHover();
        }
    }

    _onDndLeave() {
        if (this._dndOver) {
            const files = this._dndFiles;
            if (files && files.length) {
                this._handleDroppedFiles(files);
            } else if (this._dndFetching) {
                this._dndPendingDrop = true;
            }
        }
        this._clearDndHover();
    }

    _clearDndHover() {
        this._dndOver = false;
        this.remove_style_class_name('meny-drop-hover');
        this._barIcon.remove_all_transitions();
        this._barIcon.ease({scale_x: 1, scale_y: 1, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._hideDropHint();
    }

    _showDropHint() {
        if (this._dropHint)
            return;
        const peers = this._status.peers ?? [];
        const txt = peers.length === 1
            ? `Solte para enviar para ${peers[0].name}`
            : 'Solte para enviar para outro PC';
        const hint = new St.BoxLayout({
            style_class: 'popup-menu-content quick-settings painel-menu meny-drop-hint',
            reactive: false,
        });
        hint.add_child(new St.Icon({icon_name: 'send-to-symbolic', icon_size: 16, style: 'color: #0a84ff;'}));
        hint.add_child(new St.Label({text: txt, style_class: 'agenda-title', y_align: Clutter.ActorAlign.CENTER}));
        Main.layoutManager.addTopChrome(hint, {affectsStruts: false, trackFullscreen: false});
        this._dropHint = hint;
        const [bx] = this.get_transformed_position();
        const [, py] = Main.panel.get_transformed_position();
        const mon = Main.layoutManager.primaryMonitor;
        const w = Math.max(210, hint.width);
        const x = Math.max(mon.x + 8, Math.min(bx + this.width / 2 - w / 2, mon.x + mon.width - w - 8));
        hint.set_position(Math.round(x), Math.round(py + Main.panel.height + 6));
        hint.set({opacity: 0, translation_y: -6});
        hint.ease({opacity: 255, translation_y: 0, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    _hideDropHint() {
        const h = this._dropHint;
        if (!h)
            return;
        this._dropHint = null;
        h.destroy();
    }

    _readDndUris(sel, mime) {
        if (this._dndFiles || this._dndFetching)
            return;
        this._dndFetching = true;
        const stream = Gio.MemoryOutputStream.new_resizable();
        try {
            sel.transfer_async(Meta.SelectionType.SELECTION_DND, mime, 65536, stream, null, (s, res) => {
                this._dndFetching = false;
                try {
                    s.transfer_finish(res);
                    stream.close(null);
                    const bytes = stream.steal_as_bytes();
                    const text = new TextDecoder().decode(bytes.toArray());
                    const paths = text.split(/\r?\n/)
                        .map(l => l.trim())
                        .filter(l => l && !l.startsWith('#') && l !== 'copy' && l !== 'cut')
                        .map(u => {
                            try { return u.startsWith('file://') ? Gio.File.new_for_uri(u).get_path() : null; }
                            catch (_e) { return null; }
                        })
                        .filter(p => p && GLib.file_test(p, GLib.FileTest.EXISTS));
                    this._dndFiles = paths;
                    if (this._dndPendingDrop && !this._destroyed) {
                        this._dndPendingDrop = false;
                        if (paths.length)
                            this._handleDroppedFiles(paths);
                    }
                } catch (_e) {
                    this._dndFiles = [];
                }
            });
        } catch (_e) {
            this._dndFetching = false;
            this._dndFiles = [];
        }
    }

    _handleDroppedFiles(paths) {
        if (!paths.length || this._destroyed)
            return;
        const peers = this._status.peers ?? [];
        if (peers.length === 1) {
            this._runHelper(['send', peers[0].id || peers[0].ip, ...paths]);
        } else {
            // Abre o seletor GTK4/Adwaita para escolher o PC ou digitar IP
            try {
                Gio.Subprocess.new(
                    ['python3', this._helperPath, 'pick', ...paths],
                    Gio.SubprocessFlags.NONE);
            } catch (e) {
                Main.notify('Transferência LAN', e.message);
            }
        }
    }

    _syncPendingNotifications(pending) {
        if (this._destroyed)
            return;
        const curIds = new Set();
        for (const p of pending) {
            if (!p?.id)
                continue;
            curIds.add(p.id);
            if (this._pendingNotifs.has(p.id) || Main.sessionMode.isLocked)
                continue;
            try {
                const source = new MessageTray.Source({
                    title: 'ShellDeck Drop',
                    iconName: 'network-transmit-receive-symbolic',
                });
                Main.messageTray.add(source);
                const entry = {notif: null};
                this._pendingNotifs.set(p.id, entry);

                const count = Number(p.file_count) || 1;
                const firstName = p.first_name || 'Arquivo';
                const extra = count > 1 ? ` (+${count - 1})` : '';
                const notif = new MessageTray.Notification({
                    source,
                    title: `${p.from_name || p.from_ip || 'Computador'} quer enviar arquivos`,
                    body: `${firstName}${extra} · ${fmtSize(p.total_bytes)}`,
                    urgency: MessageTray.Urgency.CRITICAL,
                    resident: true,
                    forFeedback: false,
                });
                entry.notif = notif;
                notif.connect('destroy', () => {
                    entry.notif = null;
                });

                const dismiss = () => {
                    const n = entry.notif;
                    entry.notif = null;
                    try { n?.destroy?.(); } catch (_e) {}
                };

                notif.addAction('Cancelar', () => {
                    dismiss();
                    this._runHelper(['decline', p.id]);
                });
                notif.addAction('Aceitar', () => {
                    dismiss();
                    this._runHelper(['accept', p.id]);
                });
                notif.addAction('Sempre aceitar', () => {
                    dismiss();
                    this._runHelper(['accept', p.id, 'always']);
                });

                source.addNotification(notif);
            } catch (_e) {}
        }

        for (const [tid, entry] of [...this._pendingNotifs.entries()]) {
            if (curIds.has(tid))
                continue;
            this._pendingNotifs.delete(tid);
            const n = entry.notif;
            entry.notif = null;
            try { n?.destroy?.(); } catch (_e) {}
        }
    }

    onOpen() {
        this._render();
        this._runHelper(['discover']);
    }

    destroy() {
        this._destroyed = true;
        const lp = global._shelldeck?.livePill;
        if (lp) {
            for (const id of this._liveTaskIds)
                lp.clearTask?.(`landrop-${id}`);
            this._liveTaskIds.clear();
            if (this._hasPendingPill) {
                this._hasPendingPill = false;
                lp.clearTask?.('landrop-pending');
            }
        }
        for (const entry of this._pendingNotifs.values()) {
            const n = entry.notif;
            entry.notif = null;
            try { n?.destroy?.(); } catch (_e) {}
        }
        this._pendingNotifs.clear();
        this._hideDropHint();
        try { this._dnd?.disconnectObject(this); } catch (_e) {}
        try { this._monitor?.cancel(); } catch (_e) {}
        this._monitor = null;
        super.destroy();
    }
});
