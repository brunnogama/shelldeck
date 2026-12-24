// Applet Monitores externos: controle completo via DDC/CI (brilho, contraste, volume, presets e
// troca de entrada HDMI 1 / HDMI 2 / DisplayPort), perfis de tela + Hz (DisplayConfig) e Modo Mesa automático.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {makeExpander} from './expander.js';
import {switchRow} from './rows.js';
import {ULTRAWIDE_ICON, UltrawideSection, hasUltrawideMonitor} from './ultrawideApplet.js';

const CACHE_MS = 60 * 1000;
const DC_BUS = 'org.gnome.Mutter.DisplayConfig';
const DC_PATH = '/org/gnome/Mutter/DisplayConfig';

const INPUTS = [
    ['0x11', 'HDMI 1'],
    ['0x12', 'HDMI 2'],
    ['0x0f', 'DisplayPort'],
];
const PRESETS = [
    ['Noite', 25, 55],
    ['Trabalho', 60, 75],
    ['Dia', 100, 80],
];

let _ddcQueue = Promise.resolve();

function run(argv, timeoutMs = 10_000) {
    const exec = () => new Promise((resolve, reject) => {
        let timer = 0;
        try {
            const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            if (timeoutMs > 0) {
                timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                    timer = 0;
                    try { p.force_exit(); } catch (_e) {}
                    reject(new Error('Tempo limite excedido no ddcutil'));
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
    // Serializa chamadas ao barramento I2C (ddcutil paralelo causa erro de barramento ocupado)
    const next = _ddcQueue.then(exec, exec);
    _ddcQueue = next.catch(() => {});
    return next;
}

function getDisplayState() {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            DC_BUS, DC_PATH, DC_BUS, 'GetCurrentState',
            null, null, Gio.DBusCallFlags.NONE, 3000, null,
            (conn, res) => {
                try {
                    resolve(conn.call_finish(res).deepUnpack());
                } catch (e) {
                    reject(e);
                }
            });
    });
}

function applyDisplayConfig(serial, logicalMonitors) {
    return new Promise((resolve, reject) => {
        const params = new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [
            serial, 1, logicalMonitors, {},
        ]);
        Gio.DBus.session.call(
            DC_BUS, DC_PATH, DC_BUS, 'ApplyMonitorsConfig',
            params, null, Gio.DBusCallFlags.NONE, 5000, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

function setPowerProfile(profile) {
    Gio.DBus.system.call(
        'org.freedesktop.UPower.PowerProfiles',
        '/org/freedesktop/UPower/PowerProfiles',
        'org.freedesktop.DBus.Properties', 'Set',
        new GLib.Variant('(ssv)', [
            'org.freedesktop.UPower.PowerProfiles',
            'ActiveProfile',
            GLib.Variant.new_string(profile),
        ]),
        null, Gio.DBusCallFlags.NONE, 3000, null, null);
}

export const MonitoresApplet = GObject.registerClass(
class MonitoresApplet extends Applet {
    _init(ctx) {
        super._init('monitores', 'Monitores');
        this._settings = ctx.settings;
        this._icon = new St.Icon({icon_name: 'video-display-symbolic', style_class: 'system-status-icon'});
        this._iconBox.add_child(this._icon);
        this._card = this.addWidget(new MenuCard({
            iconName: 'display-brightness-symbolic',
            title: 'Monitores externos',
            detail: '',
            withRefresh: true,
        }));
        this._card.connect('refresh-clicked', () => this._detect(false, true));
        this.menu.box.add_style_class_name('meny-mon-menu');

        this._body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list monitores-body'});
        this.addWidget(this._body);

        // Perfis de tela + Hz (DisplayConfig)
        this._dcBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list'});
        this.addWidget(this._dcBox);

        // Seção Ultrawide 21:9 (só aparece quando um monitor ultrawide >= 2:1 está conectado)
        this._uw = new UltrawideSection({
            onClose: () => this.menu.close(false),
            onCinemaChanged: on => {
                if (on)
                    this._icon.add_style_class_name('vpndns-ok');
                else
                    this._icon.remove_style_class_name('vpndns-ok');
            },
        });
        this.addWidget(this._uw.actor);

        // Modo Mesa automático (recolhido)
        this._deskExp = makeExpander('Modo Mesa automático', 'computer-symbolic');
        this._deskRow = switchRow('Ativar ao conectar monitor', on => {
            this._settings.set_boolean('monitores-desk-mode', on);
            this._deskRow.set(on);
            this._deskExp.setDetail(on ? 'Ativo' : 'Desligado');
        }, 'Alterna energia para Equilibrado ao plugar e Economia ao desplugar');
        const deskOn = this._settings.get_boolean('monitores-desk-mode');
        this._deskRow.set(deskOn);
        this._deskExp.setDetail(deskOn ? 'Ativo' : 'Desligado');
        this._deskExp.content.add_child(this._deskRow.actor);
        this.addWidget(this._deskExp.actor);

        // Clique do meio alterna Modo Foco (Cinema) quando ultrawide estiver conectado
        this.onStageEvent(event => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS && event.get_button() === 2 && hasUltrawideMonitor()) {
                this._setCinema(!this._curtain.active);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._detectedAt = 0;
        this._busy = false;
        this._destroyed = false;
        this._displays = [];
        this._hadExternal = null;
        this.visible = false;
        this.container.visible = false;

        Main.layoutManager.connectObject('monitors-changed', () => this._onMonitorsChanged(), this);
        this._startId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            this._startId = 0;
            this._detect(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    get _curtain() {
        return this._uw?.curtain;
    }

    _setCinema(on) {
        this._uw?.setCinema(on);
    }

    _tileMulti(preset) {
        this._uw?.tileMulti(preset);
    }

    _placeFocused(fracX, fracW) {
        this._uw?.placeFocused(fracX, fracW);
    }

    afterPlace() {
        this._syncVisible();
    }

    _syncVisible() {
        const hasUw = hasUltrawideMonitor();
        const hasExternal = this._displays.length > 0 || Main.layoutManager.monitors.length > 1 || hasUw;
        const show = hasExternal || this.menu.isOpen;
        this.visible = show;
        this.container.visible = show;

        // Dentro do menu, mostra a seção Ultrawide 21:9 apenas quando houver monitor ultrawide conectado
        if (this._uw?.actor)
            this._uw.actor.visible = hasUw;

        // Ícone dinâmico na barra: widescreen quando conectado a ultrawide, monitor padrão nos demais
        if (hasUw) {
            this._icon.icon_name = null;
            this._icon.gicon = ULTRAWIDE_ICON;
        } else {
            this._icon.gicon = null;
            this._icon.icon_name = 'video-display-symbolic';
        }
    }

    _onMonitorsChanged() {
        this._syncVisible();
        this._detect(true, true);
    }

    onOpen() {
        this._deskExp.setOpen(false);
        this._syncVisible();
        this._uw?.syncState();
        this._refreshDisplayConfig();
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

    _applyDeskMode(hasExternal) {
        if (this._hadExternal === null) {
            this._hadExternal = hasExternal;
            return;
        }
        if (this._hadExternal === hasExternal)
            return;
        this._hadExternal = hasExternal;
        if (!this._settings.get_boolean('monitores-desk-mode'))
            return;
        if (hasExternal) {
            setPowerProfile('balanced');
            Main.notify('Modo Mesa ativado', 'Monitor externo conectado — perfil de energia ajustado para Equilibrado.');
        } else {
            setPowerProfile('power-saver');
            Main.notify('Modo Portátil', 'Monitor externo desconectado — perfil ajustado para Economia de energia.');
        }
    }

    async _detect(silent = false, force = false) {
        if (this._busy || this._destroyed)
            return;
        if (!force && silent && this._detectedAt && Date.now() - this._detectedAt < 3000)
            return;
        this._busy = true;
        this._ddcutil = GLib.find_program_in_path('ddcutil');
        if (!this._ddcutil) {
            this._displays = [];
            this._syncVisible();
            if (!silent) {
                this._card.setDetail('ddcutil não instalado');
                this._message('Para controlar monitores externos instale o ddcutil:\n' +
                    'sudo dnf install ddcutil\nsudo modprobe i2c-dev');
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
            this._applyDeskMode(displays.length > 0);
            this._body.destroy_all_children();
            if (!displays.length) {
                this._card.setDetail('Nenhum monitor com DDC/CI');
                this._message('Nenhum monitor externo respondeu. Verifique se o DDC/CI está ligado no menu do monitor.');
            } else {
                this._card.setDetail(displays.length === 1 ? displays[0].name : `${displays.length} monitores`);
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

    async _getVcp(displayNum, code) {
        try {
            const r = await run([this._ddcutil, 'getvcp', code, '--display', `${displayNum}`, '--brief']);
            const cont = /VCP\s+\S+\s+C\s+(\d+)\s+(\d+)/.exec(r.out);
            if (cont)
                return {type: 'C', val: Number(cont[1]), max: Number(cont[2]) || 100};
            const snc = /VCP\s+\S+\s+SNC\s+(x[0-9a-f]+)/i.exec(r.out);
            if (snc)
                return {type: 'SNC', hex: `0${snc[1].toLowerCase()}`};
        } catch (_e) { /* não suportado */ }
        return null;
    }

    _setVcp(displayNum, code, value) {
        return run([this._ddcutil, 'setvcp', code, `${value}`, '--display', `${displayNum}`, '--noverify'])
            .catch(e => console.error(`[meny] monitor VCP ${code}: ${e.message}`));
    }

    _sliderRow(parent, label, vcp, onRelease) {
        const head = new St.BoxLayout({x_expand: true});
        head.add_child(new St.Label({text: label, style_class: 'casa-state', x_expand: true}));
        const pct = new St.Label({text: `${Math.round(vcp.val / vcp.max * 100)}%`, style_class: 'meny-monitor-value'});
        head.add_child(pct);
        parent.add_child(head);
        const slider = new Slider(vcp.val / vcp.max);
        slider.x_expand = true;
        slider.connect('notify::value', () => (pct.text = `${Math.round(slider.value * 100)}%`));
        slider.connect('drag-end', () => onRelease(Math.round(slider.value * vcp.max)));
        parent.add_child(slider);
        return {slider, pct, max: vcp.max};
    }

    async _addDisplay(d) {
        const card = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-row monitores-row'});
        card.add_child(new St.Label({text: d.name, style_class: 'agenda-title'}));
        this._body.add_child(card);

        const [bri, con, vol, inp] = await Promise.all([
            this._getVcp(d.num, '10'),
            this._getVcp(d.num, '12'),
            this._getVcp(d.num, '62'),
            this._getVcp(d.num, '60'),
        ]);
        if (this._destroyed)
            return;

        // presets rápidos de brilho + contraste
        let briCtl = null;
        let conCtl = null;
        if (bri) {
            const pRow = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
            for (const [name, bVal, cVal] of PRESETS) {
                const b = new St.Button({label: name, style_class: 'button casa-pill', can_focus: true, x_expand: true});
                b.connect('clicked', () => {
                    if (briCtl) {
                        briCtl.slider.value = bVal / briCtl.max;
                        briCtl.pct.text = `${bVal}%`;
                    }
                    this._setVcp(d.num, '10', Math.round((bVal / 100) * (briCtl?.max ?? 100)));
                    if (conCtl) {
                        conCtl.slider.value = cVal / conCtl.max;
                        conCtl.pct.text = `${cVal}%`;
                        this._setVcp(d.num, '12', Math.round((cVal / 100) * conCtl.max));
                    }
                });
                pRow.add_child(b);
            }
            card.add_child(pRow);
            briCtl = this._sliderRow(card, 'Brilho', bri, v => this._setVcp(d.num, '10', v));
        }
        if (con)
            conCtl = this._sliderRow(card, 'Contraste', con, v => this._setVcp(d.num, '12', v));
        if (vol)
            this._sliderRow(card, 'Volume do monitor', vol, v => this._setVcp(d.num, '62', v));

        // troca de entrada (HDMI 1 / HDMI 2 / DisplayPort)
        if (inp) {
            card.add_child(new St.Label({text: 'Entrada de vídeo', style_class: 'casa-state'}));
            const iRow = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
            const btns = [];
            for (const [hex, label] of INPUTS) {
                const active = inp.hex === hex;
                const b = new St.Button({
                    label,
                    style_class: `button casa-pill${active ? ' casa-pill-on' : ''}`,
                    can_focus: true,
                    x_expand: true,
                });
                b.connect('clicked', () => {
                    btns.forEach(x => x.remove_style_class_name('casa-pill-on'));
                    b.add_style_class_name('casa-pill-on');
                    this._setVcp(d.num, '60', hex);
                });
                btns.push(b);
                iRow.add_child(b);
            }
            card.add_child(iRow);
        }
    }

    // ---------------- Perfis de tela e Hz via Mutter DisplayConfig ----------------
    async _refreshDisplayConfig() {
        this._dcBox.destroy_all_children();
        let state;
        try {
            state = await getDisplayState();
        } catch (_e) {
            return;
        }
        if (this._destroyed)
            return;
        const [serial, monitors, logicals] = state;
        const parsed = monitors.map(([ids, modes, props]) => {
            const [conn, vendor, product] = ids;
            const builtin = !!props['is-builtin']?.deepUnpack?.() || /^eDP/i.test(conn);
            const cur = modes.find(m => m[6]?.['is-current']?.deepUnpack?.()) ?? null;
            const pref = modes.find(m => m[6]?.['is-preferred']?.deepUnpack?.()) ?? modes[0];
            return {conn, vendor, product, builtin, modes, cur, pref};
        });

        const ext = parsed.find(m => !m.builtin);
        const lap = parsed.find(m => m.builtin);
        if (!ext)
            return;

        // resumo resolução + Hz no cabeçalho
        if (ext.cur)
            this._card.setDetail(`${ext.cur[1]}×${ext.cur[2]} · ${Math.round(ext.cur[3])} Hz`);

        const card = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-row monitores-row'});

        // perfis (Estendido / Só externo / Só notebook)
        if (lap) {
            card.add_child(new St.Label({text: 'Modo de exibição', style_class: 'casa-state'}));
            const activeConns = new Set(logicals.flatMap(l => l[5].map(m => m[0])));
            const mode = activeConns.has(ext.conn) && activeConns.has(lap.conn) ? 'extend'
                : (activeConns.has(ext.conn) ? 'ext' : 'lap');
            const mRow = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
            for (const [id, label] of [['extend', 'Estendido'], ['ext', 'Só externo'], ['lap', 'Só notebook']]) {
                const b = new St.Button({
                    label,
                    style_class: `button casa-pill${mode === id ? ' casa-pill-on' : ''}`,
                    can_focus: true,
                    x_expand: true,
                });
                b.connect('clicked', () => this._applyMode(serial, ext, lap, id));
                mRow.add_child(b);
            }
            card.add_child(mRow);
        }

        // taxa de atualização (Hz) na resolução atual do monitor externo
        const refMode = ext.cur ?? ext.pref;
        if (refMode) {
            const sameRes = ext.modes.filter(m => m[1] === refMode[1] && m[2] === refMode[2]);
            // agrupa por Hz inteiro distinto (ex.: 60, 100)
            const byHz = new Map();
            for (const m of sameRes) {
                const hz = Math.round(m[3]);
                if (!byHz.has(hz) || m[6]?.['is-current']?.deepUnpack?.())
                    byHz.set(hz, m);
            }
            if (byHz.size > 1) {
                card.add_child(new St.Label({text: `Taxa de atualização (${refMode[1]}×${refMode[2]})`, style_class: 'casa-state'}));
                const hRow = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
                const curHz = Math.round(refMode[3]);
                for (const [hz, modeObj] of [...byHz.entries()].sort((a, b) => a[0] - b[0])) {
                    const b = new St.Button({
                        label: `${hz} Hz`,
                        style_class: `button casa-pill${hz === curHz ? ' casa-pill-on' : ''}`,
                        can_focus: true,
                        x_expand: true,
                    });
                    b.connect('clicked', () => this._applyHz(serial, logicals, ext.conn, modeObj[0]));
                    hRow.add_child(b);
                }
                card.add_child(hRow);
            }
        }
        this._dcBox.add_child(card);
    }

    async _applyMode(serial, ext, lap, which) {
        const lm = [];
        const extMode = (ext.cur ?? ext.pref)[0];
        const lapMode = (lap.cur ?? lap.pref)[0];
        if (which === 'ext') {
            lm.push([0, 0, 1.0, 0, true, [[ext.conn, extMode, {}]]]);
        } else if (which === 'lap') {
            lm.push([0, 0, 1.0, 0, true, [[lap.conn, lapMode, {}]]]);
        } else {
            const extW = (ext.cur ?? ext.pref)[1];
            lm.push([0, 0, 1.0, 0, true, [[ext.conn, extMode, {}]]]);
            lm.push([extW, 0, 1.0, 0, false, [[lap.conn, lapMode, {}]]]);
        }
        try {
            await applyDisplayConfig(serial, lm);
            this._refreshDisplayConfig();
        } catch (e) {
            console.error(`[meny] modo de tela: ${e.message}`);
            Main.notify('Monitores', `Não foi possível alterar o modo: ${e.message}`);
        }
    }

    async _applyHz(serial, logicals, targetConn, newModeId) {
        const lm = logicals.map(([x, y, scale, transform, primary, mons]) => [
            x, y, scale, transform, primary,
            mons.map(([conn, _v, _p, _s]) => {
                if (conn === targetConn)
                    return [conn, newModeId, {}];
                return [conn, '', {}];
            }),
        ]);
        // preenche o modeId atual dos outros monitores (DisplayConfig exige modeId não-vazio)
        try {
            const [, monitors] = await getDisplayState();
            const curByConn = new Map();
            for (const [ids, modes] of monitors) {
                const c = modes.find(m => m[6]?.['is-current']?.deepUnpack?.()) ?? modes[0];
                if (c)
                    curByConn.set(ids[0], c[0]);
            }
            for (const entry of lm) {
                for (const m of entry[5]) {
                    if (!m[1])
                        m[1] = curByConn.get(m[0]) ?? '';
                }
            }
            await applyDisplayConfig(serial, lm);
            this._refreshDisplayConfig();
        } catch (e) {
            console.error(`[meny] taxa Hz: ${e.message}`);
            Main.notify('Monitores', `Não foi possível alterar a taxa de atualização: ${e.message}`);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._startId)
            GLib.source_remove(this._startId);
        this._startId = 0;
        Main.layoutManager.disconnectObject(this);
        this._uw?.destroy();
        this._uw = null;
        super.destroy();
    }
});
