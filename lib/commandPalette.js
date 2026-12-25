// Launcher Spotlight & Command Palette Universal (Super / Super+K) — Control Center Glass:
// Incorpora nativamente o Super Launcher (tecla Super sem abrir Overview), com:
// - Busca inteligente de Apps (ordenada por Shell.AppUsage + Shell.AppSystem.search),
// - Janelas abertas (com badge de workspace),
// - Calculadora segura, conversor de moedas bidirecional, unidades e fusos horários,
// - Snippets com variáveis ({data}, {hora}, {iso}, {clipboard}) via prefixo ";",
// - Emojis e Símbolos buscáveis em português via prefixo ":",
// - Notas, Tarefas, ações rápidas do ShellDeck/Galaxy e perguntas diretas ao Gemini ("? ...").
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {getJson} from './http.js';
import {getNotesFile, getTasksFile, getWorkspaceProfile} from './profilesStore.js';

const DEC = new TextDecoder();
const A11Y_SCHEMA = 'org.gnome.desktop.a11y.keyboard';
const STICKY_KEYS_ENABLE = 'stickykeys-enable';

// Fusos horários comuns (offset padrão em horas relativo a UTC)
const TZ_MAP = {
    utc: {off: 0, label: 'UTC'},
    gmt: {off: 0, label: 'GMT'},
    brt: {off: -3, label: 'Brasília (BRT)'},
    brasilia: {off: -3, label: 'Brasília'},
    sp: {off: -3, label: 'São Paulo'},
    est: {off: -5, label: 'Nova York (EST)'},
    edt: {off: -4, label: 'Nova York (EDT)'},
    ny: {off: -5, label: 'Nova York'},
    nyc: {off: -5, label: 'Nova York'},
    pst: {off: -8, label: 'Califórnia (PST)'},
    pdt: {off: -7, label: 'Califórnia (PDT)'},
    sf: {off: -8, label: 'San Francisco'},
    la: {off: -8, label: 'Los Angeles'},
    cst: {off: -6, label: 'Chicago (CST)'},
    cet: {off: 1, label: 'Europa Central (CET)'},
    cest: {off: 2, label: 'Europa Central (CEST)'},
    lisboa: {off: 0, label: 'Lisboa'},
    londres: {off: 0, label: 'Londres'},
    london: {off: 0, label: 'Londres'},
    paris: {off: 1, label: 'Paris'},
    berlim: {off: 1, label: 'Berlim'},
    madri: {off: 1, label: 'Madri'},
    dubai: {off: 4, label: 'Dubai'},
    seul: {off: 9, label: 'Seul'},
    seoul: {off: 9, label: 'Seul'},
    tokyo: {off: 9, label: 'Tóquio'},
    toquio: {off: 9, label: 'Tóquio'},
    sydney: {off: 10, label: 'Sydney'},
    arg: {off: -3, label: 'Buenos Aires'},
};

// Catálogo de emojis e símbolos em português + inglês
const EMOJI_CATALOG = [
    ['✅', 'check ok feito pronto concluido tarefa', 'Símbolo'],
    ['❌', 'x erro errado cancelar nao', 'Símbolo'],
    ['⚠️', 'alerta aviso atencao perigo cuidado', 'Símbolo'],
    ['🔥', 'fogo quente top incrivel fire', 'Expressão'],
    ['🚀', 'foguete lancamento deploy rapido rocket', 'Objeto'],
    ['✨', 'brilho magia estrelas novo sparkles', 'Símbolo'],
    ['💡', 'ideia lampada dica insight', 'Objeto'],
    ['🎯', 'alvo foco meta objetivo target', 'Objeto'],
    ['📌', 'pin fixar alfinete marcado', 'Objeto'],
    ['📎', 'clipe anexo arquivo', 'Objeto'],
    ['📝', 'nota anotar texto escrever lapis', 'Objeto'],
    ['📅', 'calendario data agenda evento', 'Objeto'],
    ['⏰', 'relogio alarme tempo prazo', 'Objeto'],
    ['💻', 'notebook computador codigo dev laptop', 'Objeto'],
    ['📱', 'celular telefone galaxy smartphone', 'Objeto'],
    ['🎧', 'fone ouvido musica buds audio', 'Objeto'],
    ['📷', 'camera foto print captura', 'Objeto'],
    ['🔒', 'cadeado senha seguranca privado lock', 'Objeto'],
    ['🔑', 'chave acesso token senha key', 'Objeto'],
    ['⚡', 'raio energia rapido carga eletrico', 'Símbolo'],
    ['❤️', 'coracao amor gostei like heart', 'Expressão'],
    ['👍', 'joinha legal ok curtir aprovar', 'Expressão'],
    ['👏', 'palmas parabens aplausos bravo', 'Expressão'],
    ['🙌', 'comemorar otimo viva maos', 'Expressão'],
    ['🙏', 'obrigado por favor gratidao', 'Expressão'],
    ['😂', 'riso risada rindo kkk haha', 'Expressão'],
    ['😊', 'sorriso feliz simpatico', 'Expressão'],
    ['😎', 'oculos legal estiloso cool', 'Expressão'],
    ['🤔', 'pensando duvida reflexao hmm', 'Expressão'],
    ['😅', 'suor alivio nervoso ufa', 'Expressão'],
    ['🥳', 'festa parabens comemoracao', 'Expressão'],
    ['🎉', 'confete festa celebracao sucesso', 'Expressão'],
    ['☕', 'cafe pausa energia manha coffee', 'Comida'],
    ['🍕', 'pizza comida lanche', 'Comida'],
    ['🍺', 'cerveja chopp happy hour', 'Comida'],
    ['💧', 'agua gota hidratacao', 'Natureza'],
    ['☀️', 'sol dia claro clima calor', 'Natureza'],
    ['🌙', 'lua noite escuro sono', 'Natureza'],
    ['🌧️', 'chuva clima nuvem', 'Natureza'],
    ['🐛', 'bug inseto erro codigo debug', 'Dev'],
    ['🛠️', 'ferramentas config ajuste fix manutencao', 'Dev'],
    ['📦', 'pacote caixa build entrega release', 'Dev'],
    ['🧪', 'teste laboratorio experimento qa', 'Dev'],
    ['📊', 'grafico dados relatorio metrica', 'Dev'],
    ['🔍', 'lupa busca procurar pesquisa', 'Dev'],
    ['💬', 'mensagem chat conversa comentario', 'Comunicação'],
    ['📧', 'email correio carta inbox', 'Comunicação'],
    ['📞', 'telefone ligacao chamada call', 'Comunicação'],
    ['🔇', 'mudo silencio sem som', 'Comunicação'],
    ['🇧🇷', 'brasil bandeira br', 'Bandeira'],
    ['🇺🇸', 'eua estados unidos dolar us', 'Bandeira'],
    ['→', 'seta direita proximo arrow right', 'Símbolo'],
    ['←', 'seta esquerda voltar arrow left', 'Símbolo'],
    ['↑', 'seta cima subir arrow up', 'Símbolo'],
    ['↓', 'seta baixo descer arrow down', 'Símbolo'],
    ['↔', 'seta bidirecional troca', 'Símbolo'],
    ['✓', 'check visto simples', 'Símbolo'],
    ['✗', 'x cruz simples', 'Símbolo'],
    ['•', 'bullet ponto lista marcador', 'Símbolo'],
    ['—', 'travessao traco emdash', 'Símbolo'],
    ['°', 'grau temperatura angulo', 'Símbolo'],
    ['±', 'mais ou menos aproximadamente', 'Símbolo'],
    ['≈', 'aproximadamente quase igual', 'Símbolo'],
    ['≠', 'diferente nao igual', 'Símbolo'],
    ['≤', 'menor ou igual', 'Símbolo'],
    ['≥', 'maior ou igual', 'Símbolo'],
    ['⌘', 'command comando mac tecla', 'Símbolo'],
    ['©', 'copyright direitos autorais', 'Símbolo'],
    ['™', 'trademark marca registrada', 'Símbolo'],
    ['€', 'euro moeda dinheiro', 'Símbolo'],
];

