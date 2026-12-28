// Painel de Portas Locais & Dev Servers (Dev HUD):
// Detecta servidores locais escutando (localhost:3000, 5173, 8000, 5432, Docker, etc.)
// com 1 clique para abrir no navegador, copiar URL ou encerrar o processo travado.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {getHwProfile} from './hwProfile.js';

const PORT_HINTS = {
    3000: 'Web / Next',
    3001: 'Web Dev',
    4173: 'Vite Preview',
    4200: 'Angular',
    4321: 'Astro',
    5000: 'API / Flask',
    5173: 'Vite',
    5174: 'Vite',
    5432: 'PostgreSQL',
    54322: 'Supabase DB',
    54321: 'Supabase API',
    54323: 'Supabase Studio',
    6379: 'Redis',
    8000: 'HTTP / Django',
    8080: 'HTTP Proxy',
    8081: 'Metro / API',
    8787: 'Wrangler',
    8888: 'Jupyter',
    9000: 'Dev Server',
    27017: 'MongoDB',
};

const DB_PORTS = new Set([5432, 54322, 6379, 27017, 3306]);
const PROTECTED_PROCS = new Set([
    'gnome-shell', 'systemd', 'dbus-daemon', 'dbus-broker', 'pipewire', 'wireplumber',
    'xwayland', 'gdm', 'polkitd', 'networkmanager', 'sshd', 'tailscaled', 'cupsd', 'avahi-daemon',
]);

