// Cartão Editorial "Resumo do Dia" (Morning Brief) em gnome-blur:
// Aparece automaticamente no primeiro uso do dia (ou sob demanda pela Palette / Menu Radial)
// resumindo Clima, Perfil ativo, Tarefas pendentes, Prazos e Baterias do ecossistema Galaxy.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {getJson} from './http.js';
import {getProfileMeta, getTasksFile, getWorkspaceProfile} from './profilesStore.js';

const DEC = new TextDecoder();
const DATA_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny']);

const DAYS_PT = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
const MONTHS_PT = [
    'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
    'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
];

function todayIso() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function greetingForHour(h) {
    if (h >= 5 && h < 12) return 'Bom dia';
    if (h >= 12 && h < 18) return 'Boa tarde';
    return 'Boa noite';
}

function wmoBrief(code) {
    if (code === 0) return ['Céu limpo', 'weather-clear-symbolic'];
    if (code <= 2) return ['Parcialmente nublado', 'weather-few-clouds-symbolic'];
    if (code === 3) return ['Nublado', 'weather-overcast-symbolic'];
    if (code <= 48) return ['Neblina', 'weather-fog-symbolic'];
    if (code <= 67) return ['Chuva', 'weather-showers-symbolic'];
    if (code <= 82) return ['Pancadas de chuva', 'weather-showers-symbolic'];
    return ['Tempestade', 'weather-storm-symbolic'];
}

function readJsonAsync(path, fallback) {
    return new Promise(resolve => {
        const f = Gio.File.new_for_path(path);
        f.load_contents_async(null, (file, res) => {
            try {
                const [ok, bytes] = file.load_contents_finish(res);
                resolve(ok ? JSON.parse(DEC.decode(bytes)) : fallback);
            } catch (_e) {
                resolve(fallback);
            }
        });
    });
}

function readTasksSummaryAsync(settings, profileId) {
    return new Promise(resolve => {
        try {
            const f = getTasksFile(settings, profileId);
            f.load_contents_async(null, (file, res) => {
                try {
                    const [ok, bytes] = file.load_contents_finish(res);
                    if (!ok) { resolve({count: 0, first: ''}); return; }
                    const text = DEC.decode(bytes);
                    const matches = [...text.matchAll(/^\s*-\s*\[\s\]\s+(.+)$/gm)];
                    resolve({count: matches.length, first: matches[0]?.[1]?.trim() ?? ''});
                } catch (_e) {
                    resolve({count: 0, first: ''});
                }
            });
        } catch (_e) {
            resolve({count: 0, first: ''});
        }
    });
}

function readLaptopBattery() {
    try {
        for (const name of ['BAT0', 'BAT1', 'BATT']) {
            const p = `/sys/class/power_supply/${name}/capacity`;
            if (GLib.file_test(p, GLib.FileTest.IS_REGULAR)) {
                const [ok, bytes] = GLib.file_get_contents(p);
                if (ok) {
                    const val = parseInt(DEC.decode(bytes).trim(), 10);
                    if (Number.isFinite(val)) return val;
                }
            }
        }
    } catch (_e) {}
    return null;
}

