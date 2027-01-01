// Monitor do sistema: CPU, memória e temperatura na barra, com os
// processos mais pesados no menu.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {findCpuTempPath} from './hwProfile.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const decoder = new TextDecoder();

function readFile(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : '';
    } catch (_e) {
        return '';
    }
}

function findTempPath() {
    // prefere o sensor do pacote da CPU
    let fallback = null;
    for (let i = 0; i < 20; i++) {
        const base = `/sys/class/thermal/thermal_zone${i}`;
        const type = readFile(`${base}/type`).trim();
        if (!type)
            continue;
        if (type === 'x86_pkg_temp' || type === 'TCPU')
            return `${base}/temp`;
        fallback ??= `${base}/temp`;
    }
    return fallback;
}

export const MonitorApplet = GObject.registerClass(
class MonitorApplet extends Applet {
    _init(ctx) {
        super._init('monitor', 'Monitor do sistema');
        this._settings = ctx.settings;
        this._tempPath = findCpuTempPath();
        this._prevCpu = null;

        // Pílula estilizada com chips coloridos de CPU, RAM e Temperatura
        this._pill = new St.BoxLayout({style_class: 'sd-bar-pill sd-res-pill'});

        this._cpuBox = new St.BoxLayout({style_class: 'sd-res-item sd-res-cpu'});
        this._cpuBox.add_child(new St.Icon({icon_name: 'power-profile-performance-symbolic', icon_size: 14}));
        this._cpuLbl = new St.Label({text: '…', y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-bar-lbl'});
        this._cpuBox.add_child(this._cpuLbl);

        this._ramBox = new St.BoxLayout({style_class: 'sd-res-item sd-res-ram'});
        this._ramBox.add_child(new St.Icon({icon_name: 'media-memory-symbolic', icon_size: 14}));
        this._ramLbl = new St.Label({text: '…', y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-bar-lbl'});
        this._ramBox.add_child(this._ramLbl);

        this._tempBox = new St.BoxLayout({style_class: 'sd-res-item sd-res-temp', visible: false});
        this._tempBox.add_child(new St.Icon({icon_name: 'temperature-symbolic', icon_size: 14}));
        this._tempLbl = new St.Label({text: '', y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-bar-lbl'});
        this._tempBox.add_child(this._tempLbl);

        this._pill.add_child(this._cpuBox);
        this._pill.add_child(this._ramBox);
        this._pill.add_child(this._tempBox);
        this._iconBox.add_child(this._pill);

        this._card = this.addWidget(new MenuCard({
            iconName: 'power-profile-performance-symbolic', title: 'Sistema',
        }));
        this._metricsCard = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-row meny-bat-box',
        });
        this._content.add_child(this._metricsCard);
        this._cpuRow = this._row('CPU');
        this._memRow = this._row('Memória');
        this._swapRow = this._row('Swap');
        this._tempRow = this._row('Temperatura');
        this._cpuHist = [];
        this._memHist = [];
        this._graph = new St.DrawingArea({
            style_class: 'meny-monitor-graph',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            height: 56,
        });
        this._graph.connect('repaint', area => this._drawGraph(area));
        this._content.add_child(this._graph);

        this._procBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-row meny-monitor-procs',
        });
        this._content.add_child(this._procBox);
        this._lastAlert = 0;
        this._confirmPid = null;

        this._sample();
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            this._sample();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _row(title) {
        const box = new St.BoxLayout({x_expand: true, style_class: 'meny-monitor-row'});
        box.add_child(new St.Label({text: title, x_expand: true, style_class: 'casa-state'}));
        const value = new St.Label({style_class: 'meny-monitor-value'});
        box.add_child(value);
        this._metricsCard.add_child(box);
        return value;
    }

    _cpuPercent() {
        const line = readFile('/proc/stat').split('\n')[0];
        const f = line.trim().split(/\s+/).slice(1).map(Number);
        const idle = f[3] + (f[4] ?? 0);
        const total = f.reduce((a, b) => a + b, 0);
        let pct = 0;
        if (this._prevCpu) {
            const dt = total - this._prevCpu.total;
            const di = idle - this._prevCpu.idle;
            pct = dt > 0 ? Math.round(100 * (dt - di) / dt) : 0;
        }
        this._prevCpu = {idle, total};
        return pct;
    }

    _memory() {
        const m = {};
        for (const line of readFile('/proc/meminfo').split('\n')) {
            const [k, v] = line.split(':');
            if (v)
                m[k] = parseInt(v, 10) / 1048576; // kB -> GiB
        }
        return {
            used: m.MemTotal - m.MemAvailable,
            total: m.MemTotal,
            swapUsed: m.SwapTotal - m.SwapFree,
            swapTotal: m.SwapTotal,
        };
    }

    _temperature() {
        if (!this._tempPath)
            return null;
        const v = parseInt(readFile(this._tempPath), 10);
        return Number.isNaN(v) ? null : Math.round(v / 1000);
    }

    _sample() {
        const cpu = this._cpuPercent();
        const mem = this._memory();
        const temp = this._temperature();
        const memPct = Math.round(100 * mem.used / mem.total);

        const setLevel = (box, val, warn, crit) => {
            box.remove_style_class_name('sd-res-warn');
            box.remove_style_class_name('sd-res-crit');
            if (val >= crit) box.add_style_class_name('sd-res-crit');
            else if (val >= warn) box.add_style_class_name('sd-res-warn');
        };
        this._cpuLbl.text = `${cpu}%`;
        setLevel(this._cpuBox, cpu, 65, 85);
        this._ramLbl.text = `${memPct}%`;
        setLevel(this._ramBox, memPct, 75, 90);
        const showTemp = temp !== null && this._settings.get_boolean('monitor-show-temp');
        this._tempBox.visible = showTemp;
        if (showTemp) {
            this._tempLbl.text = `${temp}°`;
            setLevel(this._tempBox, temp, 68, 82);
        }

        this._cpuRow.text = `${cpu}%`;
        this._memRow.text = `${mem.used.toFixed(1)} / ${mem.total.toFixed(1)} GiB (${memPct}%)`;
        this._swapRow.text = `${mem.swapUsed.toFixed(1)} / ${mem.swapTotal.toFixed(1)} GiB`;
        this._tempRow.text = temp !== null ? `${temp} °C` : 'indisponível';
        this._cpuHist.push(cpu);
        this._memHist.push(memPct);
        if (this._cpuHist.length > 60) {
            this._cpuHist.shift();
            this._memHist.shift();
        }
        if (this.menu.isOpen)
            this._graph.queue_repaint();
        this._checkTempAlert(temp);
        this._card.setDetail(`CPU ${cpu}% · RAM ${memPct}%` +
            (temp !== null ? ` · ${temp} °C` : ''));
    }

    _notifyTempAlert(temp) {
        const title = 'Temperatura alta';
        const body = `A CPU está a ${temp} °C. Feche apps pesados para esfriar.`;
        try {
            const gicon = Gio.ThemedIcon.new_from_names([
                'temperature-symbolic',
                'sensors-temperature-symbolic',
                'dialog-warning-symbolic',
            ]);
            if (!this._tempNotifSource) {
                const src = new MessageTray.Source({
                    title: 'Monitor do sistema',
                    icon: gicon,
                });
                src._shelldeckOwn = true;
                src._shelldeckKind = 'system';
                src.connect('destroy', () => {
                    if (this._tempNotifSource === src)
                        this._tempNotifSource = null;
                });
                Main.messageTray.add(src);
                this._tempNotifSource = src;
            }
            const n = new MessageTray.Notification({
                source: this._tempNotifSource,
                title,
                body,
                gicon,
                urgency: MessageTray.Urgency.HIGH,
                isTransient: true,
            });
            this._tempNotifSource.addNotification(n);
        } catch (e) {
            console.error(`[meny] monitor temp notify: ${e.message}`);
            Main.notify(title, body);
        }
    }

    _checkTempAlert(temp) {
        const limit = this._settings.get_int('monitor-temp-alert');
        if (!limit || temp === null)
            return;
        const now = Date.now();
        if (temp >= limit && now - this._lastAlert > 10 * 60 * 1000) {
            this._lastAlert = now;
            this._notifyTempAlert(temp);
        }
        if (temp < limit - 5)
            this._lastAlert = 0;
    }

    _drawGraph(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const line = (hist, r, g, b, a) => {
            if (hist.length < 2)
                return;
            const step = w / 59;
            const x0 = w - (hist.length - 1) * step;
            cr.moveTo(x0, h);
            hist.forEach((v, i) => cr.lineTo(x0 + i * step, h - (v / 100) * (h - 2) - 1));
            cr.lineTo(w, h);
            cr.closePath();
            cr.setSourceRGBA(r, g, b, a * 0.18);
            cr.fillPreserve();
            cr.newPath();
            hist.forEach((v, i) => {
                const x = x0 + i * step;
                const y = h - (v / 100) * (h - 2) - 1;
                if (i === 0)
                    cr.moveTo(x, y);
                else
                    cr.lineTo(x, y);
            });
            cr.setSourceRGBA(r, g, b, a);
            cr.setLineWidth(1.6);
            cr.stroke();
        };
        line(this._memHist, 0.62, 0.78, 1, 0.9);
        line(this._cpuHist, 1, 1, 1, 0.95);
        cr.$dispose();
    }

    onOpen() {
        this._sample();
        this._loadTopProcesses();
    }

    _loadTopProcesses() {
        try {
            const proc = Gio.Subprocess.new(
                ['ps', '-eo', 'pid,user:32,pcpu,rss,comm', '--sort=-pcpu', '--no-headers'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    this._showProcesses(out);
                } catch (_e) {
                    // menu fechado ou ps indisponível
                }
            });
        } catch (e) {
            console.error(`[meny] ps: ${e}`);
        }
    }

    _showProcesses(out) {
        const me = GLib.get_user_name();
        const protectedNames = new Set(['gnome-shell', 'Xwayland', 'systemd', 'pipewire',
            'wireplumber', 'dbus-broker', 'dbus-broker-lau', 'gnome-session-b',
            'gnome-session-i', 'gdm-wayland-ses']);
        const rows = [];
        for (const line of out.trim().split('\n')) {
            const m = line.trim().match(/^(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(.*)$/);
            if (!m || m[2] !== me || m[5] === 'ps')
                continue;
            rows.push({pid: parseInt(m[1], 10), cpu: m[3], mb: Math.round(parseInt(m[4], 10) / 1024), name: m[5]});
            if (rows.length === 5)
                break;
        }

        this._procBox.destroy_all_children();
        this._procBox.add_child(new St.Label({
            text: 'Mais pesados (CPU)',
            style_class: 'meny-monitor-procs-title',
        }));
        for (const r of rows) {
            const row = new St.BoxLayout({style_class: 'meny-monitor-proc-row', x_expand: true});
            row.add_child(new St.Label({
                text: `${r.cpu.padStart(5)}%  ${String(r.mb).padStart(5)} MB  ${r.name.slice(0, 22)}`,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'meny-monitor-proc-text',
            }));
            if (!protectedNames.has(r.name)) {
                const btn = new St.Button({
                    style_class: 'icon-button flat meny-monitor-kill',
                    can_focus: true,
                    accessible_name: `Encerrar ${r.name}`,
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                });
                btn.connect('clicked', () => this._killClicked(r, btn));
                row.add_child(btn);
            }
            this._procBox.add_child(row);
        }
    }

    // primeiro clique pede confirmação; o segundo envia SIGTERM (encerramento gentil)
    _killClicked(r, btn) {
        if (this._confirmPid !== r.pid) {
            this._confirmPid = r.pid;
            btn.set_child(new St.Label({text: 'Encerrar?', style_class: 'meny-monitor-confirm'}));
            if (this._confirmTimer)
                GLib.source_remove(this._confirmTimer);
            this._confirmTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                this._confirmTimer = 0;
                this._confirmPid = null;
                this._loadTopProcesses();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._confirmPid = null;
        try {
            Gio.Subprocess.new(['kill', '-TERM', String(r.pid)], Gio.SubprocessFlags.NONE);
        } catch (e) {
            console.error(`[meny] kill ${r.pid}: ${e}`);
        }
        if (this._killRefreshId)
            GLib.source_remove(this._killRefreshId);
        this._killRefreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            this._killRefreshId = 0;
            this._loadTopProcesses();
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._killRefreshId)
            GLib.source_remove(this._killRefreshId);
        this._killRefreshId = 0;
        if (this._confirmTimer)
            GLib.source_remove(this._confirmTimer);
        this._confirmTimer = 0;
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
        this._tempNotifSource = null;
        super.destroy();
    }
});
