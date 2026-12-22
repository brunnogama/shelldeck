// Controles de saúde da bateria (desgaste, ciclos, capacidade, tensão) e limite de carga (60/80/100%),
// usados dentro do menu recolhível "Saúde e limite de carga" no applet de Energia.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {batteryPill, levelColor} from './batteryPill.js';

const DEC = new TextDecoder();
const ALLOWED_LIMITS = [60, 80, 100];

function readSys(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? DEC.decode(bytes).trim() : null;
    } catch (_e) {
        return null;
    }
}

function readNum(path) {
    const v = readSys(path);
    if (v === null)
        return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function findBattery() {
    try {
        const dir = Gio.File.new_for_path('/sys/class/power_supply');
        const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null))) {
            const name = info.get_name();
            if (!/^BAT\d+$/.test(name))
                continue;
            const base = `/sys/class/power_supply/${name}`;
            if (readSys(`${base}/type`) === 'Battery') {
                en.close(null);
                return {name, base};
            }
        }
        en.close(null);
    } catch (_e) { /* desktop sem bateria */ }
    return null;
}

function readBatteryStats(bat) {
    if (!bat)
        return null;
    const b = bat.base;
    const eFull = readNum(`${b}/energy_full`);
    const eDes = readNum(`${b}/energy_full_design`);
    const cFull = readNum(`${b}/charge_full`);
    const cDes = readNum(`${b}/charge_full_design`);
    const voltDes = readNum(`${b}/voltage_min_design`) ?? readNum(`${b}/voltage_now`);

    let health = null;
    let fullWh = null;
    let designWh = null;
    if (eFull && eDes) {
        health = Math.min(100, Math.round(100 * eFull / eDes));
        fullWh = eFull / 1e6;
        designWh = eDes / 1e6;
    } else if (cFull && cDes) {
        health = Math.min(100, Math.round(100 * cFull / cDes));
        if (voltDes) {
            fullWh = (cFull * voltDes) / 1e12;
            designWh = (cDes * voltDes) / 1e12;
        }
    }

    const threshPath = `${b}/charge_control_end_threshold`;
    const threshold = GLib.file_test(threshPath, GLib.FileTest.EXISTS) ? readNum(threshPath) : null;
    const cycles = readNum(`${b}/cycle_count`);
    const voltNow = readNum(`${b}/voltage_now`);
    const model = [readSys(`${b}/manufacturer`), readSys(`${b}/model_name`)].filter(Boolean).join(' ');

    return {
        threshPath: threshold !== null ? threshPath : null,
        threshold,
        health,
        fullWh,
        designWh,
        cycles: cycles !== null && cycles >= 0 ? cycles : null,
        voltV: voltNow ? voltNow / 1e6 : null,
        model,
    };
}

function writeThreshold(path, value) {
    return new Promise((resolve, reject) => {
        if (!/^\/sys\/class\/power_supply\/BAT\d+\/charge_control_end_threshold$/.test(path)) {
            reject(new Error('Caminho inválido'));
            return;
        }
        if (!ALLOWED_LIMITS.includes(value)) {
            reject(new Error('Limite inválido'));
            return;
        }
        try {
            GLib.file_set_contents(path, `${value}\n`);
            resolve();
            return;
        } catch (_e) { /* precisa de permissão de root */ }

        try {
            const proc = Gio.Subprocess.new(
                ['pkexec', 'tee', path],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(`${value}\n`, null, (p, res) => {
                try {
                    const [, , err] = p.communicate_utf8_finish(res);
                    if (p.get_successful())
                        resolve();
                    else
                        reject(new Error((err ?? '').trim() || 'Autorização cancelada'));
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

export class BatteryHealthControls {
    constructor(parent, setDetail) {
        this._parent = parent;
        this._setDetail = setDetail;
        this._bat = findBattery();
        this._destroyed = false;
        this.sync();
    }

    get available() {
        return !!this._bat;
    }

    _kvRow(label, value) {
        const row = new St.BoxLayout({x_expand: true, style_class: 'meny-monitor-row'});
        row.add_child(new St.Label({text: label, x_expand: true, style_class: 'casa-state'}));
        row.add_child(new St.Label({text: value, style_class: 'meny-monitor-value'}));
        return row;
    }

    sync() {
        if (this._destroyed)
            return;
        const s = readBatteryStats(this._bat);
        this._parent.destroy_all_children();
        if (!s) {
            this._setDetail?.('Indisponível');
            return;
        }

        const parts = [];
        if (s.health !== null)
            parts.push(`Saúde ${s.health}%`);
        if (s.threshold !== null)
            parts.push(`limite ${s.threshold}%`);
        else if (s.cycles !== null)
            parts.push(`${s.cycles} ciclos`);
        this._setDetail?.(parts.join(' · '));

        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-row meny-bat-box',
        });
        if (s.health !== null) {
            const top = new St.BoxLayout({x_expand: true, style_class: 'meny-monitor-row'});
            top.add_child(new St.Label({text: 'Saúde', x_expand: true, style_class: 'casa-state'}));
            const right = new St.BoxLayout({style_class: 'meny-battery', y_align: Clutter.ActorAlign.CENTER});
            right.add_child(batteryPill(s.health));
            const [r, g, b] = levelColor(s.health);
            right.add_child(new St.Label({
                text: `${s.health}%`,
                style_class: 'meny-monitor-value',
                style: `color: rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)});`,
            }));
            top.add_child(right);
            card.add_child(top);
        }
        if (s.fullWh && s.designWh)
            card.add_child(this._kvRow('Capacidade', `${s.fullWh.toFixed(1)} / ${s.designWh.toFixed(1)} Wh`));
        if (s.cycles !== null)
            card.add_child(this._kvRow('Ciclos', `${s.cycles}`));
        if (s.voltV)
            card.add_child(this._kvRow('Tensão', `${s.voltV.toFixed(2)} V`));
        if (s.model)
            card.add_child(this._kvRow('Modelo', s.model));
        this._parent.add_child(card);

        if (s.threshPath) {
            this._parent.add_child(new St.Label({text: 'Limite de carga', style_class: 'agenda-day'}));
            const row = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
            for (const val of ALLOWED_LIMITS) {
                const active = s.threshold === val;
                const btn = new St.Button({
                    label: val === 100 ? '100%' : `${val}%`,
                    style_class: `button casa-pill${active ? ' casa-pill-on' : ''}`,
                    can_focus: true,
                    x_expand: true,
                });
                btn.connect('clicked', () => this._setLimit(s.threshPath, val));
                row.add_child(btn);
            }
            this._parent.add_child(row);
        }
    }

    async _setLimit(path, val) {
        try {
            await writeThreshold(path, val);
            Main.notify('Limite de carga', `Bateria limitada a ${val}%.`);
        } catch (e) {
            console.error(`[meny] limite de bateria: ${e.message}`);
            Main.notify('Limite de carga', `Não foi possível alterar: ${e.message}`);
        }
        this.sync();
    }

    destroy() {
        this._destroyed = true;
    }
}
