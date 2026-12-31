// Applet Google Drive (sincronização bidirecional via rclone bisync + pastas sob demanda).
// Baseado no motor shelldeck_gdrive.py (replicado do mako-gdrive): monitora
// ~/.cache/shelldeck/gdrive/status.json via Gio.FileMonitor sem polling contínuo.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';

const DEC = new TextDecoder();

function formatAgo(ts) {
    if (!ts)
        return '';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    if (diff < 60)
        return 'agora mesmo';
    if (diff < 3600)
        return `há ${Math.floor(diff / 60)} min`;
    if (diff < 86400)
        return `há ${Math.floor(diff / 3600)} h`;
    return `há ${Math.floor(diff / 86400)} d`;
}

function stateMeta(st) {
    if (!st.rclone_installed)
        return {icon: 'dialog-warning-symbolic', title: 'Google Drive', detail: 'Instale o rclone para ativar'};
    if (!st.remote_configured)
        return {icon: 'folder-remote-symbolic', title: 'Google Drive', detail: 'Não conectado · clique para entrar'};
    switch (st.state) {
    case 'syncing':
        return {icon: 'emblem-synchronizing-symbolic', title: 'Google Drive · Sincronizando', detail: st.message || 'Sincronizando…'};
    case 'offline':
        return {icon: 'network-offline-symbolic', title: 'Google Drive · Offline', detail: st.message || 'Sem conexão com a internet'};
    case 'error':
        if (st.auth_expired)
            return {icon: 'dialog-warning-symbolic', title: 'Google Drive · Login expirado', detail: 'Sessão expirada · clique em Reconectar conta'};
        return {icon: 'dialog-warning-symbolic', title: 'Google Drive · Atenção', detail: st.message || 'Falha na sincronização'};
    case 'stopped':
        return {icon: 'folder-remote-symbolic', title: 'Google Drive · Pausado', detail: 'Serviço parado'};
    case 'idle':
    default: {
        const ago = formatAgo(st.last_sync);
        const keptN = (st.kept ?? []).length;
        const onN = (st.online_only ?? []).length;
        const counts = (keptN || onN) ? ` · ${keptN} offline, ${onN} na nuvem` : '';
        return {
            icon: 'folder-remote-symbolic',
            title: 'Google Drive',
            detail: (ago ? `Atualizado ${ago}` : 'Sincronizado') + counts,
        };
    }
    }
}

