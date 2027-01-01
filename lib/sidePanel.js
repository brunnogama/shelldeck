// Painel Lateral estilo Deepin (gaveta de vidro translúcido na borda direita).
// Abre ao encostar o mouse no canto inferior direito (com efeito aurora), pelo botão na barra
// ou atalho Super+Shift+S. Todos os módulos ficam empilhados verticalmente e podem ser arrastados.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';

import {RoundedBlur} from './blur.js';
import {getOnThisDayPhotos, getRecentPhotos, openInFotos, safeCssFileUrl} from './fotosBridge.js';
import {findCpuTempPath} from './hwProfile.js';
import {HaClient, loadConfig} from './casa/ha.js';
import {
    climateAccentTuple,
    isAnimatedKind,
    isOn as isCasaOn,
    lightRgbTuple,
    paintDeviceIcon,
    paintLevelBar,
    stateText as casaStateText,
    tileKind as casaTileKind,
} from './casaApplet.js';
import {attachFileDrag} from './fileDrag.js';
import {
    buildGalaxyBudsCard,
    buildGalaxyHubCard,
    buildGalaxyS26Card,
    buildGalaxyWatchCard,
} from './galaxyWidgets.js';
import {getJson} from './http.js';
import {
    PROFILES,
    getActiveWorkspaceIndex,
    getNotesFile as getProfileNotesFile,
    getNotesLocalPath,
    getProfileGIcon,
    getTasksFile as getProfileTasksFile,
    getTasksLocalPath,
    getWorkspaceProfile,
    parseMarkdownDoc,
    serializeMarkdownDoc,
    setWorkspaceProfile,
} from './profilesStore.js';
import {
    buildDeadlinesCard,
    buildFlashcardsCard,
    buildFocusSoundsCard,
    buildGitDevCard,
    buildHealthCard,
    buildShortcutsCard,
    buildSnippetsCard,
    buildSupabaseCard,
    buildTimeTrackerCard,
    stopStudyWorkBackground,
} from './studyWorkWidgets.js';
import {WeekEvents} from './weekEvents.js';

const DOW_SHORT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

/** Desenha ícone de clima colorido em Cairo no estilo do mockup (sol dourado com pontos, nuvens, chuva ciano, raio). */
function drawWeatherArt(cr, w, h, code, isDay = true) {
    const cx = w / 2;
    const cy = h / 2;
    const s = Math.min(w, h);

    const drawSun = (sx, sy, r, withDots = true) => {
        const g = new Cairo.RadialGradient(sx - r * 0.25, sy - r * 0.25, r * 0.1, sx, sy, r);
        g.addColorStopRGBA(0, 1.0, 0.92, 0.38, 1.0);
        g.addColorStopRGBA(1, 1.0, 0.68, 0.08, 1.0);
        cr.arc(sx, sy, r, 0, Math.PI * 2);
        cr.setSource(g);
        cr.fill();
        if (withDots) {
            const dist = r * 1.52;
            const dr = Math.max(1.5, r * 0.20);
            cr.setSourceRGBA(1.0, 0.85, 0.22, 0.95);
            for (let i = 0; i < 8; i++) {
                const a = (i * Math.PI) / 4;
                cr.arc(sx + Math.cos(a) * dist, sy + Math.sin(a) * dist, dr, 0, Math.PI * 2);
                cr.fill();
            }
        }
    };

    const drawCloud = (mx, my, cw, alpha = 0.92) => {
        const r1 = cw * 0.24;
        const r2 = cw * 0.30;
        const r3 = cw * 0.20;
        const by = my + r1 * 0.65;
        cr.newPath();
        cr.arc(mx - cw * 0.24, by - r1 * 0.45, r1, Math.PI * 0.5, Math.PI * 1.65);
        cr.arc(mx - cw * 0.02, by - r2 * 0.85, r2, Math.PI * 1.05, Math.PI * 1.95);
        cr.arc(mx + cw * 0.26, by - r3 * 0.45, r3, Math.PI * 1.35, Math.PI * 0.5);
        cr.closePath();
        const cg = new Cairo.LinearGradient(mx, by - r2 * 1.7, mx, by + r1 * 0.5);
        cg.addColorStopRGBA(0, 1, 1, 1, alpha);
        cg.addColorStopRGBA(1, 0.78, 0.88, 0.98, alpha);
        cr.setSource(cg);
        cr.fill();
    };

    if (code === 0) {
        if (isDay) {
            drawSun(cx, cy, s * 0.25, true);
        } else {
            cr.arc(cx, cy, s * 0.28, 0, Math.PI * 2);
            cr.setSourceRGBA(0.78, 0.87, 1.0, 0.95);
            cr.fill();
            cr.setOperator(Cairo.Operator.DEST_OUT);
            cr.arc(cx + s * 0.13, cy - s * 0.10, s * 0.24, 0, Math.PI * 2);
            cr.fill();
            cr.setOperator(Cairo.Operator.OVER);
            cr.setSourceRGBA(1.0, 0.92, 0.45, 0.9);
            cr.arc(cx + s * 0.24, cy - s * 0.22, Math.max(1.2, s * 0.04), 0, Math.PI * 2);
            cr.fill();
        }
    } else if (code <= 2) {
        if (isDay)
            drawSun(cx + s * 0.16, cy - s * 0.14, s * 0.18, true);
        drawCloud(cx - s * 0.04, cy + s * 0.10, s * 0.72, 0.94);
    } else if (code <= 48) {
        drawCloud(cx + s * 0.08, cy - s * 0.06, s * 0.58, 0.55);
        drawCloud(cx - s * 0.04, cy + s * 0.08, s * 0.74, 0.92);
    } else if (code <= 67 || (code >= 80 && code <= 82)) {
        drawCloud(cx, cy - s * 0.06, s * 0.72, 0.92);
        cr.setSourceRGBA(0.39, 0.82, 1.0, 0.95);
        cr.setLineWidth(Math.max(1.6, s * 0.055));
        cr.setLineCap(Cairo.LineCap.ROUND);
        for (const dx of [-0.16, 0, 0.16]) {
            cr.moveTo(cx + s * dx, cy + s * 0.18);
            cr.lineTo(cx + s * (dx - 0.05), cy + s * 0.34);
            cr.stroke();
        }
    } else if (code <= 86) {
        drawCloud(cx, cy - s * 0.06, s * 0.72, 0.92);
        cr.setSourceRGBA(0.75, 0.92, 1.0, 0.95);
        for (const [dx, dy] of [[-0.16, 0.24], [0, 0.32], [0.16, 0.24]]) {
            cr.arc(cx + s * dx, cy + s * dy, Math.max(1.4, s * 0.045), 0, Math.PI * 2);
            cr.fill();
        }
    } else {
        drawCloud(cx, cy - s * 0.08, s * 0.72, 0.88);
        cr.setSourceRGBA(1.0, 0.84, 0.08, 0.98);
        cr.newPath();
        cr.moveTo(cx + s * 0.03, cy + s * 0.08);
        cr.lineTo(cx - s * 0.09, cy + s * 0.24);
        cr.lineTo(cx + s * 0.01, cy + s * 0.24);
        cr.lineTo(cx - s * 0.06, cy + s * 0.40);
        cr.lineTo(cx + s * 0.12, cy + s * 0.19);
        cr.lineTo(cx + s * 0.02, cy + s * 0.19);
        cr.closePath();
        cr.fill();
    }
}

const PANEL_W = 392;
const MARGIN = 10;
const DDC_INPUTS = [
    [0x11, 'HDMI 1'],
    [0x12, 'HDMI 2'],
    [0x0f, 'DisplayPort'],
];

const CARD_META = {
    controle:   {title: 'Acesso rápido',             icon: 'preferences-system-symbolic',             color: '#64d2ff'},
    monitores:  {title: 'Monitor externo (DDC/CI)',  icon: 'video-display-symbolic',                  color: '#ffd60a'},
    energia:    {title: 'Perfil de energia',         icon: 'battery-good-charging-symbolic',          color: '#30d158'},
    ultrawide:  {title: 'Ultrawide 21:9',            icon: 'video-joined-displays-symbolic',          color: '#78aeed'},
    clima:      {title: 'Clima',                     icon: 'weather-few-clouds-symbolic',             color: '#ffd60a'},
    agenda:     {title: 'Agenda',                    icon: 'x-office-calendar-symbolic',              color: '#ff9f0a'},
    media:      {title: 'Som e mídia',               icon: 'audio-volume-high-symbolic',              color: '#bf5af2'},
    bluetooth:  {title: 'Bluetooth',                 icon: 'bluetooth-active-symbolic',               color: '#64d2ff'},
    pomodoro:   {title: 'Pomodoro',                  icon: 'alarm-symbolic',                          color: '#ff6961'},
    tarefas:    {title: 'Tarefas',                   icon: 'checkbox-checked-symbolic',               color: '#30d158'},
    notas:      {title: 'Notas rápidas',             icon: 'document-edit-symbolic',                  color: '#ffd60a'},
    clipboard:  {title: 'Área de transferência',     icon: 'edit-paste-symbolic',                     color: '#78aeed'},
    downloads:  {title: 'Downloads recentes',        icon: 'folder-download-symbolic',                color: '#64d2ff'},
    landrop:    {title: 'Transferência LAN',         icon: 'send-to-symbolic',                        color: '#0a84ff'},
    casa:       {title: 'Casa (Home Assistant)',     icon: 'user-home-symbolic',                      color: '#ff9f0a'},
    reuniao:    {title: 'Reunião (Mic e Câmera)',    icon: 'audio-input-microphone-symbolic',         color: '#ff453a'},
    mail:       {title: 'E-mail',                    icon: 'mail-unread-symbolic',                    color: '#64d2ff'},
    whatsapp:   {title: 'WhatsApp',                  icon: 'user-available-symbolic',                 color: '#30d158'},
    monitor:    {title: 'Monitor do sistema',        icon: 'utilities-system-monitor-symbolic',       color: '#64d2ff'},
    rede:       {title: 'Internet ao vivo',          icon: 'network-transmit-receive-symbolic',       color: '#30d158'},
    vpndns:     {title: 'VPN e DNS',                 icon: 'network-vpn-symbolic',                    color: '#5e5ce6'},
    discos:     {title: 'Discos',                    icon: 'drive-harddisk-symbolic',                 color: '#ff9f0a'},
    containers: {title: 'Containers',                icon: 'application-x-executable-symbolic',       color: '#5e5ce6'},
    avisos:     {title: 'Notificações',              icon: 'preferences-system-notifications-symbolic', color: '#ff9f0a'},
    session:    {title: 'Sessão',                    icon: 'system-shutdown-symbolic',                color: '#ff453a'},
    timetracker:{title: 'Tempo / Projetos',          icon: 'preferences-system-time-symbolic',        color: '#64d2ff'},
    flashcards: {title: 'Flashcards',                icon: 'accessories-dictionary-symbolic',         color: '#bf5af2'},
    focussounds:{title: 'Sons de Foco',              icon: 'audio-headphones-symbolic',               color: '#30d158'},
    deadlines:  {title: 'Prazos e Provas',           icon: 'appointment-soon-symbolic',               color: '#ff453a'},
    gitdev:     {title: 'Git / Dev',                 icon: 'emblem-system-symbolic',                  color: '#ff9f0a'},
    shortcuts:  {title: 'Atalhos por Perfil',        icon: 'starred-symbolic',                        color: '#ffd60a'},
    health:     {title: 'Pausa 20-20-20',            icon: 'emblem-favorite-symbolic',                color: '#ff375f'},
    snippets:   {title: 'Snippets',                  icon: 'utilities-terminal-symbolic',             color: '#78aeed'},
    supabase:   {title: 'Supabase',                  icon: 'network-server-symbolic',                 color: '#30d158'},
    galaxyhub:  {title: 'Ecossistema Hub',           icon: 'starred-symbolic',                        color: '#64d2ff'},
    galaxys26:  {title: 'Smartphone',                icon: 'phone-symbolic',                          color: '#64d2ff'},
    galaxybuds: {title: 'Fones Buds',                icon: 'audio-headphones-symbolic',               color: '#bf5af2'},
    galaxywatch:{title: 'Smartwatch',                icon: 'alarm-symbolic',                          color: '#30d158'},
    fotos:      {title: 'Fotos / Memórias',          icon: 'image-x-generic-symbolic',                color: '#ff9f0a'},
};

function runCmdAsync(argv) {
    return new Promise((resolve, reject) => {
        try {
            const proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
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

function getNotesFile(settings) {
    const syncDir = settings?.get_string('notes-sync-dir')?.trim();
    if (syncDir)
        return Gio.File.new_for_path(GLib.build_filenamev([syncDir, 'meny-notas.txt']));
    return Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'meny', 'notas.txt']));
}

function getNotesLocalFile() {
    return Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'meny', 'notas.txt']));
}

function getTasksFile(settings) {
    const syncDir = settings?.get_string('notes-sync-dir')?.trim();
    if (syncDir)
        return Gio.File.new_for_path(GLib.build_filenamev([syncDir, 'meny-tarefas.md']));
    return Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'meny', 'tarefas.md']));
}

function getTasksLocalFile() {
    return Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'meny', 'tarefas.md']));
}

function readFileAsync(file) {
    return new Promise(resolve => {
        file.load_contents_async(null, (f, res) => {
            try {
                const [ok, bytes] = f.load_contents_finish(res);
                resolve(ok ? new TextDecoder().decode(bytes) : '');
            } catch (_e) {
                resolve('');
            }
        });
    });
}

function readFileStrictAsync(file) {
    return new Promise(resolve => {
        file.load_contents_async(null, (f, res) => {
            try {
                const [ok, bytes] = f.load_contents_finish(res);
                resolve({ok: Boolean(ok), text: ok ? new TextDecoder().decode(bytes) : '', notFound: false});
            } catch (e) {
                const notFound = Boolean(e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND));
                if (!notFound)
                    console.error(`[meny] sidePanel readFile: ${e?.message ?? e}`);
                resolve({ok: notFound, text: '', notFound});
            }
        });
    });
}

function writeFileAsync(file, text) {
    try { file.get_parent()?.make_directory_with_parents(null); } catch (_e) {}
    const bytes = new GLib.Bytes(new TextEncoder().encode(text));
    return new Promise(resolve => {
        file.replace_contents_bytes_async(bytes, null, false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                } catch (e) {
                    console.error(`[meny] sidePanel writeFile: ${e?.message ?? e}`);
                }
                resolve();
            });
    });
}

function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0)
        return '';
    if (n < 1024 * 1024)
        return `${Math.round(n / 1024)} KB`;
    if (n < 1024 * 1024 * 1024)
        return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatRate(bps) {
    if (bps >= 1048576)
        return `${(bps / 1048576).toFixed(1)} MB/s`;
    if (bps >= 1024)
        return `${Math.round(bps / 1024)} KB/s`;
    return `${Math.round(bps)} B/s`;
}

function drawSparkline(cr, w, h, seriesList, maxVal = 100) {
    // fundo translúcido e linhas de grade discretas
    cr.setSourceRGBA(1, 1, 1, 0.06);
    cr.setLineWidth(1);
    for (const f of [0.25, 0.5, 0.75]) {
        const y = Math.round(h * f) + 0.5;
        cr.moveTo(0, y);
        cr.lineTo(w, y);
        cr.stroke();
    }
    const cap = Math.max(maxVal, 1);
    for (const {data, rgb} of seriesList) {
        if (!data || data.length < 2)
            continue;
        const [r, g, b] = rgb;
        const step = w / Math.max(data.length - 1, 1);
        const pts = data.map((v, i) => [
            i * step,
            h - Math.min(1, Math.max(0, v / cap)) * (h - 6) - 3,
        ]);
        // área preenchida com gradiente vertical suave
        const grad = new Cairo.LinearGradient(0, 0, 0, h);
        grad.addColorStopRGBA(0, r, g, b, 0.34);
        grad.addColorStopRGBA(1, r, g, b, 0.02);
        cr.newPath();
        cr.moveTo(pts[0][0], h);
        for (const [x, y] of pts)
            cr.lineTo(x, y);
        cr.lineTo(pts[pts.length - 1][0], h);
        cr.closePath();
        cr.setSource(grad);
        cr.fill();

        // curva principal luminosa
        cr.newPath();
        pts.forEach(([x, y], i) => (i === 0 ? cr.moveTo(x, y) : cr.lineTo(x, y)));
        cr.setSourceRGBA(r, g, b, 0.95);
        cr.setLineWidth(1.8);
        cr.stroke();
    }
}

