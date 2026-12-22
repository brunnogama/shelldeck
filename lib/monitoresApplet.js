// Applet Monitores: brilho dos monitores externos via DDC/CI (programa `ddcutil`).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';

const CACHE_MS = 60 * 1000;

function run(argv) {
    return new Promise((resolve, reject) => {
        try {
            const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            p.communicate_utf8_async(null, null, (proc, res) => {
                try {
                    const [, out, err] = proc.communicate_utf8_finish(res);
                    resolve({ok: proc.get_successful(), out: out ?? '', err: err ?? ''});
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

export const MonitoresApplet = GObject.registerClass(
class MonitoresApplet extends Applet {
    _init(_ctx) {
        super._init('monitores', 'Monitores');
        this._icon = new St.Icon({icon_name: 'video-display-symbolic', style_class: 'system-status-icon'});
        this._iconBox.add_child(this._icon);
        this._card = this.addWidget(new MenuCard({iconName: 'display-brightness-symbolic', title: 'Monitores', detail: ''}));
        this._body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list monitores-body'});
        this.addWidget(this._body);
        this._detectedAt = 0;
        this._busy = false;
        this._destroyed = false;
        this._displays = [];
        this.container.visible = false;

        Main.layoutManager.connectObject('monitors-changed', () => this._detect(true), this);
        this._startId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            this._startId = 0;
            this._detect(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    afterPlace() {
        this._syncVisible();
    }

    _syncVisible() {
        this.container.visible = this._displays.length > 0 || this.menu.isOpen;
    }

    onOpen() {
        if (!this._detectedAt || Date.now() - this._detectedAt > CACHE_MS)
            this._detect();
    }

    _onOpenChanged(isOpen) {
        super._onOpenChanged(isOpen);
        if (!isOpen)
            this._syncVisible();
    }

    _message(text) {
        this._body.destroy_all_children();
        const l = new St.Label({text, style_class: 'casa-empty'});
        l.clutter_text.line_wrap = true;
        this._body.add_child(l);
    }

    async _detect(silent = false) {
        if (this._busy || this._destroyed)
            return;
        this._busy = true;
        this._ddcutil = GLib.find_program_in_path('ddcutil');
        if (!this._ddcutil) {
            this._displays = [];
            this._syncVisible();
            if (!silent) {
                this._card.setDetail('ddcutil não instalado');
                this._message('Para controlar o brilho de monitores externos instale o ddcutil:\n' +
                    'sudo dnf install ddcutil\nsudo modprobe i2c-dev\n(e coloque seu usuário no grupo i2c, depois saia e entre na sessão).');
            }
            this._busy = false;
            return;
        }
        if (!silent)
            this._card.setDetail('Procurando monitores…');
        try {
            const r = await run([this._ddcutil, 'detect', '--brief']);
            if (this._destroyed)
                return;
            const displays = [];
            let cur = null;
            for (const line of r.out.split('\n')) {
                const d = /^Display\s+(\d+)/.exec(line);
                if (d) {
                    cur = {num: Number(d[1]), name: `Monitor ${d[1]}`};
                    displays.push(cur);
                    continue;
                }
                const m = /^\s*Monitor:\s*(.+)$/.exec(line);
                if (m && cur) {
                    const parts = m[1].split(':');
                    cur.name = [parts[0], parts[1]].filter(Boolean).join(' ').trim() || cur.name;
                }
            }
            this._displays = displays;
            this._detectedAt = Date.now();
            this._syncVisible();
            this._body.destroy_all_children();
            if (!displays.length) {
                this._card.setDetail('Nenhum monitor com DDC/CI');
                this._message('Nenhum monitor externo respondeu. Verifique se o DDC/CI está ligado no menu do monitor ' +
                    'e se o seu usuário tem acesso a /dev/i2c-* (grupo i2c).');
            } else {
                this._card.setDetail(`${displays.length} monitor${displays.length > 1 ? 'es' : ''}`);
                for (const d of displays)
                    await this._addDisplay(d);
            }
        } catch (e) {
            if (!this._destroyed && !silent) {
                this._card.setDetail('Erro');
                this._message(`Não foi possível consultar os monitores: ${e.message}`);
            }
        } finally {
            this._busy = false;
        }
    }

    async _addDisplay(d) {
        const row = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-row monitores-row'});
        const head = new St.BoxLayout({x_expand: true});
        head.add_child(new St.Label({text: d.name, style_class: 'casa-name', x_expand: true}));
        const pct = new St.Label({text: '…', style_class: 'casa-name'});
        head.add_child(pct);
        row.add_child(head);
        const slider = new Slider(0.5);
        slider.x_expand = true;
        row.add_child(slider);
        this._body.add_child(row);

        let max = 100;
        try {
            const r = await run([this._ddcutil, 'getvcp', '10', '--display', `${d.num}`, '--brief']);
            const m = /VCP\s+10\s+C\s+(\d+)\s+(\d+)/.exec(r.out);
            if (m) {
                max = Number(m[2]) || 100;
                slider.value = Number(m[1]) / max;
                pct.text = `${Math.round(Number(m[1]) / max * 100)}%`;
            } else {
                pct.text = 'indisponível';
                slider.reactive = false;
            }
        } catch (_e) {
            pct.text = 'indisponível';
        }
        slider.connect('notify::value', () => (pct.text = `${Math.round(slider.value * 100)}%`));
        slider.connect('drag-end', () => {
            const value = Math.round(slider.value * max);
            run([this._ddcutil, 'setvcp', '10', `${value}`, '--display', `${d.num}`, '--noverify'])
                .catch(e => console.error(`[meny] brilho do monitor: ${e.message}`));
        });
    }

    destroy() {
        this._destroyed = true;
        if (this._startId)
            GLib.source_remove(this._startId);
        this._startId = 0;
        Main.layoutManager.disconnectObject(this);
        super.destroy();
    }
});