// Snippets padrão úteis quando o usuário ainda não personalizou ~/.local/share/meny/snippets.json
const BUILTIN_SNIPPETS = [
    {label: ';data', text: '{data}', desc: 'Data de hoje (DD/MM/AAAA)'},
    {label: ';hora', text: '{hora}', desc: 'Hora atual (HH:MM)'},
    {label: ';iso', text: '{iso}', desc: 'Data/hora ISO (AAAA-MM-DD HH:MM)'},
    {label: ';ok', text: 'Perfeito, obrigado! Qualquer coisa me avisa.', desc: 'Resposta rápida cordial'},
    {label: ';reuniao', text: 'Estou em reunião agora, te retorno assim que sair.', desc: 'Aviso rápido de reunião'},
];

const CHIPS = [
    ['all', 'Tudo'],
    ['apps', 'Apps'],
    ['wins', 'Janelas'],
    ['snips', 'Snippets'],
    ['emoji', 'Emojis'],
    ['cmds', 'Ações'],
];

function stripAccents(s) {
    return (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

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

function readSmallTextAsync(path, cancellable) {
    return new Promise(resolve => {
        if (!path) { resolve(''); return; }
        try {
            const f = Gio.File.new_for_path(path);
            f.load_contents_async(cancellable, (file, res) => {
                try {
                    const [ok, bytes] = file.load_contents_finish(res);
                    resolve(ok ? DEC.decode(bytes) : '');
                } catch (_e) {
                    resolve('');
                }
            });
        } catch (_e) {
            resolve('');
        }
    });
}

function expandSnippetVars(text, onDone) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const data = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}`;
    const hora = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const iso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${hora}`;
    const base = String(text ?? '')
        .replace(/\{data\}/gi, data)
        .replace(/\{hora\}/gi, hora)
        .replace(/\{iso\}/gi, iso);

    if (!/\{clipboard\}/i.test(base)) {
        onDone(base);
        return;
    }
    try {
        St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_c, clipText) => {
            onDone(base.replace(/\{clipboard\}/gi, () => clipText || ''));
        });
    } catch (_e) {
        onDone(base.replace(/\{clipboard\}/gi, () => ''));
    }
}

export class CommandPaletteController {
    constructor(settings, openPrefs) {
        this._settings = settings;
        this._openPrefs = openPrefs;
        this._destroyed = false;
        this._keybound = false;
        this._superBound = false;
        this._overviewHandlerId = null;
        this._a11ySettings = null;
        this._appSystem = Shell.AppSystem.get_default();
        this._appUsage = Shell.AppUsage.get_default();
        this._apps = [];

        this._wrap = null;
        this._blur = null;
        this._grab = null;
        this._capId = 0;
        this._entry = null;
        this._scroll = null;
        this._list = null;
        this._clearBtn = null;
        this._chipBtns = new Map();
        this._activeChip = 'all';
        this._results = [];
        this._rowBtns = [];
        this._selIdx = 0;
        this._hoverGuardPos = null;
        this._searchTimerId = 0;
        this._blurIdleId = 0;
        this._ioCancellable = null;

        this._rates = {USD: 5.75, EUR: 6.20, GBP: 7.25, JPY: 0.038}; // fallback offline (valor em BRL)
        this._ratesAt = 0;
    }

    enable() {
        this._destroyed = false;
        try {
            this._a11ySettings = new Gio.Settings({schema_id: A11Y_SCHEMA});
        } catch (_e) {
            this._a11ySettings = null;
        }
        this._reloadApps();
        this._appSystem.connectObject('installed-changed', () => this._reloadApps(), this);
        this._bindKey();
        this._bindSuperKey();
        this._settings.connectObject(
            'changed::palette-enabled', () => {
                this._bindKey();
                this._bindSuperKey();
            },
            'changed::palette-shortcut', () => this._bindKey(),
            'changed::palette-super-key', () => this._bindSuperKey(),
            this
        );
    }