function readCpuRaw() {
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/stat');
        if (!ok) return null;
        const f = new TextDecoder().decode(bytes).split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
        const idle = f[3] + (f[4] ?? 0);
        const total = f.reduce((a, b) => a + b, 0);
        return {idle, total};
    } catch (_e) {
        return null;
    }
}

function readNetRaw() {
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/net/dev');
        if (!ok) return null;
        let rx = 0, tx = 0;
        for (const line of new TextDecoder().decode(bytes).split('\n').slice(2)) {
            const [name, rest] = line.split(':');
            if (!rest || name.trim() === 'lo' || /^(veth|docker|br-|virbr)/.test(name.trim()))
                continue;
            const f = rest.trim().split(/\s+/).map(Number);
            rx += f[0] || 0;
            tx += f[8] || 0;
        }
        return {rx, tx, t: GLib.get_monotonic_time() / 1e6};
    } catch (_e) {
        return null;
    }
}

function isInteractive(actor, stopAt) {
    let cur = actor;
    while (cur && cur !== stopAt) {
        if (cur instanceof St.Button || cur instanceof St.Entry ||
            cur instanceof Clutter.Text || cur instanceof Slider.Slider)
            return true;
        cur = cur.get_parent();
    }
    return false;
}

export class SidePanelController {
    constructor(settings, openPrefs = () => {}, manager = null) {
        this._settings = settings;
        this._openPrefs = openPrefs;
        this._manager = manager;
        this._open = false;
        this._openedAt = 0;
        this._pinned = false;
        this._destroyed = false;
        this._ddcTimers = new Map();
        this._saveNoteId = 0;
        this._clockId = 0;
        this._pomoId = 0;
        this._pomoSecs = 25 * 60;
        this._pomoRunning = false;
        this._edgeTrigger = null;
        this._cornerBarrier = null;
        this._edgeCooldown = 0;
        this._cards = [];
        this._drag = null;
        this._modalGrab = null;
        this._compactSet = new Set();
        this._curContainer = null;
        this._ha = null;
        this._liveId = 0;
        this._tempPath = findCpuTempPath();
        this._prevCpu = readCpuRaw();
        this._prevNet = readNetRaw();
        this._cpuHist = Array(24).fill(0);
        this._ramHist = Array(24).fill(0);
        this._downHist = Array(24).fill(0);
        this._upHist = Array(24).fill(0);
        this._liveViews = {};
        this._desktopLiveViews = {};
        this._desktopHost = null;
    }

