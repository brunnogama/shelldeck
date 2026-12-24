// Command Palette Universal (Super+K) — estilo Raycast minimalista em gnome-blur:
// Apps, janelas abertas, calculadora/conversor seguro, busca em Notas/Tarefas/Snippets/Clipboard,
// comandos rápidos do ShellDeck/Galaxy e perguntas diretas ao Gemini (? ...).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {getJson} from './http.js';
import {getNotesFile, getTasksFile, getWorkspaceProfile} from './profilesStore.js';

const DEC = new TextDecoder();

// Avaliador matemático seguro (recursive descent — ZERO eval/Function)
function evalSafeMath(expr) {
    const tokens = expr.replace(/,/g, '.').match(/\d+(?:\.\d+)?|[+\-*/^()]/g);
    if (!tokens || tokens.join('') !== expr.replace(/,/g, '.').replace(/\s+/g, ''))
        return null;
    let pos = 0;
    const peek = () => tokens[pos];
    const eat = () => tokens[pos++];

    const parsePrimary = () => {
        const t = peek();
        if (t === '(') {
            eat();
            const v = parseAdd();
            if (eat() !== ')') throw new Error('paren');
            return v;
        }
        if (t === '-' || t === '+') {
            eat();
            const v = parsePrimary();
            return t === '-' ? -v : v;
        }
        const n = Number(eat());
        if (!Number.isFinite(n)) throw new Error('num');
        return n;
    };
    const parsePow = () => {
        let v = parsePrimary();
        while (peek() === '^') { eat(); v = Math.pow(v, parsePrimary()); }
        return v;
    };
    const parseMul = () => {
        let v = parsePow();
        while (peek() === '*' || peek() === '/') {
            const op = eat();
            const r = parsePow();
            v = op === '*' ? v * r : v / r;
        }
        return v;
    };
    const parseAdd = () => {
        let v = parseMul();
        while (peek() === '+' || peek() === '-') {
            const op = eat();
            const r = parseMul();
            v = op === '+' ? v + r : v - r;
        }
        return v;
    };
    try {
        const res = parseAdd();
        if (pos !== tokens.length || !Number.isFinite(res))
            return null;
        return res;
    } catch (_e) {
        return null;
    }
}

function readSmallText(path) {
    try {
        if (!path || !GLib.file_test(path, GLib.FileTest.IS_REGULAR))
            return '';
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? DEC.decode(bytes) : '';
    } catch (_e) {
        return '';
    }
}

export class CommandPaletteController {
    constructor(settings, openPrefs) {
        this._settings = settings;
        this._openPrefs = openPrefs;
        this._destroyed = false;
        this._keybound = false;

        this._wrap = null;
        this._blur = null;
        this._grab = null;
        this._capId = 0;
        this._entry = null;
        this._list = null;
        this._results = [];
        this._selIdx = 0;

        this._rates = {USD: 5.75, EUR: 6.20, GBP: 7.25}; // fallback offline
        this._ratesAt = 0;
    }

    enable() {
        this._destroyed = false;
        this._bindKey();
        this._settings.connectObject(
            'changed::palette-enabled', () => this._bindKey(),
            'changed::palette-shortcut', () => this._bindKey(),
            this
        );
    }

    _unbindKey() {
        if (this._keybound) {
            try { Main.wm.removeKeybinding('palette-shortcut'); } catch (_e) {}
            this._keybound = false;
        }
    }

    _bindKey() {
        this._unbindKey();
        if (this._destroyed || !this._settings.get_boolean('palette-enabled'))
            return;
        try {
            Main.wm.addKeybinding(
                'palette-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this.toggle()
            );
            this._keybound = true;
        } catch (e) {
            console.error(`[meny] palette keybinding: ${e.message}`);
        }
    }

    toggle() {
        if (this._wrap) this.close();
        else this.open();
    }