    _reloadApps() {
        const apps = [];
        const seen = new Set();
        try {
            for (const info of this._appSystem.get_installed()) {
                try {
                    const id = info.get_id();
                    if (!id || seen.has(id) || !info.should_show())
                        continue;
                    const app = this._appSystem.lookup_app(id);
                    if (!app || seen.has(app.get_id()))
                        continue;
                    seen.add(id);
                    seen.add(app.get_id());
                    apps.push(app);
                } catch (_e) {}
            }
        } catch (_e) {}
        this._apps = apps;
        this._sortApps();
    }

    _sortApps() {
        this._apps.sort((a, b) =>
            this._appUsage.compare(a.get_id(), b.get_id()) ||
            (a.get_name() || '').localeCompare(b.get_name() || ''));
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

    _unbindSuperKey() {
        if (this._superBound) {
            try { global.display.disconnectObject(this); } catch (_e) {}
            this._superBound = false;
        }
        if (this._overviewHandlerId) {
            try {
                if (GObject.signal_handler_is_connected(global.display, this._overviewHandlerId))
                    global.display.unblock_signal_handler(this._overviewHandlerId);
            } catch (_e) {}
            this._overviewHandlerId = null;
        }
        this._restoreOverlayKeyMode();
    }

    _bindSuperKey() {
        this._unbindSuperKey();
        if (this._destroyed ||
            !this._settings.get_boolean('palette-enabled') ||
            !this._settings.get_boolean('palette-super-key'))
            return;
        try {
            // Bloqueia o handler padrão do Overview no overlay-key (mesmo mecanismo do super-launcher)
            const hid = GObject.signal_handler_find(global.display, {signalId: 'overlay-key'});
            if (hid > 0) {
                global.display.block_signal_handler(hid);
                this._overviewHandlerId = hid;
            }
            global.display.connectObject('overlay-key', () => {
                if (this._destroyed || Main.sessionMode.isLocked)
                    return;
                try {
                    if (this._a11ySettings?.get_boolean(STICKY_KEYS_ENABLE)) {
                        Main.overview.toggle();
                        return;
                    }
                } catch (_e) {}
                if (this._wrap)
                    this.close();
                else if (!Main.overview.animationInProgress)
                    this.open();
            }, this);
            this._superBound = true;
        } catch (e) {
            console.error(`[meny] palette super-key: ${e.message}`);
        }
    }

    _restoreOverlayKeyMode() {
        try {
            Main.wm.allowKeybinding('overlay-key',
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
        } catch (_e) {}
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
            if (r.JPY > 0) this._rates.JPY = 1 / r.JPY;
        }).catch(() => {});
    }