    enable() {
        this._pinned = this._settings.get_boolean('side-panel-pinned');

        // Botão discreto na barra superior (canto direito)
        this._btn = new PanelMenu.Button(0.5, 'Painel Lateral ShellDeck', true);
        this._btn.add_style_class_name('painel-applet');
        this._btnIcon = new St.Icon({
            icon_name: 'sidebar-show-right-symbolic',
            style_class: 'system-status-icon',
        });
        this._btn.add_child(this._btnIcon);
        this._btn.connect('button-press-event', () => {
            this.toggle();
            return Clutter.EVENT_STOP;
        });
        Main.panel.addToStatusArea('shelldeck-sidepanel', this._btn, 0, 'right');

        // Container principal (trackFullscreen: false evita aparecer sozinho no login)
        this._panel = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-sidepanel',
            reactive: true,
            can_focus: true,
            visible: false,
        });
        this._panel.connect('captured-event', (_a, event) => this._onCapturedEvent(event));
        Main.layoutManager.addChrome(this._panel, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        // Desfoque real arredondado (binding unidirecional em translation-x/visible/opacity)
        this._blur = new RoundedBlur(this._panel, 20);
        this._blur._root.visible = false;
        this._panel.bind_property('visible', this._blur._root, 'visible', 0);
        this._panel.bind_property('translation-x', this._blur._root, 'translation-x', 0);
        this._panel.connect('notify::allocation', () => {
            if (!this._blur || !this._panel?.get_stage())
                return;
            const [px, py] = this._panel.get_position();
            const [pw, ph] = this._panel.get_size();
            if (pw > 0 && ph > 0)
                this._blur.layout(px, py, pw, ph);
        });

        this._buildHeader();

        this._scroll = new St.ScrollView({
            x_expand: true,
            y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            style_class: 'meny-thin-scroll sd-sidepanel-scroll',
        });
        this._body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-sidepanel-body',
        });
        this._scroll.set_child(this._body);
        this._panel.add_child(this._scroll);

        // Canto quente APENAS na borda inferior direita
        this._setupHotEdge();

        // Reage às configurações em tempo real
        this._settings.connectObject(
            'changed::side-panel-widgets', () => {
                if (this._open)
                    this._renderAllCards();
            },
            'changed::side-panel-compact', () => {
                if (this._open)
                    this._renderAllCards();
            },
            'changed::side-panel-hot-edge', () => this._layoutHotEdge(),
            'changed::side-panel-pinned', () => {
                this._pinned = this._settings.get_boolean('side-panel-pinned');
                if (this._pinned) this._pinBtn?.add_style_class_name('casa-pill-on');
                else this._pinBtn?.remove_style_class_name('casa-pill-on');
                this._syncModal();
            },
            this);

        // Quando o painel está fixado (sem pushModal), global.stage ainda cuida do arrasto de cartões
        global.stage.connectObject('captured-event', (_s, event) => {
            if (this._drag && !this._modalGrab)
                return this._handleDragEvent(event);
            return Clutter.EVENT_PROPAGATE;
        }, this);

        Main.layoutManager.connectObject('monitors-changed', () => {
            this._layoutHotEdge();
            if (this._open)
                this._positionPanel(false);
        }, this);

        // Atalho global Super+Shift+S
        try {
            Main.wm.addKeybinding(
                'side-panel-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this.toggle()
            );
            this._keybound = true;
        } catch (e) {
            console.error(`[meny] side-panel keybinding: ${e.message}`);
        }

        if (this._pinned)
            this.open();
    }

    // ── Canto quente APENAS inferior direito (Meta.Barrier + actor) ──────
    _triggerHotCorner() {
        if (this._destroyed || this._open || !this._settings.get_boolean('side-panel-hot-edge'))
            return;
        const now = GLib.get_monotonic_time();
        if (now - this._edgeCooldown < 500_000)
            return;
        this._edgeCooldown = now;
        this.open();
        try { this._playEdgeEffect(); } catch (e) {
            console.error(`[meny] side-panel glow: ${e.message}`);
        }
    }

    _destroyCornerBarrier() {
        if (this._cornerBarrier) {
            try { this._cornerBarrier.disconnectObject(this); } catch (_e) {}
            try { this._cornerBarrier.destroy(); } catch (_e) {}
            this._cornerBarrier = null;
        }
    }

    _setupHotEdge() {
        const z = new St.Widget({reactive: true, opacity: 0});
        z.connect('enter-event', () => {
            this._triggerHotCorner();
            return Clutter.EVENT_PROPAGATE;
        });
        Main.layoutManager.addChrome(z, {
            affectsStruts: false,
            trackFullscreen: false,
        });
        this._edgeTrigger = z;
        this._layoutHotEdge();
    }

    triggerFromCorner() {
        if (this._destroyed)
            return;
        if (!this._open) {
            this.open();
            try { this._playEdgeEffect(); } catch (_e) {}
        } else {
            this.close();
        }
    }

    _layoutHotEdge() {
        this._destroyCornerBarrier();
        const mon = Main.layoutManager.primaryMonitor;
        // Quando o motor nativo de Cantos e Bordas está ativo, ele gerencia as barreiras sem conflito
        const managedByHotCorners = this._settings?.get_boolean('embed-hot-corners') ?? false;
        const on = !managedByHotCorners && (this._settings?.get_boolean('side-panel-hot-edge') ?? true);
        if (this._edgeTrigger) {
            this._edgeTrigger.visible = Boolean(mon && on);
            if (mon && on) {
                const w = 12;
                const h = 96;
                this._edgeTrigger.set_size(w, h);
                this._edgeTrigger.set_position(mon.x + mon.width - w, mon.y + mon.height - h);
            }
        }
        if (mon && on) {
            try {
                // Barreira nativa no nível do compositor Mutter: dispara MESMO por cima
                // de qualquer janela maximizada/Wayland ao encostar na quina inferior direita
                this._cornerBarrier = new Meta.Barrier({
                    backend: global.backend,
                    x1: mon.x + mon.width,
                    y1: mon.y + mon.height - 96,
                    x2: mon.x + mon.width,
                    y2: mon.y + mon.height,
                    directions: Meta.BarrierDirection.NEGATIVE_X,
                });
                this._cornerBarrier.connectObject('hit', () => this._triggerHotCorner(), this);
            } catch (e) {
                console.error(`[meny] side-panel barrier: ${e.message}`);
            }
        }
    }

    _playEdgeEffect() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const size = 148;
        const glow = new St.DrawingArea({
            width: size,
            height: size,
            reactive: false,
            pivot_point: new Graphene.Point({x: 1, y: 1}),
            scale_x: 0.25,
            scale_y: 0.25,
            opacity: 255,
        });
        glow.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const grad = new Cairo.RadialGradient(w, h, 4, w, h, w);
            grad.addColorStopRGBA(0, 0.39, 0.82, 1.0, 0.85);
            grad.addColorStopRGBA(0.45, 0.47, 0.68, 0.93, 0.35);
            grad.addColorStopRGBA(1, 0.47, 0.68, 0.93, 0.0);
            cr.setSource(grad);
            cr.rectangle(0, 0, w, h);
            cr.fill();
            cr.$dispose();
        });
        glow.set_position(mon.x + mon.width - size, mon.y + mon.height - size);
        Main.uiGroup.add_child(glow);
        glow.ease({
            scale_x: 1.25,
            scale_y: 1.25,
            opacity: 0,
            duration: 380,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => glow.destroy(),
        });
    }

    // ── Cabeçalho minimalista (relógio grande + data por extenso) ────────
    _buildHeader() {
        const hdr = new St.BoxLayout({style_class: 'sd-sp-header', x_expand: true});
        const dtCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-sp-dt-col',
        });
        this._timeLabel = new St.Label({text: '', style_class: 'sd-sp-time'});
        this._dateLabel = new St.Label({text: '', style_class: 'sd-sp-date'});
        dtCol.add_child(this._timeLabel);
        dtCol.add_child(this._dateLabel);
        hdr.add_child(dtCol);

        const actions = new St.BoxLayout({
            style_class: 'sd-sp-actions',
            y_align: Clutter.ActorAlign.START,
        });
        this._pinBtn = new St.Button({
            style_class: `button sd-sp-iconbtn${this._pinned ? ' casa-pill-on' : ''}`,
            can_focus: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Fixar painel lateral',
            child: new St.Icon({icon_name: 'view-pin-symbolic', icon_size: 14}),
        });
        this._pinBtn.connect('clicked', () => {
            this._pinned = !this._pinned;
            this._settings.set_boolean('side-panel-pinned', this._pinned);
        });
        actions.add_child(this._pinBtn);

        const closeBtn = new St.Button({
            style_class: 'button sd-sp-iconbtn',
            can_focus: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Fechar painel lateral',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        closeBtn.connect('clicked', () => this.close());
        actions.add_child(closeBtn);

        hdr.add_child(actions);
        this._panel.add_child(hdr);
    }

    _updateClock() {
        if (!this._timeLabel || !this._dateLabel)
            return;
        const now = GLib.DateTime.new_now_local();
        this._timeLabel.text = now.format('%H:%M') ?? '';
        const rawDate = now.format('%A, %d de %B') ?? '';
        this._dateLabel.text = rawDate ? rawDate[0].toUpperCase() + rawDate.slice(1) : '';
    }

    _onCapturedEvent(event) {
        if (this._drag)
            return this._handleDragEvent(event);
        if (!this._open)
            return Clutter.EVENT_PROPAGATE;
        const type = event.type();
        if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        if (!this._pinned && type === Clutter.EventType.BUTTON_PRESS) {
            if (GLib.get_monotonic_time() - this._openedAt < 220_000)
                return Clutter.EVENT_PROPAGATE;
            const [ex, ey] = event.get_coords();
            const [px, py] = this._panel.get_transformed_position();
            const [pw, ph] = this._panel.get_transformed_size();
            const insidePanel = ex >= px && ex <= px + pw && ey >= py && ey <= py + ph;
            if (!insidePanel) {
                this.close();
                return Clutter.EVENT_STOP;
            }
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _syncModal() {
        const want = this._open && !this._pinned && !this._destroyed;
        if (want && !this._modalGrab) {
            try {
                this._modalGrab = Main.pushModal(this._panel, {actionMode: Shell.ActionMode.POPUP});
                this._panel.grab_key_focus();
            } catch (_e) {
                this._modalGrab = null;
            }
        } else if (!want && this._modalGrab) {
            try { Main.popModal(this._modalGrab); } catch (_e) {}
            this._modalGrab = null;
        }
    }

    _positionPanel(animate) {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const top = mon.y + Main.panel.height + MARGIN;
        const h = mon.height - Main.panel.height - MARGIN * 2;
        const targetX = mon.x + mon.width - PANEL_W - MARGIN;
        const slideDist = PANEL_W + MARGIN + 16;

        this._panel.set_size(PANEL_W, h);
        this._panel.set_position(targetX, top);
        this._blur?.layout(targetX, top, PANEL_W, h);

        if (this._open) {
            this._panel.remove_all_transitions();
            if (animate) {
                this._panel.translation_x = slideDist;
                this._panel.opacity = 0;
                this._panel.visible = true;
                this._panel.ease({
                    translation_x: 0,
                    opacity: 255,
                    duration: 210,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                this._panel.translation_x = 0;
                this._panel.opacity = 255;
                this._panel.visible = true;
            }
        } else {
            this._panel.remove_all_transitions();
            if (animate) {
                this._panel.ease({
                    translation_x: slideDist,
                    opacity: 0,
                    duration: 170,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => {
                        if (!this._open && !this._destroyed) {
                            this._panel.visible = false;
                            this._panel.translation_x = 0;
                        }
                    },
                });
            } else {
                this._panel.visible = false;
                this._panel.translation_x = 0;
            }
        }
    }

    toggle() {
        if (this._open) this.close();
        else this.open();
    }

    open() {
        if (this._open)
            return;
        this._open = true;
        this._openedAt = GLib.get_monotonic_time();
        this._btnIcon?.add_style_class_name('vpndns-ok');
        this._updateClock();
        if (!this._clockId) {
            this._clockId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
                if (this._destroyed || !this._open) {
                    this._clockId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._updateClock();
                return GLib.SOURCE_CONTINUE;
            });
        }
        this._positionPanel(true);
        this._syncModal();
        try {
            this._renderAllCards();
        } catch (e) {
            console.error(`[meny] side-panel render: ${e.message}`);
        }
        this._startLiveTick();
    }

    close() {
        this._cancelDrag();
        this._stopLiveTick();
        this._open = false;
        this._syncModal();
        this._btnIcon?.remove_style_class_name('vpndns-ok');
        if (this._clockId) {
            GLib.source_remove(this._clockId);
            this._clockId = 0;
        }
        this._positionPanel(true);
    }

    _setCompact(id, wantCompact) {
        const set = new Set(this._settings.get_strv('side-panel-compact'));
        if (wantCompact) set.add(id);
        else set.delete(id);
        this._settings.set_strv('side-panel-compact', [...set]);
    }

    // ── Cartões adaptativos (100% ou 50% lado a lado) + arrastar de qualquer ponto ──
    _getRenderers() {
        return {
            controle:   () => this._cardQuickControls(),
            monitores:  () => this._cardMonitorDdc(),
            energia:    () => this._cardPowerProfile(),
            ultrawide:  () => this._cardUltrawide(),
            clima:      () => this._cardWeather(),
            agenda:     () => this._cardAgenda(),
            media:      () => this._cardMedia(),
            bluetooth:  () => this._cardBluetooth(),
            pomodoro:   () => this._cardPomodoro(),
            tarefas:    () => this._cardTasks(),
            notas:      () => this._cardNotes(),
            clipboard:  () => this._cardClipboard(),
            downloads:  () => this._cardDownloads(),
            landrop:    () => this._cardLanDrop(),
            casa:       () => this._cardHomeAssistant(),
            reuniao:    () => this._cardMeeting(),
            mail:       () => this._cardMail(),
            whatsapp:   () => this._cardWhatsapp(),
            monitor:    () => this._cardSystemMonitor(),
            rede:       () => this._cardNetwork(),
            vpndns:     () => this._cardVpnDns(),
            discos:     () => this._cardDisks(),
            containers: () => this._cardContainers(),
            avisos:     () => this._cardNotifications(),
            session:    () => this._cardSession(),
            timetracker:() => {
                const h = this._desktopHost;
                buildTimeTrackerCard(this._section('timetracker'), {onFocusEntry: h?.onFocusEntry ?? null});
            },
            flashcards: () => {
                const h = this._desktopHost;
                buildFlashcardsCard(this._section('flashcards'), {
                    settings: this._settings,
                    wsIndex: h ? (h.workspace ?? 0) : null,
                    onFocusEntry: h?.onFocusEntry ?? null,
                });
            },
            focussounds:() => buildFocusSoundsCard(this._section('focussounds')),
            deadlines:  () => {
                const h = this._desktopHost;
                buildDeadlinesCard(this._section('deadlines'), {onFocusEntry: h?.onFocusEntry ?? null});
            },
            gitdev:     () => buildGitDevCard(this._section('gitdev'), {settings: this._settings}),
            shortcuts:  () => {
                const h = this._desktopHost;
                buildShortcutsCard(this._section('shortcuts'), {
                    settings: this._settings,
                    wsIndex: h ? (h.workspace ?? 0) : null,
                    onFocusEntry: h?.onFocusEntry ?? null,
                });
            },
            health:     () => buildHealthCard(this._section('health')),
            snippets:   () => {
                const h = this._desktopHost;
                buildSnippetsCard(this._section('snippets'), {onFocusEntry: h?.onFocusEntry ?? null});
            },
            supabase:   () => buildSupabaseCard(this._section('supabase')),
            galaxyhub:  () => this._mountGalaxyCard('galaxyhub', buildGalaxyHubCard),
            galaxys26:  () => this._mountGalaxyCard('galaxys26', buildGalaxyS26Card),
            galaxybuds: () => this._mountGalaxyCard('galaxybuds', buildGalaxyBudsCard),
            galaxywatch:() => this._mountGalaxyCard('galaxywatch', buildGalaxyWatchCard),
            fotos:      () => this._mountFotosDesktopCard(),
        };
    }

    _mountFotosDesktopCard() {
        const sec = this._section('fotos');
        const compact = Boolean(sec._compact);
        const host = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 8px;',
        });
        sec.add_child(host);

        const imgBox = new St.Button({
            reactive: true,
            can_focus: true,
            x_expand: true,
            style: `height: ${compact ? 128 : 196}px; border-radius: 12px; background-size: cover; background-position: center; background-color: rgba(255,255,255,0.06);`,
        });
        const captionLbl = new St.Label({
            text: 'Carregando memórias…',
            style: 'font-size: 11px; color: rgba(255,255,255,0.68);',
        });
        host.add_child(imgBox);
        host.add_child(captionLbl);

        let photos = [];
        let idx = 0;
        let alive = true;
        let timerId = 0;

        const showCurrent = () => {
            if (!alive || photos.length === 0)
                return;
            const cur = photos[idx % photos.length];
            const uri = cur.thumbnail ? safeCssFileUrl(cur.thumbnail) : '';
            imgBox.set_style(
                `height: ${compact ? 128 : 196}px; border-radius: 12px; background-size: cover; background-position: center; background-color: rgba(255,255,255,0.06);${uri ? ` background-image: url("${uri}");` : ''}`
            );
            imgBox.set_child(uri ? null : new St.Icon({
                icon_name: cur.is_video ? 'video-x-generic-symbolic' : 'image-x-generic-symbolic',
                icon_size: 32,
                style: 'color: rgba(255,255,255,0.65);',
            }));
            captionLbl.text = cur.years_ago
                ? `Neste dia · ${cur.year} (há ${cur.years_ago} ${cur.years_ago === 1 ? 'ano' : 'anos'})`
                : (cur.date ? `${cur.date} · ${cur.name || ''}` : (cur.name || 'Recente'));
        };

        imgBox.connect('clicked', () => {
            if (photos.length > 0)
                openInFotos(photos[idx % photos.length].path);
            else
                openInFotos(null);
        });

        Promise.all([getOnThisDayPhotos(), getRecentPhotos(16)]).then(([mem, rec]) => {
            if (!alive)
                return;
            if (mem === null && rec === null) {
                captionLbl.text = 'Abra o app Fotos para ver suas memórias';
                return;
            }
            photos = (mem && mem.length > 0) ? mem : (rec || []);
            if (photos.length === 0) {
                captionLbl.text = 'Nenhuma foto encontrada';
                return;
            }
            showCurrent();
            if (photos.length > 1) {
                timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 25, () => {
                    if (!alive)
                        return GLib.SOURCE_REMOVE;
                    idx = (idx + 1) % photos.length;
                    showCurrent();
                    return GLib.SOURCE_CONTINUE;
                });
            }
        });

        host.connect('destroy', () => {
            alive = false;
            if (timerId) {
                GLib.source_remove(timerId);
                timerId = 0;
            }
        });
    }

    _mountGalaxyCard(id, builder) {
        const sec = this._section(id);
        const compact = Boolean(sec._compact);
        const onCloseMenu = () => {
            if (this._open && !this._pinned)
                this.close();
        };
        const host = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-galaxy-body'});
        sec.add_child(host);
        const paint = () => {
            if (!host.get_stage?.() && !host.get_parent?.())
                return;
            host.destroy_all_children();
            builder(host, {compact, settings: this._settings, onCloseMenu});
        };
        paint();
        const unsub = global._shelldeck?.galaxy?.subscribe?.(() => paint());
        if (unsub)
            host.connect('destroy', () => unsub());
    }

    /** Constrói qualquer um dos 25 applets dentro de um card flutuante no Desktop. */
    buildWidgetForDesktop(id, compact, hostBox, callbacks = {}) {
        const prevLive = this._liveViews;
        this._liveViews = this._desktopLiveViews;
        this._desktopHost = {container: hostBox, compact, ...callbacks};
        try {
            this._getRenderers()[id]?.();
        } finally {
            this._desktopHost = null;
            this._liveViews = prevLive;
        }
    }

    tickDesktopLive() {
        this._sampleLive(this._desktopLiveViews);
    }

    _section(id) {
        const meta = CARD_META[id] ?? {title: id, icon: 'dialog-information-symbolic', color: '#78aeed'};
        if (this._desktopHost) {
            const {container, compact, onToggleSize, onRemove} = this._desktopHost;
            const card = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: `sd-dw-inner${compact ? ' sd-sp-card-compact' : ''}`,
                x_expand: true,
            });
            card._widgetId = id;
            card._compact = compact;

            const hdr = new St.BoxLayout({style_class: 'sd-sp-card-hdr', x_expand: true});
            hdr.add_child(new St.Icon({
                icon_name: meta.icon,
                icon_size: compact ? 13 : 15,
                style: `color: ${meta.color};`,
            }));
            const titleLbl = new St.Label({
                text: meta.title,
                style_class: 'sd-sp-card-title',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            hdr.add_child(titleLbl);

            const sizeBtn = new St.Button({
                style_class: 'button sd-card-ico-btn sd-dw-hdr-btn',
                reactive: true,
                can_focus: true,
                child: new St.Icon({
                    icon_name: compact ? 'view-fullscreen-symbolic' : 'view-restore-symbolic',
                    icon_size: 13,
                }),
            });
            sizeBtn.connect('clicked', () => onToggleSize?.());
            hdr.add_child(sizeBtn);

            const rmBtn = new St.Button({
                style_class: 'button sd-card-ico-btn sd-dw-hdr-btn sd-card-ico-btn-danger',
                reactive: true,
                can_focus: true,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
            });
            rmBtn.connect('clicked', () => onRemove?.());
            hdr.add_child(rmBtn);
            container._sdSizeBtn = sizeBtn;
            container._sdCloseBtn = rmBtn;
            card._hdr = hdr;
            card._hdrAnchor = sizeBtn;

            card.add_child(hdr);
            container.add_child(card);
            return card;
        }

        const compact = this._compactSet.has(id);
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: `sd-sp-card${compact ? ' sd-sp-card-compact' : ''}`,
            x_expand: true,
            reactive: true,
        });
        card._widgetId = id;
        card._compact = compact;

        const hdr = new St.BoxLayout({
            style_class: 'sd-sp-card-hdr',
            x_expand: true,
        });
        const ic = new St.Icon({
            icon_name: meta.icon,
            icon_size: compact ? 13 : 15,
            style: `color: ${meta.color};`,
        });
        hdr.add_child(ic);
        const titleLbl = new St.Label({
            text: meta.title,
            style_class: 'sd-sp-card-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        hdr.add_child(titleLbl);

        // Botão-ícone direto (1 clique): alterna entre Compacto (50%) e Normal (100%)
        const resizeBtn = new St.Button({
            style_class: 'button sd-card-ico-btn sd-dw-hdr-btn',
            can_focus: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: compact ? 'Expandir para largura normal (100%)' : 'Reduzir para cartão compacto (50%)',
            child: new St.Icon({
                icon_name: compact ? 'view-fullscreen-symbolic' : 'view-restore-symbolic',
                icon_size: 13,
            }),
        });
        resizeBtn.connect('clicked', () => this._setCompact(id, !compact));
        hdr.add_child(resizeBtn);
        card._hdr = hdr;
        card._hdrAnchor = resizeBtn;

        // Arrastar de qualquer área não-interativa do cartão (após mover > 10px)
        card.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() !== 1)
                return Clutter.EVENT_PROPAGATE;
            const src = ev.get_source();
            if (src && isInteractive(src, card))
                return Clutter.EVENT_PROPAGATE;
            const [sx, sy] = ev.get_coords();
            this._startDrag(card, sx, sy);
            return Clutter.EVENT_PROPAGATE;
        });

        card.add_child(hdr);
        (this._curContainer ?? this._body).add_child(card);
        this._cards.push(card);
        return card;
    }

    _startDrag(card, startX, startY) {
        this._cancelDrag();
        this._drag = {
            card,
            id: card._widgetId,
            startX,
            startY,
            active: false,
            targetIdx: this._cards.indexOf(card),
            dropLine: null,
        };
    }

    _handleDragEvent(event) {
        const type = event.type();
        if (type === Clutter.EventType.MOTION) {
            const [mx, my] = event.get_coords();
            if (!this._drag.active) {
                if (Math.hypot(mx - this._drag.startX, my - this._drag.startY) < 10)
                    return Clutter.EVENT_PROPAGATE;
                this._drag.active = true;
                this._drag.card.add_style_class_name('sd-sp-card-dragging');
                this._drag.dropLine = new St.Widget({style_class: 'sd-sp-drop-line', reactive: false});
                this._body.add_child(this._drag.dropLine);
            }
            let bestIdx = this._cards.length;
            let bestRow = null;
            for (let i = 0; i < this._cards.length; i++) {
                const c = this._cards[i];
                const [cx, cy] = c.get_transformed_position();
                const [cw, ch] = c.get_transformed_size();
                if (my < cy + ch && (my < cy + ch * 0.5 || (mx < cx + cw * 0.5 && my <= cy + ch))) {
                    bestIdx = i;
                    bestRow = c.get_parent() === this._body ? c : c.get_parent();
                    break;
                }
            }
            this._drag.targetIdx = bestIdx;
            const dl = this._drag.dropLine;
            if (dl.get_parent() === this._body)
                this._body.remove_child(dl);
            if (bestRow && bestRow.get_parent() === this._body) {
                const children = this._body.get_children();
                this._body.insert_child_at_index(dl, Math.max(0, children.indexOf(bestRow)));
            } else {
                this._body.add_child(dl);
            }
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE) {
            const {id, targetIdx, active} = this._drag;
            this._cancelDrag();
            if (!active)
                return Clutter.EVENT_PROPAGATE;
            const list = [...this._settings.get_strv('side-panel-widgets')];
            const from = list.indexOf(id);
            if (from !== -1) {
                list.splice(from, 1);
                const to = targetIdx > from ? targetIdx - 1 : targetIdx;
                list.splice(Math.max(0, Math.min(to, list.length)), 0, id);
                this._settings.set_strv('side-panel-widgets', list);
            }
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
            this._cancelDrag();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _cancelDrag() {
        if (!this._drag)
            return;
        try { this._drag.card?.remove_style_class_name('sd-sp-card-dragging'); } catch (_e) {}
        try { this._drag.dropLine?.destroy(); } catch (_e) {}
        this._drag = null;
    }

    _renderAllCards() {
        this._cancelDrag();
        this._body.destroy_all_children();
        this._cards = [];
        this._liveViews = {};
        this._desktopHost = null;
        const ids = this._settings.get_strv('side-panel-widgets');
        this._compactSet = new Set(this._settings.get_strv('side-panel-compact'));

        if (!ids.length) {
            const card = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-sp-card', x_expand: true});
            card.add_child(new St.Label({
                text: 'Ative applets em Configurações → Painel Lateral.',
                style_class: 'casa-state',
            }));
            this._body.add_child(card);
            return;
        }

        const renderers = this._getRenderers();

        // Empacota dois cartões pequenos (50%) consecutivos lado a lado automaticamente
        let pairRow = null;
        for (const id of ids) {
            const isSmall = this._compactSet.has(id);
            if (isSmall) {
                if (!pairRow || pairRow.get_n_children() >= 2) {
                    pairRow = new St.BoxLayout({style_class: 'sd-sp-pair', x_expand: true});
                    this._body.add_child(pairRow);
                }
                this._curContainer = pairRow;
            } else {
                pairRow = null;
                this._curContainer = this._body;
            }
            try {
                renderers[id]?.();
            } catch (e) {
                console.error(`[meny] side-panel card ${id}: ${e.message}`);
            }
        }
        this._curContainer = null;
    }

    // ── CARDS REDESENHADOS PARA O PAINEL LATERAL ─────────────────────────
    _cardQuickControls() {
        const qCard = this._section('controle');
        const compact = qCard._compact;
        const notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        const colorSettings = new Gio.Settings({schema_id: 'org.gnome.settings-daemon.plugins.color'});
        const ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});

        const makeTile = (icon, label, active, onClick) => {
            const box = new St.BoxLayout({
                style_class: 'sd-sp-tile-inner',
                x_expand: true,
                x_align: compact ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL,
            });
            box.add_child(new St.Icon({icon_name: icon, icon_size: compact ? 18 : 17}));
            if (!compact)
                box.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER, x_expand: true}));
            const b = new St.Button({
                style_class: `button sd-sp-tile${active ? ' sd-sp-tile-on' : ''}`,
                can_focus: true,
                x_expand: true,
                child: box,
            });
            b.connect('clicked', () => onClick(b));
            return b;
        };

        const row1 = new St.BoxLayout({style_class: 'uw-grid-row', x_expand: true});
        row1.add_child(makeTile('notifications-disabled-symbolic', 'Não Perturbe',
            !notifSettings.get_boolean('show-banners'), btn => {
                const next = notifSettings.get_boolean('show-banners');
                notifSettings.set_boolean('show-banners', !next);
                if (next) btn.add_style_class_name('sd-sp-tile-on');
                else btn.remove_style_class_name('sd-sp-tile-on');
            }));
        row1.add_child(makeTile('night-light-symbolic', 'Luz Noturna',
            colorSettings.get_boolean('night-light-enabled'), btn => {
                const next = !colorSettings.get_boolean('night-light-enabled');
                colorSettings.set_boolean('night-light-enabled', next);
                if (next) btn.add_style_class_name('sd-sp-tile-on');
                else btn.remove_style_class_name('sd-sp-tile-on');
            }));
        qCard.add_child(row1);

        const row2 = new St.BoxLayout({style_class: 'uw-grid-row', x_expand: true});
        row2.add_child(makeTile('dark-mode-symbolic', 'Tema Escuro',
            ifaceSettings.get_string('color-scheme') === 'prefer-dark', btn => {
                const next = ifaceSettings.get_string('color-scheme') !== 'prefer-dark';
                ifaceSettings.set_string('color-scheme', next ? 'prefer-dark' : 'default');
                if (next) btn.add_style_class_name('sd-sp-tile-on');
                else btn.remove_style_class_name('sd-sp-tile-on');
            }));
        row2.add_child(makeTile('preferences-desktop-screensaver-symbolic', 'Cafeína',
            this._settings.get_boolean('caffeine-always'), btn => {
                const next = !this._settings.get_boolean('caffeine-always');
                this._settings.set_boolean('caffeine-always', next);
                if (next) btn.add_style_class_name('sd-sp-tile-on');
                else btn.remove_style_class_name('sd-sp-tile-on');
            }));
        qCard.add_child(row2);
    }

    _cardMonitorDdc() {
        const monCard = this._section('monitores');
        const compact = monCard._compact;
        const presets = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
        const pList = compact ? [['Noite', 25, 55], ['Dia', 100, 80]] : [['Noite', 25, 55], ['Trabalho', 60, 75], ['Dia', 100, 80]];
        for (const [name, br, ct] of pList) {
            const pb = new St.Button({label: name, style_class: 'button casa-pill', can_focus: true, x_expand: true});
            pb.connect('clicked', () => {
                this._setDdc(0x10, br);
                this._setDdc(0x12, ct);
                if (this._brSlider) this._brSlider.value = br / 100;
                if (this._ctSlider) this._ctSlider.value = ct / 100;
            });
            presets.add_child(pb);
        }
        monCard.add_child(presets);

        this._brSlider = this._addSliderRow(monCard, 'display-brightness-symbolic', compact ? '' : 'Brilho', 0.6,
            v => this._setDdc(0x10, Math.round(v * 100)));
        if (!compact) {
            this._ctSlider = this._addSliderRow(monCard, 'view-reveal-symbolic', 'Contraste', 0.75,
                v => this._setDdc(0x12, Math.round(v * 100)));

            const inpRow = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
            for (const [code, label] of DDC_INPUTS) {
                const ib = new St.Button({label, style_class: 'button casa-pill', can_focus: true, x_expand: true});
                ib.connect('clicked', () => this._setDdc(0x60, code));
                inpRow.add_child(ib);
            }
            monCard.add_child(inpRow);
        } else {
            this._ctSlider = null;
        }

        this._readDdc(0x10).then(v => {
            if (!this._destroyed && this._brSlider?.get_stage() && v !== null)
                this._brSlider.value = v / 100;
        });
        this._readDdc(0x12).then(v => {
            if (!this._destroyed && this._ctSlider?.get_stage() && v !== null)
                this._ctSlider.value = v / 100;
        });
    }

    _cardPowerProfile() {
        const pwrCard = this._section('energia');
        const compact = pwrCard._compact;
        const pwrRow = new St.BoxLayout({
            orientation: compact ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
            style_class: 'meny-profiles',
            x_expand: true,
        });
        const pBtns = new Map();
        for (const [id, label] of [['power-saver', 'Economia'], ['balanced', 'Equilibrado'], ['performance', 'Desempenho']]) {
            const b = new St.Button({label, style_class: 'button casa-pill', can_focus: true, x_expand: true});
            b.connect('clicked', () => {
                this._setPowerProfile(id);
                for (const [pid, pb] of pBtns) {
                    if (pid === id) pb.add_style_class_name('casa-pill-on');
                    else pb.remove_style_class_name('casa-pill-on');
                }
            });
            pwrRow.add_child(b);
            pBtns.set(id, b);
        }
        pwrCard.add_child(pwrRow);
        this._getPowerProfile().then(cur => {
            if (!this._destroyed && cur && pBtns.get(cur)?.get_stage())
                pBtns.get(cur).add_style_class_name('casa-pill-on');
        });
    }

    _cardUltrawide() {
        const card = this._section('ultrawide');
        const compact = card._compact;
        const uw = () => this._manager?.applets?.find(a => a.appletId === 'monitores');
        const items = [
            ['3 Col.', () => uw()?._tileMulti('thirds')],
            ['Foco', () => uw()?._tileMulti('center')],
            ['Pilha', () => uw()?._tileMulti('stack')],
            ['70%', () => uw()?._placeFocused(0.15, 0.70)],
        ];
        const mkRow = list => {
            const row = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
            for (const [label, fn] of list) {
                const b = new St.Button({label, style_class: 'button casa-pill', can_focus: true, x_expand: true});
                b.connect('clicked', () => {
                    if (!this._pinned) this.close();
                    fn();
                });
                row.add_child(b);
            }
            card.add_child(row);
        };
        if (compact) {
            mkRow(items.slice(0, 2));
            mkRow(items.slice(2, 4));
        } else {
            mkRow(items);
        }
    }

    _cardPomodoro() {
        const card = this._section('pomodoro');
        const compact = card._compact;
        const fmt = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
        const top = new St.BoxLayout({
            orientation: compact ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
            style_class: 'sd-sp-header',
            x_expand: true,
        });
        this._pomoLbl = new St.Label({
            text: fmt(this._pomoSecs),
            style_class: 'sd-sp-pomo-time',
            x_expand: true,
            x_align: compact ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START,
        });
        const startBtn = new St.Button({
            label: this._pomoRunning ? 'Pausar' : 'Iniciar',
            style_class: `button casa-pill${this._pomoRunning ? ' casa-pill-on' : ''}`,
            can_focus: true,
            x_expand: compact,
        });
        startBtn.connect('clicked', () => {
            this._pomoRunning = !this._pomoRunning;
            startBtn.label = this._pomoRunning ? 'Pausar' : 'Iniciar';
            if (this._pomoRunning) {
                startBtn.add_style_class_name('casa-pill-on');
                if (!this._pomoId) {
                    this._pomoId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                        if (this._destroyed || !this._pomoRunning) {
                            this._pomoId = 0;
                            return GLib.SOURCE_REMOVE;
                        }
                        this._pomoSecs = Math.max(0, this._pomoSecs - 1);
                        if (this._pomoLbl?.get_stage())
                            this._pomoLbl.text = fmt(this._pomoSecs);
                        if (this._pomoSecs === 0) {
                            this._pomoRunning = false;
                            this._pomoId = 0;
                            Main.notify('Pomodoro', 'Sessão de foco concluída!');
                            return GLib.SOURCE_REMOVE;
                        }
                        return GLib.SOURCE_CONTINUE;
                    });
                }
            } else {
                startBtn.remove_style_class_name('casa-pill-on');
            }
        });
        top.add_child(this._pomoLbl);
        top.add_child(startBtn);
        card.add_child(top);

        if (!compact) {
            const pre = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
            for (const m of [5, 15, 25, 50]) {
                const b = new St.Button({label: `${m}m`, style_class: 'button casa-pill', can_focus: true, x_expand: true});
                b.connect('clicked', () => {
                    this._pomoRunning = false;
                    this._pomoSecs = m * 60;
                    this._pomoLbl.text = fmt(this._pomoSecs);
                    startBtn.label = 'Iniciar';
                    startBtn.remove_style_class_name('casa-pill-on');
                });
                pre.add_child(b);
            }
            card.add_child(pre);
        }
    }

    _cardTasks() {
        const host = this._desktopHost;
        const onFocusEntry = host?.onFocusEntry ?? null;
        const wsIndex = host ? (host.workspace ?? 0) : null;
        const tCard = this._section('tarefas');

        let curProfile = getWorkspaceProfile(this._settings, wsIndex);
        const profRow = new St.BoxLayout({style_class: 'sd-prof-icons', y_align: Clutter.ActorAlign.CENTER});
        const profBtns = new Map();

        const addRow = new St.BoxLayout({style_class: 'sd-sp-add-row', x_expand: true});
        const taskEntry = new St.Entry({
            hint_text: 'Nova tarefa...',
            style_class: 'sd-sp-entry',
            x_expand: true,
            can_focus: true,
            reactive: true,
        });
        taskEntry.clutter_text.editable = true;
        taskEntry.clutter_text.selectable = true;
        taskEntry.connect('button-press-event', () => {
            if (onFocusEntry) {
                onFocusEntry(taskEntry);
            } else {
                taskEntry.grab_key_focus();
                global.stage.set_key_focus(taskEntry.clutter_text);
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const listBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list'});
        let doc = [];
        let tasks = [];
        let loaded = false;
        let loadGen = 0;
        let writeQueue = Promise.resolve();
        taskEntry.reactive = false;

        const syncProfileBtns = () => {
            for (const [pid, btn] of profBtns) {
                if (pid === curProfile)
                    btn.add_style_class_name('sd-prof-icon-btn-on');
                else
                    btn.remove_style_class_name('sd-prof-icon-btn-on');
            }
        };

        const saveTasks = () => {
            if (!loaded)
                return;
            const prof = curProfile;
            const md = serializeMarkdownDoc(doc);
            const local = Gio.File.new_for_path(getTasksLocalPath(prof));
            const remote = getProfileTasksFile(this._settings, prof);
            writeQueue = writeQueue.then(async () => {
                await writeFileAsync(local, md);
                if (remote.get_path() !== local.get_path())
                    await writeFileAsync(remote, md);
                // Sincroniza instantaneamente o contador e a lista do applet Tarefas na barra
                this._manager?.applets?.find(a => a.appletId === 'tarefas')?._load?.();
            });
        };

        const renderTasks = () => {
            if (!listBox.get_stage()) return;
            listBox.destroy_all_children();
            if (!loaded) {
                listBox.add_child(new St.Label({text: 'Carregando tarefas...', style_class: 'casa-state'}));
                return;
            }
            if (!tasks.length) {
                listBox.add_child(new St.Label({text: 'Nenhuma tarefa pendente', style_class: 'casa-state'}));
                return;
            }
            for (let i = 0; i < tasks.length; i++) {
                const t = tasks[i];
                const row = new St.BoxLayout({style_class: 'agenda-row sd-sp-task-row', x_expand: true});
                const chk = new St.Button({
                    style_class: 'button sd-sp-chk',
                    can_focus: true,
                    child: new St.Icon({
                        icon_name: t.done ? 'checkbox-checked-symbolic' : 'checkbox-symbolic',
                        icon_size: 16,
                    }),
                });
                chk.connect('clicked', () => {
                    if (!loaded) return;
                    t.done = !t.done;
                    saveTasks();
                    renderTasks();
                });
                row.add_child(chk);
                row.add_child(new St.Label({
                    text: t.text,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    style_class: t.done ? 'sd-sp-task-done' : '',
                }));
                const del = new St.Button({
                    style_class: 'button sd-sp-del',
                    can_focus: true,
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                });
                del.connect('clicked', () => {
                    if (!loaded) return;
                    const idx = tasks.indexOf(t);
                    if (idx >= 0) tasks.splice(idx, 1);
                    const di = doc.findIndex(e => e.kind === 'task' && e.item === t);
                    if (di >= 0) doc.splice(di, 1);
                    saveTasks();
                    renderTasks();
                });
                row.add_child(del);
                listBox.add_child(row);
            }
        };

        const loadTasks = () => {
            const gen = ++loadGen;
            loaded = false;
            taskEntry.reactive = false;
            const prof = curProfile;
            const file = getProfileTasksFile(this._settings, prof);
            readFileStrictAsync(file).then(res => {
                if (this._destroyed || !listBox.get_stage() || prof !== curProfile || gen !== loadGen)
                    return;
                if (!res.ok) {
                    listBox.destroy_all_children();
                    listBox.add_child(new St.Label({text: 'Erro ao ler tarefas', style_class: 'casa-state'}));
                    return;
                }
                const parsed = parseMarkdownDoc(res.text);
                doc = parsed.doc;
                tasks = parsed.items;
                loaded = true;
                taskEntry.reactive = true;
                renderTasks();
            });
        };

        for (const p of PROFILES) {
            const ic = new St.Icon({
                gicon: getProfileGIcon(this._settings, p.id),
                icon_size: 13,
            });
            const b = new St.Button({
                style_class: 'button sd-prof-icon-btn',
                can_focus: true,
                accessible_name: p.label,
                y_align: Clutter.ActorAlign.CENTER,
                child: ic,
            });
            b._profIcon = ic;
            b.connect('clicked', () => {
                curProfile = p.id;
                setWorkspaceProfile(this._settings, p.id, wsIndex ?? getActiveWorkspaceIndex());
                syncProfileBtns();
                loadTasks();
            });
            profBtns.set(p.id, b);
            profRow.add_child(b);
        }
        syncProfileBtns();
        if (tCard._hdr && tCard._hdrAnchor)
            tCard._hdr.insert_child_below(profRow, tCard._hdrAnchor);
        else
            tCard.add_child(profRow);

        const addTask = () => {
            if (!loaded)
                return;
            const txt = taskEntry.get_text().trim();
            if (!txt) return;
            const item = {done: false, text: txt, indent: '', bullet: '-'};
            tasks.unshift(item);
            const firstTaskIdx = doc.findIndex(e => e.kind === 'task');
            if (firstTaskIdx >= 0)
                doc.splice(firstTaskIdx, 0, {kind: 'task', item});
            else
                doc.push({kind: 'task', item});
            taskEntry.set_text('');
            saveTasks();
            renderTasks();
        };
        taskEntry.clutter_text.connect('activate', addTask);
        const addBtn = new St.Button({style_class: 'button casa-pill casa-pill-on', label: '+', can_focus: true});
        addBtn.connect('clicked', addTask);
        addRow.add_child(taskEntry);
        addRow.add_child(addBtn);

        tCard.add_child(addRow);
        tCard.add_child(listBox);

        const sigId = this._settings.connect('changed::workspace-profiles', () => {
            if (this._destroyed || !listBox.get_stage())
                return;
            const next = getWorkspaceProfile(this._settings, wsIndex);
            if (next !== curProfile) {
                curProfile = next;
                syncProfileBtns();
                loadTasks();
            }
        });
        const wsIconSigId = this._settings.connect('changed::taskbar-ws', () => {
            if (this._destroyed || !listBox.get_stage()) return;
            for (const [pid, btn] of profBtns) {
                if (btn._profIcon)
                    btn._profIcon.gicon = getProfileGIcon(this._settings, pid);
            }
        });
        tCard.connect('destroy', () => {
            try { this._settings.disconnect(sigId); } catch (_e) {}
            try { this._settings.disconnect(wsIconSigId); } catch (_e) {}
        });

        loadTasks();
    }

    _cardNotes() {
        const host = this._desktopHost;
        const onFocusEntry = host?.onFocusEntry ?? null;
        const wsIndex = host ? (host.workspace ?? 0) : null;
        const nCard = this._section('notas');

        let curProfile = getWorkspaceProfile(this._settings, wsIndex);
        const profRow = new St.BoxLayout({style_class: 'sd-prof-icons', y_align: Clutter.ActorAlign.CENTER});
        const profBtns = new Map();

        const addRow = new St.BoxLayout({style_class: 'sd-sp-add-row', x_expand: true});
        const noteEntry = new St.Entry({
            hint_text: 'Nova nota...',
            style_class: 'sd-sp-entry',
            x_expand: true,
            can_focus: true,
            reactive: true,
        });
        noteEntry.clutter_text.editable = true;
        noteEntry.clutter_text.selectable = true;
        noteEntry.connect('button-press-event', () => {
            if (onFocusEntry) {
                onFocusEntry(noteEntry);
            } else {
                noteEntry.grab_key_focus();
                global.stage.set_key_focus(noteEntry.clutter_text);
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const listBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-sp-list',
            x_expand: true,
        });

        let rawLines = [];
        let loaded = false;
        let loadGen = 0;
        let writeQueue = Promise.resolve();
        noteEntry.reactive = false;

        const mutateNotes = mutator => {
            if (!loaded)
                return;
            const prof = curProfile;
            const local = Gio.File.new_for_path(getNotesLocalPath(prof));
            const remote = getProfileNotesFile(this._settings, prof);
            writeQueue = writeQueue.then(async () => {
                // Relê o arquivo local (fonte canônica do applet Notas) antes de gravar
                const latest = await readFileStrictAsync(local);
                if (!latest.ok) {
                    console.error('[meny] sidePanel notes: leitura falhou, mutação abortada para evitar sobrescrita');
                    if (prof === curProfile && !this._destroyed && listBox.get_stage())
                        loadNotes();
                    return;
                }
                const lines = latest.text ? latest.text.split('\n') : [];
                mutator(lines);
                const txt = lines.join('\n');
                await writeFileAsync(local, txt);
                if (remote.get_path() !== local.get_path())
                    await writeFileAsync(remote, txt);
                if (loaded && prof === curProfile) {
                    rawLines = lines;
                    if (!this._destroyed && listBox.get_stage())
                        renderNotes();
                }
                const notasApp = this._manager?.applets?.find(a => a.appletId === 'notas');
                if (notasApp && !notasApp._dirty)
                    notasApp._load?.();
            }).catch(e => {
                console.error(`[meny] sidePanel notes: ${e.message}`);
                if (prof === curProfile && !this._destroyed && listBox.get_stage())
                    loadNotes();
            });
        };

        const renderNotes = () => {
            listBox.destroy_all_children();
            const visibleItems = [];
            for (let i = 0; i < rawLines.length; i++) {
                const t = rawLines[i].trim();
                if (t)
                    visibleItems.push({lineIdx: i, text: t});
            }
            if (!visibleItems.length) {
                listBox.add_child(new St.Label({text: 'Sem notas neste perfil.', style_class: 'casa-state'}));
                return;
            }
            for (const entry of visibleItems.slice(0, 12)) {
                const row = new St.BoxLayout({style_class: 'sd-sp-task-row', x_expand: true});
                row.add_child(new St.Label({
                    text: '•',
                    style_class: 'sd-sp-note-dot',
                    y_align: Clutter.ActorAlign.START,
                }));
                const lbl = new St.Label({
                    text: entry.text,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                lbl.clutter_text.line_wrap = true;
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                row.add_child(lbl);
                const del = new St.Button({
                    style_class: 'button sd-sp-del',
                    can_focus: true,
                    y_align: Clutter.ActorAlign.START,
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                });
                del.connect('clicked', () => {
                    if (!loaded) return;
                    if (entry.lineIdx >= 0 && entry.lineIdx < rawLines.length)
                        rawLines.splice(entry.lineIdx, 1);
                    renderNotes();
                    mutateNotes(lines => {
                        const i = lines.findIndex(l => l.trim() === entry.text);
                        if (i >= 0)
                            lines.splice(i, 1);
                    });
                });
                row.add_child(del);
                listBox.add_child(row);
            }
            if (visibleItems.length > 12) {
                listBox.add_child(new St.Label({
                    text: `+${visibleItems.length - 12} mais no applet Notas`,
                    style_class: 'casa-state',
                }));
            }
        };

        const syncProfileBtns = () => {
            for (const [pid, btn] of profBtns) {
                if (pid === curProfile)
                    btn.add_style_class_name('sd-prof-icon-btn-on');
                else
                    btn.remove_style_class_name('sd-prof-icon-btn-on');
            }
        };

        const loadNotes = () => {
            const gen = ++loadGen;
            loaded = false;
            noteEntry.reactive = false;
            listBox.destroy_all_children();
            listBox.add_child(new St.Label({text: 'Carregando…', style_class: 'casa-state'}));
            const prof = curProfile;
            const file = Gio.File.new_for_path(getNotesLocalPath(prof));
            readFileStrictAsync(file).then(res => {
                if (this._destroyed || !listBox.get_stage() || prof !== curProfile || gen !== loadGen)
                    return;
                if (!res.ok) {
                    listBox.destroy_all_children();
                    listBox.add_child(new St.Label({text: 'Erro ao ler notas', style_class: 'casa-state'}));
                    return;
                }
                rawLines = res.text ? res.text.split('\n') : [];
                loaded = true;
                noteEntry.reactive = true;
                renderNotes();
            });
        };

        for (const p of PROFILES) {
            const ic = new St.Icon({
                gicon: getProfileGIcon(this._settings, p.id),
                icon_size: 13,
            });
            const b = new St.Button({
                style_class: 'button sd-prof-icon-btn',
                can_focus: true,
                accessible_name: p.label,
                y_align: Clutter.ActorAlign.CENTER,
                child: ic,
            });
            b._profIcon = ic;
            b.connect('clicked', () => {
                if (curProfile === p.id)
                    return;
                curProfile = p.id;
                setWorkspaceProfile(this._settings, p.id, wsIndex ?? getActiveWorkspaceIndex());
                syncProfileBtns();
                loadNotes();
            });
            profBtns.set(p.id, b);
            profRow.add_child(b);
        }
        syncProfileBtns();
        if (nCard._hdr && nCard._hdrAnchor)
            nCard._hdr.insert_child_below(profRow, nCard._hdrAnchor);
        else
            nCard.add_child(profRow);

        const addNote = () => {
            if (!loaded)
                return;
            const txt = noteEntry.get_text().trim();
            if (!txt) return;
            rawLines.unshift(txt);
            noteEntry.set_text('');
            renderNotes();
            mutateNotes(lines => lines.unshift(txt));
        };
        noteEntry.clutter_text.connect('activate', addNote);
        const addBtn = new St.Button({style_class: 'button casa-pill casa-pill-on', label: '+', can_focus: true});
        addBtn.connect('clicked', addNote);
        addRow.add_child(noteEntry);
        addRow.add_child(addBtn);

        nCard.add_child(addRow);
        nCard.add_child(listBox);

        const sigId = this._settings.connect('changed::workspace-profiles', () => {
            if (this._destroyed || !listBox.get_stage())
                return;
            const next = getWorkspaceProfile(this._settings, wsIndex);
            if (next !== curProfile) {
                curProfile = next;
                syncProfileBtns();
                loadNotes();
            }
        });
        const wsIconSigId = this._settings.connect('changed::taskbar-ws', () => {
            if (this._destroyed || !listBox.get_stage()) return;
            for (const [pid, btn] of profBtns) {
                if (btn._profIcon)
                    btn._profIcon.gicon = getProfileGIcon(this._settings, pid);
            }
        });
        nCard.connect('destroy', () => {
            try { this._settings.disconnect(sigId); } catch (_e) {}
            try { this._settings.disconnect(wsIconSigId); } catch (_e) {}
        });

        loadNotes();
    }

    _cardDownloads() {
        const card = this._section('downloads');
        const dlPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
            GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
        const dir = Gio.File.new_for_path(dlPath);
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
        card.add_child(list);

        dir.enumerate_children_async('standard::name,standard::size,time::modified,standard::is-hidden',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (d, res) => {
                try {
                    const en = d.enumerate_children_finish(res);
                    en.next_files_async(40, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                        try {
                            const infos = e.next_files_finish(r2) ?? [];
                            e.close(null);
                            if (this._destroyed || !list.get_stage()) return;
                            const files = infos.filter(i => !i.get_is_hidden())
                                .sort((a, b) => (b.get_modification_date_time()?.to_unix() ?? 0) -
                                    (a.get_modification_date_time()?.to_unix() ?? 0))
                                .slice(0, 5);
                            if (!files.length) {
                                list.add_child(new St.Label({text: 'Pasta vazia', style_class: 'casa-state'}));
                                return;
                            }
                            for (const info of files) {
                                const name = info.get_name();
                                const child = dir.get_child(name);
                                const b = new St.Button({
                                    style_class: 'button agenda-row',
                                    can_focus: true,
                                    x_expand: true,
                                    label: `${name.slice(0, 32)} · ${formatBytes(info.get_size())}`,
                                });
                                b.connect('clicked', () => {
                                    try { Gio.AppInfo.launch_default_for_uri(child.get_uri(), null); } catch (_e) {}
                                });
                                attachFileDrag(b, {
                                    path: child.get_path(),
                                    name,
                                    gicon: info.get_icon?.() ?? null,
                                    onDragStart: () => {
                                        if (this._open && !this._pinned)
                                            this.close();
                                    },
                                });
                                list.add_child(b);
                            }
                        } catch (_e) {}
                    });
                } catch (_e) {}
            });
    }

    _cardHomeAssistant() {
        const cfg = loadConfig();
        const card = this._section('casa');
        this._stopHaAnim();
        this._haAnimTiles = [];
        if (!cfg?.url || !cfg?.token) {
            card.add_child(new St.Label({text: 'Home Assistant não configurado.', style_class: 'casa-state'}));
            return;
        }
        const wanted = this._settings.get_strv('casa-cards');
        if (!wanted.length) {
            card.add_child(new St.Label({text: 'Adicione dispositivos nas configurações da Casa.', style_class: 'casa-state'}));
            return;
        }
        const host = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'casa-body', x_expand: true});
        host.add_child(new St.Label({text: 'Carregando...', style_class: 'casa-state'}));
        card.add_child(host);
        const inlineTuneBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'casa-detail', x_expand: true, visible: false});
        card.add_child(inlineTuneBox);

        let customNames = {};
        try { customNames = JSON.parse(this._settings.get_string('casa-names') || '{}'); } catch (_e) {}
        this._ha ??= new HaClient();
        const openLightTune = ent => {
            inlineTuneBox.destroy_all_children();
            const hdr = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-head'});
            hdr.add_child(new St.Label({
                text: customNames[ent.id] || ent.name || ent.id,
                style_class: 'casa-name',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const closeBtn = new St.Button({
                style_class: 'casa-tune-btn',
                can_focus: true,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            closeBtn.connect('clicked', () => {
                inlineTuneBox.visible = false;
                inlineTuneBox.destroy_all_children();
            });
            hdr.add_child(closeBtn);
            inlineTuneBox.add_child(hdr);

            const s = new Slider.Slider((Number.isFinite(ent.brightness) ? ent.brightness : 100) / 100);
            s.x_expand = true;
            s.connect('drag-end', () => {
                const pct = Math.max(1, Math.round(s.value * 100));
                this._ha?.call('light', 'turn_on', ent.id, {brightness_pct: pct})
                    .then(() => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                        if (!this._destroyed && this._open)
                            this._renderAllCards();
                        return GLib.SOURCE_REMOVE;
                    }))
                    .catch(() => {});
            });
            inlineTuneBox.add_child(s);

            const tempRow = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-row'});
            for (const [lbl, k] of [['Quente', 2700], ['Neutra', 4000], ['Fria', 6500]]) {
                const b = new St.Button({label: lbl, style_class: 'button casa-pill', can_focus: true, x_expand: true});
                b.connect('clicked', () => {
                    this._ha?.call('light', 'turn_on', ent.id, {color_temp_kelvin: k})
                        .then(() => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                            if (!this._destroyed && this._open)
                                this._renderAllCards();
                            return GLib.SOURCE_REMOVE;
                        }))
                        .catch(() => {});
                });
                tempRow.add_child(b);
            }
            inlineTuneBox.add_child(tempRow);

            const swRow = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-row'});
            for (const [h, sat, css] of [
                [0, 95, 'rgb(245,60,60)'], [30, 100, 'rgb(255,150,40)'], [52, 100, 'rgb(255,220,55)'],
                [140, 80, 'rgb(52,211,153)'], [205, 92, 'rgb(56,189,248)'], [272, 82, 'rgb(168,85,247)'],
                [325, 86, 'rgb(244,114,182)'],
            ]) {
                const b = new St.Button({style_class: 'casa-swatch', can_focus: true, style: `background-color: ${css};`});
                b.connect('clicked', () => {
                    this._ha?.call('light', 'turn_on', ent.id, {hs_color: [h, sat]})
                        .then(() => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                            if (!this._destroyed && this._open)
                                this._renderAllCards();
                            return GLib.SOURCE_REMOVE;
                        }))
                        .catch(() => {});
                });
                swRow.add_child(b);
            }
            inlineTuneBox.add_child(swRow);
            inlineTuneBox.visible = true;
        };

        this._ha.states().then(all => {
            if (this._destroyed || !host.get_stage()) return;
            const byId = new Map(all.map(s => [s.id, s]));
            host.destroy_all_children();
            this._haAnimTiles = [];

            const layout = new Clutter.GridLayout({column_spacing: 8, row_spacing: 8, column_homogeneous: true});
            const grid = new St.Widget({layout_manager: layout, x_expand: true, style_class: 'casa-grid'});
            let col = 0, row = 0, added = 0;

            for (const eid of wanted) {
                const st = byId.get(eid);
                if (!st) continue;
                const domain = st.domain;
                const kind = casaTileKind(st);
                const animated = isAnimatedKind(kind);
                let curSt = st;
                let on = isCasaOn(st);
                const toggleable = ['light', 'switch', 'fan', 'humidifier', 'input_boolean', 'climate'].includes(domain);

                const tile = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    style_class: `casa-tile${on ? ' casa-on' : ''}`,
                    reactive: true,
                    can_focus: true,
                    track_hover: true,
                    x_expand: true,
                });

                const topRow = new St.BoxLayout({x_expand: true, style_class: 'casa-tile-top'});
                const iconWrap = new St.Bin({style_class: 'casa-icon', y_align: Clutter.ActorAlign.CENTER});
                let animArea = null;
                if (animated) {
                    animArea = new St.DrawingArea({width: 30, height: 30});
                    animArea.connect('repaint', area => {
                        const cr = area.get_context();
                        try {
                            const [w, h] = area.get_surface_size();
                            paintDeviceIcon(cr, w, h, kind, curSt, on, this._haAnimPhase ?? 0);
                        } finally {
                            cr.$dispose();
                        }
                    });
                    iconWrap.set_child(animArea);
                } else {
                    iconWrap.set_child(new St.Icon({icon_name: 'system-run-symbolic', icon_size: 15}));
                }
                topRow.add_child(iconWrap);

                let tuneBtn = null;
                if (domain === 'light') {
                    const rightTop = new St.BoxLayout({x_expand: true, x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER});
                    tuneBtn = new St.Button({
                        style_class: 'casa-tune-btn',
                        can_focus: true,
                        child: new St.Icon({icon_name: 'view-more-horizontal-symbolic', icon_size: 12}),
                    });
                    tuneBtn.connect('clicked', () => openLightTune(curSt));
                    rightTop.add_child(tuneBtn);
                    topRow.add_child(rightTop);
                }
                tile.add_child(topRow);

                const nameLbl = new St.Label({text: customNames[eid] || st.name || eid, style_class: 'casa-name'});
                nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                const stateLbl = new St.Label({text: casaStateText(st), style_class: 'casa-state'});
                stateLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                tile.add_child(nameLbl);
                tile.add_child(stateLbl);

                let barArea = null;
                let barPct = 0;
                let barRgb = [255, 255, 255];
                if (domain === 'light' || domain === 'fan' || domain === 'humidifier') {
                    barArea = new St.DrawingArea({height: 4, x_expand: true, style_class: 'casa-level-bar', visible: false});
                    barArea.connect('repaint', area => {
                        const cr = area.get_context();
                        try {
                            const [w, h] = area.get_surface_size();
                            if (w > 2 && h > 0)
                                paintLevelBar(cr, w, h, barPct, barRgb);
                        } finally {
                            cr.$dispose();
                        }
                    });
                    tile.add_child(barArea);
                }

                const paintStyle = () => {
                    if (on) tile.add_style_class_name('casa-on');
                    else tile.remove_style_class_name('casa-on');
                    if (on && kind === 'light') {
                        const [r, g, b] = lightRgbTuple(curSt);
                        const rawBri = Number.isFinite(curSt.brightness) ? curSt.brightness : 100;
                        const pct = Math.max(8, Math.min(100, rawBri));
                        tile.set_style(`background-color: rgba(${r}, ${g}, ${b}, ${(0.14 + (pct / 100) * 0.20).toFixed(2)}); border-color: rgba(${r}, ${g}, ${b}, ${(0.34 + (pct / 100) * 0.30).toFixed(2)});`);
                        iconWrap.set_style(`background-color: rgba(${r}, ${g}, ${b}, 0.22);`);
                        if (barArea) { barPct = rawBri; barRgb = [r, g, b]; barArea.visible = true; barArea.queue_repaint(); }
                    } else if (on && kind === 'climate') {
                        const [r, g, b] = climateAccentTuple(curSt);
                        tile.set_style(`background-color: rgba(${r}, ${g}, ${b}, 0.20); border-color: rgba(${r}, ${g}, ${b}, 0.46);`);
                        iconWrap.set_style(`background-color: rgba(${r}, ${g}, ${b}, 0.22);`);
                        if (barArea) barArea.visible = false;
                    } else if (on && kind === 'purifier') {
                        tile.set_style('background-color: rgba(52, 211, 153, 0.18); border-color: rgba(52, 211, 153, 0.44);');
                        iconWrap.set_style('background-color: rgba(52, 211, 153, 0.22);');
                        if (barArea) { barArea.visible = Number.isFinite(curSt.percentage); barPct = curSt.percentage ?? 0; barRgb = [52, 211, 153]; if (barArea.visible) barArea.queue_repaint(); }
                    } else if (on && kind === 'fan') {
                        tile.set_style('background-color: rgba(100, 210, 255, 0.18); border-color: rgba(100, 210, 255, 0.44);');
                        iconWrap.set_style('background-color: rgba(100, 210, 255, 0.22);');
                        if (barArea) { barArea.visible = Number.isFinite(curSt.percentage); barPct = curSt.percentage ?? 0; barRgb = [100, 210, 255]; if (barArea.visible) barArea.queue_repaint(); }
                    } else {
                        tile.set_style(null);
                        iconWrap.set_style(null);
                        if (barArea) barArea.visible = false;
                    }
                    animArea?.queue_repaint();
                };
                paintStyle();

                if (animated) {
                    this._haAnimTiles.push({
                        isActive: () => on && !curSt?.unavailable && Boolean(animArea?.get_stage()),
                        queueRepaint: () => animArea?.queue_repaint(),
                    });
                }

                if (toggleable) {
                    tile.connect('button-release-event', (_a, ev) => {
                        const target = global.stage.get_event_actor(ev);
                        if (tuneBtn && tuneBtn.contains(target))
                            return Clutter.EVENT_PROPAGATE;
                        if (ev.get_button() === 3 && domain === 'light') {
                            openLightTune(curSt);
                            return Clutter.EVENT_STOP;
                        }
                        if (ev.get_button() !== 1)
                            return Clutter.EVENT_PROPAGATE;
                        const turnOn = !on;
                        on = turnOn;
                        curSt = {...curSt, state: turnOn ? (domain === 'climate' ? 'cool' : 'on') : 'off'};
                        stateLbl.text = casaStateText(curSt);
                        paintStyle();
                        this._syncHaAnim();
                        this._ha?.call(domain, turnOn ? 'turn_on' : 'turn_off', eid).catch(() => {});
                        return Clutter.EVENT_STOP;
                    });
                }

                layout.attach(tile, col, row, 1, 1);
                col++;
                if (col >= 2) { col = 0; row++; }
                added++;
            }
            if (added) {
                host.add_child(grid);
                this._syncHaAnim();
            } else {
                host.add_child(new St.Label({text: 'Nenhuma entidade encontrada no Home Assistant.', style_class: 'casa-state'}));
            }
        }).catch(() => {
            if (!this._destroyed && host.get_stage()) {
                host.destroy_all_children();
                host.add_child(new St.Label({text: 'Sem conexão com o Home Assistant.', style_class: 'casa-state'}));
            }
        });
    }

    _syncHaAnim() {
        const hasActive = this._open && !this._destroyed &&
            (this._haAnimTiles ?? []).some(t => t.isActive());
        if (!hasActive) {
            this._stopHaAnim();
            return;
        }
        if (this._haAnimId)
            return;
        this._haAnimPhase = this._haAnimPhase ?? 0;
        this._haAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            if (this._destroyed || !this._open) {
                this._haAnimId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._haAnimPhase += 0.09;
            let any = false;
            for (const t of this._haAnimTiles ?? []) {
                if (t.isActive()) {
                    any = true;
                    t.queueRepaint();
                }
            }
            if (!any) {
                this._haAnimId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopHaAnim() {
        if (this._haAnimId) {
            GLib.source_remove(this._haAnimId);
            this._haAnimId = 0;
        }
    }

    _cardLanDrop() {
        const card = this._section('landrop');
        const statusPath = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'drop', 'status.json']);
        let helperPath = this._extDir?.get_child('lib')?.get_child('shelldeck_drop.py')?.get_path();
        if (!helperPath || !GLib.file_test(helperPath, GLib.FileTest.EXISTS)) {
            try {
                helperPath = Gio.File.new_for_uri(import.meta.url).get_parent()?.get_child('shelldeck_drop.py')?.get_path();
            } catch (_e) {}
        }
        if (!helperPath || !GLib.file_test(helperPath, GLib.FileTest.EXISTS))
            helperPath = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'share', 'gnome-shell', 'extensions', 'meny@brunogama', 'lib', 'shelldeck_drop.py']);

        const body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 6px;',
        });
        card.add_child(body);

        const runDrop = args => {
            try {
                Gio.Subprocess.new(['python3', helperPath, ...args], Gio.SubprocessFlags.NONE);
            } catch (_e) {}
        };

        const renderData = st => {
            if (body._destroyed)
                return;
            body.destroy_all_children();
            const running = Boolean(st?.running);
            const peers = st?.peers ?? [];
            const active = st?.active ?? [];
            const recent = st?.recent ?? [];
            const ips = (st?.local_ips ?? [])[0] || '';

            // Linha de status + ações rápidas
            const head = new St.BoxLayout({x_expand: true, style: 'spacing: 6px;'});
            const stLbl = new St.Label({
                text: running
                    ? `${st.device_name || 'Este PC'}${ips ? ` · ${ips}` : ''}`
                    : 'Serviço LAN Drop pausado',
                style_class: 'casa-state',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            stLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            head.add_child(stLbl);

            const scanBtn = new St.Button({
                style_class: 'button casa-pill',
                can_focus: true,
                accessible_name: 'Buscar PCs na rede',
                child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 13}),
            });
            scanBtn.connect('clicked', () => {
                runDrop([running ? 'discover' : 'setup']);
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
                    loadStatus();
                    return GLib.SOURCE_REMOVE;
                });
            });
            head.add_child(scanBtn);

            const dirBtn = new St.Button({
                style_class: 'button casa-pill',
                can_focus: true,
                accessible_name: 'Abrir pasta recebidos',
                child: new St.Icon({icon_name: 'folder-open-symbolic', icon_size: 13}),
            });
            dirBtn.connect('clicked', () => {
                const dir = st?.save_dir || GLib.build_filenamev([GLib.get_home_dir(), 'Downloads', 'ShellDeck Drop']);
                try { GLib.mkdir_with_parents(dir, 0o755); } catch (_e) {}
                try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(dir).get_uri(), null); } catch (_e) {}
            });
            head.add_child(dirBtn);
            body.add_child(head);

            // Transferências ativas
            for (const a of active.slice(0, 2)) {
                const pct = a.total_bytes > 0 ? Math.min(100, Math.round((a.done_bytes / a.total_bytes) * 100)) : 0;
                const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row'});
                const lbl = new St.Label({
                    text: `${a.direction === 'send' ? '↑' : '↓'} ${a.label} (${pct}%)`,
                    style_class: 'sd-cc-title',
                    x_expand: true,
                });
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(lbl);
                body.add_child(row);
            }

            // PCs detectados
            if (peers.length > 0) {
                for (const peer of peers.slice(0, 4)) {
                    const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row', style: 'spacing: 6px;'});
                    row.add_child(new St.Icon({icon_name: 'computer-symbolic', icon_size: 15, y_align: Clutter.ActorAlign.CENTER}));
                    const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                    const nLbl = new St.Label({text: peer.name || peer.ip, style_class: 'sd-cc-title', x_expand: true});
                    nLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    col.add_child(nLbl);
                    col.add_child(new St.Label({text: peer.ip || '', style_class: 'casa-state'}));
                    row.add_child(col);

                    const sendBtn = new St.Button({
                        label: 'Enviar',
                        style_class: 'button casa-pill casa-pill-on',
                        can_focus: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    sendBtn.connect('clicked', () => {
                        if (!this._pinned) this.close();
                        const app = this._manager?.applets?.find(a => a.appletId === 'landrop');
                        if (app?._pickAndSendToPeer)
                            app._pickAndSendToPeer(peer, false);
                        else
                            runDrop(['pick']);
                    });
                    row.add_child(sendBtn);
                    body.add_child(row);
                }
            } else {
                const empty = new St.Label({
                    text: running ? 'Procurando PCs Fedora na rede local…' : 'Clique em atualizar para ativar o serviço.',
                    style_class: 'casa-state',
                });
                empty.clutter_text.line_wrap = true;
                body.add_child(empty);
            }

            // Último item recebido
            const lastRec = recent.find(r => r.direction === 'receive' && r.status === 'ok');
            if (lastRec) {
                const recBtn = new St.Button({
                    label: `↓ ${lastRec.label} (${lastRec.peer_name})`,
                    style_class: 'button casa-pill',
                    can_focus: true,
                    x_expand: true,
                });
                recBtn.connect('clicked', () => {
                    const target = lastRec.path && GLib.file_test(lastRec.path, GLib.FileTest.EXISTS)
                        ? lastRec.path : lastRec.save_dir;
                    if (target) {
                        try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(target).get_uri(), null); } catch (_e) {}
                    }
                });
                body.add_child(recBtn);
            }
        };

        const loadStatus = () => {
            try {
                const f = Gio.File.new_for_path(statusPath);
                f.load_contents_async(null, (file, res) => {
                    try {
                        const [ok, bytes] = file.load_contents_finish(res);
                        if (ok) {
                            renderData(JSON.parse(new TextDecoder().decode(bytes)));
                            return;
                        }
                    } catch (_e) {}
                    renderData({});
                });
            } catch (_e) {
                renderData({});
            }
        };
        body.connect('destroy', () => { body._destroyed = true; });
        loadStatus();
    }

    _startLiveTick() {
        if (this._liveId)
            return;
        this._sampleLive();
        this._liveId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            if (this._destroyed || !this._open) {
                this._liveId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._sampleLive();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopLiveTick() {
        this._stopHaAnim();
        if (this._liveId) {
            GLib.source_remove(this._liveId);
            this._liveId = 0;
        }
    }

    _sampleLive(v = this._liveViews) {
        if (!v)
            return;
        // 1) CPU / RAM / Temp
        if (v.cpuLbl?.get_stage()) {
            const cur = readCpuRaw();
            let cpu = 0;
            if (cur && this._prevCpu) {
                const dt = cur.total - this._prevCpu.total;
                const di = cur.idle - this._prevCpu.idle;
                cpu = dt > 0 ? Math.round(100 * (dt - di) / dt) : 0;
            }
            this._prevCpu = cur;

            let ramPct = 0;
            try {
                const [ok, bytes] = GLib.file_get_contents('/proc/meminfo');
                if (ok) {
                    const txt = new TextDecoder().decode(bytes);
                    const tot = Number(txt.match(/MemTotal:\s+(\d+)/)?.[1] ?? 0);
                    const av = Number(txt.match(/MemAvailable:\s+(\d+)/)?.[1] ?? 0);
                    ramPct = tot ? Math.round(100 * (tot - av) / tot) : 0;
                }
            } catch (_e) {}

            let temp = null;
            if (this._tempPath) {
                try {
                    const [ok, bytes] = GLib.file_get_contents(this._tempPath);
                    if (ok) {
                        const n = parseInt(new TextDecoder().decode(bytes), 10);
                        if (!Number.isNaN(n)) temp = Math.round(n / 1000);
                    }
                } catch (_e) {}
            }

            this._cpuHist.push(cpu);
            this._ramHist.push(ramPct);
            if (this._cpuHist.length > 24) this._cpuHist.shift();
            if (this._ramHist.length > 24) this._ramHist.shift();

            v.cpuLbl.text = `CPU ${cpu}%`;
            v.ramLbl.text = `RAM ${ramPct}%`;
            if (v.tempLbl) v.tempLbl.text = temp !== null ? `${temp}°C` : '--';
            if (v.sysGraph?.get_stage() && v.sysGraph.visible && v.sysGraph.width >= 2 && v.sysGraph.height >= 2)
                v.sysGraph.queue_repaint();
        }

        // 2) Internet ao vivo
        if (v.downLbl?.get_stage()) {
            const cur = readNetRaw();
            let down = 0, up = 0;
            if (cur && this._prevNet) {
                const dt = Math.max(0.2, cur.t - this._prevNet.t);
                down = Math.max(0, (cur.rx - this._prevNet.rx) / dt);
                up = Math.max(0, (cur.tx - this._prevNet.tx) / dt);
            }
            this._prevNet = cur;
            this._downHist.push(down);
            this._upHist.push(up);
            if (this._downHist.length > 24) this._downHist.shift();
            if (this._upHist.length > 24) this._upHist.shift();

            v.downLbl.text = `↓ ${formatRate(down)}`;
            v.upLbl.text = `↑ ${formatRate(up)}`;
            if (v.netGraph?.get_stage() && v.netGraph.visible && v.netGraph.width >= 2 && v.netGraph.height >= 2)
                v.netGraph.queue_repaint();
        }
    }

    _cardSystemMonitor() {
        const card = this._section('monitor');
        const compact = card._compact;
        const pills = new St.BoxLayout({style_class: 'uw-grid-row', x_expand: true});
        const makeChip = (cls, init) => {
            const lbl = new St.Label({text: init, style_class: `sd-sp-metric-chip ${cls}`, x_expand: true, x_align: Clutter.ActorAlign.CENTER});
            pills.add_child(lbl);
            return lbl;
        };
        const cpuLbl = makeChip('sd-res-cpu', 'CPU …');
        const ramLbl = makeChip('sd-res-ram', 'RAM …');
        const tempLbl = compact ? null : makeChip('sd-res-temp', '…°C');
        card.add_child(pills);

        const graph = new St.DrawingArea({
            style_class: 'sd-sp-graph',
            x_expand: true,
            height: compact ? 42 : 62,
        });
        graph.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            drawSparkline(cr, w, h, [
                {data: this._ramHist, rgb: [0.75, 0.35, 0.95]},
                {data: this._cpuHist, rgb: [0.39, 0.82, 1.0]},
            ], 100);
            cr.$dispose();
        });
        card.add_child(graph);
        this._liveViews.cpuLbl = cpuLbl;
        this._liveViews.ramLbl = ramLbl;
        this._liveViews.tempLbl = tempLbl;
        this._liveViews.sysGraph = graph;
    }

    _cardNetwork() {
        const card = this._section('rede');
        const compact = card._compact;
        const pills = new St.BoxLayout({
            orientation: compact ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
            style_class: 'uw-grid-row',
            x_expand: true,
        });
        const downLbl = new St.Label({text: '↓ 0 KB/s', style_class: 'sd-sp-metric-chip sd-res-temp', x_expand: true, x_align: Clutter.ActorAlign.CENTER});
        const upLbl = new St.Label({text: '↑ 0 KB/s', style_class: 'sd-sp-metric-chip sd-res-cpu', x_expand: true, x_align: Clutter.ActorAlign.CENTER});
        pills.add_child(downLbl);
        pills.add_child(upLbl);
        card.add_child(pills);

        const graph = new St.DrawingArea({
            style_class: 'sd-sp-graph',
            x_expand: true,
            height: compact ? 38 : 54,
        });
        graph.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const peak = Math.max(65536, ...this._downHist, ...this._upHist);
            drawSparkline(cr, w, h, [
                {data: this._upHist, rgb: [0.39, 0.82, 1.0]},
                {data: this._downHist, rgb: [0.19, 0.82, 0.35]},
            ], peak);
            cr.$dispose();
        });
        card.add_child(graph);
        this._liveViews.downLbl = downLbl;
        this._liveViews.upLbl = upLbl;
        this._liveViews.netGraph = graph;
    }

    _cardDisks() {
        const card = this._section('discos');
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
        card.add_child(list);

        const targets = [{label: 'Sistema (/)', file: Gio.File.new_for_path('/')}];
        const seen = new Set(['/']);
        try {
            const vm = Gio.VolumeMonitor.get();
            for (const m of vm.get_mounts()) {
                const root = m.get_root();
                const p = root?.get_path();
                if (!p || seen.has(p)) continue;
                seen.add(p);
                targets.push({label: m.get_name() || p, file: root});
            }
        } catch (_e) {}

        for (const t of targets.slice(0, 4)) {
            t.file.query_filesystem_info_async('filesystem::size,filesystem::free,filesystem::used',
                GLib.PRIORITY_DEFAULT, null, (f, res) => {
                    try {
                        const info = f.query_filesystem_info_finish(res);
                        if (this._destroyed || !list.get_stage()) return;
                        const total = info.get_attribute_uint64('filesystem::size');
                        const free = info.get_attribute_uint64('filesystem::free');
                        const used = info.has_attribute('filesystem::used')
                            ? info.get_attribute_uint64('filesystem::used')
                            : Math.max(0, total - free);
                        if (!total) return;
                        const pct = Math.min(100, Math.round(100 * used / total));
                        const color = pct >= 85 ? '#ff453a' : pct >= 70 ? '#ff9f0a' : '#64d2ff';

                        const row = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-sp-disk-row', x_expand: true});
                        const top = new St.BoxLayout({x_expand: true});
                        top.add_child(new St.Label({text: t.label, style_class: 'agenda-title', x_expand: true}));
                        top.add_child(new St.Label({text: `${pct}%`, style: `color: ${color}; font-weight: 700; font-size: 0.88em;`}));
                        row.add_child(top);

                        const bar = new St.DrawingArea({x_expand: true, height: 6, style_class: 'sd-sp-disk-bar'});
                        bar.connect('repaint', a => {
                            const cr = a.get_context();
                            const [bw, bh] = a.get_surface_size();
                            cr.setSourceRGBA(1, 1, 1, 0.12);
                            cr.rectangle(0, 0, bw, bh);
                            cr.fill();
                            const [r, g, b] = pct >= 85 ? [1, 0.27, 0.23] : pct >= 70 ? [1, 0.62, 0.04] : [0.39, 0.82, 1];
                            cr.setSourceRGBA(r, g, b, 0.95);
                            cr.rectangle(0, 0, Math.max(3, bw * (pct / 100)), bh);
                            cr.fill();
                            cr.$dispose();
                        });
                        row.add_child(bar);
                        row.add_child(new St.Label({
                            text: `${formatBytes(used)} / ${formatBytes(total)} · ${formatBytes(free)} livres`,
                            style_class: 'agenda-when',
                        }));
                        list.add_child(row);
                    } catch (_e) {}
                });
        }
    }

    _cardContainers() {
        const card = this._section('containers');
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
        list.add_child(new St.Label({text: 'Verificando Podman/Docker…', style_class: 'casa-state'}));
        card.add_child(list);
        runCmdAsync(['podman', 'ps', '--format', '{{.Names}}|{{.Status}}'])
            .catch(() => runCmdAsync(['docker', 'ps', '--format', '{{.Names}}|{{.Status}}']))
            .then(out => {
                if (this._destroyed || !list.get_stage()) return;
                list.destroy_all_children();
                const lines = out.trim().split('\n').filter(Boolean);
                if (!lines.length) {
                    list.add_child(new St.Label({text: 'Nenhum container em execução', style_class: 'casa-state'}));
                    return;
                }
                for (const l of lines.slice(0, 6)) {
                    const [name, status] = l.split('|');
                    const row = new St.BoxLayout({style_class: 'agenda-row sd-sp-tile-inner', x_expand: true});
                    row.add_child(new St.Widget({style_class: 'sd-sp-dot-on', y_align: Clutter.ActorAlign.CENTER}));
                    row.add_child(new St.Label({text: name ?? l, style_class: 'agenda-title', x_expand: true}));
                    if (status)
                        row.add_child(new St.Label({text: status.slice(0, 18), style_class: 'agenda-when'}));
                    list.add_child(row);
                }
            }).catch(() => {
                if (!this._destroyed && list.get_stage()) {
                    list.destroy_all_children();
                    list.add_child(new St.Label({text: 'Podman/Docker indisponível', style_class: 'casa-state'}));
                }
            });
    }

    _cardNotifications() {
        const card = this._section('avisos');
        const list = Main.panel.statusArea.dateMenu?._messageList?._notificationSection;
        const msgs = list?._list?.get_children?.() ?? [];
        if (!msgs.length) {
            card.add_child(new St.Label({text: 'Nenhuma notificação pendente', style_class: 'casa-state'}));
            return;
        }
        const clearBtn = new St.Button({label: `Limpar todas (${msgs.length})`, style_class: 'button casa-pill', can_focus: true});
        clearBtn.connect('clicked', () => {
            try { list.clear(); } catch (_e) {}
            this._renderAllCards();
        });
        card.add_child(clearBtn);

        const items = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
        for (const item of msgs.slice(0, 15)) {
            const m = item.child ?? item;
            const title = m?.title ?? m?._titleLabel?.text ?? 'Notificação';
            const body = m?.body ?? m?._bodyLabel?.text ?? '';
            const row = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-row', x_expand: true});
            row.add_child(new St.Label({text: String(title), style_class: 'agenda-title'}));
            if (body)
                row.add_child(new St.Label({text: String(body).slice(0, 120), style_class: 'agenda-when'}));
            items.add_child(row);
        }
        card.add_child(items);
    }

    // ── NOVOS CARDS: Clima, Agenda, Mídia, Bluetooth, Clipboard, Reunião, E-mail, WhatsApp, VPN/DNS, Sessão ──
    _cardWeather() {
        const card = this._section('clima');
        const compact = card._compact;
        const name = this._settings.get_string('weather-name');
        const nb = this._settings.get_string('weather-neighborhood');
        const place = nb && nb.toLowerCase() !== name.toLowerCase() ? `${nb}, ${name}` : name;
        const lat = this._settings.get_double('weather-lat');
        const lon = this._settings.get_double('weather-lon');
        if (!name || (lat === 0 && lon === 0)) {
            card.add_child(new St.Label({text: 'Configure sua cidade em Configurações → Clima e rede.', style_class: 'casa-state'}));
            return;
        }
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-w-wrap', x_expand: true});
        box.add_child(new St.Label({text: `Carregando…`, style_class: 'casa-state'}));
        card.add_child(box);

        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
            '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day' +
            '&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset&timezone=auto&forecast_days=6';
        getJson(url).then(d => {
            if (this._destroyed || !box.get_stage()) return;
            box.destroy_all_children();
            const c = d.current;
            const day = c.is_day === 1;
            const temp = Math.round(c.temperature_2m);

            if (compact) {
                const hero = new St.BoxLayout({style_class: 'sd-w-hero', x_expand: true});
                hero.add_child(new St.Label({
                    text: `${temp}°`,
                    style_class: 'sd-w-big-temp',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                const art = new St.DrawingArea({width: 40, height: 40, y_align: Clutter.ActorAlign.CENTER});
                art.connect('repaint', a => {
                    const cr = a.get_context();
                    const [aw, ah] = a.get_surface_size();
                    drawWeatherArt(cr, aw, ah, c.weather_code, day);
                    cr.$dispose();
                });
                hero.add_child(art);
                box.add_child(hero);
                const lo = d.daily?.temperature_2m_min?.[0];
                const hi = d.daily?.temperature_2m_max?.[0];
                const compactMeta = new St.Label({
                    text: `${place}${hi !== undefined ? ` · ${Math.round(lo)}°/${Math.round(hi)}°` : ''}`,
                    style_class: 'sd-w-meta-line',
                    x_expand: true,
                });
                compactMeta.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                box.add_child(compactMeta);
                return;
            }

            // Versão compacta no mesmo estilo do mockup (sol colorido + temperatura + 5 dias)
            const now = GLib.DateTime.new_now_local();
            const dayStr = now.format('%a, %d %b') ?? '';
            const capDay = dayStr ? dayStr[0].toUpperCase() + dayStr.slice(1) : '';
            const pillRow = new St.BoxLayout({x_expand: true});
            const dateLbl = new St.Label({
                text: `${capDay} · ${place}`,
                style_class: 'sd-w-date-pill',
                x_expand: true,
            });
            dateLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            pillRow.add_child(dateLbl);
            box.add_child(pillRow);

            const hero = new St.BoxLayout({style_class: 'sd-w-hero', x_expand: true});
            hero.add_child(new St.Label({
                text: `${temp}°`,
                style_class: 'sd-w-big-temp',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const art = new St.DrawingArea({width: 52, height: 52, y_align: Clutter.ActorAlign.CENTER});
            art.connect('repaint', a => {
                const cr = a.get_context();
                const [aw, ah] = a.get_surface_size();
                drawWeatherArt(cr, aw, ah, c.weather_code, day);
                cr.$dispose();
            });
            hero.add_child(art);
            box.add_child(hero);

            const sr = (d.daily?.sunrise?.[0] ?? '').split('T')[1] ?? '';
            const ss = (d.daily?.sunset?.[0] ?? '').split('T')[1] ?? '';
            const metaLine = `${Math.round(c.wind_speed_10m)} km/h · ${Math.round(c.relative_humidity_2m)}%` +
                (sr && ss ? ` · ☀ ${sr} / ${ss}` : ` · Sens. ${Math.round(c.apparent_temperature)}°`);
            box.add_child(new St.Label({text: metaLine, style_class: 'sd-w-meta-line'}));

            if (d.daily?.time?.length > 1) {
                box.add_child(new St.Widget({style_class: 'sd-w-sep', x_expand: true}));
                const strip = new St.BoxLayout({style_class: 'sd-w-strip', x_expand: true});
                for (let i = 1; i < Math.min(6, d.daily.time.length); i++) {
                    const dt = new Date(`${d.daily.time[i]}T12:00:00`);
                    const col = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        x_expand: true,
                        x_align: Clutter.ActorAlign.CENTER,
                        style_class: 'sd-w-day-col',
                    });
                    col.add_child(new St.Label({
                        text: DOW_SHORT[dt.getDay()],
                        style_class: 'sd-w-day-pill',
                        x_align: Clutter.ActorAlign.CENTER,
                    }));
                    const wcode = d.daily.weather_code[i];
                    const mini = new St.DrawingArea({width: 22, height: 22, x_align: Clutter.ActorAlign.CENTER});
                    mini.connect('repaint', a => {
                        const cr = a.get_context();
                        const [aw, ah] = a.get_surface_size();
                        drawWeatherArt(cr, aw, ah, wcode, true);
                        cr.$dispose();
                    });
                    col.add_child(mini);
                    col.add_child(new St.Label({
                        text: `${Math.round(d.daily.temperature_2m_max[i])}°`,
                        style_class: 'sd-w-day-temp',
                        x_align: Clutter.ActorAlign.CENTER,
                    }));
                    strip.add_child(col);
                }
                box.add_child(strip);
            }
        }).catch(() => {
            if (!this._destroyed && box.get_stage()) {
                box.destroy_all_children();
                box.add_child(new St.Label({text: 'Clima indisponível', style_class: 'casa-state'}));
            }
        });
    }

    _cardAgenda() {
        const card = this._section('agenda');
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
        card.add_child(list);

        const renderEvents = evs => {
            if (!list.get_stage()) return;
            const now = new Date();
            const upcoming = (evs ?? [])
                .filter(e => {
                    const end = e.end instanceof Date ? e.end : new Date(e.end ?? e.date);
                    return end > now;
                })
                .sort((a, b) => new Date(a.date) - new Date(b.date));

            list.destroy_all_children();
            if (!upcoming.length) {
                list.add_child(new St.Label({text: 'Nenhum compromisso nos próximos 7 dias', style_class: 'casa-state'}));
                return;
            }
            const todayStr = now.toDateString();
            const tomStr = new Date(now.getTime() + 86400000).toDateString();
            for (const e of upcoming.slice(0, 6)) {
                const d = e.date instanceof Date ? e.date : new Date(e.date);
                const dStr = d.toDateString();
                const dayLbl = dStr === todayStr ? 'Hoje'
                    : dStr === tomStr ? 'Amanhã'
                        : `${DOW_SHORT[d.getDay()]} ${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
                const timeLbl = e.allDay ? 'dia todo'
                    : d.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'});

                const row = new St.BoxLayout({style_class: 'agenda-row sd-sp-tile-inner', x_expand: true});
                const badge = new St.Label({
                    text: `${dayLbl}\n${timeLbl}`,
                    style_class: 'sd-sp-ev-time',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                row.add_child(badge);
                row.add_child(new St.Label({
                    text: e.summary || '(sem título)',
                    style_class: 'agenda-title',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                list.add_child(row);
            }
        };

        const readBestEvents = () => {
            const agApplet = this._manager?.applets?.find(a => a.appletId === 'agenda');
            if (agApplet?._events?.length)
                return agApplet._events;
            if (this._weekFallback?.events?.length)
                return this._weekFallback.events;
            // Fallback imediato: fonte de eventos já em memória no calendário nativo do GNOME Shell
            try {
                const src = Main.panel.statusArea.dateMenu?._calendar?._eventSource;
                if (src?.getEvents) {
                    const begin = new Date();
                    begin.setHours(0, 0, 0, 0);
                    const end = new Date(begin.getTime() + 8 * 86400000);
                    const native = src.getEvents(begin, end) ?? [];
                    if (native.length) {
                        return native.map(ev => ({
                            id: ev.id ?? ev.summary,
                            summary: ev.summary,
                            date: ev.date,
                            end: ev.end ?? new Date(ev.date.getTime() + 3600000),
                            allDay: Boolean(ev.allDay),
                        }));
                    }
                }
            } catch (_e) {}
            return [];
        };

        const initial = readBestEvents();
        if (initial.length) {
            renderEvents(initial);
        } else {
            list.add_child(new St.Label({text: 'Carregando agenda…', style_class: 'casa-state'}));
        }

        if (!this._agendaListeners)
            this._agendaListeners = new Set();
        let alive = true;
        list.connect('destroy', () => {
            alive = false;
            this._agendaListeners?.delete(onUpdate);
        });
        const onUpdate = () => {
            if (!alive || this._destroyed) {
                this._agendaListeners?.delete(onUpdate);
                return;
            }
            try {
                if (!list.get_stage())
                    return;
                renderEvents(readBestEvents());
            } catch (_e) {
                this._agendaListeners?.delete(onUpdate);
            }
        };
        this._agendaListeners.add(onUpdate);

        if (!this._weekFallback) {
            this._weekFallback = new WeekEvents(7, () => {
                if (this._destroyed) return;
                for (const fn of [...(this._agendaListeners ?? [])])
                    fn();
            }, () => !!Main.panel.statusArea.dateMenu?.menu?.isOpen);
            this._weekFallback.start();
        } else {
            this._weekFallback.refresh();
        }
    }

    _cardMedia() {
        const card = this._section('media');
        const outSlider = Main.panel.statusArea.quickSettings?._volumeOutput?.quickSettingsItems?.[0]?.slider;
        if (outSlider) {
            const sl = this._addSliderRow(card, 'audio-volume-high-symbolic', 'Volume', outSlider.value ?? 0.5,
                v => { outSlider.value = v; });
            sl.value = outSlider.value ?? 0.5;
        }
        const ctrl = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
        for (const [icon, cmd] of [
            ['media-skip-backward-symbolic', 'Previous'],
            ['media-playback-start-symbolic', 'PlayPause'],
            ['media-skip-forward-symbolic', 'Next'],
        ]) {
            const b = new St.Button({
                style_class: 'button casa-pill',
                can_focus: true,
                x_expand: true,
                child: new St.Icon({icon_name: icon, icon_size: 16}),
            });
            b.connect('clicked', () => {
                runCmdAsync(['playerctl', cmd === 'PlayPause' ? 'play-pause' : cmd.toLowerCase()]).catch(() => {});
            });
            ctrl.add_child(b);
        }
        card.add_child(ctrl);
    }

    _cardBluetooth() {
        const card = this._section('bluetooth');
        const btToggle = Main.panel.statusArea.quickSettings?._bluetooth?.quickSettingsItems?.[0];
        const row = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
        const on = Boolean(btToggle?.checked);
        const btn = new St.Button({
            label: on ? 'Bluetooth ligado' : 'Bluetooth desligado',
            style_class: `button casa-pill${on ? ' casa-pill-on' : ''}`,
            can_focus: true,
            x_expand: true,
        });
        btn.connect('clicked', () => {
            if (btToggle) {
                btToggle.checked = !btToggle.checked;
                const nowOn = Boolean(btToggle.checked);
                btn.label = nowOn ? 'Bluetooth ligado' : 'Bluetooth desligado';
                if (nowOn) btn.add_style_class_name('casa-pill-on');
                else btn.remove_style_class_name('casa-pill-on');
            }
        });
        row.add_child(btn);
        card.add_child(row);
    }

    _cardClipboard() {
        const card = this._section('clipboard');
        const clipApplet = this._manager?.applets?.find(a => a.appletId === 'clipboard');
        const items = clipApplet?._items?.slice(0, 4) ?? [];
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
        if (!items.length) {
            list.add_child(new St.Label({text: 'Histórico vazio', style_class: 'casa-state'}));
        } else {
            for (const it of items) {
                const txt = (it.text || (it.kind === 'image' ? 'Imagem copiada' : '')).replace(/\s+/g, ' ').slice(0, 42);
                const b = new St.Button({label: txt || 'Item', style_class: 'button agenda-row', can_focus: true, x_expand: true});
                b.connect('clicked', () => {
                    if (it.text)
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, it.text);
                });
                list.add_child(b);
            }
        }
        card.add_child(list);
    }

    _cardMeeting() {
        const card = this._section('reuniao');
        const row = new St.BoxLayout({style_class: 'uw-grid-row', x_expand: true});
        const micBtn = new St.Button({
            label: 'Silenciar Mic',
            style_class: 'button casa-pill',
            can_focus: true,
            x_expand: true,
        });
        micBtn.connect('clicked', () => {
            runCmdAsync(['pactl', 'set-source-mute', '@DEFAULT_SOURCE@', 'toggle']).then(() => {
                micBtn.toggle_style_class_name?.('casa-pill-on');
            }).catch(() => {});
        });
        const openBtn = new St.Button({
            label: 'Testar / Menu',
            style_class: 'button casa-pill',
            can_focus: true,
            x_expand: true,
        });
        openBtn.connect('clicked', () => {
            if (!this._pinned) this.close();
            this._manager?.applets?.find(a => a.appletId === 'reuniao')?.menu?.toggle();
        });
        row.add_child(micBtn);
        row.add_child(openBtn);
        card.add_child(row);
    }

    _cardMail() {
        const card = this._section('mail');
        const mailApplet = this._manager?.applets?.find(a => a.appletId === 'mail');
        this._mailOnlyUnread = Boolean(this._mailOnlyUnread);

        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list', x_expand: true});
        card.add_child(list);

        const renderList = () => {
            list.destroy_all_children();
            const msgs = [];
            if (mailApplet?._data) {
                for (const res of mailApplet._data.values()) {
                    for (const m of res.unread ?? []) msgs.push({...m, _unread: true});
                    if (!this._mailOnlyUnread) {
                        for (const m of res.read ?? []) msgs.push({...m, _unread: false});
                    }
                }
            }

            if (!msgs.length) {
                list.add_child(new St.Label({
                    text: mailApplet
                        ? (this._mailOnlyUnread ? 'Nenhuma mensagem não lida' : 'Nenhuma mensagem recente')
                        : 'Ative o applet E-mail para sincronizar Contas Online',
                    style_class: 'casa-state',
                }));
                return;
            }

            const palette = ['#e5584c', '#e08a3c', '#c9a227', '#4fa86b', '#3a9bb5', '#5d7bd6', '#9a62c9', '#c9568e'];
            for (const m of msgs.slice(0, 6)) {
                const sender = m.from?.name || m.from?.address || 'Remetente';
                let h = 0;
                for (const ch of sender) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
                const color = palette[h % palette.length];
                const initial = sender.trim().charAt(0).toUpperCase() || '?';

                const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
                const av = new St.Bin({
                    width: 28,
                    height: 28,
                    y_align: Clutter.ActorAlign.CENTER,
                    opacity: m._unread ? 255 : 135,
                    style: `background-color: ${color}; border-radius: 99px;`,
                    child: new St.Label({text: initial, style: 'color: #fff; font-weight: 700; font-size: 0.85em;', x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}),
                });
                row.add_child(av);

                const col = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    style_class: 'sd-sp-mail-col',
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                const senderLbl = new St.Label({
                    text: sender,
                    style_class: m._unread ? 'agenda-title' : 'casa-state',
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                });
                senderLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                const subjLbl = new St.Label({
                    text: m.subject || '(sem assunto)',
                    style_class: 'agenda-when',
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                });
                subjLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                col.add_child(senderLbl);
                col.add_child(subjLbl);
                row.add_child(col);
                if (m._unread)
                    row.add_child(new St.Widget({style_class: 'sd-sp-mail-dot', y_align: Clutter.ActorAlign.CENTER}));

                const btn = new St.Button({
                    style_class: `sd-sp-mail-row${m._unread ? ' sd-sp-mail-unread' : ''}`,
                    can_focus: true,
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                    child: row,
                });
                btn.connect('clicked', () => {
                    if (!this._pinned) this.close();
                    try {
                        const app = Gio.AppInfo.get_default_for_uri_scheme('mailto');
                        if (app) app.launch([], global.create_app_launch_context(0, -1));
                    } catch (_e) {}
                });
                list.add_child(btn);
            }
        };

        // Botões no cabeçalho do cartão (Sidebar, Widgets do Desktop e Stacks): Recarregar + Apenas não lidos
        const hdr = card.get_first_child();
        if (hdr) {
            const insertIdx = Math.min(2, hdr.get_n_children());
            const unreadBtn = new St.Button({
                style_class: `button sd-card-ico-btn sd-dw-hdr-btn${this._mailOnlyUnread ? ' sd-card-ico-btn-on' : ''}`,
                reactive: true,
                can_focus: true,
                accessible_name: 'Filtrar apenas não lidos',
                child: new St.Icon({icon_name: 'mail-unread-symbolic', icon_size: 13}),
            });
            unreadBtn.connect('clicked', () => {
                this._mailOnlyUnread = !this._mailOnlyUnread;
                if (this._mailOnlyUnread)
                    unreadBtn.add_style_class_name('sd-card-ico-btn-on');
                else
                    unreadBtn.remove_style_class_name('sd-card-ico-btn-on');
                renderList();
            });

            const refreshBtn = new St.Button({
                style_class: 'button sd-card-ico-btn sd-dw-hdr-btn',
                reactive: true,
                can_focus: true,
                accessible_name: 'Atualizar e-mails',
                child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 13}),
            });
            refreshBtn.connect('clicked', () => {
                mailApplet?.refresh?.(true);
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 900, () => {
                    if (!this._destroyed && list.get_stage())
                        renderList();
                    return GLib.SOURCE_REMOVE;
                });
            });

            hdr.insert_child_at_index(refreshBtn, insertIdx);
            hdr.insert_child_at_index(unreadBtn, insertIdx + 1);
        }

        renderList();
    }

    _cardWhatsapp() {
        const card = this._section('whatsapp');
        const btn = new St.Button({
            label: 'Abrir WhatsApp',
            style_class: 'button casa-pill casa-pill-on',
            can_focus: true,
            x_expand: true,
        });
        btn.connect('clicked', () => {
            if (!this._pinned) this.close();
            const wa = this._manager?.applets?.find(a => a.appletId === 'whatsapp');
            if (wa?.menu) wa.menu.toggle();
            else Gio.AppInfo.launch_default_for_uri('https://web.whatsapp.com', null);
        });
        card.add_child(btn);
    }

    _cardVpnDns() {
        const card = this._section('vpndns');
        const lbl = new St.Label({text: 'Verificando VPN e DNS…', style_class: 'casa-state'});
        card.add_child(lbl);
        Promise.all([
            runCmdAsync(['nmcli', '-t', '-f', 'NAME,TYPE,STATE', 'con', 'show', '--active']).catch(() => ''),
            runCmdAsync(['resolvectl', 'dns']).catch(() => ''),
        ]).then(([nm, dns]) => {
            if (this._destroyed || !lbl.get_stage()) return;
            const vpns = nm.split('\n').filter(l => /vpn|wireguard|tun/i.test(l)).map(l => l.split(':')[0]);
            const dnsIps = [...new Set((dns.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? []))].slice(0, 3);
            lbl.text = `VPN: ${vpns.length ? vpns.join(', ') : 'Nenhuma ativa'}\nDNS: ${dnsIps.length ? dnsIps.join(', ') : 'Padrão'}`;
        });
    }

    _cardSession() {
        const card = this._section('session');
        const row = new St.BoxLayout({style_class: 'uw-grid-row', x_expand: true});
        for (const [icon, tip, cmd] of [
            ['system-lock-screen-symbolic', 'Bloquear', ['loginctl', 'lock-session']],
            ['weather-clear-night-symbolic', 'Suspender', ['systemctl', 'suspend']],
            ['system-reboot-symbolic', 'Reiniciar', ['gnome-session-quit', '--reboot']],
            ['system-shutdown-symbolic', 'Desligar', ['gnome-session-quit', '--power-off']],
        ]) {
            const b = new St.Button({
                style_class: 'button casa-pill',
                can_focus: true,
                x_expand: true,
                child: new St.Icon({icon_name: icon, icon_size: 16}),
            });
            b.connect('clicked', () => {
                if (!this._pinned) this.close();
                runCmdAsync(cmd).catch(() => {});
            });
            row.add_child(b);
        }
        card.add_child(row);
    }

    _addSliderRow(parent, iconName, label, initVal, onChange) {
        const box = new St.BoxLayout({style_class: 'sd-sp-slider-row', x_expand: true});
        box.add_child(new St.Icon({icon_name: iconName, icon_size: 16}));
        if (label)
            box.add_child(new St.Label({text: label, style_class: 'sd-sp-slider-lbl', y_align: Clutter.ActorAlign.CENTER}));
        const sl = new Slider.Slider(initVal);
        sl.x_expand = true;
        sl.connect('notify::value', () => onChange(sl.value));
        box.add_child(sl);
        parent.add_child(box);
        return sl;
    }

    _setDdc(vcp, val) {
        const prev = this._ddcTimers.get(vcp);
        if (prev) GLib.source_remove(prev);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 140, () => {
            this._ddcTimers.delete(vcp);
            if (!this._destroyed) {
                runCmdAsync(['ddcutil', 'setvcp', '--display', '1',
                    `0x${vcp.toString(16)}`, String(val)]).catch(() => {});
            }
            return GLib.SOURCE_REMOVE;
        });
        this._ddcTimers.set(vcp, id);
    }

    async _readDdc(vcp) {
        try {
            const out = await runCmdAsync(['ddcutil', 'getvcp', '--brief', '--display', '1', `0x${vcp.toString(16)}`]);
            const m = out.match(/C\s+(\d+)\s+(\d+)/);
            if (m) return Math.max(0, Math.min(100, Number(m[1])));
        } catch (_e) {}
        return null;
    }

    async _getPowerProfile() {
        try {
            const res = await new Promise((resolve, reject) => {
                Gio.DBus.system.call(
                    'org.freedesktop.UPower.PowerProfiles', '/org/freedesktop/UPower/PowerProfiles',
                    'org.freedesktop.DBus.Properties', 'Get',
                    new GLib.Variant('(ss)', ['org.freedesktop.UPower.PowerProfiles', 'ActiveProfile']),
                    null, Gio.DBusCallFlags.NONE, 2000, null,
                    (conn, r) => { try { resolve(conn.call_finish(r)); } catch (e) { reject(e); } });
            });
            return res.deepUnpack()[0].deepUnpack();
        } catch (_e) { return null; }
    }

    _setPowerProfile(profile) {
        Gio.DBus.system.call(
            'org.freedesktop.UPower.PowerProfiles', '/org/freedesktop/UPower/PowerProfiles',
            'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', ['org.freedesktop.UPower.PowerProfiles', 'ActiveProfile',
                new GLib.Variant('s', profile)]),
            null, Gio.DBusCallFlags.NONE, 2000, null, null);
    }

    destroy() {
        this._destroyed = true;
        this._syncModal();
        this._cancelDrag();
        this._weekFallback?.destroy?.();
        this._weekFallback = null;
        this._ha?.destroy?.();
        this._ha = null;
        this._stopLiveTick();
        for (const id of [this._clockId, this._saveNoteId, this._pomoId]) {
            if (id) GLib.source_remove(id);
        }
        this._clockId = this._saveNoteId = this._pomoId = 0;
        for (const id of this._ddcTimers.values())
            GLib.source_remove(id);
        this._ddcTimers.clear();
        if (this._keybound) {
            try { Main.wm.removeKeybinding('side-panel-shortcut'); } catch (_e) {}
            this._keybound = false;
        }
        this._destroyCornerBarrier();
        if (this._edgeTrigger) {
            try { Main.layoutManager.removeChrome(this._edgeTrigger); } catch (_e) {}
            this._edgeTrigger.destroy();
            this._edgeTrigger = null;
        }
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { global.stage.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        this._blur?.destroy();
        this._blur = null;
        if (this._panel) {
            try { Main.layoutManager.removeChrome(this._panel); } catch (_e) {}
            this._panel.destroy();
            this._panel = null;
        }
        this._btn?.destroy();
        this._btn = null;
        stopStudyWorkBackground();
    }
}
