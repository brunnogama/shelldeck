// Applet Pomodoro, Timer & Relógio Mundial: contagem regressiva na barra (ideal para ultrawide),
// integração automática com "Não perturbe" durante o foco e relógio mundial.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {switchRow} from './rows.js';

const PRESETS = [
    [5, '5 min'],
    [15, '15 min'],
    [25, '25 min'],
    [50, '50 min'],
];

const WORLD_CITIES = [
    ['Nova York', 'America/New_York'],
    ['Lisboa', 'Europe/Lisbon'],
    ['Londres', 'Europe/London'],
    ['Tóquio', 'Asia/Tokyo'],
];

function fmtClock(secs) {
    const s = Math.max(0, Math.floor(secs));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export const PomodoroApplet = GObject.registerClass(
class PomodoroApplet extends Applet {
    _init(ctx) {
        super._init('pomodoro', 'Pomodoro e relógio');
        this._settings = ctx.settings;
        this._total = 25 * 60;
        this._left = this._total;
        this._running = false;
        this._tickId = 0;
        this._dndByMe = false;

        this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});

        this._icon = new St.Icon({
            icon_name: 'alarm-symbolic',
            style_class: 'system-status-icon',
        });
        this._barLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'meny-monitor-label',
            visible: false,
        });
        this._iconBox.add_child(this._icon);
        this._iconBox.add_child(this._barLabel);

        this._card = this.addWidget(new MenuCard({
            iconName: 'alarm-symbolic',
            title: 'Pomodoro e relógio',
            detail: 'Pronto · 25 min',
        }));
        this.menu.box.add_style_class_name('meny-uw-menu');

        // bloco principal do timer
        const timerCard = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-row meny-bat-box',
        });
        this._big = new St.Label({
            text: fmtClock(this._left),
            style_class: 'casa-detail-big meny-monitor-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        timerCard.add_child(this._big);

        this._track = new St.Widget({style_class: 'meny-disk-track', x_expand: true, height: 5});
        this._fill = new St.Widget({style_class: 'meny-disk-fill', height: 5, width: 0, style: 'background-color: #38e8ff;'});
        this._track.add_child(this._fill);
        this._track.connect('notify::allocation', () => this._syncBar());
        timerCard.add_child(this._track);

        // presets
        this._presetBtns = new Map();
        const pRow = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
        for (const [mins, label] of PRESETS) {
            const b = new St.Button({
                label,
                style_class: `button casa-pill${mins === 25 ? ' casa-pill-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => this._selectPreset(mins));
            pRow.add_child(b);
            this._presetBtns.set(mins, b);
        }
        timerCard.add_child(pRow);

        // iniciar / resetar
        const actRow = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
        this._startBtn = new St.Button({
            label: 'Iniciar foco',
            style_class: 'button casa-pill casa-pill-on',
            can_focus: true,
            x_expand: true,
        });
        this._startBtn.connect('clicked', () => this._toggleRun());
        const resetBtn = new St.Button({
            label: 'Resetar',
            style_class: 'button casa-pill',
            can_focus: true,
        });
        resetBtn.connect('clicked', () => this._reset());
        actRow.add_child(this._startBtn);
        actRow.add_child(resetBtn);
        timerCard.add_child(actRow);
        this.addWidget(timerCard);

        // Não perturbe durante o foco
        this._dndRow = switchRow('Não perturbe no foco', on => {
            this._settings.set_boolean('pomodoro-dnd', on);
            this._dndRow.set(on);
        }, 'Silencia notificações enquanto o timer roda');
        this._dndRow.set(this._settings.get_boolean('pomodoro-dnd'));
        this.addWidget(this._dndRow.actor);

        // Relógio mundial
        this.addWidget(new St.Label({text: 'Relógio mundial', style_class: 'agenda-day'}));
        this._worldCard = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-row meny-bat-box',
        });
        this.addWidget(this._worldCard);
        this._worldLabels = [];
        for (const [city, tz] of WORLD_CITIES) {
            const row = new St.BoxLayout({x_expand: true, style_class: 'meny-monitor-row'});
            row.add_child(new St.Label({text: city, x_expand: true, style_class: 'casa-state'}));
            const val = new St.Label({text: '--:--', style_class: 'meny-monitor-value'});
            row.add_child(val);
            this._worldCard.add_child(row);
            this._worldLabels.push({tz, val});
        }

        // clique do meio inicia/pausa o Pomodoro rapidamente
        this.onStageEvent(event => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS && event.get_button() === 2) {
                this._toggleRun();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._syncUi();
    }

    _selectPreset(mins) {
        this._stopTick();
        this._restoreDnd();
        this._total = mins * 60;
        this._left = this._total;
        for (const [m, b] of this._presetBtns) {
            if (m === mins)
                b.add_style_class_name('casa-pill-on');
            else
                b.remove_style_class_name('casa-pill-on');
        }
        this._syncUi();
    }

    _toggleRun() {
        if (this._running) {
            this._stopTick();
            this._restoreDnd();
            this._syncUi();
            return;
        }
        if (this._left <= 0)
            this._left = this._total;
        this._running = true;
        // Usa prazo monotônico real para não perder tempo caso o notebook suspenda
        this._deadlineUs = GLib.get_monotonic_time() + this._left * 1_000_000;
        this._applyDnd();
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            const rem = Math.ceil((this._deadlineUs - GLib.get_monotonic_time()) / 1_000_000);
            this._left = Math.max(0, rem);
            if (this._left === 0) {
                this._onFinish();
                return GLib.SOURCE_REMOVE;
            }
            this._syncUi();
            return GLib.SOURCE_CONTINUE;
        });
        this._syncUi();
    }

    _reset() {
        this._stopTick();
        this._restoreDnd();
        this._left = this._total;
        this._syncUi();
    }

    _stopTick() {
        this._running = false;
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    _onFinish() {
        this._tickId = 0;
        this._running = false;
        this._restoreDnd();
        this._syncUi();
        try {
            global.display.get_sound_player().play_from_theme('complete', 'Pomodoro concluído', null);
        } catch (_e) { /* sem tema de som */ }
        Main.notify('Pomodoro concluído', `Bloco de ${Math.round(this._total / 60)} min finalizado! Faça uma pausa rápida.`);
    }

    _applyDnd() {
        if (!this._settings.get_boolean('pomodoro-dnd'))
            return;
        global._shelldeck?.galaxy?.setEcosystemFocus?.(true, 'pomodoro');
        if (this._notifSettings.get_boolean('show-banners')) {
            this._notifSettings.set_boolean('show-banners', false);
            this._dndByMe = true;
        }
    }

    _restoreDnd() {
        global._shelldeck?.galaxy?.setEcosystemFocus?.(false, 'pomodoro');
        if (this._dndByMe) {
            this._notifSettings.set_boolean('show-banners', true);
            this._dndByMe = false;
        }
    }

    _syncBar() {
        const w = this._track.width;
        if (w <= 0)
            return;
        const frac = this._total > 0 ? Math.max(0, Math.min(1, 1 - this._left / this._total)) : 0;
        this._fill.width = Math.round(w * frac);
    }

    _syncUi() {
        const txt = fmtClock(this._left);
        this._big.text = txt;
        this._barLabel.visible = this._running || this._left < this._total;
        this._barLabel.text = txt;
        this._startBtn.label = this._running ? 'Pausar' : (this._left < this._total && this._left > 0 ? 'Continuar' : 'Iniciar foco');
        if (this._running)
            this._icon.add_style_class_name('vpndns-ok');
        else
            this._icon.remove_style_class_name('vpndns-ok');
        this._card.setDetail(this._running
            ? `Em foco · ${txt}`
            : (this._left < this._total && this._left > 0 ? `Pausado · ${txt}` : `Pronto · ${Math.round(this._total / 60)} min`));
        this._syncBar();
    }

    _syncWorldClocks() {
        const now = new Date();
        for (const item of this._worldLabels) {
            try {
                item.val.text = now.toLocaleTimeString('pt-BR', {
                    timeZone: item.tz, hour: '2-digit', minute: '2-digit',
                });
            } catch (_e) {
                item.val.text = '--:--';
            }
        }
    }

    onOpen() {
        this._syncWorldClocks();
        this._syncUi();
    }

    destroy() {
        this._stopTick();
        this._restoreDnd();
        this._notifSettings = null;
        super.destroy();
    }
});