    _activeMonitor() {
        const [px, py] = global.get_pointer();
        for (const m of Main.layoutManager.monitors) {
            if (px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    open() {
        if (this._destroyed || this._wrap || Main.sessionMode.isLocked) return;
        if (Main.overview.visibleTarget)
            Main.overview.hide();

        this._sortApps();
        this._refreshRates();
        this._activeChip = 'all';

        // Permite que pressionar Super novamente enquanto o modal está aberto feche o launcher
        if (this._superBound) {
            try { Main.wm.allowKeybinding('overlay-key', Shell.ActionMode.ALL); } catch (_e) {}
        }

        try {
            this._openModalUi();
        } catch (e) {
            console.error(`[meny] palette open: ${e.message}`);
            this.close();
        }
    }

    _openModalUi() {
        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-palette',
            reactive: true,
        });

        // 1) Barra de pesquisa estilo Spotlight Control Center Glass
        const top = new St.BoxLayout({x_expand: true, style_class: 'sd-palette-top'});
        top.add_child(new St.Icon({
            icon_name: 'system-search-symbolic',
            icon_size: 19,
            style_class: 'sd-palette-search-ico',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const entry = new St.Entry({
            hint_text: 'Buscar apps, janelas, contas (150 usd, 14h EST em BRT), ;snippets, :emojis, ? Gemini…',
            style_class: 'sd-palette-entry',
            x_expand: true,
            can_focus: true,
            reactive: true,
        });
        entry.clutter_text.editable = true;
        entry.clutter_text.selectable = true;
        top.add_child(entry);

        const clearBtn = new St.Button({
            style_class: 'button sd-card-ico-btn sd-palette-clear',
            can_focus: false,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Limpar busca',
            child: new St.Icon({icon_name: 'edit-clear-symbolic', icon_size: 13}),
        });
        clearBtn.connect('clicked', () => {
            entry.set_text('');
            entry.grab_key_focus();
        });
        top.add_child(clearBtn);

        top.add_child(new St.Label({
            text: this._superBound ? 'Super' : 'Esc',
            style_class: 'sd-palette-kbd',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        wrap.add_child(top);

        // 2) Chips de categoria Control Center Glass
        const chipRow = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-pill-row sd-palette-chips'});
        chipRow.layout_manager.homogeneous = true;
        this._chipBtns = new Map();
        for (const [id, lbl] of CHIPS) {
            const cb = new St.Button({
                label: lbl,
                style_class: `button sd-cc-pill${id === 'all' ? ' sd-cc-pill-on' : ''}`,
                can_focus: false,
                x_expand: true,
            });
            cb.connect('clicked', () => {
                this._setChip(id);
                entry.grab_key_focus();
            });
            chipRow.add_child(cb);
            this._chipBtns.set(id, cb);
        }
        wrap.add_child(chipRow);

        // 3) Lista com scroll suave
        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style_class: 'sd-palette-scroll meny-thin-scroll',
        });
        const list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-palette-list',
        });
        scroll.set_child(list);
        wrap.add_child(scroll);

        // 4) Rodapé minimalista
        wrap.add_child(new St.Label({
            text: '↑↓ navegar · Enter abrir · Ctrl+1..9 rápido · Tab categorias · ; snippets · : emojis · ? Gemini',
            style_class: 'sd-palette-foot',
        }));

        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;
        this._entry = entry;
        this._scroll = scroll;
        this._list = list;
        this._clearBtn = clearBtn;
        this._selIdx = 0;

        const mon = this._activeMonitor();
        const w = Math.min(640, Math.max(460, (mon?.width ?? 1280) - 80));
        wrap.width = w;
        const x = mon ? Math.round(mon.x + (mon.width - w) / 2) : 360;
        const y = mon ? Math.round(mon.y + Math.max(78, mon.height * 0.14)) : 130;
        wrap.set_position(x, y);

        try {
            this._blur = new RoundedBlur(wrap, 22, {blurRadius: 32, brightness: 0.86});
        } catch (_e) {}
        const syncBlur = () => {
            if (!wrap.get_stage()) return;
            const [bx, by] = wrap.get_position();
            const [bw, bh] = wrap.get_size();
            if (bw > 0 && bh > 0) this._blur?.layout(bx, by, bw, bh);
        };
        wrap.connect('notify::allocation', syncBlur);

        wrap.set({opacity: 0, scale_x: 0.96, scale_y: 0.96});
        wrap.set_pivot_point(0.5, 0.15);
        wrap.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 150,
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

        // Carrega cache de Notas/Tarefas/Snippets de forma 100% assíncrona
        this._loadSearchCacheAsync(() => {
            if (!this._destroyed && this._wrap && this._entry) {
                const q = this._entry.get_text();
                if (q.trim() || this._activeChip === 'snips') {
                    this._renderResults(q);
                    syncBlur();
                }
            }
        });

        entry.clutter_text.connect('text-changed', () => {
            const text = this._entry?.get_text() ?? '';
            if (this._clearBtn)
                this._clearBtn.visible = text.length > 0;
            this._selIdx = 0;
            if (this._searchTimerId) {
                GLib.source_remove(this._searchTimerId);
                this._searchTimerId = 0;
            }
            this._searchTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 65, () => {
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
                const state = ev.get_state();
                if (sym === Clutter.KEY_Escape) {
                    this.close();
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Tab || sym === Clutter.KEY_KP_Tab || sym === Clutter.KEY_ISO_Left_Tab) {
                    const back = sym === Clutter.KEY_ISO_Left_Tab || (state & Clutter.ModifierType.SHIFT_MASK) !== 0;
                    const idx = CHIPS.findIndex(([id]) => id === this._activeChip);
                    const next = (idx + (back ? -1 : 1) + CHIPS.length) % CHIPS.length;
                    this._setChip(CHIPS[next][0]);
                    return Clutter.EVENT_STOP;
                }
                if ((sym === Clutter.KEY_Down || sym === Clutter.KEY_KP_Down) && this._results.length) {
                    this._select((this._selIdx + 1) % this._results.length);
                    return Clutter.EVENT_STOP;
                }
                if ((sym === Clutter.KEY_Up || sym === Clutter.KEY_KP_Up) && this._results.length) {
                    this._select((this._selIdx - 1 + this._results.length) % this._results.length);
                    return Clutter.EVENT_STOP;
                }
                if ((state & Clutter.ModifierType.CONTROL_MASK) !== 0 &&
                    sym >= Clutter.KEY_1 && sym <= Clutter.KEY_9) {
                    const idx = sym - Clutter.KEY_1;
                    if (idx < this._results.length) {
                        this._selIdx = idx;
                        this._runSelected();
                        return Clutter.EVENT_STOP;
                    }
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
        this._blurIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._blurIdleId = 0;
            syncBlur();
            return GLib.SOURCE_REMOVE;
        });
    }

    _setChip(id) {
        this._activeChip = id;
        for (const [k, b] of this._chipBtns) {
            if (k === id) b.add_style_class_name('sd-cc-pill-on');
            else b.remove_style_class_name('sd-cc-pill-on');
        }
        this._selIdx = 0;
        if (this._entry)
            this._renderResults(this._entry.get_text());
    }

    close() {
        if (this._searchTimerId) {
            GLib.source_remove(this._searchTimerId);
            this._searchTimerId = 0;
        }
        if (this._blurIdleId) {
            GLib.source_remove(this._blurIdleId);
            this._blurIdleId = 0;
        }
        try { this._ioCancellable?.cancel(); } catch (_e) {}
        this._ioCancellable = null;
        this._searchCache = null;
        if (this._capId && this._wrap) {
            try { this._wrap.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        if (this._grab) {
            try { Main.popModal(this._grab); } catch (_e) {}
            this._grab = null;
        }
        this._restoreOverlayKeyMode();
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
        this._scroll = null;
        this._list = null;
        this._clearBtn = null;
        this._chipBtns.clear();
        this._results = [];
        this._rowBtns = [];
    }

    _loadSearchCacheAsync(onReady) {
        try { this._ioCancellable?.cancel(); } catch (_e) {}
        const canc = new Gio.Cancellable();
        this._ioCancellable = canc;
        const prof = getWorkspaceProfile(this._settings);
        const tasksPath = getTasksFile(this._settings, prof)?.get_path?.() ?? '';
        const notesPath = getNotesFile(this._settings, prof)?.get_path?.() ?? '';
        const snipsPath = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny', 'snippets.json']);

        Promise.all([
            readSmallTextAsync(tasksPath, canc),
            readSmallTextAsync(notesPath, canc),
            readSmallTextAsync(snipsPath, canc),
        ]).then(([tasksTxt, notesTxt, snipsTxt]) => {
            if (this._destroyed || canc.is_cancelled()) return;
            let snips = [];
            try {
                const parsed = JSON.parse(snipsTxt || '[]');
                if (Array.isArray(parsed)) {
                    snips = parsed
                        .filter(s => s && typeof s === 'object')
                        .map(s => ({
                            label: typeof s.label === 'string' ? s.label : '',
                            text: typeof s.text === 'string' ? s.text : '',
                            desc: typeof s.desc === 'string' ? s.desc : '',
                        }))
                        .filter(s => s.label || s.text);
                }
            } catch (_e) {}
            this._searchCache = {
                prof,
                tasksLines: tasksTxt.split('\n'),
                notesLines: notesTxt.split('\n'),
                snips,
            };
            onReady?.();
        }).catch(() => {});
    }

    _evalQuery(raw) {
        const q = raw.trim();

        // 1) "hora em <cidade>" (fuso horário ao vivo)
        const nowTzM = /^hora\s+(?:em|no|na)\s+([a-zà-ú]+)$/i.exec(q);
        if (nowTzM) {
            const key = stripAccents(nowTzM[1]);
            const tz = TZ_MAP[key];
            if (tz) {
                const now = new Date();
                const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
                const tgt = new Date(utcMs + tz.off * 3600 * 1000);
                const hh = String(tgt.getHours()).padStart(2, '0');
                const mm = String(tgt.getMinutes()).padStart(2, '0');
                const str = `${hh}:${mm}`;
                return {
                    tag: 'FUSO',
                    icon: 'preferences-system-time-symbolic',
                    title: `${str} em ${tz.label}`,
                    sub: `UTC${tz.off >= 0 ? `+${tz.off}` : tz.off} · Enter copia`,
                    copy: str,
                };
            }
        }

        // 2) Conversão de fuso: "14:00 EST em BRT" ou "10h UTC em BRT"
        const tzConvM = /^(\d{1,2})(?:[:h](\d{2}))?\s*([a-zà-ú]+)\s*(?:em|to|para|->)\s*([a-zà-ú]+)$/i.exec(q);
        if (tzConvM) {
            const h = parseInt(tzConvM[1], 10);
            const m = parseInt(tzConvM[2] || '0', 10);
            const from = TZ_MAP[stripAccents(tzConvM[3])];
            const to = TZ_MAP[stripAccents(tzConvM[4])];
            if (from && to && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
                const diff = to.off - from.off;
                let totalMin = h * 60 + m + diff * 60;
                let dayTag = '';
                if (totalMin < 0) { totalMin += 1440; dayTag = ' (dia anterior)'; }
                else if (totalMin >= 1440) { totalMin -= 1440; dayTag = ' (dia seguinte)'; }
                const outH = String(Math.floor(totalMin / 60)).padStart(2, '0');
                const outM = String(totalMin % 60).padStart(2, '0');
                const str = `${outH}:${outM}`;
                return {
                    tag: 'FUSO',
                    icon: 'preferences-system-time-symbolic',
                    title: `= ${str}${dayTag}`,
                    sub: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} ${from.label} → ${to.label} · Enter copia`,
                    copy: str,
                };
            }
        }

        // 3) Porcentagem: "18% de 420"
        const pctM = /^(\d+(?:[.,]\d+)?)\s*%\s*(?:de|of)\s*(\d+(?:[.,]\d+)?)$/i.exec(q);
        if (pctM) {
            const p = Number(pctM[1].replace(',', '.'));
            const b = Number(pctM[2].replace(',', '.'));
            const v = (p / 100) * b;
            return {
                tag: 'CALC',
                icon: 'accessories-calculator-symbolic',
                title: `= ${v.toLocaleString('pt-BR', {maximumFractionDigits: 2})}`,
                sub: `${p}% de ${b} · Enter copia`,
                copy: String(Number(v.toFixed(2))),
            };
        }

        // 4) Moedas bidirecionais: "150 usd", "500 brl em usd", "50 eur em brl"
        const curM = /^(\d+(?:[.,]\d+)?)\s*(brl|reais|real|usd|eur|gbp|jpy|dolar|dólar|euro|libra|iene)\b(?:\s*(?:em|to|para|->)\s*(brl|reais|real|usd|eur|gbp|jpy|dolar|dólar|euro|libra|iene))?$/i.exec(q);
        if (curM) {
            const normCur = s => {
                const t = stripAccents(s || '');
                if (t.startsWith('eur')) return 'EUR';
                if (t === 'gbp' || t.startsWith('libra')) return 'GBP';
                if (t === 'jpy' || t.startsWith('iene')) return 'JPY';
                if (t === 'brl' || t.startsWith('real') || t.startsWith('reais')) return 'BRL';
                return 'USD';
            };
            const val = Number(curM[1].replace(',', '.'));
            const src = normCur(curM[2]);
            const dst = curM[3] ? normCur(curM[3]) : (src === 'BRL' ? 'USD' : 'BRL');
            if (src !== dst) {
                const inBrl = src === 'BRL' ? val : val * (this._rates[src] ?? 5.75);
                const out = dst === 'BRL' ? inBrl : inBrl / (this._rates[dst] ?? 5.75);
                const sym = {BRL: 'R$', USD: 'US$', EUR: '€', GBP: '£', JPY: '¥'}[dst] || dst;
                const fmt = `${sym} ${out.toLocaleString('pt-BR', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
                return {
                    tag: 'MOEDA',
                    icon: 'accessories-calculator-symbolic',
                    title: fmt,
                    sub: `${val} ${src} → ${dst} (cotação aprox.) · Enter copia`,
                    copy: fmt,
                };
            }
        }

        // 5) Unidades: km/mi, kg/lb, c/f, cm/in, m/ft, gb/mb
        const unitM = /^(-?\d+(?:[.,]\d+)?)\s*(km|mi|kg|lb|c|f|cm|in|m|ft|gb|mb)\s*(?:em|to|para|->)?\s*(km|mi|kg|lb|c|f|cm|in|m|ft|gb|mb)?$/i.exec(q);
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
            else if (u === 'cm') { out = val / 2.54; label = `${out.toFixed(2)} in`; }
            else if (u === 'in') { out = val * 2.54; label = `${out.toFixed(2)} cm`; }
            else if (u === 'm') { out = val * 3.28084; label = `${out.toFixed(2)} ft`; }
            else if (u === 'ft') { out = val / 3.28084; label = `${out.toFixed(2)} m`; }
            else if (u === 'gb') { out = val * 1024; label = `${out.toFixed(0)} MB`; }
            else if (u === 'mb') { out = val / 1024; label = `${out.toFixed(2)} GB`; }
            if (out !== null) {
                return {
                    tag: 'UNID',
                    icon: 'accessories-calculator-symbolic',
                    title: `= ${label}`,
                    sub: `Conversão de ${val} ${u.toUpperCase()} · Enter copia`,
                    copy: label,
                };
            }
        }

        // 6) Matemática segura: "25 * 14 + 8"
        if (/[+\-*/^]/.test(q) && /\d/.test(q)) {
            const v = evalSafeMath(q);
            if (v !== null) {
                const str = Number.isInteger(v) ? String(v) : Number(v.toFixed(4)).toString();
                return {
                    tag: 'CALC',
                    icon: 'accessories-calculator-symbolic',
                    title: `= ${Number(str).toLocaleString('pt-BR', {maximumFractionDigits: 4})}`,
                    sub: `${q} · Enter copia`,
                    copy: str,
                };
            }
        }
        return null;
    }

    _builtInActions() {
        const sd = global._shelldeck;
        const hub = sd?.galaxy;
        const dimOn = this._settings.get_boolean('ws-dim-inactive');
        const kcOn = this._settings.get_boolean('keycaster-enabled');
        return [
            {tag: 'AÇÃO', title: 'Captura Inteligente (Print + OCR + Pin)', sub: 'Recortar tela, desenhar, extrair texto ou gravar', icon: 'camera-photo-symbolic', kw: 'print captura ocr screenshot pin gravar', run: () => sd?.smartPrint?.start?.()},
            {tag: 'AÇÃO', title: 'Recortar Região em PiP ao Vivo', sub: 'Seleciona uma área de janela como mini janela flutuante', icon: 'view-fullscreen-symbolic', kw: 'pip recortar janela flutuante clone ao vivo', run: () => sd?.windowPinPip?.startRegionPip?.()},
            {tag: 'AÇÃO', title: 'Fixar / Desfixar Janela Sempre no Topo', sub: 'Mantém a janela atual acima com borda de destaque', icon: 'view-pin-symbolic', kw: 'fixar topo pin always on top janela', run: () => sd?.windowPinPip?.toggleActiveWindowPin?.()},
            {tag: 'AÇÃO', title: 'Abrir / Recolher Gaveta Scratchpad', sub: 'App flutuante sob demanda estilo Quake', icon: 'utilities-terminal-symbolic', kw: 'scratchpad terminal gaveta quake', run: () => sd?.scratchpad?.toggle?.()},
            {tag: 'AÇÃO', title: dimOn ? 'Desativar Focus Dim (HazeOver)' : 'Ativar Focus Dim (HazeOver)', sub: 'Escurece suavemente janelas inativas e segundo monitor', icon: 'display-brightness-symbolic', kw: 'focus dim hazeover escurecer foco cinema', run: () => this._settings.set_boolean('ws-dim-inactive', !dimOn)},
            {tag: 'AÇÃO', title: 'Espelho Rápido de Webcam (Hand Mirror)', sub: 'Bolha ao vivo da câmera + microfone antes da reunião', icon: 'camera-video-symbolic', kw: 'espelho webcam camera reuniao hand mirror call', run: () => sd?.toggleHandMirror?.()},
            {tag: 'AÇÃO', title: kcOn ? 'Desativar Keycaster (Modo Apresentação)' : 'Ativar Keycaster (Modo Apresentação)', sub: 'Mostra atalhos pressionados e cliques na tela', icon: 'input-keyboard-symbolic', kw: 'keycaster teclas apresentacao gravacao cursor', run: () => this._settings.set_boolean('keycaster-enabled', !kcOn)},
            {tag: 'AÇÃO', title: 'Localizar Cursor (Halo Luminoso)', sub: 'Pulsa o anel luminoso em volta do ponteiro', icon: 'find-location-symbolic', kw: 'achar cursor mouse ponteiro halo', run: () => sd?.cursorKeycaster?.pulseCursor?.()},
            {tag: 'AÇÃO', title: 'Perguntar ao Gemini', sub: 'Abrir assistente IA minimalista', icon: 'starred-symbolic', kw: 'gemini ia pergunta ai', run: () => sd?.gemini?.open?.()},
            {tag: 'AÇÃO', title: hub?.state?.focusActive ? 'Desativar Modo Foco Ecossistema' : 'Ativar Modo Foco Ecossistema', sub: 'DND no S26 + Watch e ANC nos Buds', icon: 'notifications-disabled-symbolic', kw: 'foco dnd nao perturbe galaxy', run: () => hub?.setEcosystemFocus?.(!hub.state.focusActive, 'manual')},
            {tag: 'AÇÃO', title: 'Galaxy S26 Ultra · Modo DeX', sub: 'Abrir display virtual do S26 no monitor', icon: 'video-display-symbolic', kw: 'dex s26 galaxy celular', run: () => hub?.launchDex?.()},
            {tag: 'AÇÃO', title: 'Galaxy S26 Ultra · Webcam 4K', sub: 'Ligar ou parar a câmera do S26 como webcam', icon: 'camera-video-symbolic', kw: 'webcam camera s26 reuniao', run: () => hub?.toggleWebcam?.()},
            {tag: 'AÇÃO', title: 'Galaxy Buds 4 Pro · Puxar / Devolver', sub: 'Alternar conexão Bluetooth dos Buds com o PC', icon: 'audio-headphones-symbolic', kw: 'buds fone bluetooth puxar', run: () => hub?.toggleBudsConnection?.()},
            {tag: 'AÇÃO', title: 'Prateleira de Arquivos (Drop Shelf)', sub: 'Abrir ou fechar a bandeja flutuante de arraste', icon: 'folder-documents-symbolic', kw: 'shelf prateleira yoink drop arquivos', run: () => sd?.dropShelf?.toggle?.()},
            {tag: 'AÇÃO', title: 'Resumo do Dia (Morning Brief)', sub: 'Mostrar clima, agenda, tarefas e baterias', icon: 'weather-few-clouds-symbolic', kw: 'resumo brief dia manha', run: () => sd?.morningBrief?.show?.(true)},
            {tag: 'AÇÃO', title: 'Menu Radial sob o Cursor', sub: 'Abrir anel rápido de ações', icon: 'view-grid-symbolic', kw: 'radial menu cursor anel', run: () => sd?.radialMenu?.open?.()},
            {tag: 'AÇÃO', title: 'Painel Lateral', sub: 'Abrir ou fechar o painel direito', icon: 'sidebar-show-right-symbolic', kw: 'painel lateral sidebar', run: () => sd?.toggleSidePanel?.()},
            {tag: 'AÇÃO', title: 'Configurações do ShellDeck', sub: 'Abrir janela de preferências', icon: 'preferences-system-symbolic', kw: 'configuracoes prefs ajustes', run: () => this._openPrefs?.()},
            {tag: 'AÇÃO', title: 'Bloquear computador', sub: 'Travar tela imediatamente', icon: 'system-lock-screen-symbolic', kw: 'bloquear lock travar', run: () => { try { Main.screenShield.lock(true); } catch (_e) {} }},
        ];
    }

    _maxResults() {
        return Math.max(5, Math.min(15, this._settings.get_int('palette-max-results') || 9));
    }

    _searchApps(query, limit) {
        const out = [];
        const seen = new Set();
        if (!query) {
            for (const app of this._apps.slice(0, limit))
                out.push(app);
            return out;
        }
        try {
            for (const group of Shell.AppSystem.search(query)) {
                const apps = group
                    .map(id => this._appSystem.lookup_app(id))
                    .filter(app => app && app.app_info?.should_show() !== false)
                    .sort((a, b) => this._appUsage.compare(a.get_id(), b.get_id()));
                for (const app of apps) {
                    const id = app.get_id();
                    if (seen.has(id)) continue;
                    seen.add(id);
                    out.push(app);
                    if (out.length >= limit) return out;
                }
            }
        } catch (_e) {}
        const nq = stripAccents(query);
        for (const app of this._apps) {
            if (out.length >= limit) break;
            const id = app.get_id();
            if (seen.has(id)) continue;
            const hay = stripAccents(`${app.get_name() || ''} ${app.get_description() || ''} ${id}`);
            if (hay.includes(nq)) {
                seen.add(id);
                out.push(app);
            }
        }
        return out;
    }

    _appToItem(app) {
        const wins = app.get_windows?.() ?? [];
        return {
            tag: wins.length ? 'ABERTO' : 'APP',
            app,
            title: app.get_name() || app.get_id(),
            sub: app.get_description()?.slice(0, 68) || (wins.length ? `${wins.length} janela(s) aberta(s)` : 'Aplicativo'),
            run: () => {
                try { app.activate(); } catch (_e) {}
            },
        };
    }

    _snippetItems(needle) {
        const userSnips = this._searchCache?.snips ?? [];
        const all = [...userSnips, ...BUILTIN_SNIPPETS];
        const items = [];
        for (const s of all) {
            const hay = stripAccents(`${s.label} ${s.text} ${s.desc || ''}`);
            if (!needle || hay.includes(needle)) {
                items.push({
                    tag: 'SNIPPET',
                    icon: 'utilities-terminal-symbolic',
                    title: s.label || s.text.slice(0, 48),
                    sub: s.desc || `${s.text.slice(0, 56)} · Enter copia`,
                    run: () => expandSnippetVars(s.text, finalText => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, finalText);
                        Main.notify('Snippet copiado', s.label || 'Pronto na área de transferência');
                    }),
                });
            }
        }
        return items;
    }

    _emojiItems(needle) {
        const items = [];
        for (const [glyph, kw, cat] of EMOJI_CATALOG) {
            if (!needle || stripAccents(`${kw} ${cat}`).includes(needle) || glyph === needle) {
                items.push({
                    tag: 'EMOJI',
                    emoji: glyph,
                    title: `${glyph}  ${kw.split(' ').slice(0, 4).join(' · ')}`,
                    sub: `${cat} · Enter copia para a área de transferência`,
                    run: () => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, glyph);
                        Main.notify('Copiado', glyph);
                    },
                });
            }
        }
        return items;
    }

    _windowItems(needle) {
        const items = [];
        try {
            const wins = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null);
            const tracker = Shell.WindowTracker.get_default();
            for (const w of wins) {
                const title = w.get_title() || '';
                const cls = w.get_wm_class() || '';
                if (!needle || stripAccents(`${title} ${cls}`).includes(needle)) {
                    const wsIdx = w.get_workspace?.()?.index?.() ?? 0;
                    const app = tracker.get_window_app(w);
                    items.push({
                        tag: `ÁREA ${wsIdx + 1}`,
                        app,
                        icon: 'focus-windows-symbolic',
                        title: title.slice(0, 58) || cls,
                        sub: `${app?.get_name?.() || cls} · pular para janela`,
                        run: () => {
                            w.get_workspace()?.activate(global.get_current_time());
                            Main.activateWindow(w);
                        },
                    });
                }
            }
        } catch (_e) {}
        return items;
    }

    _buildResults(raw) {
        const q = raw.trim();
        const max = this._maxResults();

        // 1) Prefixo "?" → Gemini direto
        if (q.startsWith('?')) {
            const prompt = q.slice(1).trim();
            return [{
                tag: 'GEMINI',
                icon: 'starred-symbolic',
                title: prompt ? `Perguntar ao Gemini: "${prompt}"` : 'Digite sua pergunta para o Gemini…',
                sub: 'Responde na cápsula minimalista do Gemini',
                run: () => global._shelldeck?.gemini?.askDirect?.(prompt),
            }];
        }

        // 2) Prefixo ";" ou chip Snippets
        if (q.startsWith(';') || this._activeChip === 'snips') {
            const needle = stripAccents(q.startsWith(';') ? q.slice(1).trim() : q);
            return this._snippetItems(needle).slice(0, max);
        }

        // 3) Prefixo ":" ou chip Emojis
        if (q.startsWith(':') || this._activeChip === 'emoji') {
            const needle = stripAccents(q.startsWith(':') ? q.slice(1).trim() : q);
            return this._emojiItems(needle).slice(0, max);
        }

        // 4) Prefixo ">" ou chip Ações
        if (q.startsWith('>') || this._activeChip === 'cmds') {
            const needle = stripAccents(q.startsWith('>') ? q.slice(1).trim() : q);
            return this._builtInActions()
                .filter(a => !needle || stripAccents(`${a.title} ${a.sub} ${a.kw}`).includes(needle))
                .slice(0, max);
        }

        // 5) Chip Apps
        if (this._activeChip === 'apps')
            return this._searchApps(q, max).map(a => this._appToItem(a));

        // 6) Chip Janelas
        if (this._activeChip === 'wins')
            return this._windowItems(stripAccents(q)).slice(0, max);

        // 7) Modo "Tudo" (Spotlight unificado)
        const items = [];

        // Sem texto: mostra Apps mais usados (como o Super Launcher!)
        if (!q) {
            for (const app of this._searchApps('', max))
                items.push(this._appToItem(app));
            return items;
        }

        // Calculadora / Conversor / Fuso Horário no topo
        if (q.length >= 3) {
            const calc = this._evalQuery(q);
            if (calc) {
                items.push({
                    tag: calc.tag || 'CALC',
                    icon: calc.icon || 'accessories-calculator-symbolic',
                    title: calc.title,
                    sub: calc.sub,
                    run: () => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, calc.copy);
                        Main.notify('Copiado', calc.title);
                    },
                });
            }
        }

        const needle = stripAccents(q);

        // Aplicativos (prioridade máxima ao buscar no Super!)
        for (const app of this._searchApps(q, 5))
            items.push(this._appToItem(app));

        // Janelas abertas
        for (const w of this._windowItems(needle).slice(0, 3))
            items.push(w);

        // Ações rápidas do ShellDeck / Galaxy
        for (const a of this._builtInActions()) {
            if (stripAccents(`${a.title} ${a.sub} ${a.kw}`).includes(needle)) {
                items.push(a);
                if (items.length >= max) break;
            }
        }

        // Notas, Tarefas e Snippets
        if (needle.length >= 2 && items.length < max && this._searchCache) {
            const {prof, tasksLines, notesLines} = this._searchCache;
            for (const line of tasksLines) {
                if (stripAccents(line).includes(needle)) {
                    const clean = line.replace(/^\s*[-*]\s+\[[ xX]\]\s+/, '').trim();
                    items.push({
                        tag: 'TAREFA',
                        icon: 'checkbox-checked-symbolic',
                        title: clean.slice(0, 56),
                        sub: `Tarefa (${prof}) · Enter copia`,
                        run: () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, clean),
                    });
                    break;
                }
            }
            for (const line of notesLines) {
                if (line.trim() && stripAccents(line).includes(needle)) {
                    const clean = line.trim();
                    items.push({
                        tag: 'NOTA',
                        icon: 'document-edit-symbolic',
                        title: clean.slice(0, 56),
                        sub: `Nota (${prof}) · Enter copia`,
                        run: () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, clean),
                    });
                    break;
                }
            }
            for (const sn of this._snippetItems(needle).slice(0, 2))
                items.push(sn);
        }