    _refreshRates() {
        if (Date.now() - this._ratesAt < 6 * 3600 * 1000)
            return;
        this._ratesAt = Date.now();
        getJson('https://open.er-api.com/v6/latest/BRL').then(d => {
            const r = d?.rates;
            if (!r) return;
            if (r.USD > 0) this._rates.USD = 1 / r.USD;
            if (r.EUR > 0) this._rates.EUR = 1 / r.EUR;
            if (r.GBP > 0) this._rates.GBP = 1 / r.GBP;
        }).catch(() => {});
    }

    open() {
        if (this._destroyed || this._wrap || Main.sessionMode.isLocked) return;
        this._refreshRates();
        this._loadSearchCache();

        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-palette',
            reactive: true,
        });

        const top = new St.BoxLayout({x_expand: true, style_class: 'sd-palette-top'});
        top.add_child(new St.Icon({icon_name: 'system-search-symbolic', icon_size: 18, y_align: Clutter.ActorAlign.CENTER}));
        const entry = new St.Entry({
            hint_text: 'Buscar apps, janelas, notas, contas (150 usd), > comandos ou ? Gemini…',
            style_class: 'sd-palette-entry',
            x_expand: true,
            can_focus: true,
            reactive: true,
        });
        entry.clutter_text.editable = true;
        entry.clutter_text.selectable = true;
        top.add_child(entry);
        wrap.add_child(top);

        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            style_class: 'sd-palette-scroll',
        });
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-palette-list'});
        scroll.set_child(list);
        wrap.add_child(scroll);

        wrap.add_child(new St.Label({
            text: '↑↓ navegar · Enter executar · ? perguntar ao Gemini · > ações rápidas · Esc fechar',
            style_class: 'sd-palette-foot',
        }));

        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;
        this._entry = entry;
        this._list = list;
        this._selIdx = 0;

        const mon = Main.layoutManager.primaryMonitor;
        const w = 580;
        wrap.width = w;
        const x = mon ? Math.round(mon.x + (mon.width - w) / 2) : 400;
        const y = mon ? Math.round(mon.y + Math.max(84, mon.height * 0.16)) : 140;
        wrap.set_position(x, y);

        try {
            this._blur = new RoundedBlur(wrap, 22, {blurRadius: 30, brightness: 0.88});
        } catch (_e) {}
        const syncBlur = () => {
            if (!wrap.get_stage()) return;
            const [bx, by] = wrap.get_position();
            const [bw, bh] = wrap.get_size();
            if (bw > 0 && bh > 0) this._blur?.layout(bx, by, bw, bh);
        };
        wrap.connect('notify::allocation', syncBlur);

        wrap.set({opacity: 0, scale_x: 0.96, scale_y: 0.96});
        wrap.set_pivot_point(0.5, 0.2);
        wrap.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 160,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: syncBlur,
        });

        try {
            this._grab = Main.pushModal(wrap, {actionMode: Shell.ActionMode.POPUP});
        } catch (_e) {
            this._grab = null;
        }
        if (!this._grab) {
            this.close();
            return;
        }
        entry.grab_key_focus();
        global.stage.set_key_focus(entry.clutter_text);

        entry.clutter_text.connect('text-changed', () => {
            this._selIdx = 0;
            if (this._searchTimerId) {
                GLib.source_remove(this._searchTimerId);
                this._searchTimerId = 0;
            }
            this._searchTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 90, () => {
                this._searchTimerId = 0;
                if (!this._destroyed && this._entry) {
                    this._renderResults(this._entry.get_text());
                    syncBlur();
                }
                return GLib.SOURCE_REMOVE;
            });
        });
        entry.clutter_text.connect('activate', () => this._runSelected());

        this._capId = wrap.connect('captured-event', (_a, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.KEY_PRESS) {
                const sym = ev.get_key_symbol();
                if (sym === Clutter.KEY_Escape) {
                    this.close();
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Down && this._results.length) {
                    this._selIdx = (this._selIdx + 1) % this._results.length;
                    this._highlightSelected();
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Up && this._results.length) {
                    this._selIdx = (this._selIdx - 1 + this._results.length) % this._results.length;
                    this._highlightSelected();
                    return Clutter.EVENT_STOP;
                }
            }
            if (t === Clutter.EventType.BUTTON_PRESS) {
                const [mx, my] = ev.get_coords();
                const [px, py] = wrap.get_transformed_position();
                const [pw, ph] = wrap.get_transformed_size();
                if (mx < px || mx > px + pw || my < py || my > py + ph) {
                    this.close();
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._renderResults('');
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => { syncBlur(); return GLib.SOURCE_REMOVE; });
    }

    close() {
        if (this._searchTimerId) {
            GLib.source_remove(this._searchTimerId);
            this._searchTimerId = 0;
        }
        this._searchCache = null;
        if (this._capId && this._wrap) {
            try { this._wrap.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        if (this._grab) {
            try { Main.popModal(this._grab); } catch (_e) {}
            this._grab = null;
        }
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
        this._entry = null;
        this._list = null;
        this._results = [];
    }

    _loadSearchCache() {
        const prof = getWorkspaceProfile(this._settings);
        const tasksLines = readSmallText(getTasksFile(this._settings, prof)?.get_path?.()).split('\n');
        const notesLines = readSmallText(getNotesFile(this._settings, prof)?.get_path?.()).split('\n');
        let snips = [];
        try {
            const snipsPath = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny', 'snippets.json']);
            const parsed = JSON.parse(readSmallText(snipsPath) || '[]');
            if (Array.isArray(parsed)) {
                snips = parsed
                    .filter(s => s && typeof s === 'object')
                    .map(s => ({
                        label: typeof s.label === 'string' ? s.label : '',
                        text: typeof s.text === 'string' ? s.text : '',
                    }))
                    .filter(s => s.label || s.text);
            }
        } catch (_e) {}
        this._searchCache = {prof, tasksLines, notesLines, snips};
    }

    _evalQuery(raw) {
        const q = raw.trim();
        // 1) Porcentagem: "18% de 420"
        const pctM = /^(\d+(?:[.,]\d+)?)\s*%\s*(?:de|of)\s*(\d+(?:[.,]\d+)?)$/i.exec(q);
        if (pctM) {
            const p = Number(pctM[1].replace(',', '.'));
            const b = Number(pctM[2].replace(',', '.'));
            const v = (p / 100) * b;
            return {title: `= ${v.toLocaleString('pt-BR', {maximumFractionDigits: 2})}`, sub: `${p}% de ${b} · Enter copia`, copy: String(Number(v.toFixed(2)))};
        }
        // 2) Moedas: "150 usd", "50 eur", "200 brl em usd"
        const curM = /^(\d+(?:[.,]\d+)?)\s*(usd|eur|gbp|dolar|dólar|euro)\b/i.exec(q);
        if (curM) {
            const val = Number(curM[1].replace(',', '.'));
            const code = curM[2].toLowerCase().startsWith('eur') ? 'EUR'
                : (curM[2].toLowerCase() === 'gbp' ? 'GBP' : 'USD');
            const brl = val * (this._rates[code] ?? 5.75);
            const fmt = `R$ ${brl.toLocaleString('pt-BR', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
            return {title: fmt, sub: `${val} ${code} (cotação aprox. ${this._rates[code].toFixed(2)}) · Enter copia`, copy: fmt};
        }
        // 3) Unidades: km/mi, kg/lb, c/f
        const unitM = /^(-?\d+(?:[.,]\d+)?)\s*(km|mi|kg|lb|c|f)\s*(?:em|to|para|->)?\s*(km|mi|kg|lb|c|f)?$/i.exec(q);
        if (unitM) {
            const val = Number(unitM[1].replace(',', '.'));
            const u = unitM[2].toLowerCase();
            let out = null, label = '';
            if (u === 'km') { out = val * 0.621371; label = `${out.toFixed(2)} mi`; }
            else if (u === 'mi') { out = val / 0.621371; label = `${out.toFixed(2)} km`; }
            else if (u === 'kg') { out = val * 2.20462; label = `${out.toFixed(2)} lb`; }
            else if (u === 'lb') { out = val / 2.20462; label = `${out.toFixed(2)} kg`; }
            else if (u === 'c') { out = (val * 9) / 5 + 32; label = `${out.toFixed(1)} °F`; }
            else if (u === 'f') { out = ((val - 32) * 5) / 9; label = `${out.toFixed(1)} °C`; }
            if (out !== null)
                return {title: `= ${label}`, sub: `Conversão de ${val} ${u.toUpperCase()} · Enter copia`, copy: label};
        }
        // 4) Matemática segura: "25 * 14 + 8"
        if (/[+\-*/^]/.test(q) && /\d/.test(q)) {
            const v = evalSafeMath(q);
            if (v !== null) {
                const str = Number.isInteger(v) ? String(v) : Number(v.toFixed(4)).toString();
                return {title: `= ${Number(str).toLocaleString('pt-BR', {maximumFractionDigits: 4})}`, sub: `${q} · Enter copia`, copy: str};
            }
        }
        return null;
    }

    _builtInActions() {
        const sd = global._shelldeck;
        const hub = sd?.galaxy;
        return [
            {title: 'Captura Inteligente (Print + OCR + Pin)', sub: 'Recortar tela, extrair texto ou enviar ao Gemini', icon: 'camera-photo-symbolic', kw: 'print captura ocr screenshot pin', run: () => sd?.smartPrint?.start?.()},
            {title: 'Perguntar ao Gemini', sub: 'Abrir assistente IA minimalista', icon: 'starred-symbolic', kw: 'gemini ia pergunta ai', run: () => sd?.gemini?.open?.()},
            {title: hub?.state?.focusActive ? 'Desativar Modo Foco Ecossistema' : 'Ativar Modo Foco Ecossistema', sub: 'DND no S26 + Watch e ANC nos Buds', icon: 'notifications-disabled-symbolic', kw: 'foco dnd nao perturbe galaxy', run: () => hub?.setEcosystemFocus?.(!hub.state.focusActive, 'manual')},
            {title: 'Galaxy S26 Ultra · Modo DeX', sub: 'Abrir display virtual do S26 no monitor', icon: 'video-display-symbolic', kw: 'dex s26 galaxy celular', run: () => hub?.launchDex?.()},
            {title: 'Galaxy S26 Ultra · Webcam 4K', sub: 'Ligar ou parar a câmera do S26 como webcam', icon: 'camera-video-symbolic', kw: 'webcam camera s26 reuniao', run: () => hub?.toggleWebcam?.()},
            {title: 'Galaxy Buds 4 Pro · Puxar / Devolver', sub: 'Alternar conexão Bluetooth dos Buds com o PC', icon: 'audio-headphones-symbolic', kw: 'buds fone bluetooth puxar', run: () => hub?.toggleBudsConnection?.()},
            {title: 'Galaxy Buds 4 Pro · Cancelamento de Ruído (ANC)', sub: 'Ativar ANC nos Buds', icon: 'audio-headphones-symbolic', kw: 'buds anc ruido cancelamento', run: () => hub?.setBudsAnc?.('anc')},
            {title: 'Galaxy Buds 4 Pro · Som Ambiente', sub: 'Ativar modo ambiente nos Buds', icon: 'audio-volume-high-symbolic', kw: 'buds ambiente transparencia', run: () => hub?.setBudsAnc?.('ambient')},
            {title: 'Prateleira de Arquivos (Drop Shelf)', sub: 'Abrir ou fechar a bandeja flutuante de arraste', icon: 'folder-documents-symbolic', kw: 'shelf prateleira yoink drop arquivos', run: () => sd?.dropShelf?.toggle?.()},
            {title: 'Resumo do Dia (Morning Brief)', sub: 'Mostrar clima, agenda, tarefas e baterias', icon: 'weather-few-clouds-symbolic', kw: 'resumo brief dia manha', run: () => sd?.morningBrief?.show?.(true)},
            {title: 'Menu Radial sob o Cursor', sub: 'Abrir anel rápido de ações', icon: 'view-grid-symbolic', kw: 'radial menu cursor anel', run: () => sd?.radialMenu?.open?.()},
            {title: 'Painel Lateral', sub: 'Abrir ou fechar o painel direito', icon: 'sidebar-show-right-symbolic', kw: 'painel lateral sidebar', run: () => sd?.toggleSidePanel?.()},
            {title: 'Configurações do ShellDeck', sub: 'Abrir janela de preferências', icon: 'preferences-system-symbolic', kw: 'configuracoes prefs ajustes', run: () => this._openPrefs?.()},
            {title: 'Bloquear computador', sub: 'Travar tela imediatamente', icon: 'system-lock-screen-symbolic', kw: 'bloquear lock travar', run: () => { try { Main.screenShield.lock(true); } catch (_e) {} }},
        ];
    }

    _buildResults(raw) {
        const q = raw.trim();
        const items = [];

        // 1) Pergunta direta ao Gemini com "?"
        if (q.startsWith('?')) {
            const prompt = q.slice(1).trim();
            items.push({
                icon: 'starred-symbolic',
                title: prompt ? `Perguntar ao Gemini: "${prompt}"` : 'Digite sua pergunta para o Gemini…',
                sub: 'Responde na cápsula minimalista do Gemini',
                run: () => global._shelldeck?.gemini?.askDirect?.(prompt),
            });
            return items;
        }

        // 2) Calculadora / Conversor instantâneo
        if (q.length >= 3) {
            const calc = this._evalQuery(q);
            if (calc) {
                items.push({
                    icon: 'accessories-calculator-symbolic',
                    title: calc.title,
                    sub: calc.sub,
                    run: () => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, calc.copy);
                        Main.notify('Copiado', calc.title);
                    },
                });
            }
        }

        const cmdOnly = q.startsWith('>');
        const needle = (cmdOnly ? q.slice(1) : q).trim().toLowerCase();

        // 3) Comandos rápidos do ShellDeck / Galaxy
        for (const a of this._builtInActions()) {
            const hay = `${a.title} ${a.sub} ${a.kw}`.toLowerCase();
            if (!needle || hay.includes(needle))
                items.push(a);
        }
        if (cmdOnly)
            return items.slice(0, 10);

        if (!needle)
            return items.slice(0, 8);

        // 4) Janelas abertas (pular instantaneamente!)
        try {
            const wins = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null);
            for (const w of wins) {
                const title = w.get_title() || '';
                const cls = w.get_wm_class() || '';
                if (`${title} ${cls}`.toLowerCase().includes(needle)) {
                    items.push({
                        icon: 'focus-windows-symbolic',
                        title: title.slice(0, 52) || cls,
                        sub: `Janela aberta · ${cls}`,
                        run: () => {
                            w.get_workspace()?.activate(global.get_current_time());
                            Main.activateWindow(w);
                        },
                    });
                }
            }
        } catch (_e) {}

        // 5) Aplicativos instalados
        try {
            const apps = Shell.AppSystem.get_default().get_installed();
            let appCount = 0;
            for (const info of apps) {
                if (!info.should_show()) continue;
                const name = info.get_name() || '';
                const desc = info.get_description() || '';
                if (`${name} ${desc}`.toLowerCase().includes(needle)) {
                    items.push({
                        gicon: info.get_icon(),
                        title: name,
                        sub: desc.slice(0, 60) || 'Aplicativo',
                        run: () => {
                            try { info.launch([], global.create_app_launch_context(0, -1)); } catch (_e) {}
                        },
                    });
                    if (++appCount >= 5) break;
                }
            }
        } catch (_e) {}

        // 6) Busca nas Notas, Tarefas e Snippets do perfil atual (via cache da abertura)
        if (needle.length >= 2) {
            const cache = this._searchCache ?? (this._loadSearchCache(), this._searchCache);
            const prof = cache.prof;
            for (const line of cache.tasksLines) {
                if (line.toLowerCase().includes(needle)) {
                    const clean = line.replace(/^\s*[-*]\s+\[[ xX]\]\s+/, '').trim();
                    items.push({
                        icon: 'checkbox-checked-symbolic',
                        title: clean.slice(0, 56),
                        sub: `Tarefa (${prof}) · Enter copia`,
                        run: () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, clean),
                    });
                    break;
                }
            }
            for (const line of cache.notesLines) {
                if (line.trim() && line.toLowerCase().includes(needle)) {
                    const clean = line.trim();
                    items.push({
                        icon: 'document-edit-symbolic',
                        title: clean.slice(0, 56),
                        sub: `Nota (${prof}) · Enter copia`,
                        run: () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, clean),
                    });
                    break;
                }
            }
            for (const s of cache.snips) {
                if (`${s.label} ${s.text}`.toLowerCase().includes(needle)) {
                    items.push({
                        icon: 'utilities-terminal-symbolic',
                        title: s.label || s.text.slice(0, 48),
                        sub: 'Snippet · Enter copia',
                        run: () => {
                            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, s.text);
                            Main.notify('Snippet copiado', s.label || '');
                        },
                    });
                    break;
                }
            }
        }

        // 7) Gemini somente com prefixo "?" explícito (evita enviar tokens/senhas coladas por engano)
        if (!items.length && q.length >= 3) {
            items.push({
                icon: 'starred-symbolic',
                title: 'Nenhum resultado local',
                sub: 'Use "?" no início para perguntar ao Gemini com segurança',
                run: () => {},
            });
        }

        return items.slice(0, 10);
    }

    _renderResults(query) {
        if (!this._list) return;
        this._list.destroy_all_children();
        this._results = this._buildResults(query);
        this._rowBtns = [];

        this._results.forEach((it, idx) => {
            const row = new St.BoxLayout({style_class: 'sd-palette-row-inner', x_expand: true});
            const ic = it.gicon
                ? new St.Icon({gicon: it.gicon, icon_size: 20, y_align: Clutter.ActorAlign.CENTER})
                : new St.Icon({icon_name: it.icon || 'system-run-symbolic', icon_size: 18, y_align: Clutter.ActorAlign.CENTER});
            row.add_child(ic);
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const tLbl = new St.Label({text: it.title, style_class: 'sd-palette-item-title'});
            tLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const sLbl = new St.Label({text: it.sub || '', style_class: 'sd-palette-item-sub'});
            sLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(tLbl);
            col.add_child(sLbl);
            row.add_child(col);

            const b = new St.Button({
                style_class: idx === this._selIdx ? 'button sd-palette-row sd-palette-row-on' : 'button sd-palette-row',
                can_focus: true,
                x_expand: true,
                child: row,
            });
            b.connect('clicked', () => {
                this._selIdx = idx;
                this._runSelected();
            });
            this._list.add_child(b);
            this._rowBtns.push(b);
        });
    }

    _highlightSelected() {
        for (let i = 0; i < (this._rowBtns?.length ?? 0); i++) {
            if (i === this._selIdx)
                this._rowBtns[i].add_style_class_name('sd-palette-row-on');
            else
                this._rowBtns[i].remove_style_class_name('sd-palette-row-on');
        }
    }

    _runSelected() {
        const chosen = this._results[this._selIdx];
        this.close();
        if (chosen?.run) {
            try { chosen.run(); } catch (e) { console.error(`[meny] palette action: ${e.message}`); }
        }
    }

    destroy() {
        this._destroyed = true;
        this._unbindKey();
        this.close();
        try { this._settings?.disconnectObject(this); } catch (_e) {}
    }
}
