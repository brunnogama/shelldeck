// Applet Containers e Serviços: gerencia containers (Podman / Docker) e serviços systemd favoritos.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {switchRow} from './rows.js';

const VALID_UNIT = /^[a-zA-Z0-9@_.:-]+$/;
const VALID_CID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

function run(argv, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        let timer = 0;
        try {
            const p = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            if (timeoutMs > 0) {
                timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                    timer = 0;
                    try { p.force_exit(); } catch (_e) {}
                    reject(new Error('Tempo limite excedido'));
                    return GLib.SOURCE_REMOVE;
                });
            }
            p.communicate_utf8_async(null, null, (proc, res) => {
                if (timer) {
                    GLib.source_remove(timer);
                    timer = 0;
                }
                try {
                    const [, out, err] = proc.communicate_utf8_finish(res);
                    resolve({ok: proc.get_successful(), out: out ?? '', err: err ?? ''});
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            if (timer) GLib.source_remove(timer);
            reject(e);
        }
    });
}

function parsePodmanJson(out) {
    const raw = JSON.parse(out || '[]');
    if (!Array.isArray(raw))
        return [];
    return raw.map(c => {
        const names = Array.isArray(c.Names) ? c.Names : [c.Names ?? c.Id?.slice(0, 12) ?? '?'];
        const state = `${c.State ?? ''}`.toLowerCase();
        const running = state === 'running' || state.startsWith('up');
        const ports = (c.Ports ?? [])
            .map(p => (p.host_port ? `:${p.host_port}` : (p.container_port ? `:${p.container_port}` : '')))
            .filter(Boolean);
        const image = `${c.Image ?? ''}`.split('/').pop() ?? '';
        return {
            engine: 'podman',
            id: `${c.Id ?? names[0]}`.slice(0, 64),
            name: `${names[0]}`.replace(/^\//, ''),
            running,
            detail: [running ? 'em execução' : 'parado', image, ...ports.slice(0, 2)].filter(Boolean).join(' · '),
        };
    });
}

function parseDockerJsonLines(out) {
    const list = [];
    for (const line of out.split('\n')) {
        const t = line.trim();
        if (!t)
            continue;
        try {
            const c = JSON.parse(t);
            const state = `${c.State ?? c.Status ?? ''}`.toLowerCase();
            const running = state === 'running' || state.startsWith('up');
            const image = `${c.Image ?? ''}`.split('/').pop() ?? '';
            list.push({
                engine: 'docker',
                id: `${c.ID ?? c.Names ?? ''}`.slice(0, 64),
                name: `${c.Names ?? c.ID ?? '?'}`.replace(/^\//, ''),
                running,
                detail: [running ? 'em execução' : 'parado', image].filter(Boolean).join(' · '),
            });
        } catch (_e) { /* linha inválida */ }
    }
    return list;
}

export const ContainersApplet = GObject.registerClass(
class ContainersApplet extends Applet {
    _init(ctx) {
        super._init('containers', 'Containers e serviços');
        this._ctx = ctx;
        this._settings = ctx.settings;
        this._destroyed = false;
        this._busy = false;
        this._containers = [];
        this._services = [];

        this._icon = new St.Icon({
            icon_name: 'application-x-addon-symbolic',
            style_class: 'system-status-icon',
        });
        this._countLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'meny-monitor-label',
            visible: false,
        });
        this._iconBox.add_child(this._icon);
        this._iconBox.add_child(this._countLabel);

        this._card = this.addWidget(new MenuCard({
            iconName: 'application-x-addon-symbolic',
            title: 'Containers e serviços',
            detail: 'Carregando…',
            withRefresh: true,
        }));
        this._card.connect('refresh-clicked', () => this.refresh());
        this._card.addAction('emblem-system-symbolic', 'Configurar serviços', () => {
            this.menu.close(false);
            this._ctx.openPrefs?.();
        });

        this._body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-list',
        });
        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style_class: 'meny-thin-scroll',
            style: 'max-height: 380px;',
        });
        scroll.set_child(this._body);
        this.addWidget(scroll);

        this._settings.connectObject('changed::containers-services', () => this.refresh(), this);
        this._startId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            this._startId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    onOpen() {
        this.refresh();
    }

    async _fetchContainers() {
        const out = [];
        const podman = GLib.find_program_in_path('podman');
        const docker = GLib.find_program_in_path('docker');
        this._hasEngine = !!(podman || docker);

        if (podman) {
            try {
                const r = await run([podman, 'ps', '-a', '--format', 'json']);
                if (r.ok && r.out.trim())
                    out.push(...parsePodmanJson(r.out));
            } catch (_e) { /* podman indisponível */ }
        }
        if (docker) {
            try {
                const r = await run([docker, 'ps', '-a', '--format', '{{json .}}']);
                if (r.ok && r.out.trim()) {
                    // Evita duplicatas quando podman-docker aponta docker -> podman
                    const seenIds = new Set(out.map(c => c.id.slice(0, 12)));
                    const seenNames = new Set(out.map(c => c.name));
                    for (const c of parseDockerJsonLines(r.out)) {
                        if (!seenIds.has(c.id.slice(0, 12)) && !seenNames.has(c.name))
                            out.push(c);
                    }
                }
            } catch (_e) { /* docker daemon parado */ }
        }
        return out.sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name));
    }

    async _fetchServices() {
        const raw = this._settings.get_strv('containers-services');
        const systemctl = GLib.find_program_in_path('systemctl');
        if (!systemctl || !raw.length)
            return [];

        const list = [];
        for (const entry of raw) {
            const trimmed = entry.trim();
            if (!trimmed)
                continue;
            const isUser = trimmed.startsWith('user:');
            const unit = isUser ? trimmed.slice(5).trim() : trimmed;
            if (!VALID_UNIT.test(unit))
                continue;
            const argv = isUser ? [systemctl, '--user', 'is-active', unit] : [systemctl, 'is-active', unit];
            try {
                const r = await run(argv);
                const state = r.out.trim() || 'inactive';
                list.push({
                    unit,
                    isUser,
                    active: state === 'active',
                    state,
                });
            } catch (_e) {
                list.push({unit, isUser, active: false, state: 'desconhecido'});
            }
        }
        return list;
    }

    async refresh() {
        if (this._destroyed)
            return;
        if (this._busy) {
            this._pendingRefresh = true;
            return;
        }
        this._busy = true;
        this._pendingRefresh = false;
        try {
            const [containers, services] = await Promise.all([
                this._fetchContainers(),
                this._fetchServices(),
            ]);
            if (this._destroyed)
                return;
            this._containers = containers;
            this._services = services;
            this._render();
        } catch (e) {
            console.error(`[meny] containers: ${e.message}`);
        } finally {
            this._busy = false;
            if (this._pendingRefresh && !this._destroyed) {
                this._pendingRefresh = false;
                this.refresh();
            }
        }
    }

    _render() {
        const runningC = this._containers.filter(c => c.running).length;
        const activeS = this._services.filter(s => s.active).length;
        const totalOn = runningC + activeS;

        this._countLabel.visible = runningC > 0;
        this._countLabel.text = runningC > 0 ? `${runningC}` : '';

        const parts = [];
        if (this._containers.length)
            parts.push(`${runningC}/${this._containers.length} container${this._containers.length > 1 ? 's' : ''}`);
        if (this._services.length)
            parts.push(`${activeS}/${this._services.length} serviço${this._services.length > 1 ? 's' : ''}`);
        this._card.setDetail(parts.length ? parts.join(' · ') : (totalOn ? `${totalOn} ativo(s)` : 'Nenhum container ou serviço'));

        this._body.destroy_all_children();

        // Containers
        if (this._containers.length) {
            this._body.add_child(new St.Label({text: 'Containers', style_class: 'agenda-day'}));
            for (const c of this._containers) {
                const row = switchRow(c.name, want => this._toggleContainer(c, want, row), c.detail);
                row.set(c.running);
                this._body.add_child(row.actor);
            }
        } else if (!this._services.length) {
            const msg = this._hasEngine
                ? 'Nenhum container encontrado no Podman/Docker. Você também pode adicionar serviços systemd nas configurações.'
                : 'Instale Podman ou Docker, ou adicione serviços systemd em Configurações do ShellDeck → Sistema.';
            const l = new St.Label({text: msg, style_class: 'casa-empty'});
            l.clutter_text.line_wrap = true;
            this._body.add_child(l);
        }

        // Serviços systemd
        if (this._services.length) {
            this._body.add_child(new St.Label({text: 'Serviços systemd', style_class: 'agenda-day'}));
            for (const s of this._services) {
                const detail = `${s.active ? 'ativo' : s.state}${s.isUser ? ' · usuário' : ' · sistema'}`;
                const row = switchRow(s.unit, want => this._toggleService(s, want, row), detail);
                row.set(s.active);
                this._body.add_child(row.actor);
            }
        }
    }

    async _toggleContainer(c, want, row) {
        if (!VALID_CID.test(c.id))
            return;
        const bin = GLib.find_program_in_path(c.engine);
        if (!bin)
            return;
        row.setDetail(want ? 'Iniciando…' : 'Parando…');
        try {
            const r = await run([bin, want ? 'start' : 'stop', c.id]);
            if (!r.ok && r.err.trim())
                Main.notify('Containers', r.err.trim().split('\n')[0]);
        } catch (e) {
            console.error(`[meny] container ${c.name}: ${e.message}`);
        }
        await this.refresh();
    }

    async _toggleService(s, want, row) {
        if (!VALID_UNIT.test(s.unit))
            return;
        const systemctl = GLib.find_program_in_path('systemctl');
        if (!systemctl)
            return;
        row.setDetail(want ? 'Iniciando…' : 'Parando…');
        const argv = s.isUser
            ? [systemctl, '--user', want ? 'start' : 'stop', s.unit]
            : [systemctl, want ? 'start' : 'stop', s.unit];
        try {
            const r = await run(argv);
            if (!r.ok && r.err.trim())
                Main.notify('Serviços', r.err.trim().split('\n')[0]);
        } catch (e) {
            console.error(`[meny] serviço ${s.unit}: ${e.message}`);
        }
        await this.refresh();
    }

    destroy() {
        this._destroyed = true;
        if (this._startId)
            GLib.source_remove(this._startId);
        this._startId = 0;
        this._settings?.disconnectObject(this);
        super.destroy();
    }
});