        if (!items.length && q.length >= 2) {
            items.push({
                tag: 'DICA',
                icon: 'starred-symbolic',
                title: 'Nenhum resultado local encontrado',
                sub: 'Use "?" no início para perguntar ao Gemini ou ":" para emojis',
                run: () => {},
            });
        }

        return items.slice(0, max);
    }

    _renderResults(query) {
        if (!this._list) return;
        const [px, py] = global.get_pointer();
        this._hoverGuardPos = [px, py];

        this._list.destroy_all_children();
        this._results = this._buildResults(query);
        this._rowBtns = [];
        this._selIdx = 0;

        this._results.forEach((it, idx) => {
            const row = new St.BoxLayout({style_class: 'sd-palette-row-inner', x_expand: true});
            if (it.emoji) {
                row.add_child(new St.Label({
                    text: it.emoji,
                    style_class: 'sd-palette-emoji-ico',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            } else if (it.app) {
                const ic = it.app.create_icon_texture(26);
                ic.y_align = Clutter.ActorAlign.CENTER;
                row.add_child(ic);
            } else {
                const badge = new St.Bin({
                    style_class: 'sd-cc-ico-badge',
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({icon_name: it.icon || 'system-run-symbolic', icon_size: 16}),
                });
                row.add_child(badge);
            }

            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            const tLbl = new St.Label({text: it.title, style_class: 'sd-palette-item-title'});
            tLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const sLbl = new St.Label({text: it.sub || '', style_class: 'sd-palette-item-sub'});
            sLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(tLbl);
            col.add_child(sLbl);
            row.add_child(col);

            if (it.tag) {
                row.add_child(new St.Label({
                    text: it.tag,
                    style_class: 'sd-palette-tag',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            if (idx < 9) {
                row.add_child(new St.Label({
                    text: `^${idx + 1}`,
                    style_class: 'sd-palette-idx',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            const b = new St.Button({
                style_class: idx === 0 ? 'button sd-palette-row sd-palette-row-on' : 'button sd-palette-row',
                can_focus: true,
                x_expand: true,
                child: row,
            });
            b.connect('clicked', () => {
                this._selIdx = idx;
                this._runSelected();
            });
            b.connect('notify::hover', () => {
                if (!b.hover) return;
                const [mx, my] = global.get_pointer();
                if (this._hoverGuardPos && mx === this._hoverGuardPos[0] && my === this._hoverGuardPos[1])
                    return;
                this._hoverGuardPos = null;
                this._select(idx, false);
            });
            this._list.add_child(b);
            this._rowBtns.push(b);
        });
    }

    _select(idx, ensureVisible = true) {
        if (!this._rowBtns.length) return;
        this._selIdx = Math.max(0, Math.min(this._rowBtns.length - 1, idx));
        for (let i = 0; i < this._rowBtns.length; i++) {
            if (i === this._selIdx)
                this._rowBtns[i].add_style_class_name('sd-palette-row-on');
            else
                this._rowBtns[i].remove_style_class_name('sd-palette-row-on');
        }
        if (ensureVisible && this._scroll && this._rowBtns[this._selIdx]) {
            try { ensureActorVisibleInScrollView(this._scroll, this._rowBtns[this._selIdx]); } catch (_e) {}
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
        this._unbindSuperKey();
        this.close();
        try { this._appSystem?.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._a11ySettings = null;
    }
}