function runSsAsync() {
    return new Promise((resolve, reject) => {
        let tid = 0;
        try {
            const proc = Gio.Subprocess.new(
                ['ss', '-tlnpH'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4000, () => {
                tid = 0;
                try { proc.force_exit(); } catch (_e) {}
                reject(new Error('timeout'));
                return GLib.SOURCE_REMOVE;
            });
            proc.communicate_utf8_async(null, null, (p, res) => {
                if (tid) { GLib.source_remove(tid); tid = 0; }
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    resolve(out || '');
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            if (tid) GLib.source_remove(tid);
            reject(e);
        }
    });
}

function parseListeningPorts(raw, showAll = false) {
    const byPort = new Map();
    for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length < 5) continue;
        const local = parts[3] || '';
        const lastColon = local.lastIndexOf(':');
        if (lastColon < 0) continue;
        const port = parseInt(local.slice(lastColon + 1), 10);
        if (!Number.isFinite(port) || port < 80) continue;

        const host = local.slice(0, lastColon).replace(/^\[|\]$/g, '');
        const procMatch = trimmed.match(/users:\(\("([^"]+)",pid=(\d+)/);
        const procName = procMatch ? procMatch[1] : '';
        const pid = procMatch ? parseInt(procMatch[2], 10) : 0;

        // Ignora portas de sistema DNS/CUPS/ADB/ephemeral LSP a menos que showAll esteja ativo
        if (!showAll) {
            const isKnownDev = port in PORT_HINTS || (port >= 3000 && port <= 9999 && port !== 5037 && port !== 5355);
            const isNoisy = !isKnownDev && (
                port < 1024 ||
                port >= 30000 ||
                port === 5037 || port === 5355 || port === 1716 ||
                /^(language_server|antigravity|adb|gjs|systemd|cupsd|avahi)/i.test(procName)
            );
            if (isNoisy)
                continue;
            if (!isKnownDev && !pid)
                continue;
        }

        const existing = byPort.get(port);
        if (!existing || (!existing.pid && pid)) {
            byPort.set(port, {
                port,
                host: (host === '*' || host === '0.0.0.0' || host === '::') ? 'localhost' : host,
                procName: procName || (PORT_HINTS[port] ? 'serviço' : 'sistema'),
                hint: PORT_HINTS[port] || '',
                pid,
                isDb: DB_PORTS.has(port),
            });
        }
    }
    return [...byPort.values()].sort((a, b) => a.port - b.port);
}

export const DevPortsApplet = GObject.registerClass(
class DevPortsApplet extends Applet {
    _init(ctx) {
        super._init('devports', 'Portas Locais');
        this._ctx = ctx;
        this._destroyed = false;
        this._showAll = false;
        this._ports = [];
        this._pollId = 0;
        this._refreshTimerIds = new Set();

        this._barIcon = new St.Icon({
            icon_name: 'utilities-terminal-symbolic',
            style_class: 'system-status-icon',
        });
        this._barBadge = new St.Label({
            text: '',
            style_class: 'sd-devports-badge',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._iconBox.add_child(this._barIcon);
        this._iconBox.add_child(this._barBadge);

        this._card = this.addWidget(new MenuCard({
            iconName: 'utilities-terminal-symbolic',
            title: 'Portas Locais & Dev',
            detail: 'Verificando…',
        }));

        // Barra de controle (Atualizar + Mostrar todas)
        const ctrlRow = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
        this._allBtn = new St.Button({
            label: 'Só Dev',
            style_class: 'button meny-profile',
            can_focus: true,
            x_expand: true,
        });
        this._allBtn.connect('clicked', () => {
            this._showAll = !this._showAll;
            this._allBtn.label = this._showAll ? 'Todas as portas' : 'Só Dev';
            this._refresh();
        });
        const refBtn = new St.Button({
            label: 'Atualizar',
            style_class: 'button meny-profile',
            can_focus: true,
            x_expand: true,
        });
        refBtn.connect('clicked', () => this._refresh());
        ctrlRow.add_child(this._allBtn);
        ctrlRow.add_child(refBtn);
        this.addWidget(ctrlRow);

        this._listBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-devports-list',
        });
        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            style_class: 'sd-devports-scroll',
        });
        scroll.set_child(this._listBox);
        this.addWidget(scroll);

        const pollSec = getHwProfile().devPortsIdlePollSec ?? 25;
        this._lastSig = null;
        this._needsRender = true;
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, pollSec, () => {
            if (this._destroyed) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (!Main.sessionMode.isLocked)
                this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._refresh();
    }

    onOpen() {
        if (this._needsRender)
            this._renderList();
        this._refresh();
    }

    async _refresh() {
        if (this._destroyed) return;
        try {
            const raw = await runSsAsync();
            if (this._destroyed) return;
            this._ports = parseListeningPorts(raw, this._showAll);
            this._render();
        } catch (e) {
            if (!this._destroyed)
                this._card.setDetail(`Indisponível (${e.message})`);
        }
    }

    _render() {
        const n = this._ports.length;
        this._barBadge.text = String(n);
        this._barBadge.visible = n > 0;
        this._card.setDetail(n === 0
            ? 'Nenhum servidor local ativo'
            : `${n} ${n === 1 ? 'servidor escutando' : 'servidores escutando'}`);

        const sig = this._ports.map(p => `${p.port}:${p.pid}:${p.proc}`).join('|');
        if (sig !== this._lastSig) {
            this._lastSig = sig;
            this._needsRender = true;
        }
        // Só reconstrói os widgets da lista quando o menu estiver realmente aberto
        if (this.menu?.isOpen && this._needsRender)
            this._renderList();
    }

    _renderList() {
        this._needsRender = false;
        const n = this._ports.length;
        this._listBox.destroy_all_children();
        if (n === 0) {
            this._listBox.add_child(new St.Label({
                text: 'Nenhuma porta de desenvolvimento ativa (ex.: 3000, 5173, 8000, 5432).',
                style_class: 'sd-devports-empty',
            }));
            return;
        }

        for (const p of this._ports) {
            const row = new St.BoxLayout({style_class: 'sd-devports-row', x_expand: true});
            const info = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const top = new St.BoxLayout({style_class: 'sd-devports-top'});
            top.add_child(new St.Label({
                text: `:${p.port}`,
                style_class: 'sd-devports-port',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            top.add_child(new St.Label({
                text: p.hint ? `${p.procName} · ${p.hint}` : p.procName,
                style_class: 'sd-devports-proc',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            info.add_child(top);
            info.add_child(new St.Label({
                text: p.pid ? `PID ${p.pid} · ${p.host}` : p.host,
                style_class: 'sd-devports-sub',
            }));
            row.add_child(info);

            const url = `http://localhost:${p.port}`;
            const mkAct = (icon, tip, cls, cb) => {
                const b = new St.Button({
                    style_class: `button sd-dl-act ${cls || ''}`.trim(),
                    can_focus: true,
                    accessible_name: tip,
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({icon_name: icon, icon_size: 14}),
                });
                b.connect('clicked', cb);
                return b;
            };

            if (!p.isDb) {
                row.add_child(mkAct('web-browser-symbolic', `Abrir ${url}`, '', () => {
                    this.menu.close(false);
                    try { Gio.AppInfo.launch_default_for_uri(url, null); } catch (_e) {}
                }));
            }
            row.add_child(mkAct('edit-copy-symbolic', `Copiar ${url}`, '', () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, url);
                Main.notify('Portas Locais', `${url} copiado!`);
            }));
            if (p.pid > 0 && !PROTECTED_PROCS.has((p.procName || '').toLowerCase())) {
                row.add_child(mkAct('process-stop-symbolic', `Encerrar PID ${p.pid}`, 'meny-btn-danger', () => {
                    this._killPid(p.pid, p.port, p.procName);
                }));
            }
            this._listBox.add_child(row);
        }
    }

    async _killPid(pid, port, expectedName = '') {
        if (!Number.isInteger(pid) || pid <= 1)
            return;
        if (PROTECTED_PROCS.has((expectedName || '').toLowerCase())) {
            Main.notify('Portas Locais', `Processo de sistema protegido (${expectedName}) não pode ser encerrado aqui.`);
            return;
        }
        try {
            // Revalida via ss que o mesmo PID + nome ainda está escutando nesta porta (evita PID reutilizado)
            const freshRaw = await runSsAsync();
            if (this._destroyed) return;
            const live = parseListeningPorts(freshRaw, true).find(x => x.port === port && x.pid === pid);
            if (!live || PROTECTED_PROCS.has((live.procName || '').toLowerCase()) ||
                (expectedName && live.procName && live.procName !== expectedName)) {
                Main.notify('Portas Locais', `PID ${pid} não está mais escutando em :${port}. Lista atualizada.`);
                this._refresh();
                return;
            }
            const proc = Gio.Subprocess.new(['kill', '-TERM', String(pid)], Gio.SubprocessFlags.NONE);
            proc.wait_check_async(null, (p, res) => {
                try {
                    p.wait_check_finish(res);
                    Main.notify('Portas Locais', `Processo ${live.procName} (PID ${pid}, :${port}) encerrado.`);
                } catch (_e) {
                    Main.notify('Portas Locais', `Não foi possível encerrar PID ${pid} (sem permissão).`);
                }
                const tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
                    this._refreshTimerIds.delete(tid);
                    if (!this._destroyed)
                        this._refresh();
                    return GLib.SOURCE_REMOVE;
                });
                this._refreshTimerIds.add(tid);
            });
        } catch (e) {
            Main.notify('Portas Locais', `Erro ao encerrar PID ${pid}: ${e.message}`);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        for (const id of this._refreshTimerIds)
            GLib.source_remove(id);
        this._refreshTimerIds.clear();
        super.destroy();
    }
});
