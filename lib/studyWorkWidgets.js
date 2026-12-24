// Widgets de Estudo, Trabalho e Supabase para o Painel Lateral e Desktop do ShellDeck.
// Segurança: credenciais (ex: Supabase PAT) são lidas exclusivamente do GNOME Keyring (secret-tool)
// e nunca são exibidas na interface ou salvas em texto claro no GSettings.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {getJson} from './http.js';
import {PROFILES, getActiveWorkspaceIndex, getWorkspaceProfile} from './profilesStore.js';

const DATA_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny']);
const DEC = new TextDecoder();
const ENC = new TextEncoder();

function dataPath(name) {
    return GLib.build_filenamev([DATA_DIR, name]);
}

function readJsonAsync(filename, fallback) {
    return new Promise(resolve => {
        const f = Gio.File.new_for_path(dataPath(filename));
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

function writeJsonAsync(filename, obj) {
    return new Promise(resolve => {
        try { GLib.mkdir_with_parents(DATA_DIR, 0o700); } catch (_e) {}
        const path = dataPath(filename);
        const f = Gio.File.new_for_path(path);
        f.replace_contents_bytes_async(
            new GLib.Bytes(ENC.encode(JSON.stringify(obj, null, 2))),
            null, false, Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null,
            (file, res) => {
                try {
                    file.replace_contents_finish(res);
                    GLib.chmod(path, 0o600);
                } catch (_e) {}
                resolve();
            });
    });
}

const SECRET_PATTERN = /\b(sbp_[A-Za-z0-9]{16,}|sb_secret_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z\-_]{30,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

function runCmd(argv) {
    return new Promise((resolve, reject) => {
        try {
            const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, out, err] = p.communicate_utf8_finish(res);
                    if (p.get_successful())
                        resolve(out ?? '');
                    else
                        reject(new Error((err || out || 'falha').trim()));
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

function makeFocusableEntry(hint, styleClass, onFocusEntry) {
    const entry = new St.Entry({
        hint_text: hint,
        style_class: styleClass,
        x_expand: true,
        can_focus: true,
        reactive: true,
    });
    entry.clutter_text.editable = true;
    entry.clutter_text.selectable = true;
    entry.connect('button-press-event', () => {
        if (onFocusEntry) {
            onFocusEntry(entry);
        } else {
            entry.grab_key_focus();
            global.stage.set_key_focus(entry.clutter_text);
        }
        return Clutter.EVENT_PROPAGATE;
    });
    return entry;
}

function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtDuration(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0)
        return `${h}h ${String(m).padStart(2, '0')}m`;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

// Estado global persistente entre re-renders do Painel/Desktop para timers e áudio
const _state = {
    ttData: null,
    ttRunning: null,       // {project, startedAt}
    ttTimerId: 0,
    ttListeners: new Set(),
    soundProc: null,
    soundId: null,
    soundVol: 0.72,
    soundListeners: new Set(),
    healthTimerId: 0,
    healthRunning: false,
    healthSecsLeft: 20 * 60,
    healthListeners: new Set(),
};

export function stopStudyWorkBackground() {
    if (_state.ttTimerId) {
        GLib.source_remove(_state.ttTimerId);
        _state.ttTimerId = 0;
    }
    if (_state.ttRunning && _state.ttData) {
        const {project, startedAt} = _state.ttRunning;
        const delta = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        if (delta > 0) {
            const day = todayKey();
            _state.ttData.totals = _state.ttData.totals ?? {};
            _state.ttData.totals[day] = _state.ttData.totals[day] ?? {};
            _state.ttData.totals[day][project] = (_state.ttData.totals[day][project] ?? 0) + delta;
            try {
                GLib.mkdir_with_parents(DATA_DIR, 0o700);
                const path = dataPath('timetracker.json');
                GLib.file_set_contents(path, JSON.stringify(_state.ttData, null, 2));
                GLib.chmod(path, 0o600);
            } catch (e) {
                console.error(`[meny] timetracker (flush): ${e.message}`);
            }
        }
    }
    if (_state.healthTimerId) {
        GLib.source_remove(_state.healthTimerId);
        _state.healthTimerId = 0;
    }
    _state.ttData = null;
    _state.ttRunning = null;
    _state.healthRunning = false;
    _state.ttListeners.clear();
    _state.healthListeners.clear();
    _state.soundListeners.clear();
    stopFocusSound();
}

// ── 1) RASTREADOR DE TEMPO (TIME TRACKER) ────────────────────────────────
export function buildTimeTrackerCard(card, {onFocusEntry}) {
    const projectsDefault = ['Trabalho', 'Estudo', 'Projeto'];
    const projRow = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
    const timeLbl = new St.Label({text: '00:00', style_class: 'sd-sp-pomo-time', x_expand: true});
    const toggleBtn = new St.Button({label: 'Iniciar', style_class: 'button casa-pill', can_focus: true});
    const top = new St.BoxLayout({style_class: 'sd-sp-header', x_expand: true});
    top.add_child(timeLbl);
    top.add_child(toggleBtn);
    const summaryLbl = new St.Label({text: 'Hoje: 00:00', style_class: 'casa-state'});
    const addRow = new St.BoxLayout({style_class: 'sd-sp-add-row', x_expand: true});
    const projEntry = makeFocusableEntry('Novo projeto...', 'sd-sp-entry', onFocusEntry);
    const addBtn = new St.Button({label: '+', style_class: 'button casa-pill casa-pill-on', can_focus: true});
    addRow.add_child(projEntry);
    addRow.add_child(addBtn);

    card.add_child(projRow);
    card.add_child(top);
    card.add_child(summaryLbl);
    card.add_child(addRow);

    _state.ttData ??= {projects: [...projectsDefault], selected: 'Trabalho', totals: {}};
    let data = _state.ttData;

    const getSecFor = name => {
        const day = todayKey();
        const base = data.totals?.[day]?.[name] ?? 0;
        if (_state.ttRunning?.project === name)
            return base + Math.floor((Date.now() - _state.ttRunning.startedAt) / 1000);
        return base;
    };

    const refreshUi = () => {
        if (!card.get_stage())
            return;
        const sel = data.selected || data.projects[0];
        const runningThis = _state.ttRunning?.project === sel;
        timeLbl.text = fmtDuration(getSecFor(sel));
        toggleBtn.label = runningThis ? 'Pausar' : 'Iniciar';
        if (runningThis)
            toggleBtn.add_style_class_name('casa-pill-on');
        else
            toggleBtn.remove_style_class_name('casa-pill-on');

        let totalToday = 0;
        for (const p of data.projects)
            totalToday += getSecFor(p);
        summaryLbl.text = `${sel} · Total hoje: ${fmtDuration(totalToday)}`;
    };

    const renderProjects = () => {
        if (!projRow.get_stage())
            return;
        projRow.destroy_all_children();
        for (const p of data.projects.slice(0, 4)) {
            const active = p === data.selected;
            const b = new St.Button({
                label: p.length > 10 ? `${p.slice(0, 9)}…` : p,
                style_class: `button casa-pill${active ? ' casa-pill-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                data.selected = p;
                writeJsonAsync('timetracker.json', data);
                renderProjects();
                refreshUi();
            });
            projRow.add_child(b);
        }
    };

    const commitRunning = () => {
        if (!_state.ttRunning)
            return;
        const {project, startedAt} = _state.ttRunning;
        const day = todayKey();
        const delta = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        data.totals[day] = data.totals[day] ?? {};
        data.totals[day][project] = (data.totals[day][project] ?? 0) + delta;
        _state.ttRunning = null;
        writeJsonAsync('timetracker.json', data);
        for (const fn of [..._state.ttListeners]) fn();
    };

    toggleBtn.connect('clicked', () => {
        const sel = data.selected || data.projects[0];
        if (_state.ttRunning?.project === sel) {
            commitRunning();
        } else {
            if (_state.ttRunning)
                commitRunning();
            _state.ttRunning = {project: sel, startedAt: Date.now()};
            if (!_state.ttTimerId) {
                _state.ttTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                    if (!_state.ttRunning) {
                        _state.ttTimerId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    for (const fn of [..._state.ttListeners])
                        fn();
                    return GLib.SOURCE_CONTINUE;
                });
            }
        }
        refreshUi();
    });

    const addProject = () => {
        const name = projEntry.get_text().trim();
        if (!name)
            return;
        projEntry.set_text('');
        if (!data.projects.includes(name))
            data.projects.unshift(name);
        data.selected = name;
        writeJsonAsync('timetracker.json', data);
        renderProjects();
        refreshUi();
    };
    projEntry.clutter_text.connect('activate', addProject);
    addBtn.connect('clicked', addProject);

    _state.ttListeners.add(refreshUi);
    card.connect('destroy', () => _state.ttListeners.delete(refreshUi));

    readJsonAsync('timetracker.json', data).then(saved => {
        if (!card.get_stage())
            return;
        data.projects = Array.isArray(saved?.projects) && saved.projects.length ? saved.projects : [...projectsDefault];
        data.selected = saved?.selected || data.projects[0] || 'Trabalho';
        data.totals = saved?.totals && typeof saved.totals === 'object' ? saved.totals : {};
        renderProjects();
        refreshUi();
    });
}

// ── 2) FLASHCARDS / REVISÃO RÁPIDA (ESTUDO) ──────────────────────────────
export function buildFlashcardsCard(card, {settings, wsIndex, onFocusEntry}) {
    const profile = getWorkspaceProfile(settings, wsIndex);
    const fileName = `flashcards-${profile}.json`;
    const defaults = [
        {q: 'Atalho: Painel Lateral', a: 'Super + Shift + S'},
        {q: 'Comando: Ver portas abertas (Linux)', a: 'ss -tulpn'},
    ];

    const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
    const qLbl = new St.Label({text: 'Carregando...', style_class: 'agenda-title'});
    qLbl.clutter_text.line_wrap = true;
    const aLbl = new St.Label({text: '', style_class: 'sd-res-cpu', visible: false});
    aLbl.clutter_text.line_wrap = true;
    const cardFace = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-row sd-sp-mail-col', x_expand: true});
    cardFace.add_child(qLbl);
    cardFace.add_child(aLbl);
    box.add_child(cardFace);

    const actRow = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
    const revealBtn = new St.Button({label: 'Mostrar resposta', style_class: 'button casa-pill casa-pill-on', can_focus: true, x_expand: true});
    const hardBtn = new St.Button({label: 'Difícil', style_class: 'button casa-pill', can_focus: true, x_expand: true, visible: false});
    const easyBtn = new St.Button({label: 'Fácil', style_class: 'button casa-pill casa-pill-on', can_focus: true, x_expand: true, visible: false});
    actRow.add_child(revealBtn);
    actRow.add_child(hardBtn);
    actRow.add_child(easyBtn);
    box.add_child(actRow);

    const addRow = new St.BoxLayout({style_class: 'sd-sp-add-row', x_expand: true});
    const entry = makeFocusableEntry('Pergunta | Resposta', 'sd-sp-entry', onFocusEntry);
    const addBtn = new St.Button({label: '+', style_class: 'button casa-pill', can_focus: true});
    addRow.add_child(entry);
    addRow.add_child(addBtn);
    box.add_child(addRow);
    card.add_child(box);

    let deck = defaults;
    let idx = 0;

    const showCard = () => {
        if (!card.get_stage())
            return;
        if (!deck.length) {
            qLbl.text = 'Sem flashcards. Adicione abaixo (Pergunta | Resposta).';
            aLbl.visible = false;
            revealBtn.visible = false;
            hardBtn.visible = easyBtn.visible = false;
            return;
        }
        idx = idx % deck.length;
        const cur = deck[idx];
        qLbl.text = `${idx + 1}/${deck.length} · ${cur.q}`;
        aLbl.text = cur.a;
        aLbl.visible = false;
        revealBtn.visible = true;
        hardBtn.visible = easyBtn.visible = false;
    };

    revealBtn.connect('clicked', () => {
        aLbl.visible = true;
        revealBtn.visible = false;
        hardBtn.visible = easyBtn.visible = true;
    });
    hardBtn.connect('clicked', () => {
        // Mantém próximo à posição atual para revisar logo
        if (deck.length > 1) {
            const [cur] = deck.splice(idx, 1);
            const target = Math.min(idx + 2, deck.length);
            deck.splice(target, 0, cur);
            writeJsonAsync(fileName, deck);
        }
        showCard();
    });
    easyBtn.connect('clicked', () => {
        idx = (idx + 1) % Math.max(1, deck.length);
        showCard();
    });

    const addCard = () => {
        const raw = entry.get_text().trim();
        if (!raw.includes('|'))
            return;
        const [q, ...rest] = raw.split('|');
        const a = rest.join('|').trim();
        if (!q.trim() || !a)
            return;
        entry.set_text('');
        deck.unshift({q: q.trim(), a});
        idx = 0;
        writeJsonAsync(fileName, deck);
        showCard();
    };
    entry.clutter_text.connect('activate', addCard);
    addBtn.connect('clicked', addCard);

    readJsonAsync(fileName, defaults).then(saved => {
        if (!card.get_stage())
            return;
        deck = Array.isArray(saved) && saved.length ? saved : defaults;
        showCard();
    });
}

// ── 3) SONS DE FOCO (FOCUS SOUNDS — 100% NATIVO VIA GSTREAMER / PIPEWIRE) ──
const SOUND_PIPELINES = {
    brown: {label: 'Ruído Marrom', icon: 'weather-overcast-symbolic', wave: 'red-noise',   lowpass: 650,  gain: 1.35},
    rain:  {label: 'Chuva Suave',  icon: 'weather-showers-symbolic',  wave: 'pink-noise',  lowpass: 2400, gain: 1.50},
    white: {label: 'Ruído Branco', icon: 'weather-windy-symbolic',    wave: 'white-noise', lowpass: 4200, gain: 0.85},
    ocean: {label: 'Oceano',       icon: 'weather-fog-symbolic',      wave: 'pink-noise',  lowpass: 520,  gain: 1.65},
};

function notifySoundListeners() {
    for (const fn of [..._state.soundListeners])
        fn();
}

function stopFocusSound() {
    const p = _state.soundProc;
    _state.soundProc = null;
    _state.soundId = null;
    if (p) {
        try { p.send_signal(15); } catch (_e) {}
        try { p.force_exit(); } catch (_e) {}
    }
    notifySoundListeners();
}

function startFocusSound(id, fallbackSimple = false) {
    stopFocusSound();
    const cfg = SOUND_PIPELINES[id];
    if (!cfg)
        return;
    const gstBin = GLib.find_program_in_path('gst-launch-1.0');
    if (!gstBin) {
        Main.notify('Sons de Foco', 'Instale gstreamer1-tools (gst-launch-1.0) para reproduzir sons ambiente.');
        return;
    }
    const vol = Math.max(0.10, Math.min(1.0, _state.soundVol * cfg.gain));
    const argv = fallbackSimple
        ? [
            gstBin, '-q',
            'audiotestsrc', 'is-live=true', `wave=${cfg.wave}`, `volume=${vol.toFixed(2)}`,
            '!', 'audioconvert',
            '!', 'audioresample',
            '!', 'autoaudiosink',
        ]
        : [
            gstBin, '-q',
            'audiotestsrc', 'is-live=true', `wave=${cfg.wave}`, `volume=${vol.toFixed(2)}`,
            '!', 'audioconvert',
            '!', 'audioresample',
            '!', 'audiocheblimit', 'mode=low-pass', `cutoff=${cfg.lowpass}`, 'poles=4',
            '!', 'audioconvert',
            '!', 'pulsesink', 'stream-properties=props,media.role=music,application.name=ShellDeck',
        ];
    try {
        const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
        _state.soundProc = proc;
        _state.soundId = id;
        notifySoundListeners();

        // Monitora se o processo encerrar por erro e aciona fallback automático
        proc.communicate_utf8_async(null, null, (p, res) => {
            try {
                const [, , err] = p.communicate_utf8_finish(res);
                if (_state.soundProc !== p)
                    return; // já foi trocado ou parado pelo usuário
                _state.soundProc = null;
                _state.soundId = null;
                if (!fallbackSimple) {
                    console.warn(`[meny] focus sound fallback (${err?.trim() || 'exit'})`);
                    startFocusSound(id, true);
                } else {
                    console.error(`[meny] focus sound falhou: ${err?.trim() || 'erro'}`);
                    notifySoundListeners();
                }
            } catch (_e) {}
        });
    } catch (e) {
        console.error(`[meny] focus sound: ${e.message}`);
        Main.notify('Sons de Foco', 'Não foi possível iniciar o som ambiente.');
    }
}

export function buildFocusSoundsCard(card) {
    const btns = new Map();

    // Barra de status ao vivo + botão Parar
    const statusRow = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
    const statusDot = new St.Widget({style_class: 'sd-sp-dot-on', y_align: Clutter.ActorAlign.CENTER, visible: false});
    const statusLbl = new St.Label({
        text: 'Escolha um som ambiente',
        style_class: 'agenda-when',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
    const stopBtn = new St.Button({
        label: 'Parar',
        style_class: 'button casa-pill sd-dl-del',
        can_focus: true,
        visible: false,
    });
    stopBtn.connect('clicked', () => stopFocusSound());
    statusRow.add_child(statusDot);
    statusRow.add_child(statusLbl);
    statusRow.add_child(stopBtn);
    card.add_child(statusRow);

    const syncUi = () => {
        if (!card.get_stage())
            return;
        const activeCfg = _state.soundId ? SOUND_PIPELINES[_state.soundId] : null;
        statusDot.visible = Boolean(activeCfg);
        stopBtn.visible = Boolean(activeCfg);
        statusLbl.text = activeCfg ? `Tocando: ${activeCfg.label}` : 'Escolha um som ambiente';
        for (const [id, b] of btns) {
            if (_state.soundId === id)
                b.add_style_class_name('sd-sp-tile-on');
            else
                b.remove_style_class_name('sd-sp-tile-on');
        }
    };

    const entries = Object.entries(SOUND_PIPELINES);
    for (let i = 0; i < entries.length; i += 2) {
        const row = new St.BoxLayout({style_class: 'sd-sp-pair', x_expand: true});
        row.layout_manager.homogeneous = true;
        for (const [id, cfg] of entries.slice(i, i + 2)) {
            const inner = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
            inner.add_child(new St.Icon({icon_name: cfg.icon, icon_size: 16}));
            const lbl = new St.Label({text: cfg.label, style_class: 'agenda-title', y_align: Clutter.ActorAlign.CENTER});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            inner.add_child(lbl);
            const b = new St.Button({style_class: 'button sd-sp-tile', can_focus: true, x_expand: true, child: inner});
            b.connect('clicked', () => {
                if (_state.soundId === id)
                    stopFocusSound();
                else
                    startFocusSound(id);
            });
            btns.set(id, b);
            row.add_child(b);
        }
        card.add_child(row);
    }

    const volRow = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
    volRow.layout_manager.homogeneous = true;
    for (const [lbl, v] of [['Suave', 0.42], ['Médio', 0.72], ['Forte', 1.0]]) {
        const b = new St.Button({
            label: lbl,
            style_class: `button casa-pill${Math.abs(_state.soundVol - v) < 0.1 ? ' casa-pill-on' : ''}`,
            can_focus: true,
            x_expand: true,
        });
        b.connect('clicked', () => {
            _state.soundVol = v;
            for (const c of volRow.get_children())
                c.remove_style_class_name('casa-pill-on');
            b.add_style_class_name('casa-pill-on');
            if (_state.soundId)
                startFocusSound(_state.soundId);
        });
        volRow.add_child(b);
    }
    card.add_child(volRow);
    _state.soundListeners.add(syncUi);
    card.connect('destroy', () => _state.soundListeners.delete(syncUi));
    syncUi();
}

// ── 4) CONTAGEM REGRESSIVA DE PRAZOS / PROVAS (DEADLINES) ────────────────
export function buildDeadlinesCard(card, {onFocusEntry}) {
    const listBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
    const addRow = new St.BoxLayout({style_class: 'sd-sp-add-row', x_expand: true});
    const entry = makeFocusableEntry('Prova / Entrega | DD/MM', 'sd-sp-entry', onFocusEntry);
    const addBtn = new St.Button({label: '+', style_class: 'button casa-pill casa-pill-on', can_focus: true});
    addRow.add_child(entry);
    addRow.add_child(addBtn);
    card.add_child(addRow);
    card.add_child(listBox);

    let items = [];

    const render = () => {
        if (!listBox.get_stage())
            return;
        listBox.destroy_all_children();
        if (!items.length) {
            listBox.add_child(new St.Label({text: 'Nenhum prazo cadastrado (ex: Prova | 30/12)', style_class: 'casa-state'}));
            return;
        }
        const now = new Date();
        now.setHours(0, 0, 0, 0);
        const sorted = [...items].sort((a, b) => a.ts - b.ts);
        for (const it of sorted.slice(0, 6)) {
            const days = Math.ceil((it.ts - now.getTime()) / 86400000);
            const badge = days < 0 ? `há ${Math.abs(days)}d` : days === 0 ? 'Hoje!' : days === 1 ? 'Amanhã' : `${days}d`;
            const color = days <= 2 ? '#ff453a' : days <= 7 ? '#ff9f0a' : '#30d158';

            const row = new St.BoxLayout({style_class: 'agenda-row sd-sp-tile-inner', x_expand: true});
            row.add_child(new St.Label({
                text: badge,
                style: `color: ${color}; font-weight: 800; min-width: 52px;`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const lbl = new St.Label({text: it.title, style_class: 'agenda-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(lbl);
            const del = new St.Button({
                style_class: 'button sd-sp-del',
                can_focus: true,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            del.connect('clicked', () => {
                items = items.filter(x => x !== it);
                writeJsonAsync('deadlines.json', items);
                render();
            });
            row.add_child(del);
            listBox.add_child(row);
        }
    };

    const addItem = () => {
        const raw = entry.get_text().trim();
        if (!raw.includes('|'))
            return;
        const [title, dateStr] = raw.split('|').map(s => s.trim());
        const m = dateStr?.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
        if (!title || !m)
            return;
        const now = new Date();
        const day = Number(m[1]);
        const month = Number(m[2]) - 1;
        let year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : now.getFullYear();
        const target = new Date(year, month, day);
        if (!m[3] && target.getTime() < now.getTime() - 86400000)
            target.setFullYear(year + 1);
        entry.set_text('');
        items.push({title, ts: target.getTime()});
        writeJsonAsync('deadlines.json', items);
        render();
    };
    entry.clutter_text.connect('activate', addItem);
    addBtn.connect('clicked', addItem);

    readJsonAsync('deadlines.json', []).then(saved => {
        if (!card.get_stage())
            return;
        items = Array.isArray(saved) ? saved : [];
        render();
    });
}

// ── 5) RESUMO GIT / DEV (TRABALHO — 100% ASSÍNCRONO) ─────────────────────
function scanReposAsync(roots) {
    const scanOne = root => new Promise(resolve => {
        const dir = Gio.File.new_for_path(root);
        dir.enumerate_children_async('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, (d, res) => {
                try {
                    const en = d.enumerate_children_finish(res);
                    en.next_files_async(80, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                        const out = [];
                        try {
                            const infos = e.next_files_finish(r2) ?? [];
                            e.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            for (const info of infos) {
                                if (info.get_file_type() !== Gio.FileType.DIRECTORY)
                                    continue;
                                const sub = GLib.build_filenamev([root, info.get_name()]);
                                if (Gio.File.new_for_path(GLib.build_filenamev([sub, '.git'])).query_exists(null))
                                    out.push({name: info.get_name(), path: sub});
                            }
                        } catch (_e2) {}
                        resolve(out);
                    });
                } catch (_e) {
                    resolve([]);
                }
            });
    });
    return Promise.all(roots.map(scanOne)).then(arrs => arrs.flat());
}

export function buildGitDevCard(card, {settings}) {
    const listBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
    listBox.add_child(new St.Label({text: 'Verificando repositórios locais…', style_class: 'casa-state'}));
    card.add_child(listBox);

    const home = GLib.get_home_dir();
    const roots = (settings.get_strv('git-repos-dirs') || []).map(p => p.replace(/^~/, home));
    roots.push(GLib.build_filenamev([home, '.local', 'share', 'gnome-shell', 'extensions']));

    scanReposAsync(roots).then(foundRepos => {
        if (!listBox.get_stage())
            return;
        if (!foundRepos.length) {
            listBox.destroy_all_children();
            listBox.add_child(new St.Label({text: 'Nenhum repositório Git encontrado.', style_class: 'casa-state'}));
            return;
        }
        return Promise.all(foundRepos.slice(0, 6).map(async r => {
            try {
                const [branch, status, lastMsg] = await Promise.all([
                    runCmd(['git', '-C', r.path, '-c', 'core.fsmonitor=false', 'rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '?'),
                    runCmd(['git', '--no-optional-locks', '-C', r.path, '-c', 'core.fsmonitor=false', 'status', '--porcelain']).catch(() => ''),
                    runCmd(['git', '-C', r.path, '-c', 'core.fsmonitor=false', 'log', '-1', '--format=%s']).catch(() => ''),
                ]);
                const dirty = status.split('\n').filter(Boolean).length;
                return {...r, branch: branch.trim(), dirty, lastMsg: lastMsg.trim()};
            } catch (_e) {
                return null;
            }
        }));
    }).then(results => {
        if (!results || !listBox.get_stage())
            return;
        listBox.destroy_all_children();
        const ok = results.filter(Boolean);
        for (const r of ok) {
            const row = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-row sd-sp-mail-col', x_expand: true});
            const top = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
            top.add_child(new St.Label({text: r.name, style_class: 'agenda-title', x_expand: true}));
            top.add_child(new St.Label({
                text: r.dirty > 0 ? `${r.branch} · ${r.dirty} mod` : `${r.branch} · limpo`,
                style: `color: ${r.dirty > 0 ? '#ff9f0a' : '#30d158'}; font-size: 0.78em; font-weight: 700;`,
            }));
            row.add_child(top);
            if (r.lastMsg) {
                const msg = new St.Label({text: r.lastMsg, style_class: 'agenda-when'});
                msg.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(msg);
            }
            const btn = new St.Button({style_class: 'sd-dl-main', can_focus: true, x_expand: true, child: row});
            btn.connect('clicked', () => {
                try {
                    Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(r.path).get_uri(),
                        global.create_app_launch_context(0, -1));
                } catch (_e) {}
            });
            listBox.add_child(btn);
        }
    });
}

// ── 6) ATALHOS DE PASTAS E LINKS POR PERFIL ──────────────────────────────
export function buildShortcutsCard(card, {settings, wsIndex, onFocusEntry}) {
    const profile = getWorkspaceProfile(settings, wsIndex);
    const fileName = `shortcuts-${profile}.json`;
    const defaultsByProfile = {
        pessoal:  [{label: 'Downloads', target: GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) || '~/Downloads'}],
        estudo:   [{label: 'Documentos', target: GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOCUMENTS) || '~/Documentos'}],
        trabalho: [{label: 'GitHub', target: 'https://github.com'}],
    };

    const listBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
    const addRow = new St.BoxLayout({style_class: 'sd-sp-add-row', x_expand: true});
    const entry = makeFocusableEntry('Nome | URL ou /pasta', 'sd-sp-entry', onFocusEntry);
    const addBtn = new St.Button({label: '+', style_class: 'button casa-pill casa-pill-on', can_focus: true});
    addRow.add_child(entry);
    addRow.add_child(addBtn);
    card.add_child(listBox);
    card.add_child(addRow);

    let items = defaultsByProfile[profile] ?? [];

    const openTarget = target => {
        const clean = String(target ?? '').trim();
        if (!clean)
            return;
        // Segurança: permite apenas URLs http(s) ou caminhos locais (bloqueia javascript:, data:, etc.)
        if (/^[a-z][a-z0-9+.-]*:/i.test(clean) && !/^https?:\/\//i.test(clean)) {
            Main.notify('Atalhos', 'Apenas links https://, http:// ou caminhos locais são permitidos.');
            return;
        }
        try {
            const uri = /^https?:\/\//i.test(clean)
                ? clean
                : Gio.File.new_for_path(clean.replace(/^~/, GLib.get_home_dir())).get_uri();
            Gio.AppInfo.launch_default_for_uri(uri, global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`[meny] abrir atalho: ${e.message}`);
        }
    };

    const render = () => {
        if (!listBox.get_stage())
            return;
        listBox.destroy_all_children();
        for (const it of items) {
            const isUrl = /^https?:\/\//i.test(it.target);
            const row = new St.BoxLayout({style_class: 'agenda-row sd-dl-row', x_expand: true});
            const inner = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
            inner.add_child(new St.Icon({icon_name: isUrl ? 'web-browser-symbolic' : 'folder-symbolic', icon_size: 15}));
            inner.add_child(new St.Label({text: it.label, style_class: 'agenda-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
            const btn = new St.Button({style_class: 'sd-dl-main', can_focus: true, x_expand: true, child: inner});
            btn.connect('clicked', () => openTarget(it.target));
            const del = new St.Button({
                style_class: 'button sd-sp-del',
                can_focus: true,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            del.connect('clicked', () => {
                items = items.filter(x => x !== it);
                writeJsonAsync(fileName, items);
                render();
            });
            row.add_child(btn);
            row.add_child(del);
            listBox.add_child(row);
        }
    };

    const addItem = () => {
        const raw = entry.get_text().trim();
        if (!raw.includes('|'))
            return;
        const [label, ...rest] = raw.split('|');
        const target = rest.join('|').trim();
        if (!label.trim() || !target)
            return;
        entry.set_text('');
        items.push({label: label.trim(), target});
        writeJsonAsync(fileName, items);
        render();
    };
    entry.clutter_text.connect('activate', addItem);
    addBtn.connect('clicked', addItem);

    readJsonAsync(fileName, items).then(saved => {
        if (!card.get_stage())
            return;
        items = Array.isArray(saved) && saved.length ? saved : items;
        render();
    });
}

// ── 7) PAUSA SAUDÁVEL (20-20-20 & HIDRATAÇÃO) ────────────────────────────
export function buildHealthCard(card) {
    const GOAL = 8;
    const day = todayKey();
    let water = {[day]: 0};

    const waterRow = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
    const waterLbl = new St.Label({text: `Água: 0 / ${GOAL} copos`, style_class: 'agenda-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
    const plusWater = new St.Button({label: '+1 copo', style_class: 'button casa-pill casa-pill-on', can_focus: true});
    waterRow.add_child(new St.Icon({icon_name: 'weather-showers-symbolic', icon_size: 16, style: 'color: #64d2ff;'}));
    waterRow.add_child(waterLbl);
    waterRow.add_child(plusWater);
    card.add_child(waterRow);

    const eyeRow = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
    const eyeLbl = new St.Label({text: `Regra 20-20-20 · ${fmtDuration(_state.healthSecsLeft)}`, style_class: 'agenda-when', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
    const eyeBtn = new St.Button({
        label: _state.healthRunning ? 'Pausar' : 'Ativar',
        style_class: `button casa-pill${_state.healthRunning ? ' casa-pill-on' : ''}`,
        can_focus: true,
    });
    eyeRow.add_child(eyeLbl);
    eyeRow.add_child(eyeBtn);
    card.add_child(eyeRow);

    const refreshEye = () => {
        if (!card.get_stage())
            return;
        eyeLbl.text = `Regra 20-20-20 · ${fmtDuration(_state.healthSecsLeft)}`;
        eyeBtn.label = _state.healthRunning ? 'Pausar' : 'Ativar';
        if (_state.healthRunning)
            eyeBtn.add_style_class_name('casa-pill-on');
        else
            eyeBtn.remove_style_class_name('casa-pill-on');
    };

    plusWater.connect('clicked', () => {
        water[day] = (water[day] ?? 0) + 1;
        waterLbl.text = `Água: ${water[day]} / ${GOAL} copos`;
        writeJsonAsync('health.json', water);
    });

    eyeBtn.connect('clicked', () => {
        _state.healthRunning = !_state.healthRunning;
        if (_state.healthRunning && !_state.healthTimerId) {
            _state.healthTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                if (!_state.healthRunning) {
                    _state.healthTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                _state.healthSecsLeft = Math.max(0, _state.healthSecsLeft - 1);
                if (_state.healthSecsLeft === 0) {
                    Main.notify('Pausa 20-20-20', 'Olhe para um ponto a 6 metros de distância por 20 segundos e beba água!');
                    _state.healthSecsLeft = 20 * 60;
                }
                for (const fn of [..._state.healthListeners])
                    fn();
                return GLib.SOURCE_CONTINUE;
            });
        }
        refreshEye();
    });

    _state.healthListeners.add(refreshEye);
    card.connect('destroy', () => _state.healthListeners.delete(refreshEye));

    readJsonAsync('health.json', water).then(saved => {
        if (!card.get_stage())
            return;
        water = saved && typeof saved === 'object' ? saved : {[day]: 0};
        waterLbl.text = `Água: ${water[day] ?? 0} / ${GOAL} copos`;
    });
}

// ── 8) SNIPPETS / COMANDOS RÁPIDOS (NUNCA SALVAR SENHAS) ─────────────────
export function buildSnippetsCard(card, {onFocusEntry}) {
    const listBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
    const addRow = new St.BoxLayout({style_class: 'sd-sp-add-row', x_expand: true});
    const entry = makeFocusableEntry('Nome | Comando ou texto', 'sd-sp-entry', onFocusEntry);
    const addBtn = new St.Button({label: '+', style_class: 'button casa-pill casa-pill-on', can_focus: true});
    addRow.add_child(entry);
    addRow.add_child(addBtn);
    card.add_child(listBox);
    card.add_child(addRow);

    let items = [];

    const render = () => {
        if (!listBox.get_stage())
            return;
        listBox.destroy_all_children();
        if (!items.length) {
            listBox.add_child(new St.Label({text: 'Adicione trechos/comandos (sem senhas!)', style_class: 'casa-state'}));
            return;
        }
        for (const it of items.slice(0, 8)) {
            const row = new St.BoxLayout({style_class: 'agenda-row sd-dl-row', x_expand: true});
            const inner = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
            inner.add_child(new St.Icon({icon_name: 'edit-copy-symbolic', icon_size: 14}));
            const lbl = new St.Label({text: it.label, style_class: 'agenda-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            inner.add_child(lbl);
            const btn = new St.Button({style_class: 'sd-dl-main', can_focus: true, x_expand: true, child: inner});
            btn.connect('clicked', () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, it.text);
                Main.notify('Snippets', `"${it.label}" copiado!`);
            });
            const del = new St.Button({
                style_class: 'button sd-sp-del',
                can_focus: true,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            del.connect('clicked', () => {
                items = items.filter(x => x !== it);
                writeJsonAsync('snippets.json', items);
                render();
            });
            row.add_child(btn);
            row.add_child(del);
            listBox.add_child(row);
        }
    };

    const addItem = () => {
        const raw = entry.get_text().trim();
        if (!raw.includes('|'))
            return;
        const [label, ...rest] = raw.split('|');
        const text = rest.join('|').trim();
        if (!label.trim() || !text)
            return;
        if (SECRET_PATTERN.test(text)) {
            Main.notify('Snippets', 'Bloqueado por segurança: não salve tokens ou chaves privadas em Snippets.');
            entry.set_text('');
            return;
        }
        entry.set_text('');
        items.unshift({label: label.trim(), text});
        writeJsonAsync('snippets.json', items);
        render();
    };
    entry.clutter_text.connect('activate', addItem);
    addBtn.connect('clicked', addItem);

    readJsonAsync('snippets.json', []).then(saved => {
        if (!card.get_stage())
            return;
        items = Array.isArray(saved) ? saved : [];
        render();
    });
}

// ── 9) SUPABASE STATUS (SEGURANÇA TOTAL VIA GNOME KEYRING / LIBSECRET) ───
// NUNCA exibe tokens, chaves ou senhas. Lê o PAT apenas da memória do Keyring do sistema.
export function buildSupabaseCard(card) {
    const listBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
    listBox.add_child(new St.Label({text: 'Consultando projetos Supabase…', style_class: 'casa-state'}));
    card.add_child(listBox);

    const loadProjects = () => {
        if (!listBox.get_stage())
            return;
        runCmd(['secret-tool', 'lookup', 'service', 'shelldeck-supabase', 'account', 'pat'])
            .then(token => {
                const pat = token.trim();
                if (!pat)
                    throw new Error('NO_TOKEN');
                return getJson('https://api.supabase.com/v1/projects', {Authorization: `Bearer ${pat}`});
            })
            .then(projects => {
                if (!listBox.get_stage())
                    return;
                listBox.destroy_all_children();
                if (!Array.isArray(projects) || !projects.length) {
                    listBox.add_child(new St.Label({text: 'Nenhum projeto encontrado.', style_class: 'casa-state'}));
                    return;
                }
                for (const p of projects.slice(0, 6)) {
                    const healthy = /^(ACTIVE_HEALTHY|ACTIVE)$/i.test(String(p.status ?? '').trim());
                    const row = new St.BoxLayout({style_class: 'agenda-row sd-sp-tile-inner', x_expand: true});
                    row.add_child(new St.Widget({
                        style_class: healthy ? 'sd-sp-dot-on' : 'sd-sp-mail-dot',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                    const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                    col.add_child(new St.Label({text: p.name || 'Projeto', style_class: 'agenda-title'}));
                    col.add_child(new St.Label({
                        text: `${p.region || ''} · ${healthy ? 'Online' : (p.status || 'Inativo')}`,
                        style_class: 'agenda-when',
                    }));
                    row.add_child(col);
                    const btn = new St.Button({style_class: 'sd-dl-main', can_focus: true, x_expand: true, child: row});
                    btn.connect('clicked', () => {
                        const ref = String(p.id ?? '');
                        if (!/^[a-z0-9-]+$/i.test(ref))
                            return;
                        try {
                            Gio.AppInfo.launch_default_for_uri(`https://supabase.com/dashboard/project/${ref}`,
                                global.create_app_launch_context(0, -1));
                        } catch (_e) {}
                    });
                    listBox.add_child(btn);
                }
            })
            .catch(err => {
                if (!listBox.get_stage())
                    return;
                listBox.destroy_all_children();
                const isMissing = err?.message === 'NO_TOKEN' || /falha/i.test(err?.message ?? '');
                const msg = new St.Label({
                    text: isMissing
                        ? 'Conecte via GNOME Keyring (sem salvar senhas em texto):\nsecret-tool store --label="ShellDeck Supabase" service shelldeck-supabase account pat'
                        : 'Não foi possível consultar o Supabase agora.',
                    style_class: 'casa-state',
                });
                msg.clutter_text.line_wrap = true;
                listBox.add_child(msg);
                const dashBtn = new St.Button({label: 'Abrir Supabase Dashboard', style_class: 'button casa-pill', can_focus: true});
                dashBtn.connect('clicked', () => {
                    try {
                        Gio.AppInfo.launch_default_for_uri('https://supabase.com/dashboard/account/tokens',
                            global.create_app_launch_context(0, -1));
                    } catch (_e) {}
                });
                listBox.add_child(dashBtn);
            });
    };

    loadProjects();
}