export class MorningBriefController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;

        this._wrap = null;
        this._blur = null;
        this._capId = 0;
        this._bootId = 0;
        this._unlockId = 0;
        this._autoCloseId = 0;
        this._hover = false;
        this._manual = false;
    }

    enable() {
        this._destroyed = false;

        // Dispara suavemente 4s após entrar na sessão se ainda não foi exibido hoje
        this._bootId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            this._bootId = 0;
            if (!this._destroyed) this._maybeAutoShow();
            return GLib.SOURCE_REMOVE;
        });

        // Também dispara ao desbloquear a tela no primeiro uso de um novo dia
        try {
            Main.screenShield?.connectObject('active-changed', () => {
                if (!this._destroyed && !Main.screenShield.active) {
                    if (this._unlockId) {
                        GLib.source_remove(this._unlockId);
                        this._unlockId = 0;
                    }
                    this._unlockId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                        this._unlockId = 0;
                        if (!this._destroyed) this._maybeAutoShow();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            }, this);
        } catch (_e) {}
    }

    _maybeAutoShow() {
        if (this._destroyed || !this._settings.get_boolean('morning-brief-enabled'))
            return;
        if (Main.screenShield?.active || Main.overview.visible)
            return;
        const today = todayIso();
        if (this._settings.get_string('morning-brief-last-date') === today)
            return;
        this._settings.set_string('morning-brief-last-date', today);
        this.show(false);
    }

    show(manual = false) {
        if (this._destroyed || Main.sessionMode.isLocked) return;
        this.close();
        this._manual = manual;
        this._hover = false;

        const now = new Date();
        const name = (this._settings.get_string('morning-brief-name') || '').trim();
        const greet = name ? `${greetingForHour(now.getHours())}, ${name}` : greetingForHour(now.getHours());
        const dateText = `${DAYS_PT[now.getDay()]}, ${now.getDate()} de ${MONTHS_PT[now.getMonth()]}`;

        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-brief-card',
            width: 432,
            reactive: true,
        });

        // Cabeçalho editorial
        const hdr = new St.BoxLayout({x_expand: true, style: 'spacing: 10px;'});
        const titleBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        titleBox.add_child(new St.Label({text: greet, style_class: 'sd-brief-greet'}));
        titleBox.add_child(new St.Label({text: dateText, style_class: 'sd-brief-date'}));
        hdr.add_child(titleBox);

        const closeBtn = new St.Button({
            style_class: 'button sd-sp-del',
            can_focus: true,
            y_align: Clutter.ActorAlign.START,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        closeBtn.connect('clicked', () => this.close());
        hdr.add_child(closeBtn);
        wrap.add_child(hdr);

        // Bloco de Clima (atualiza assincronamente via Open-Meteo)
        const weatherRow = new St.BoxLayout({style_class: 'sd-brief-row', x_expand: true});
        const weatherIcon = new St.Icon({
            icon_name: 'weather-few-clouds-symbolic',
            icon_size: 20,
            style: 'color: #ffd60a;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const weatherCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const city = this._settings.get_string('weather-neighborhood')?.trim()
            || this._settings.get_string('weather-name')?.trim()
            || 'Clima local';
        const weatherTitle = new St.Label({text: city, style_class: 'sd-brief-kpi'});
        weatherTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const weatherSub = new St.Label({text: 'Atualizando previsão…', style_class: 'casa-state'});
        weatherCol.add_child(weatherTitle);
        weatherCol.add_child(weatherSub);
        weatherRow.add_child(weatherIcon);
        weatherRow.add_child(weatherCol);
        wrap.add_child(weatherRow);

        // Bloco de Tarefas & Prazos
        const profId = getWorkspaceProfile(this._settings);
        const prof = getProfileMeta(profId);
        const tasksRow = new St.BoxLayout({style_class: 'sd-brief-row', x_expand: true});
        tasksRow.add_child(new St.Icon({
            icon_name: 'checkbox-checked-symbolic',
            icon_size: 18,
            style: `color: ${prof.color};`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const tasksCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const tasksTitle = new St.Label({text: `Perfil ${prof.label}`, style_class: 'sd-brief-kpi'});
        const tasksSub = new St.Label({text: 'Lendo tarefas e prazos…', style_class: 'casa-state'});
        tasksSub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        tasksCol.add_child(tasksTitle);
        tasksCol.add_child(tasksSub);
        tasksRow.add_child(tasksCol);
        wrap.add_child(tasksRow);

        // Faixa de Baterias (Notebook + Ecossistema Galaxy)
        const batParts = [];
        const laptop = readLaptopBattery();
        if (laptop !== null) batParts.push(`PC ${laptop}%`);
        const gHub = global._shelldeck?.galaxy;
        const g = gHub?.state;
        const phoneLbl = gHub?.getPhoneShortName?.() || 'Celular';
        if (typeof g?.s26?.battery === 'number' && g.s26.battery >= 0) batParts.push(`${phoneLbl} ${g.s26.battery}%`);
        if (g?.buds?.connected) {
            const bVal = g.buds.batteryL !== null && g.buds.batteryR !== null
                ? Math.min(g.buds.batteryL, g.buds.batteryR)
                : g.buds.battery;
            if (typeof bVal === 'number' && bVal >= 0)
                batParts.push(`Buds ${bVal}%`);
        }
        if (typeof g?.watch?.battery === 'number' && g.watch.battery >= 0) batParts.push(`Watch ${g.watch.battery}%`);

        if (batParts.length) {
            const batRow = new St.BoxLayout({style_class: 'sd-brief-row', x_expand: true});
            batRow.add_child(new St.Icon({
                icon_name: 'battery-full-symbolic',
                icon_size: 16,
                style: 'color: #30d158;',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            batRow.add_child(new St.Label({
                text: batParts.join('  ·  '),
                style_class: 'sd-brief-kpi',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            wrap.add_child(batRow);
        }

        // Ações rápidas
        const actions = new St.BoxLayout({style: 'spacing: 8px; margin-top: 6px;', x_expand: true});
        const addAction = (label, iconName, primary, fn) => {
            const inner = new St.BoxLayout({
                style: 'spacing: 6px;',
                x_align: Clutter.ActorAlign.CENTER,
            });
            inner.add_child(new St.Icon({icon_name: iconName, icon_size: 14}));
            inner.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const btn = new St.Button({
                style_class: primary ? 'button sd-print-btn sd-print-btn-primary' : 'button sd-print-btn',
                can_focus: true,
                x_expand: true,
                child: inner,
            });
            btn.connect('clicked', () => {
                this.close();
                try { fn(); } catch (_e) {}
            });
            actions.add_child(btn);
        };
        addAction('Modo Foco', 'notifications-disabled-symbolic', true, () => {
            global._shelldeck?.galaxy?.setEcosystemFocus?.(true, 'manual');
        });
        addAction('Gemini', 'starred-symbolic', false, () => {
            global._shelldeck?.gemini?.open?.();
        });
        addAction('Fechar', 'object-select-symbolic', false, () => {});
        wrap.add_child(actions);

        wrap.connect('enter-event', () => {
            this._hover = true;
            if (this._autoCloseId) {
                GLib.source_remove(this._autoCloseId);
                this._autoCloseId = 0;
            }
        });
        wrap.connect('leave-event', () => {
            this._hover = false;
            if (!this._manual)
                this._armAutoClose(5);
        });

        Main.layoutManager.addChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;
        try {
            this._blur = new RoundedBlur(wrap, 22, {blurRadius: 28, brightness: 0.90});
        } catch (_e) {}

        this._layoutWrap();

        // Animação sutil de entrada
        wrap.opacity = 0;
        wrap.translation_y = -12;
        wrap.ease({
            opacity: 255,
            translation_y: 0,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        // Fecha ao clicar fora ou apertar Esc
        this._capId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._wrap) return Clutter.EVENT_PROPAGATE;
            const t = ev.type();
            if (t === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_PROPAGATE;
            }
            if (t === Clutter.EventType.BUTTON_PRESS) {
                const [mx, my] = ev.get_coords();
                const [wx, wy] = this._wrap.get_transformed_position();
                const [ww, wh] = this._wrap.get_size();
                if (mx < wx || mx > wx + ww || my < wy || my > wy + wh)
                    this.close();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        if (!manual)
            this._armAutoClose(14);

        // Carrega dados assíncronos (Clima + Tarefas + Prazos)
        this._loadWeatherAsync(weatherIcon, weatherTitle, weatherSub, city);
        this._loadTasksAndDeadlinesAsync(profId, prof.label, tasksTitle, tasksSub);
    }

    _layoutWrap() {
        if (!this._wrap) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        const panelH = Main.panel.height || 32;
        const w = 432;
        const [, natH] = this._wrap.get_preferred_height(w);
        const h = Math.max(210, Math.round(natH));
        const x = mon.x + Math.round((mon.width - w) / 2);
        const y = mon.y + panelH + 22;
        this._wrap.set_position(x, y);
        this._blur?.layout(x, y, w, h);
    }

    _armAutoClose(seconds) {
        if (this._autoCloseId) {
            GLib.source_remove(this._autoCloseId);
            this._autoCloseId = 0;
        }
        this._autoCloseId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._autoCloseId = 0;
            if (!this._destroyed && !this._hover)
                this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    _loadWeatherAsync(iconActor, titleLbl, subLbl, city) {
        const lat = this._settings.get_double('weather-lat');
        const lon = this._settings.get_double('weather-lon');
        if (!lat && !lon) {
            subLbl.text = 'Defina sua cidade nas preferências de Clima';
            return;
        }
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code&daily=temperature_2m_min,temperature_2m_max,precipitation_probability_max&timezone=auto&forecast_days=1`;
        getJson(url).then(d => {
            if (this._destroyed || !this._wrap || !titleLbl.get_stage()) return;
            const curT = Math.round(d?.current?.temperature_2m ?? 0);
            const code = d?.current?.weather_code ?? 0;
            const [desc, ic] = wmoBrief(code);
            const tMin = Math.round(d?.daily?.temperature_2m_min?.[0] ?? curT);
            const tMax = Math.round(d?.daily?.temperature_2m_max?.[0] ?? curT);
            const rain = d?.daily?.precipitation_probability_max?.[0];

            iconActor.icon_name = ic;
            titleLbl.text = `${curT}° · ${city}`;
            subLbl.text = `${desc} · mín ${tMin}° / máx ${tMax}°${Number.isFinite(rain) ? ` · chuva ${rain}%` : ''}`;
            this._layoutWrap();
        }).catch(() => {
            if (!this._destroyed && subLbl.get_stage())
                subLbl.text = 'Sem conexão para previsão agora';
        });
    }

    _loadTasksAndDeadlinesAsync(profId, profLabel, titleLbl, subLbl) {
        Promise.all([
            readTasksSummaryAsync(this._settings, profId),
            readJsonAsync(GLib.build_filenamev([DATA_DIR, 'deadlines.json']), []),
        ]).then(([tasks, deadlines]) => {
            if (this._destroyed || !this._wrap || !titleLbl.get_stage()) return;
            titleLbl.text = `${profLabel} · ${tasks.count} tarefa${tasks.count === 1 ? '' : 's'} pendente${tasks.count === 1 ? '' : 's'}`;
            const parts = [];
            if (tasks.first)
                parts.push(`Próxima: ${tasks.first}`);
            if (Array.isArray(deadlines) && deadlines.length) {
                const today = new Date();
                today.setHours(0, 0, 0, 0);
                const sorted = deadlines
                    .filter(it => it && typeof it.ts === 'number' && it.title && it.ts >= today.getTime())
                    .sort((a, b) => a.ts - b.ts);
                if (sorted[0]) {
                    const days = Math.ceil((sorted[0].ts - today.getTime()) / 86400000);
                    const badge = days === 0 ? 'Hoje!' : days === 1 ? 'Amanhã' : `em ${days}d`;
                    parts.push(`Prazo: ${sorted[0].title} (${badge})`);
                }
            }
            subLbl.text = parts.length ? parts.join('  ·  ') : 'Tudo em dia por aqui.';
            this._layoutWrap();
        }).catch(() => {});
    }

    close() {
        if (this._autoCloseId) {
            GLib.source_remove(this._autoCloseId);
            this._autoCloseId = 0;
        }
        if (this._capId) {
            try { global.stage.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        try { this._blur?.destroy(); } catch (_e) {}
        this._blur = null;
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._bootId) { GLib.source_remove(this._bootId); this._bootId = 0; }
        if (this._unlockId) { GLib.source_remove(this._unlockId); this._unlockId = 0; }
        try { Main.screenShield?.disconnectObject(this); } catch (_e) {}
        this.close();
    }
}