export const GdriveApplet = GObject.registerClass(
class GdriveApplet extends Applet {
    _init(ctx, ext) {
        super._init('gdrive', 'Google Drive');
        this._ctx = ctx;
        this._ext = ext;
        this._destroyed = false;
        this._busy = false;
        this._proc = null;
        this._procCmd = null;
        this._status = {};
        this._helperPath = ctx.extensionDir.get_child('lib').get_child('shelldeck_gdrive.py').get_path();
        this._driveGicon = new Gio.FileIcon({file: ctx.extensionDir.get_child('assets').get_child('google-drive-symbolic.svg')});
        this._cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'gdrive']);
        this._statusPath = GLib.build_filenamev([this._cacheDir, 'status.json']);

        this._barIcon = new St.Icon({
            gicon: this._driveGicon,
            icon_size: 15,
            style_class: 'system-status-icon',
        });
        this._iconBox.add_child(this._barIcon);

        this._card = new MenuCard({
            iconName: 'folder-remote-symbolic',
            title: 'Google Drive',
            detail: 'Verificando status…',
        });
        this._card.setIcon(this._driveGicon);
        this._connectBtn = this._card.addAction('list-add-symbolic', 'Conectar Google Drive', () => {
            this.menu.close(false);
            this._runHelper(['setup'], 'Conectando ao Google Drive…');
        });
        this._connectBtn.add_style_class_name('sd-card-ico-btn-on');
        this._connectBtn.visible = false;

        this._syncBtn = this._card.addAction('view-refresh-symbolic', 'Sincronizar agora', () => {
            this._runHelper(['sync'], 'Sincronizando…');
        });
        this._reconnectBtn = this._card.addAction('system-users-symbolic', 'Reconectar conta Google', () => {
            this.menu.close(false);
            this._runHelper(['reconnect'], 'Aguardando login do Google no navegador…');
        });
        this._reconnectBtn.visible = false;
        this._openFolderBtn = this._card.addAction('folder-open-symbolic', 'Abrir pasta local', () => {
            this.menu.close(false);
            const folder = this._status.folder || GLib.build_filenamev([GLib.get_home_dir(), 'Google Drive']);
            try { GLib.mkdir_with_parents(folder, 0o755); } catch (_e) {}
            try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(folder).get_uri(), null); } catch (_e) {}
        });
        this._openWebBtn = this._card.addAction('web-browser-symbolic', 'Abrir na Web', () => {
            this.menu.close(false);
            try { Gio.AppInfo.launch_default_for_uri('https://drive.google.com/drive/my-drive', null); } catch (_e) {}
        });
        this._card.addAction('emblem-system-symbolic', 'Configurações do Google Drive', () => {
            this.menu.close(false);
            this._ext?.openPreferences?.();
        });
        this._disconnectBtn = this._card.addAction('media-playback-stop-symbolic', 'Pausar / desconectar serviço', () => {
            this._runHelper(['disconnect'], 'Desconectando…');
        });
        this._disconnectBtn.add_style_class_name('sd-card-ico-btn-danger');
        this._disconnectBtn.visible = false;
        this.addWidget(this._card);

        // Aviso quando o rclone não está instalado
        this._rcloneWarn = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-box',
            visible: false,
        });
        this._rcloneWarn.add_child(new St.Label({
            text: 'Instale o pacote rclone: sudo dnf install rclone',
            style_class: 'casa-state',
        }));
        const copyInstallBtn = new St.Button({
            label: 'Copiar comando',
            style_class: 'button sd-cc-pill sd-cc-pill-on',
            can_focus: true,
            x_expand: true,
        });
        copyInstallBtn.connect('clicked', () => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, 'sudo dnf install rclone');
            Main.notify('Google Drive', 'Comando copiado: sudo dnf install rclone');
        });
        this._rcloneWarn.add_child(copyInstallBtn);
        this.addWidget(this._rcloneWarn);

        // Lista de pastas sob demanda (Offline × Apenas online)
        this._foldersSection = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-box',
            visible: false,
        });
        this._foldersSection.add_child(new St.Label({
            text: 'Pastas do Drive (Offline / Nuvem)',
            style_class: 'sd-clima-sec-lbl',
        }));
        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            style_class: 'meny-thin-scroll',
            style: 'max-height: 280px;',
        });
        this._foldersBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        scroll.set_child(this._foldersBox);
        this._foldersSection.add_child(scroll);
        this.addWidget(this._foldersSection);

        this._watchStatusFile();
        this._refreshStatus();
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
                    this._refreshStatus();
            });
        } catch (_e) {}
    }

    _runHelper(args, busyLabel = null) {
        if (this._destroyed || this._busy)
            return;
        this._busy = true;
        if (busyLabel)
            this._card.setDetail(busyLabel);
        try {
            const proc = Gio.Subprocess.new(
                ['python3', this._helperPath, ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            this._proc = proc;
            this._procCmd = args[0] || null;
            proc.communicate_utf8_async(null, null, (p, res) => {
                if (this._proc === p) {
                    this._proc = null;
                    this._procCmd = null;
                }
                this._busy = false;
                if (this._destroyed)
                    return;
                try {
                    const [, out, err] = p.communicate_utf8_finish(res);
                    if (!p.get_successful()) {
                        const msg = (err || out || '').trim().replace(/^shelldeck-gdrive:\s*/, '');
                        if (msg)
                            Main.notify('Google Drive', msg);
                    } else if (args[0] === 'share' && out?.trim()) {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, out.trim());
                        Main.notify('Google Drive', 'Link compartilhável copiado para a área de transferência.');
                    }
                } catch (_e) {}
                this._refreshStatus();
            });
        } catch (e) {
            this._busy = false;
            Main.notify('Google Drive', e.message);
        }
    }

    _refreshStatus() {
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
                    this._status = parsed;
                    this._render();
                } catch (_e) {}
            });
        } catch (_e) {}
    }

    _render() {
        if (this._destroyed)
            return;
        const st = this._status;
        const meta = stateMeta(st);
        if (meta.icon === 'folder-remote-symbolic') {
            this._barIcon.gicon = this._driveGicon;
            this._card.setIcon(this._driveGicon);
        } else {
            this._barIcon.icon_name = meta.icon;
            this._card.setIcon(meta.icon);
        }
        this._card.setTitle(meta.title);
        this._card.setDetail(meta.detail);

        const hasRclone = Boolean(st.rclone_installed);
        const connected = hasRclone && Boolean(st.remote_configured);
        const needsReauth = connected && Boolean(st.auth_expired);
        this._rcloneWarn.visible = !hasRclone;
        this._connectBtn.visible = hasRclone && !connected;
        this._syncBtn.visible = connected;
        this._reconnectBtn.visible = connected;
        if (needsReauth)
            this._reconnectBtn.add_style_class_name('sd-card-ico-btn-on');
        else
            this._reconnectBtn.remove_style_class_name('sd-card-ico-btn-on');
        this._disconnectBtn.visible = connected && Boolean(st.daemon_running);

        if (!this.menu?.isOpen)
            return;
        this._renderFolders();
    }

    _renderFolders() {
        const st = this._status;
        const kept = st.kept ?? [];
        const online = st.online_only ?? [];
        const downloading = new Set(st.downloading ?? []);

        this._foldersBox.destroy_all_children();
        const all = [
            ...kept.map(rel => ({rel, mode: downloading.has(rel) ? 'downloading' : 'kept'})),
            ...online.map(rel => ({rel, mode: 'online'})),
        ].sort((a, b) => a.rel.localeCompare(b.rel));

        this._foldersSection.visible = all.length > 0;
        for (const item of all) {
            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row'});
            const icoName = item.mode === 'online'
                ? 'folder-remote-symbolic'
                : (item.mode === 'downloading' ? 'emblem-synchronizing-symbolic' : 'folder-symbolic');
            row.add_child(new St.Bin({
                style_class: 'sd-cc-ico-badge',
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({icon_name: icoName, icon_size: 15}),
            }));

            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const lbl = new St.Label({text: item.rel, style_class: 'sd-cc-title', x_expand: true});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(lbl);
            col.add_child(new St.Label({
                text: item.mode === 'online'
                    ? 'Apenas online'
                    : (item.mode === 'downloading' ? 'Baixando…' : 'Mantida offline'),
                style_class: 'casa-state',
            }));
            row.add_child(col);

            const toggleBtn = new St.Button({
                label: item.mode === 'online' ? 'Manter offline' : 'Só online',
                style_class: `button sd-cc-pill${item.mode === 'online' ? '' : ' sd-cc-pill-on'}`,
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            toggleBtn.connect('clicked', () => {
                const cmd = item.mode === 'online' ? 'keep' : 'online-only';
                this._runHelper([cmd, item.rel],
                    cmd === 'keep' ? `Baixando "${item.rel}"…` : `Liberando espaço de "${item.rel}"…`);
            });
            row.add_child(toggleBtn);

            const shareBtn = new St.Button({
                style_class: 'button sd-cc-pill',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: `Compartilhar link de ${item.rel}`,
                child: new St.Icon({icon_name: 'emblem-shared-symbolic', icon_size: 14}),
            });
            shareBtn.connect('clicked', () => this._runHelper(['share', item.rel], 'Gerando link…'));
            row.add_child(shareBtn);

            this._foldersBox.add_child(row);
        }
    }

    onOpen() {
        this._renderFolders();
        this._refreshStatus();
    }

    destroy() {
        this._destroyed = true;
        if (this._proc && (this._procCmd === 'setup' || this._procCmd === 'reconnect')) {
            try { this._proc.send_signal(15); } catch (_e) {}
        }
        this._proc = null;
        this._procCmd = null;
        try { this._monitor?.cancel(); } catch (_e) {}
        this._monitor = null;
        super.destroy();
    }
});
