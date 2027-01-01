// Launcher Spotlight & Command Palette Universal (Super / Super+K) — Control Center Glass:
// Incorpora nativamente o Super Launcher (tecla Super sem abrir Overview), com tamanho fixo,
// painel lateral de visualização ao vivo e:
// - Dashboard "Agora" (Clima, próximo compromisso e baterias) quando aberto vazio,
// - Busca inteligente de Apps (ordenada por Shell.AppUsage + Shell.AppSystem.search),
// - Janelas abertas (com miniatura ao vivo Clutter.Clone, Focar / Fixar / Fechar),
// - Histórico da Área de Transferência (chip "Cópias" ou prefixo ",", filtrando segredos),
// - Calculadora segura, conversor de moedas, unidades, fusos horários e prévia de cores (#HEX/RGB),
// - Toggles diretos de recursos do ShellDeck (Focus Dim, Keycaster, Caffeine, Alt+Tab, Scratchpad, Snap),
// - Snippets com variáveis ({data}, {hora}, {iso}, {clipboard}) via prefixo ";",
// - Emojis e Símbolos buscáveis em português via prefixo ":",
// - Produtos Google (Maps, Agenda, Contatos, Drive, Gmail, Keep, Tradutor, Docs) + YouTube & GitHub,
// - Arquivos locais (Nautilus RemoteSearch) com prévia segura assíncrona (imagem, código 8 KB, pasta),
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
import * as RemoteSearch from 'resource:///org/gnome/shell/ui/remoteSearch.js';

import {RoundedBlur} from './blur.js';
import {openInFotos, searchPhotos} from './fotosBridge.js';
import {fuzzyMatch, scoreApp} from './fuzzySearch.js';
import {looksLikeSecret} from './galaxyConfig.js';
import {getJson} from './http.js';
import {thumbContentAsync} from './imageUtil.js';
import {getNotesFile, getTasksFile, getWorkspaceProfile} from './profilesStore.js';

const DEC = new TextDecoder();
const A11Y_SCHEMA = 'org.gnome.desktop.a11y.keyboard';
const STICKY_KEYS_ENABLE = 'stickykeys-enable';
const SEARCH_PROVIDERS_SCHEMA = 'org.gnome.desktop.search-providers';
const DOW_SHORT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const MONTH_SHORT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

const CLIP_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny', 'clipboard']);
const CLIP_FILE = GLib.build_filenamev([CLIP_DIR, 'history.json']);
const WEATHER_CACHE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'weather-last.json']);

const IMG_EXT = /\.(png|jpe?g|webp|gif|svg|bmp|avif|ico)$/i;
const PDF_EXT = /\.pdf$/i;
const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/]+)?|[^/]+\.(?:pem|key|p12|pfx|kdbx))$/i;
const CODE_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|py|json|md|sh|bash|zsh|css|scss|html?|xml|ya?ml|toml|rs|go|c|h|cpp|hpp|java|kt|sql|txt|log|conf|ini|csv|gitignore|dockerfile)$/i;
const MAX_PREVIEW_CODE_BYTES = 8192;
const MAX_CACHE_READ_BYTES = 262144;

// Prioridade de provedores nativos úteis do GNOME (Arquivos, Contatos sync Google, Configurações, Firefox)
// Apps substituídos pelos produtos Google (GNOME Maps / GNOME Calendar) são filtrados para não duplicar.
const IGNORED_PROVIDERS = new Set([
    'org.gnome.Maps.desktop',
    'org.gnome.Calendar.desktop',
]);
const PROVIDER_PRIORITY = new Map([
    ['org.gnome.Contacts.desktop', 1],
    ['org.gnome.Nautilus.desktop', 2],
    ['org.gnome.Settings.desktop', 3],
    ['org.mozilla.firefox.desktop', 4],
    ['org.gnome.Weather.desktop', 5],
    ['org.gnome.clocks.desktop', 6],
]);

function openWebUri(uri) {
    try {
        Gio.AppInfo.launch_default_for_uri(uri, null);
    } catch (e) {
        console.error(`[meny] openWebUri: ${e.message}`);
    }
}

function openFilePath(path) {
    try {
        const uri = Gio.File.new_for_path(path).get_uri();
        Gio.AppInfo.launch_default_for_uri(uri, null);
    } catch (e) {
        console.error(`[meny] openFilePath: ${e.message}`);
    }
}

function revealParentFolder(path) {
    try {
        const parent = Gio.File.new_for_path(path).get_parent();
        if (parent)
            Gio.AppInfo.launch_default_for_uri(parent.get_uri(), null);
    } catch (e) {
        console.error(`[meny] revealParentFolder: ${e.message}`);
    }
}

function shortenHome(path) {
    const home = GLib.get_home_dir();
    if (home && path.startsWith(home))
        return `~${path.slice(home.length)}`;
    return path;
}

function fmtSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtRelTime(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return 'agora';
    const min = Math.floor(diffSec / 60);
    if (min < 60) return `há ${min} min`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `há ${hr} h`;
    const days = Math.floor(hr / 24);
    if (days === 1) return 'ontem';
    return `há ${days} dias`;
}

function fmtCountdown(date) {
    if (!(date instanceof Date)) return '';
    const diffMin = Math.round((date.getTime() - Date.now()) / 60000);
    if (diffMin <= 0 && diffMin > -45) return 'Agora';
    if (diffMin > 0 && diffMin < 60) return `em ${diffMin} min`;
    if (diffMin >= 60 && diffMin < 1440) {
        const h = Math.floor(diffMin / 60);
        const m = diffMin % 60;
        return m ? `em ${h}h ${m}min` : `em ${h}h`;
    }
    const days = Math.round(diffMin / 1440);
    if (days === 1) return 'amanhã';
    if (days > 1) return `em ${days} dias`;
    return '';
}

function parseColor(raw) {
    const q = (raw || '').trim();
    let r = -1, g = -1, b = -1;
    const hex3 = /^#([0-9a-f]{3})$/i.exec(q);
    const hex6 = /^#([0-9a-f]{6})$/i.exec(q);
    const rgbM = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(q);
    if (hex3) {
        const s = hex3[1];
        r = parseInt(s[0] + s[0], 16);
        g = parseInt(s[1] + s[1], 16);
        b = parseInt(s[2] + s[2], 16);
    } else if (hex6) {
        const s = hex6[1];
        r = parseInt(s.slice(0, 2), 16);
        g = parseInt(s.slice(2, 4), 16);
        b = parseInt(s.slice(4, 6), 16);
    } else if (rgbM) {
        r = Number(rgbM[1]);
        g = Number(rgbM[2]);
        b = Number(rgbM[3]);
    } else {
        return null;
    }
    if (r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255)
        return null;

    const toHex = n => n.toString(16).padStart(2, '0').toUpperCase();
    const hex = `#${toHex(r)}${toHex(g)}${toHex(b)}`;
    const rgb = `rgb(${r}, ${g}, ${b})`;

    // RGB -> HSL
    const rn = r / 255, gn = g / 255, bn = b / 255;
    const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
        else if (max === gn) h = ((bn - rn) / d + 2) * 60;
        else h = ((rn - gn) / d + 4) * 60;
    }
    const hsl = `hsl(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;

    // Contraste WCAG 2.1 contra branco e preto
    const lin = c => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const lum = 0.2126 * lin(rn) + 0.7152 * lin(gn) + 0.0722 * lin(bn);
    const contrastWhite = 1.05 / (lum + 0.05);
    const contrastBlack = (lum + 0.05) / 0.05;
    const textOnColor = contrastWhite >= contrastBlack ? '#ffffff' : '#101218';

    return {
        r, g, b, hex, rgb, hsl, textOnColor,
        contrastWhite: contrastWhite.toFixed(1),
        contrastBlack: contrastBlack.toFixed(1),
    };
}

function highlightCodeMarkup(raw) {
    const clean = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]/g, '');
    const lines = clean.replace(/\r\n?/g, '\n').split('\n').slice(0, 22);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const chars = [...lines[i]];
        const line = chars.length > 88 ? chars.slice(0, 88).join('') : lines[i];
        const num = `<span foreground="#6c7486">${String(i + 1).padStart(2, ' ')}</span> `;
        const trimmed = line.trimStart();
        if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('--')) {
            out.push(`${num}<span foreground="#7c879c">${GLib.markup_escape_text(line, -1)}</span>`);
            continue;
        }
        let esc = GLib.markup_escape_text(line, -1);
        esc = esc.replace(/(&quot;[^&]*?&quot;|&#x27;[^&]*?&#x27;|&apos;[^&]*?&apos;)/g,
            '<span foreground="#98e6a3">$1</span>');
        esc = esc.replace(/(<[^>]+>)|(\b(?:import|export|from|const|let|var|function|return|async|await|class|extends|new|if|else|for|while|switch|case|try|catch|finally|throw|def|elif|with|as|True|False|None|null|true|false|SELECT|FROM|WHERE|CREATE|TABLE)\b)/g,
            (_m, tag, kw) => (tag ? tag : `<span foreground="#64d2ff" weight="bold">${kw}</span>`));
        out.push(num + esc);
    }
    return out.join('\n');
}

function readHeadBytesAsync(file, maxBytes, cancellable) {
    return new Promise((resolve, reject) => {
        file.read_async(GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
            let stream;
            try {
                stream = f.read_finish(res);
            } catch (e) {
                reject(e);
                return;
            }
            stream.read_bytes_async(maxBytes, GLib.PRIORITY_DEFAULT, cancellable, (st, r2) => {
                try {
                    const gbytes = st.read_bytes_finish(r2);
                    try { st.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                    resolve(gbytes ? gbytes.toArray() : new Uint8Array(0));
                } catch (e) {
                    try { st.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                    reject(e);
                }
            });
        });
    });
}

function queryInfoAsync(file, attrs, cancellable) {
    return new Promise((resolve, reject) => {
        file.query_info_async(attrs, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
            try {
                resolve(f.query_info_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function listDirHeadAsync(file, limit, cancellable) {
    return new Promise((resolve, reject) => {
        file.enumerate_children_async(
            'standard::name,standard::type,standard::is-hidden',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (f, res) => {
                let en;
                try {
                    en = f.enumerate_children_finish(res);
                } catch (e) {
                    reject(e);
                    return;
                }
                const entries = [];
                let batches = 0;
                const next = () => {
                    if (cancellable?.is_cancelled?.() || entries.length >= limit || batches >= 3) {
                        try { en.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                        resolve(entries);
                        return;
                    }
                    batches++;
                    en.next_files_async(24, GLib.PRIORITY_DEFAULT, cancellable, (eObj, r2) => {
                        try {
                            const files = eObj.next_files_finish(r2);
                            if (!files || !files.length) {
                                try { en.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                                resolve(entries);
                                return;
                            }
                            for (const info of files) {
                                if (info.get_is_hidden()) continue;
                                entries.push({
                                    name: info.get_name(),
                                    isDir: info.get_file_type() === Gio.FileType.DIRECTORY,
                                });
                                if (entries.length >= limit) break;
                            }
                            next();
                        } catch (e) {
                            try { en.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                            reject(e);
                        }
                    });
                };
                next();
            }
        );
    });
}

async function readSmallTextAsync(path, cancellable, maxBytes = MAX_CACHE_READ_BYTES) {
    if (!path) return '';
    try {
        const f = Gio.File.new_for_path(path);
        const info = await queryInfoAsync(f, 'standard::type', cancellable);
        if (info.get_file_type() !== Gio.FileType.REGULAR)
            return '';
        const bytes = await readHeadBytesAsync(f, maxBytes, cancellable);
        return DEC.decode(bytes);
    } catch (_e) {
        return '';
    }
}

async function readSysfsLineAsync(path, cancellable) {
    try {
        const f = Gio.File.new_for_path(path);
        const bytes = await readHeadBytesAsync(f, 64, cancellable);
        return DEC.decode(bytes).trim();
    } catch (_e) {
        return '';
    }
}

async function readNotebookBatteryAsync(cancellable) {
    for (const bat of ['BAT0', 'BAT1']) {
        const capStr = await readSysfsLineAsync(`/sys/class/power_supply/${bat}/capacity`, cancellable);
        const cap = parseInt(capStr, 10);
        if (Number.isFinite(cap) && cap >= 0 && cap <= 100) {
            const st = await readSysfsLineAsync(`/sys/class/power_supply/${bat}/status`, cancellable);
            return {pct: cap, charging: /charging/i.test(st) && !/discharging/i.test(st)};
        }
    }
    return null;
}

function copyImageFileToClipboard(imgPath, mime) {
    const f = Gio.File.new_for_path(imgPath);
    queryInfoAsync(f, 'standard::type,standard::size', null).then(info => {
        if (info.get_file_type() !== Gio.FileType.REGULAR || info.get_size() > 8 * 1024 * 1024)
            return null;
        return readHeadBytesAsync(f, 8 * 1024 * 1024, null);
    }).then(bytes => {
        if (!bytes || !bytes.length) return;
        St.Clipboard.get_default().set_content(
            St.ClipboardType.CLIPBOARD,
            mime || 'image/png',
            new GLib.Bytes(bytes)
        );
        Main.notify('Imagem copiada', 'Pronta na área de transferência');
    }).catch(() => {});
}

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
    ['clip', 'Cópias'],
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

function previewSnippetText(text) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const data = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}`;
    const hora = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const iso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${hora}`;
    // Privacidade: nunca lê {clipboard} passivamente na visualização lateral
    return String(text ?? '')
        .replace(/\{data\}/gi, data)
        .replace(/\{hora\}/gi, hora)
        .replace(/\{iso\}/gi, iso)
        .replace(/\{clipboard\}/gi, '[Área de transferência]');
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

function emojiCodepoints(glyph) {
    return [...glyph].map(ch => `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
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
        this._searchSettings = null;
        this._remoteProviders = [];
        this._remoteCancellable = null;
        this._remoteTimerId = 0;
        this._remoteSeq = 0;
        this._remoteItems = [];
        this._lastQuery = '';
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
        this._previewOuter = null;
        this._previewBody = null;
        this._previewActions = null;
        this._previewWidth = 340;
        this._previewSeq = 0;
        this._previewCanc = null;
        this._userNavigated = false;
        this._showingAgora = false;
        this._chipBtns = new Map();
        this._activeChip = 'all';
        this._results = [];
        this._rowBtns = [];
        this._selIdx = 0;
        this._hoverGuardPos = null;
        this._searchTimerId = 0;
        this._blurIdleId = 0;
        this._ioCancellable = null;
        this._searchCache = null;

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
        try {
            this._searchSettings = new Gio.Settings({schema_id: SEARCH_PROVIDERS_SCHEMA});
            this._reloadRemoteProviders();
            this._searchSettings.connectObject(
                'changed::disable-external', () => this._reloadRemoteProviders(),
                'changed::disabled', () => this._reloadRemoteProviders(),
                'changed::enabled', () => this._reloadRemoteProviders(),
                'changed::sort-order', () => this._reloadRemoteProviders(),
                this
            );
        } catch (_e) {
            this._searchSettings = null;
            this._remoteProviders = [];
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

    _reloadRemoteProviders() {
        try {
            const list = (RemoteSearch.loadRemoteSearchProviders(this._searchSettings) || [])
                .filter(p => !IGNORED_PROVIDERS.has(p.appInfo?.get_id?.()));
            list.sort((a, b) => {
                const pa = PROVIDER_PRIORITY.get(a.appInfo?.get_id?.()) ?? 50;
                const pb = PROVIDER_PRIORITY.get(b.appInfo?.get_id?.()) ?? 50;
                return pa - pb;
            });
            this._remoteProviders = list;
        } catch (e) {
            console.error(`[meny] remote search providers: ${e.message}`);
            this._remoteProviders = [];
        }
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
        this._userNavigated = false;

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
        const showPreview = this._settings.get_boolean('palette-preview-panel');
        const mon = this._activeMonitor();
        const monW = mon?.width ?? 1280;
        const monH = mon?.height ?? 800;
        const w = showPreview
            ? Math.min(monW - 64, Math.round(Math.max(660, Math.min(880, monW * 0.52))))
            : Math.min(monW - 64, Math.round(Math.max(460, Math.min(620, monW * 0.40))));
        const h = showPreview
            ? Math.min(monH - 96, Math.round(Math.max(456, Math.min(564, monH * 0.56))))
            : Math.min(monH - 96, Math.round(Math.max(400, Math.min(500, monH * 0.52))));
        this._previewWidth = Math.round((w - 38) * 0.45);

        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-palette',
            reactive: true,
        });
        wrap.width = w;
        wrap.height = h;

        // 1) Barra de pesquisa limpa (Control Center Glass, sem contorno)
        const top = new St.BoxLayout({x_expand: true, style_class: 'sd-palette-top'});
        top.add_child(new St.Icon({
            icon_name: 'system-search-symbolic',
            icon_size: 19,
            style_class: 'sd-palette-search-ico',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const entry = new St.Entry({
            hint_text: 'Pesquisar…',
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
        wrap.add_child(top);

        // 2) Chips limpos de categoria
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

        // 3) Corpo fixo em duas colunas (lista à esquerda + prévia ao vivo à direita)
        const split = new St.BoxLayout({
            x_expand: true,
            y_expand: true,
            style_class: 'sd-palette-split',
        });

        const scroll = new St.ScrollView({
            x_expand: true,
            y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            style_class: 'sd-palette-scroll',
        });
        const list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-palette-list',
        });
        scroll.set_child(list);
        split.add_child(scroll);

        let previewOuter = null;
        let previewBody = null;
        let previewActions = null;
        if (showPreview) {
            previewOuter = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                width: this._previewWidth,
                y_expand: true,
                style_class: 'sd-palette-preview',
            });
            const pvScroll = new St.ScrollView({
                x_expand: true,
                y_expand: true,
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.EXTERNAL,
                style_class: 'sd-pv-scroll',
            });
            previewBody = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_expand: true,
                style_class: 'sd-pv-body',
            });
            pvScroll.set_child(previewBody);
            previewOuter.add_child(pvScroll);

            previewActions = new St.BoxLayout({
                x_expand: true,
                style_class: 'sd-pv-actions',
                visible: false,
            });
            previewOuter.add_child(previewActions);
            split.add_child(previewOuter);
        }

        wrap.add_child(split);

        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;
        this._entry = entry;
        this._scroll = scroll;
        this._list = list;
        this._clearBtn = clearBtn;
        this._previewOuter = previewOuter;
        this._previewBody = previewBody;
        this._previewActions = previewActions;
        this._selIdx = 0;
        this._remoteItems = [];
        this._lastQuery = '';

        // Posição fixa e centralizada na tela (não pula ao digitar nem ao navegar)
        const x = mon ? Math.round(mon.x + (mon.width - w) / 2) : 240;
        const y = mon ? Math.round(mon.y + Math.max(48, (mon.height - h) / 2)) : 160;
        wrap.set_position(x, y);

        try {
            this._blur = new RoundedBlur(wrap, 24, {blurRadius: 30, brightness: 0.90});
        } catch (_e) {}
        const syncBlur = () => {
            if (!wrap.get_stage()) return;
            const [bx, by] = wrap.get_position();
            const [bw, bh] = wrap.get_size();
            if (bw > 0 && bh > 0) this._blur?.layout(bx, by, bw, bh);
        };
        wrap.connect('notify::allocation', syncBlur);

        wrap.set({opacity: 0, scale_x: 0.96, scale_y: 0.96});
        wrap.set_pivot_point(0.5, 0.25);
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

        // Carrega cache de Notas, Tarefas, Snippets, Cópias, Clima e Bateria de forma 100% assíncrona
        this._loadSearchCacheAsync(() => {
            if (!this._destroyed && this._wrap && this._entry) {
                const q = this._entry.get_text();
                if (q.trim() || this._activeChip === 'snips' || this._activeChip === 'clip') {
                    this._renderResults(q, {preserveSel: true});
                } else if (!this._userNavigated && this._activeChip === 'all') {
                    this._renderPreview(null);
                }
                syncBlur();
            }
        });

        entry.clutter_text.connect('text-changed', () => {
            const text = this._entry?.get_text() ?? '';
            if (this._clearBtn)
                this._clearBtn.visible = text.length > 0;
            this._userNavigated = text.trim().length > 0 || this._activeChip !== 'all';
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
        entry.clutter_text.connect('activate', () => this._runSelected(false));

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
                if ((sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) &&
                    (state & Clutter.ModifierType.MOD1_MASK) !== 0) {
                    this._runSelected(true);
                    return Clutter.EVENT_STOP;
                }
                if ((sym === Clutter.KEY_Down || sym === Clutter.KEY_KP_Down) && this._results.length) {
                    this._userNavigated = true;
                    this._select((this._selIdx + 1) % this._results.length);
                    return Clutter.EVENT_STOP;
                }
                if ((sym === Clutter.KEY_Up || sym === Clutter.KEY_KP_Up) && this._results.length) {
                    this._userNavigated = true;
                    this._select((this._selIdx - 1 + this._results.length) % this._results.length);
                    return Clutter.EVENT_STOP;
                }
                if ((state & Clutter.ModifierType.CONTROL_MASK) !== 0 &&
                    sym >= Clutter.KEY_1 && sym <= Clutter.KEY_9) {
                    const idx = sym - Clutter.KEY_1;
                    if (idx < this._results.length) {
                        this._selIdx = idx;
                        this._runSelected(false);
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
        this._userNavigated = id !== 'all' || Boolean(this._entry?.get_text()?.trim());
        for (const [k, b] of this._chipBtns) {
            if (k === id) b.add_style_class_name('sd-cc-pill-on');
            else b.remove_style_class_name('sd-cc-pill-on');
        }
        this._selIdx = 0;
        if (this._entry)
            this._renderResults(this._entry.get_text());
    }

    _cancelPreview() {
        this._previewSeq++;
        try { this._previewCanc?.cancel(); } catch (_e) {}
        this._previewCanc = null;
    }

    close() {
        this._cancelRemoteSearch();
        this._cancelPreview();
        if (this._searchTimerId) {
            GLib.source_remove(this._searchTimerId);
            this._searchTimerId = 0;
        }
        if (this._fotosTimerId) {
            GLib.source_remove(this._fotosTimerId);
            this._fotosTimerId = 0;
        }
        this._fotosQuery = null;
        this._fotosItems = null;
        this._fotosOffline = false;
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
        this._previewOuter = null;
        this._previewBody = null;
        this._previewActions = null;
        this._chipBtns.clear();
        this._results = [];
        this._rowBtns = [];
        this._remoteItems = [];
        this._lastQuery = '';
        this._userNavigated = false;
        this._showingAgora = false;
    }

    _cancelRemoteSearch() {
        this._remoteSeq++;
        if (this._remoteTimerId) {
            GLib.source_remove(this._remoteTimerId);
            this._remoteTimerId = 0;
        }
        try { this._remoteCancellable?.cancel(); } catch (_e) {}
        this._remoteCancellable = null;
    }

    _queryRemoteProviders(rawQuery) {
        this._cancelRemoteSearch();
        const q = rawQuery.trim();
        if (!q || q.length < 2 || this._activeChip !== 'all' ||
            /^[?;:>,]/.test(q) || !this._settings.get_boolean('palette-system-search') ||
            !this._remoteProviders.length) {
            this._remoteItems = [];
            return;
        }

        const seq = ++this._remoteSeq;
        const canc = new Gio.Cancellable();
        this._remoteCancellable = canc;
        const terms = q.split(/\s+/).filter(Boolean);

        // Timeout de segurança para provedores lentos não ficarem pendentes
        this._remoteTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
            this._remoteTimerId = 0;
            try { canc.cancel(); } catch (_e) {}
            return GLib.SOURCE_REMOVE;
        });

        const jobs = this._remoteProviders.map(async provider => {
            try {
                const rawIds = await provider.getInitialResultSet(terms, canc);
                if (canc.is_cancelled() || !Array.isArray(rawIds) || !rawIds.length)
                    return [];
                const topIds = provider.filterResults ? provider.filterResults(rawIds, 2) : rawIds.slice(0, 2);
                const metas = await provider.getResultMetas(topIds.slice(0, 2), canc);
                if (canc.is_cancelled() || !Array.isArray(metas) || !metas.length)
                    return [];
                const pName = provider.appInfo?.get_name?.() || '';
                const pIcon = provider.appInfo?.get_icon?.() || null;
                return metas.map(m => {
                    let filePath = null;
                    if (typeof m.id === 'string' && m.id.startsWith('file://')) {
                        try {
                            filePath = Gio.File.new_for_uri(m.id).get_path();
                        } catch (_e) {}
                    }
                    const fullDesc = String(m.description || '').replace(/\s+/g, ' ').trim();
                    const item = {
                        tag: pName,
                        createIcon: () => {
                            try {
                                const ic = m.createIcon?.(26);
                                if (ic) return ic;
                            } catch (_e) {}
                            return pIcon
                                ? new St.Icon({gicon: pIcon, icon_size: 24, y_align: Clutter.ActorAlign.CENTER})
                                : new St.Icon({icon_name: 'system-search-symbolic', icon_size: 16});
                        },
                        createLargeIcon: () => {
                            try {
                                const ic = m.createIcon?.(52);
                                if (ic) return ic;
                            } catch (_e) {}
                            return pIcon
                                ? new St.Icon({gicon: pIcon, icon_size: 48})
                                : new St.Icon({icon_name: 'system-search-symbolic', icon_size: 40});
                        },
                        title: String(m.name || '').slice(0, 64),
                        sub: fullDesc.slice(0, 72),
                        run: () => {
                            try { provider.activateResult(m.id, terms); } catch (_e) {}
                        },
                        preview: filePath
                            ? {kind: 'file', path: filePath, uri: m.id, name: String(m.name || ''), providerName: pName}
                            : {kind: 'remote', fullTitle: String(m.name || ''), fullDesc, providerName: pName},
                    };
                    if (filePath)
                        item.altRun = () => revealParentFolder(filePath);
                    return item;
                }).filter(it => it.title);
            } catch (_e) {
                return [];
            }
        });

        Promise.all(jobs).then(groups => {
            if (this._destroyed || seq !== this._remoteSeq || !this._wrap || !this._entry)
                return;
            if (this._remoteTimerId) {
                GLib.source_remove(this._remoteTimerId);
                this._remoteTimerId = 0;
            }
            const flat = groups.flat().slice(0, 6);
            this._remoteItems = flat;
            if (flat.length && this._entry.get_text().trim() === q)
                this._renderResults(this._entry.get_text(), {skipRemote: true, preserveSel: true});
        }).catch(() => {});
    }

    _calendarItems(q, needle) {
        if (!this._settings.get_boolean('palette-system-search'))
            return [];
        const items = [];
        // Criar evento direto no Google Agenda com título já preenchido
        const newEvM = /^(?:novo\s+evento|agendar|marcar(?:\s+reuni[aã]o)?|criar\s+evento)(?:\s+(.+))?$/i.exec(q);
        if (newEvM) {
            const title = (newEvM[1] || '').trim();
            const url = title
                ? `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}`
                : 'https://calendar.google.com/calendar/render?action=TEMPLATE';
            items.push({
                tag: 'Google Agenda',
                icon: 'x-office-calendar-symbolic',
                title: title ? `Agendar: ${title.slice(0, 50)}` : 'Novo evento no Google Agenda',
                sub: 'Abrir formulário no Google Agenda',
                run: () => openWebUri(url),
                preview: {kind: 'web', service: 'Google Agenda', query: title || 'Novo evento', domain: 'calendar.google.com', actionLabel: 'Criar evento'},
            });
        }

        const events = global._shelldeck?.getAgendaEvents?.() ?? [];
        const showAllCal = /^(?:agenda|calendario|calendar|eventos|compromissos|hoje|amanha)$/.test(needle);
        const now = new Date();
        const todayKey = now.toDateString();
        const tomorrowKey = new Date(Date.now() + 86400000).toDateString();

        for (const e of events) {
            const summary = String(e.summary || '').trim();
            if (!summary) continue;
            const dayKey = e.date?.toDateString?.() || '';
            const dayLabel = dayKey === todayKey ? 'Hoje'
                : dayKey === tomorrowKey ? 'Amanhã'
                    : (e.date ? `${DOW_SHORT[e.date.getDay()]} ${String(e.date.getDate()).padStart(2, '0')}/${String(e.date.getMonth() + 1).padStart(2, '0')}` : '');
            const timeLabel = e.allDay ? 'Dia todo'
                : (e.date ? e.date.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'}) : '');
            const hay = stripAccents(`${summary} ${dayLabel}`);
            if (showAllCal || hay.includes(needle)) {
                const evUrl = `https://calendar.google.com/calendar/u/0/r/search?q=${encodeURIComponent(summary)}`;
                items.push({
                    tag: 'Google Agenda',
                    icon: 'x-office-calendar-symbolic',
                    title: summary.slice(0, 58),
                    sub: [dayLabel, timeLabel].filter(Boolean).join(' · '),
                    run: () => openWebUri(evUrl),
                    preview: {kind: 'event', summary, date: e.date, end: e.end, allDay: e.allDay, dayLabel, timeLabel},
                });
                if (items.length >= 3) break;
            }
        }
        if (showAllCal && !items.length) {
            items.push({
                tag: 'Google Agenda',
                icon: 'x-office-calendar-symbolic',
                title: 'Abrir Google Agenda',
                sub: '',
                run: () => openWebUri('https://calendar.google.com/calendar/u/0/r'),
                preview: {kind: 'web', service: 'Google Agenda', query: 'Agenda', domain: 'calendar.google.com', actionLabel: 'Abrir Agenda'},
            });
        }
        return items;
    }

    _googleItems(q) {
        if (!this._settings.get_boolean('palette-system-search'))
            return [];
        const items = [];

        // 1) Google Maps (mapa, onde fica, rota, como chegar, endereço, CEP)
        const routeM = /^(?:rota(?:\s+para)?|como\s+chegar(?:\s+em|\s+a|\s+no|\s+na)?|ir\s+para)\s+(.+)$/i.exec(q);
        const mapM = /^(?:mapa|mapas|maps|onde\s+fica)\s+(.+)$/i.exec(q);
        const addrM = /^(?:(?:rua|av\.?|avenida|alameda|travessa|pra[çc]a|estrada|rodovia)\s+.{3,}|cep\s+\d{5}-?\d{3})$/i.exec(q);
        const place = (routeM ? routeM[1] : (mapM ? mapM[1] : (addrM ? q : ''))).trim();
        if (place.length >= 2) {
            const enc = encodeURIComponent(place);
            const mapUrl = `https://www.google.com/maps/search/?api=1&query=${enc}`;
            const dirUrl = `https://www.google.com/maps/dir/?api=1&destination=${enc}`;
            if (routeM) {
                items.push({
                    tag: 'Google Maps',
                    icon: 'mark-location-symbolic',
                    title: `Rota para ${place.slice(0, 50)}`,
                    sub: 'Abrir direções no Google Maps',
                    run: () => openWebUri(dirUrl),
                    altRun: () => openWebUri(mapUrl),
                    preview: {kind: 'web', service: 'Google Maps', query: place, domain: 'google.com/maps', actionLabel: 'Traçar rota', altLabel: 'Ver no Mapa'},
                });
            } else {
                items.push({
                    tag: 'Google Maps',
                    icon: 'mark-location-symbolic',
                    title: place.slice(0, 58),
                    sub: 'Buscar no Google Maps',
                    run: () => openWebUri(mapUrl),
                    altRun: () => openWebUri(dirUrl),
                    preview: {kind: 'web', service: 'Google Maps', query: place, domain: 'google.com/maps', actionLabel: 'Ver no Mapa', altLabel: 'Traçar rota'},
                });
                items.push({
                    tag: 'Google Maps',
                    icon: 'find-location-symbolic',
                    title: `Traçar rota até ${place.slice(0, 44)}`,
                    sub: 'Direções no Google Maps',
                    run: () => openWebUri(dirUrl),
                    altRun: () => openWebUri(mapUrl),
                    preview: {kind: 'web', service: 'Google Maps', query: place, domain: 'google.com/maps/dir', actionLabel: 'Traçar rota', altLabel: 'Ver no Mapa'},
                });
            }
        }

        // 2) Google Contatos
        const ctM = /^(?:contato|contatos|telefone|ligar(?:\s+para)?)\s+(.+)$/i.exec(q);
        if (ctM && ctM[1].trim().length >= 2) {
            const who = ctM[1].trim();
            items.push({
                tag: 'Google Contatos',
                icon: 'avatar-default-symbolic',
                title: who.slice(0, 58),
                sub: 'Buscar no Google Contatos',
                run: () => openWebUri(`https://contacts.google.com/search/${encodeURIComponent(who)}`),
                preview: {kind: 'web', service: 'Google Contatos', query: who, domain: 'contacts.google.com', actionLabel: 'Buscar contato'},
            });
        }

        // 3) Google Drive
        const drvM = /^(?:drive|gdrive)\s+(.+)$/i.exec(q);
        if (drvM && drvM[1].trim().length >= 2) {
            const term = drvM[1].trim();
            items.push({
                tag: 'Google Drive',
                icon: 'folder-remote-symbolic',
                title: term.slice(0, 58),
                sub: 'Buscar arquivos no Google Drive',
                run: () => openWebUri(`https://drive.google.com/drive/search?q=${encodeURIComponent(term)}`),
                preview: {kind: 'web', service: 'Google Drive', query: term, domain: 'drive.google.com', actionLabel: 'Buscar no Drive'},
            });
        }

        // 4) Google Docs
        const docsM = /^(?:docs|doc)\s+(.+)$/i.exec(q);
        if (docsM && docsM[1].trim().length >= 2) {
            const term = docsM[1].trim();
            items.push({
                tag: 'Google Docs',
                icon: 'x-office-document-symbolic',
                title: term.slice(0, 58),
                sub: 'Buscar no Google Docs',
                run: () => openWebUri(`https://docs.google.com/document/u/0/?q=${encodeURIComponent(term)}`),
                preview: {kind: 'web', service: 'Google Docs', query: term, domain: 'docs.google.com', actionLabel: 'Buscar no Docs'},
            });
        }

        // 5) Gmail
        const mailM = /^(?:gmail|email|e-mail|mail)\s+(.+)$/i.exec(q);
        if (mailM && mailM[1].trim().length >= 2) {
            const term = mailM[1].trim();
            items.push({
                tag: 'Gmail',
                icon: 'mail-unread-symbolic',
                title: term.slice(0, 58),
                sub: 'Pesquisar no Gmail',
                run: () => openWebUri(`https://mail.google.com/mail/u/0/#search/${encodeURIComponent(term)}`),
                preview: {kind: 'web', service: 'Gmail', query: term, domain: 'mail.google.com', actionLabel: 'Pesquisar no Gmail'},
            });
        }

        // 6) Google Keep
        const keepM = /^keep\s+(.+)$/i.exec(q);
        if (keepM && keepM[1].trim().length >= 2) {
            const term = keepM[1].trim();
            items.push({
                tag: 'Google Keep',
                icon: 'document-edit-symbolic',
                title: term.slice(0, 58),
                sub: 'Buscar no Google Keep',
                run: () => openWebUri(`https://keep.google.com/#search/text%3D${encodeURIComponent(term)}`),
                preview: {kind: 'web', service: 'Google Keep', query: term, domain: 'keep.google.com', actionLabel: 'Buscar no Keep'},
            });
        }

        // 7) Google Tradutor
        const trM = /^(?:traduzir|translate|tr)\s+(.+)$/i.exec(q);
        if (trM && trM[1].trim().length >= 2) {
            const txt = trM[1].trim();
            items.push({
                tag: 'Google Tradutor',
                icon: 'preferences-desktop-locale-symbolic',
                title: txt.slice(0, 58),
                sub: 'Traduzir no Google Tradutor',
                run: () => openWebUri(`https://translate.google.com/?sl=auto&tl=pt&text=${encodeURIComponent(txt)}&op=translate`),
                preview: {kind: 'web', service: 'Google Tradutor', query: txt, domain: 'translate.google.com', actionLabel: 'Traduzir'},
            });
        }

        // 8) YouTube ("yt ..." ou "youtube ...")
        const ytM = /^(?:yt|youtube)\s+(.+)$/i.exec(q);
        if (ytM && ytM[1].trim().length >= 2) {
            const term = ytM[1].trim();
            items.push({
                tag: 'YouTube',
                icon: 'media-playback-start-symbolic',
                title: term.slice(0, 58),
                sub: 'Pesquisar vídeos no YouTube',
                run: () => openWebUri(`https://www.youtube.com/results?search_query=${encodeURIComponent(term)}`),
                preview: {kind: 'web', service: 'YouTube', query: term, domain: 'youtube.com', actionLabel: 'Abrir no YouTube'},
            });
        }

        // 9) GitHub ("gh ..." ou "github ...")
        const ghM = /^(?:gh|github)\s+(.+)$/i.exec(q);
        if (ghM && ghM[1].trim().length >= 2) {
            const term = ghM[1].trim();
            items.push({
                tag: 'GitHub',
                icon: 'system-software-install-symbolic',
                title: term.slice(0, 58),
                sub: 'Pesquisar repositórios e código no GitHub',
                run: () => openWebUri(`https://github.com/search?q=${encodeURIComponent(term)}`),
                preview: {kind: 'web', service: 'GitHub', query: term, domain: 'github.com', actionLabel: 'Abrir no GitHub'},
            });
        }

        // 10) Busca direta no Google ("g ..." ou "google ...")
        const gM = /^(?:g|google)\s+(.+)$/i.exec(q);
        if (gM && gM[1].trim().length >= 2) {
            const term = gM[1].trim();
            items.push({
                tag: 'Google',
                icon: 'web-browser-symbolic',
                title: term.slice(0, 58),
                sub: 'Pesquisar no Google',
                run: () => openWebUri(`https://www.google.com/search?q=${encodeURIComponent(term)}`),
                preview: {kind: 'web', service: 'Google', query: term, domain: 'google.com', actionLabel: 'Pesquisar'},
            });
        }

        return items;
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
            readSmallTextAsync(CLIP_FILE, canc),
            readSmallTextAsync(WEATHER_CACHE, canc, 16384),
            readNotebookBatteryAsync(canc),
        ]).then(([tasksTxt, notesTxt, snipsTxt, clipTxt, weatherTxt, notebookBat]) => {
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

            let clipItems = [];
            try {
                const parsed = JSON.parse(clipTxt || '[]');
                if (Array.isArray(parsed)) {
                    clipItems = parsed
                        .filter(it => it && typeof it === 'object')
                        .filter(it => it.kind === 'image' || (typeof it.text === 'string' && it.text.trim() && !looksLikeSecret(it.text)))
                        .slice(0, 45);
                }
            } catch (_e) {}

            let weather = null;
            try {
                const parsed = JSON.parse(weatherTxt || 'null');
                if (parsed && typeof parsed === 'object' && parsed.temp != null)
                    weather = parsed;
            } catch (_e) {}

            this._searchCache = {
                prof,
                tasksLines: tasksTxt.split('\n'),
                notesLines: notesTxt.split('\n'),
                snips,
                clipItems,
                weather,
                notebookBat,
            };
            onReady?.();
        }).catch(() => {});
    }

    _evalQuery(raw) {
        const q = raw.trim();

        // 0) Cor ao vivo (#RGB, #RRGGBB, rgb(r,g,b))
        const col = parseColor(q);
        if (col) {
            return {
                tag: 'COR',
                color: col,
                title: col.hex,
                sub: `${col.rgb} · ${col.hsl}`,
                copy: col.hex,
                altCopy: col.rgb,
                preview: {kind: 'color', color: col},
            };
        }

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
                    sub: `UTC${tz.off >= 0 ? `+${tz.off}` : tz.off}`,
                    copy: str,
                    preview: {kind: 'calc', category: 'Fuso horário', bigValue: str, detail: `${tz.label} (UTC${tz.off >= 0 ? `+${tz.off}` : tz.off})`, copyVal: str},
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
                const det = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} ${from.label} → ${to.label}${dayTag}`;
                return {
                    tag: 'FUSO',
                    icon: 'preferences-system-time-symbolic',
                    title: `= ${str}${dayTag}`,
                    sub: det,
                    copy: str,
                    preview: {kind: 'calc', category: 'Conversão de fuso', bigValue: str, detail: det, copyVal: str},
                };
            }
        }

        // 3) Porcentagem: "18% de 420"
        const pctM = /^(\d+(?:[.,]\d+)?)\s*%\s*(?:de|of)\s*(\d+(?:[.,]\d+)?)$/i.exec(q);
        if (pctM) {
            const p = Number(pctM[1].replace(',', '.'));
            const b = Number(pctM[2].replace(',', '.'));
            const v = (p / 100) * b;
            const pretty = v.toLocaleString('pt-BR', {maximumFractionDigits: 2});
            const rawCopy = String(Number(v.toFixed(2)));
            return {
                tag: 'CALC',
                icon: 'accessories-calculator-symbolic',
                title: `= ${pretty}`,
                sub: `${p}% de ${b}`,
                copy: rawCopy,
                preview: {kind: 'calc', category: 'Porcentagem', bigValue: pretty, detail: `${p}% de ${b}`, copyVal: rawCopy},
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
                const det = `${val} ${src} → ${dst} (cotação aprox.)`;
                return {
                    tag: 'MOEDA',
                    icon: 'accessories-calculator-symbolic',
                    title: fmt,
                    sub: det,
                    copy: fmt,
                    preview: {kind: 'calc', category: 'Conversão de moeda', bigValue: fmt, detail: det, copyVal: fmt},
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
                    sub: `Conversão de ${val} ${u.toUpperCase()}`,
                    copy: label,
                    preview: {kind: 'calc', category: 'Conversão de unidade', bigValue: label, detail: `${val} ${u.toUpperCase()}`, copyVal: label},
                };
            }
        }

        // 6) Matemática segura: "25 * 14 + 8"
        if (/[+\-*/^]/.test(q) && /\d/.test(q)) {
            const v = evalSafeMath(q);
            if (v !== null) {
                const str = Number.isInteger(v) ? String(v) : Number(v.toFixed(4)).toString();
                const pretty = Number(str).toLocaleString('pt-BR', {maximumFractionDigits: 4});
                return {
                    tag: 'CALC',
                    icon: 'accessories-calculator-symbolic',
                    title: `= ${pretty}`,
                    sub: q,
                    copy: str,
                    preview: {kind: 'calc', category: 'Calculadora', bigValue: pretty, detail: q, copyVal: str},
                };
            }
        }
        return null;
    }

    _makeToggleAction(title, sub, icon, kw, getVal, setVal) {
        const isOn = Boolean(getVal());
        return {
            tag: isOn ? 'Ativo' : 'Off',
            title,
            sub,
            icon,
            kw,
            run: () => {
                const next = !getVal();
                setVal(next);
                Main.notify(title, next ? 'Ativado' : 'Desativado');
            },
            preview: {
                kind: 'toggle',
                title,
                desc: sub,
                icon,
                get: getVal,
                set: setVal,
            },
        };
    }

    _builtInActions() {
        const sd = global._shelldeck;
        const hub = sd?.galaxy;
        return [
            this._makeToggleAction(
                'Focus Dim (HazeOver)',
                'Escurece suavemente janelas inativas e segundo monitor',
                'display-brightness-symbolic',
                'focus dim hazeover escurecer foco cinema',
                () => this._settings.get_boolean('ws-dim-inactive'),
                v => this._settings.set_boolean('ws-dim-inactive', v)
            ),
            this._makeToggleAction(
                'Keycaster (Modo Apresentação)',
                'Mostra atalhos pressionados e cliques na tela',
                'input-keyboard-symbolic',
                'keycaster teclas apresentacao gravacao cursor',
                () => this._settings.get_boolean('keycaster-enabled'),
                v => this._settings.set_boolean('keycaster-enabled', v)
            ),
            this._makeToggleAction(
                'Sempre Ativo (Caffeine)',
                'Impede o computador de suspender ou desligar a tela',
                'weather-clear-symbolic',
                'caffeine sempre ativo acordado suspender tela energia',
                () => this._settings.get_boolean('caffeine-always'),
                v => this._settings.set_boolean('caffeine-always', v)
            ),
            this._makeToggleAction(
                `Modo Foco ${hub?.getEcosystemTitle?.() || 'Ecossistema'}`,
                `DND no ${hub?.getPhoneShortName?.() || 'Celular'} + Watch e ANC nos Buds`,
                'notifications-disabled-symbolic',
                'foco dnd nao perturbe ecossistema pixel galaxy s26 buds watch',
                () => Boolean(hub?.state?.focusActive),
                v => hub?.setEcosystemFocus?.(v, 'manual')
            ),
            this._makeToggleAction(
                'Alt+Tab Moderno em Vidro',
                'Alternador de janelas em vidro com prévia ao vivo',
                'focus-windows-symbolic',
                'alttab alt tab switcher alternador janelas vidro',
                () => this._settings.get_boolean('alt-tab-enabled'),
                v => this._settings.set_boolean('alt-tab-enabled', v)
            ),
            ...[5, 15, 25].map(mins => ({
                kind: 'action',
                title: `Timer Rápido (${mins} min)`,
                subtitle: 'Inicia contagem regressiva direto na Live Pill',
                iconName: 'alarm-symbolic',
                keywords: `timer cronometro alarme contagem regressiva ${mins}m ${mins} min live pill`,
                run: () => sd?.livePill?.startQuickTimer?.(mins, `Timer ${mins}m`),
            })),
            this._makeToggleAction(
                'Snap Zones (Grade de Janelas)',
                'Zonas magnéticas de encaixe ao arrastar janelas',
                'view-grid-symbolic',
                'snap zones grade encaixar janelas dividir tela',
                () => this._settings.get_boolean('snap-zones-enabled'),
                v => this._settings.set_boolean('snap-zones-enabled', v)
            ),
            this._makeToggleAction(
                'Gaveta Scratchpad (Quake)',
                'Ativa ou desativa o app flutuante sob demanda (Super + `)',
                'utilities-terminal-symbolic',
                'scratchpad quake gaveta terminal',
                () => this._settings.get_boolean('scratchpad-enabled'),
                v => this._settings.set_boolean('scratchpad-enabled', v)
            ),
            {tag: 'AÇÃO', title: 'Captura Inteligente (Print + OCR + Pin)', sub: 'Recortar tela, desenhar, extrair texto ou gravar', icon: 'camera-photo-symbolic', kw: 'print captura ocr screenshot pin gravar', run: () => sd?.smartPrint?.start?.()},
            {tag: 'AÇÃO', title: 'Recortar Região em PiP ao Vivo', sub: 'Seleciona uma área de janela como mini janela flutuante', icon: 'view-fullscreen-symbolic', kw: 'pip recortar janela flutuante clone ao vivo', run: () => sd?.windowPinPip?.startRegionPip?.()},
            {tag: 'AÇÃO', title: 'Fixar / Desfixar Janela Sempre no Topo', sub: 'Mantém a janela atual acima com borda de destaque', icon: 'view-pin-symbolic', kw: 'fixar topo pin always on top janela', run: () => sd?.windowPinPip?.toggleActiveWindowPin?.()},
            {tag: 'AÇÃO', title: 'Abrir / Recolher Gaveta Scratchpad', sub: 'Alterna a janela flutuante estilo Quake agora', icon: 'utilities-terminal-symbolic', kw: 'scratchpad terminal gaveta quake abrir', run: () => sd?.scratchpad?.toggle?.()},
            {tag: 'AÇÃO', title: 'Espelho Rápido de Webcam (Hand Mirror)', sub: 'Bolha ao vivo da câmera + microfone antes da reunião', icon: 'camera-video-symbolic', kw: 'espelho webcam camera reuniao hand mirror call', run: () => sd?.toggleHandMirror?.()},
            {tag: 'AÇÃO', title: 'Localizar Cursor (Halo Luminoso)', sub: 'Pulsa o anel luminoso em volta do ponteiro', icon: 'find-location-symbolic', kw: 'achar cursor mouse ponteiro halo', run: () => sd?.cursorKeycaster?.pulseCursor?.()},
            {tag: 'AÇÃO', title: 'Perguntar ao Gemini', sub: 'Abrir assistente IA minimalista', icon: 'starred-symbolic', kw: 'gemini ia pergunta ai', run: () => sd?.gemini?.open?.()},
            {tag: 'AÇÃO', title: `${hub?.state?.s26?.name || 'Smartphone'} · ${hub?.state?.s26?.brand === 'samsung' ? 'Modo DeX' : 'Modo Desktop'}`, sub: `Abrir display virtual de ${hub?.getPhoneShortName?.() || 'celular'} no monitor`, icon: 'video-display-symbolic', kw: 'dex desktop pixel s26 galaxy celular', run: () => hub?.launchDex?.()},
            {tag: 'AÇÃO', title: `${hub?.state?.s26?.name || 'Smartphone'} · Webcam 4K`, sub: `Ligar ou parar a câmera de ${hub?.getPhoneShortName?.() || 'celular'} como webcam`, icon: 'camera-video-symbolic', kw: 'webcam camera pixel s26 reuniao', run: () => hub?.toggleWebcam?.()},
            {tag: 'AÇÃO', title: `${hub?.state?.buds?.name || 'Fones Buds'} · Puxar / Devolver`, sub: 'Alternar conexão Bluetooth dos fones com o PC', icon: 'audio-headphones-symbolic', kw: 'buds pixel galaxy fone bluetooth puxar', run: () => hub?.toggleBudsConnection?.()},
            ...(hub?.state?.s26?.brand === 'samsung' ? [
                {tag: 'AÇÃO', title: `${hub.state.s26.name || 'Galaxy'} · S Pen / Samsung Notes`, sub: 'Abrir Samsung Notes em janela independente', icon: 'document-edit-symbolic', kw: 'spen s pen samsung notes notas galaxy', run: () => hub?.launchSPenPad?.()},
            ] : [
                {tag: 'AÇÃO', title: `${hub?.state?.s26?.name || 'Pixel'} · Google Keep`, sub: 'Abrir Google Keep (notas do celular ou web)', icon: 'document-edit-symbolic', kw: 'keep notas pixel google', run: () => hub?.launchPixelKeep?.()},
                {tag: 'AÇÃO', title: `${hub?.state?.s26?.name || 'Pixel'} · Gravador Pixel`, sub: 'Abrir Gravador de voz e transcrições Pixel', icon: 'audio-input-microphone-symbolic', kw: 'gravador recorder pixel audio transcricao', run: () => hub?.launchPixelRecorder?.()},
            ]),
            {tag: 'AÇÃO', title: 'Prévia da animação de carregamento', sub: 'Mostrar a névoa azul royal da bateria', icon: 'battery-full-charging-symbolic', kw: 'bateria carregando carregador cabo animacao nevoa', run: () => sd?.chargingMist?.show?.(true)},
            {tag: 'AÇÃO', title: 'Prateleira de Arquivos (Drop Shelf)', sub: 'Abrir ou fechar a bandeja flutuante de arraste', icon: 'folder-documents-symbolic', kw: 'shelf prateleira yoink drop arquivos', run: () => sd?.dropShelf?.toggle?.()},
            {tag: 'AÇÃO', title: 'Transferência LAN (Enviar para outro PC)', sub: 'Abrir menu LAN Drop e detectar máquinas Fedora na rede', icon: 'send-to-symbolic', kw: 'lan drop transferir enviar pc fedora nautilus rede arquivo', run: () => sd?.toggleLanDrop?.()},
            {tag: 'AÇÃO', title: 'Resumo do Dia (Morning Brief)', sub: 'Mostrar clima, agenda, tarefas e baterias', icon: 'weather-few-clouds-symbolic', kw: 'resumo brief dia manha', run: () => sd?.morningBrief?.show?.(true)},
            {tag: 'WALLPAPER', title: 'Wallpaper: Abrir Estúdio de Wallpapers', sub: 'Galeria com prévia ao vivo, horário do dia, fontes online, procedurais e profundidade', icon: 'preferences-desktop-wallpaper-symbolic', kw: 'wallpaper papel parede fundo tela estudio galeria alterar', run: () => sd?.wallpaperEngine?.openWallpapersStudio?.()},
            {tag: 'WALLPAPER', title: 'Wallpaper: Desfazer anterior', sub: 'Restaurar o papel de parede anterior do histórico', icon: 'edit-undo-symbolic', kw: 'wallpaper papel parede desfazer voltar anterior undo historico', run: () => sd?.wallpaperEngine?.undoWallpaper?.(true)},
            {tag: 'WALLPAPER', title: 'Wallpaper: Baixar novo papel online', sub: 'Buscar nova imagem da fonte online configurada (Bing/Wallhaven/NASA/Picsum)', icon: 'folder-download-symbolic', kw: 'wallpaper papel parede online bing wallhaven nasa picsum baixar novo', run: () => sd?.wallpaperEngine?.fetchOnlineNow?.(true)},
            {tag: 'WALLPAPER', title: 'Wallpaper: Gerar papel procedural', sub: 'Criar uma nova variação Liquid Glass / Aurora / Topográfico em alta definição', icon: 'applications-graphics-symbolic', kw: 'wallpaper papel parede procedural mesh aurora topografico gerar', run: () => sd?.wallpaperEngine?.applyProceduralNow?.(true)},
            {tag: 'AÇÃO', title: 'Cheat Sheet de Atalhos do ShellDeck', sub: 'Ver todos os atalhos ativos e clicar para executar', icon: 'preferences-desktop-keyboard-shortcuts-symbolic', kw: 'atalhos cheat sheet shortcuts teclas ajuda super', run: () => sd?.cheatSheet?.toggle?.()},
            {tag: 'AÇÃO', title: 'Menu Radial sob o Cursor', sub: 'Abrir anel rápido de ações', icon: 'view-grid-symbolic', kw: 'radial menu cursor anel', run: () => sd?.radialMenu?.open?.()},
            {tag: 'AÇÃO', title: 'Painel Lateral', sub: 'Abrir ou fechar o painel direito', icon: 'sidebar-show-right-symbolic', kw: 'painel lateral sidebar', run: () => sd?.toggleSidePanel?.()},
            {tag: 'AÇÃO', title: 'Configurações do ShellDeck', sub: 'Abrir janela de preferências', icon: 'preferences-system-symbolic', kw: 'configuracoes prefs ajustes', run: () => this._openPrefs?.()},
            {tag: 'AÇÃO', title: 'Bloquear computador', sub: 'Travar tela imediatamente', icon: 'system-lock-screen-symbolic', kw: 'bloquear lock travar', run: () => { try { Main.screenShield.lock(true); } catch (_e) {} }},
        ];
    }

    _maxResults() {
        return Math.max(5, Math.min(15, this._settings.get_int('palette-max-results') || 9));
    }

    _fuzzyOn() {
        try {
            return this._settings?.get_boolean('fuzzy-search-enabled') ?? true;
        } catch (_e) {
            return true;
        }
    }

    _matchText(haystack, needle) {
        if (!needle) return true;
        return fuzzyMatch(haystack, needle, this._fuzzyOn());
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
        const fuzzy = this._fuzzyOn();
        if (fuzzy) {
            const scored = [];
            for (const app of this._apps) {
                const id = app.get_id();
                if (seen.has(id)) continue;
                const s = scoreApp(app, query);
                if (s > 0)
                    scored.push([app, s]);
            }
            scored.sort((a, b) => {
                if (Math.abs(b[1] - a[1]) > 45)
                    return b[1] - a[1];
                return this._appUsage.compare(a[0].get_id(), b[0].get_id()) || (b[1] - a[1]);
            });
            for (const [app] of scored) {
                if (out.length >= limit) break;
                seen.add(app.get_id());
                out.push(app);
            }
            return out;
        }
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
        const desc = (app.get_description?.() || '').trim();
        const name = app.get_name() || app.get_id();
        const item = {
            tag: wins.length ? 'Aberto' : '',
            app,
            title: name,
            sub: desc && desc.toLowerCase() !== name.toLowerCase() ? desc.slice(0, 64) : '',
            run: () => {
                try { app.activate(); } catch (_e) {}
            },
            preview: {kind: 'app', app, fullDesc: desc},
        };
        if (app.can_open_new_window?.())
            item.altRun = () => { try { app.open_new_window(-1); } catch (_e) {} };
        return item;
    }

    _clipboardItems(needle) {
        const list = this._searchCache?.clipItems ?? [];
        const out = [];
        for (const it of list) {
            if (it.kind === 'image' && typeof it.file === 'string' && it.file) {
                const safeName = GLib.path_get_basename(it.file);
                const fullPath = GLib.build_filenamev([CLIP_DIR, safeName]);
                if (this._matchText(`imagem print foto ${safeName}`, needle)) {
                    out.push({
                        tag: it.pinned ? 'Fixada' : 'Imagem',
                        icon: 'image-x-generic-symbolic',
                        title: `Imagem (${fmtSize(it.size || 0) || 'PNG'})`,
                        sub: fmtRelTime(it.ts),
                        run: () => copyImageFileToClipboard(fullPath, it.mime || 'image/png'),
                        preview: {kind: 'clipboard', clip: it, imagePath: fullPath},
                    });
                }
                continue;
            }
            const txt = String(it.text || '');
            if (!txt.trim()) continue;
            if (this._matchText(txt, needle)) {
                const firstLine = txt.replace(/\s+/g, ' ').trim();
                const isLink = it.kind === 'link' && /^https?:\/\/\S+$/i.test(txt.trim());
                const col = it.kind === 'color' ? parseColor(txt.trim()) : null;
                const item = {
                    tag: it.pinned ? 'Fixado' : (isLink ? 'Link' : (col ? 'Cor' : 'Cópia')),
                    icon: isLink ? 'web-browser-symbolic' : 'edit-paste-symbolic',
                    color: col,
                    title: firstLine.slice(0, 56),
                    sub: [fmtRelTime(it.ts), `${txt.length} car.`].filter(Boolean).join(' · '),
                    run: () => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, txt);
                        Main.notify('Copiado', firstLine.slice(0, 48));
                    },
                    preview: col
                        ? {kind: 'color', color: col}
                        : {kind: 'clipboard', clip: it, isLink},
                };
                if (isLink)
                    item.altRun = () => openWebUri(txt.trim());
                out.push(item);
            }
        }
        return out;
    }

    _snippetItems(needle) {
        const userSnips = this._searchCache?.snips ?? [];
        const all = [...userSnips, ...BUILTIN_SNIPPETS];
        const items = [];
        for (const s of all) {
            if (this._matchText(`${s.label} ${s.text} ${s.desc || ''}`, needle)) {
                items.push({
                    tag: 'SNIPPET',
                    icon: 'utilities-terminal-symbolic',
                    title: s.label || s.text.slice(0, 48),
                    sub: s.desc || s.text.slice(0, 56),
                    run: () => expandSnippetVars(s.text, finalText => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, finalText);
                        Main.notify('Snippet copiado', s.label || 'Pronto na área de transferência');
                    }),
                    preview: {kind: 'snippet', snippet: s},
                });
            }
        }
        return items;
    }

    _emojiItems(needle) {
        const items = [];
        for (const [glyph, kw, cat] of EMOJI_CATALOG) {
            if (this._matchText(`${kw} ${cat}`, needle) || glyph === needle) {
                items.push({
                    tag: 'EMOJI',
                    emoji: glyph,
                    title: `${glyph}  ${kw.split(' ').slice(0, 4).join(' · ')}`,
                    sub: cat,
                    run: () => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, glyph);
                        Main.notify('Copiado', glyph);
                    },
                    preview: {kind: 'emoji', glyph, kw, cat},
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
                if (this._matchText(`${title} ${cls}`, needle)) {
                    const wsIdx = w.get_workspace?.()?.index?.() ?? 0;
                    const app = tracker.get_window_app(w);
                    items.push({
                        tag: `ÁREA ${wsIdx + 1}`,
                        app,
                        icon: 'focus-windows-symbolic',
                        title: title.slice(0, 58) || cls,
                        sub: app?.get_name?.() || cls,
                        run: () => {
                            w.get_workspace()?.activate(global.get_current_time());
                            Main.activateWindow(w);
                        },
                        altRun: () => {
                            try {
                                if (w.above) w.unmake_above();
                                else w.make_above();
                            } catch (_e) {}
                        },
                        preview: {kind: 'window', win: w, app, wsIdx, cls},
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
                preview: {kind: 'gemini', prompt},
            }];
        }

        // 1b) Prefixo "foto " / "fotos " / "pessoa " → Busca no app Fotos (org.brunogama.Fotos) com debounce 180 ms
        const fotosMatch = q.match(/^(?:fotos?|pessoa)\s+(.+)$/i);
        if (fotosMatch) {
            const term = fotosMatch[1].trim();
            if (this._fotosQuery !== term) {
                this._fotosQuery = term;
                this._fotosItems = null;
                this._fotosOffline = false;
                if (this._fotosTimerId) {
                    GLib.source_remove(this._fotosTimerId);
                    this._fotosTimerId = 0;
                }
                this._fotosTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
                    this._fotosTimerId = 0;
                    searchPhotos(term, 8).then(list => {
                        if (this._destroyed || this._fotosQuery !== term)
                            return;
                        if (list === null) {
                            this._fotosOffline = true;
                            this._fotosItems = [];
                        } else {
                            this._fotosOffline = false;
                            this._fotosItems = list;
                        }
                        this._renderResults?.(this._entry?.get_text?.() ?? raw, {skipRemote: true, preserveSel: true});
                    });
                    return GLib.SOURCE_REMOVE;
                });
            }
            if (this._fotosItems === null) {
                return [{
                    tag: 'FOTOS',
                    icon: 'image-x-generic-symbolic',
                    title: `Buscando "${term}" no Fotos…`,
                    sub: 'Consultando biblioteca local via D-Bus',
                    run: () => openInFotos(null),
                }];
            }
            if (this._fotosOffline) {
                return [{
                    tag: 'FOTOS',
                    icon: 'image-x-generic-symbolic',
                    title: 'Abra o app Fotos para buscar na biblioteca',
                    sub: 'Clique para iniciar o Fotos',
                    run: () => openInFotos(null),
                }];
            }
            if (!this._fotosItems.length) {
                return [{
                    tag: 'FOTOS',
                    icon: 'image-x-generic-symbolic',
                    title: `Nenhuma foto encontrada para "${term}"`,
                    sub: 'Clique para abrir o app Fotos',
                    run: () => openInFotos(null),
                }];
            }
            return this._fotosItems.slice(0, max).map(it => ({
                tag: it.is_favorite ? 'FAVORITA' : 'FOTO',
                icon: it.is_video ? 'video-x-generic-symbolic' : 'image-x-generic-symbolic',
                title: it.name || 'Foto',
                sub: it.date ? `${it.date} · ${it.path}` : it.path,
                run: () => openInFotos(it.path),
            }));
        }

        // 2) Prefixo "," ou chip Cópias (Histórico da área de transferência)
        if (q.startsWith(',') || /^clip\s+/i.test(q) || this._activeChip === 'clip') {
            const cleanQ = q.startsWith(',') ? q.slice(1).trim()
                : (/^clip\s+/i.test(q) ? q.replace(/^clip\s+/i, '').trim() : q);
            const needle = stripAccents(cleanQ);
            const list = this._clipboardItems(needle).slice(0, max);
            if (!list.length) {
                return [{
                    tag: '',
                    icon: 'edit-paste-symbolic',
                    title: 'Nenhuma cópia encontrada',
                    sub: '',
                    run: () => {},
                }];
            }
            return list;
        }

        // 3) Prefixo ";" ou chip Snippets
        if (q.startsWith(';') || this._activeChip === 'snips') {
            const needle = stripAccents(q.startsWith(';') ? q.slice(1).trim() : q);
            return this._snippetItems(needle).slice(0, max);
        }

        // 4) Prefixo ":" ou chip Emojis
        if (q.startsWith(':') || this._activeChip === 'emoji') {
            const needle = stripAccents(q.startsWith(':') ? q.slice(1).trim() : q);
            return this._emojiItems(needle).slice(0, max);
        }

        // 5) Prefixo ">" ou chip Ações
        if (q.startsWith('>') || this._activeChip === 'cmds') {
            const needle = stripAccents(q.startsWith('>') ? q.slice(1).trim() : q);
            return this._builtInActions()
                .filter(a => this._matchText(`${a.title} ${a.sub} ${a.kw}`, needle))
                .slice(0, max);
        }

        // 6) Chip Apps
        if (this._activeChip === 'apps')
            return this._searchApps(q, max).map(a => this._appToItem(a));

        // 7) Chip Janelas
        if (this._activeChip === 'wins')
            return this._windowItems(stripAccents(q)).slice(0, max);

        // 8) Modo "Tudo" (Spotlight unificado)
        const items = [];

        // Sem texto: mostra Apps mais usados (como o Super Launcher!)
        if (!q) {
            for (const app of this._searchApps('', max))
                items.push(this._appToItem(app));
            return items;
        }

        // Calculadora / Conversor / Fuso Horário / Cor no topo
        if (q.length >= 3) {
            const calc = this._evalQuery(q);
            if (calc) {
                items.push({
                    tag: calc.tag || 'CALC',
                    icon: calc.icon || 'accessories-calculator-symbolic',
                    color: calc.color || null,
                    title: calc.title,
                    sub: calc.sub,
                    run: () => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, calc.copy);
                        Main.notify('Copiado', calc.title);
                    },
                    altRun: calc.altCopy ? () => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, calc.altCopy);
                        Main.notify('Copiado', calc.altCopy);
                    } : undefined,
                    preview: calc.preview,
                });
            }
        }

        const needle = stripAccents(q);

        // Aplicativos (prioridade máxima ao buscar no Super!)
        for (const app of this._searchApps(q, 4))
            items.push(this._appToItem(app));

        // Janelas abertas
        for (const w of this._windowItems(needle).slice(0, 2))
            items.push(w);

        // Google Agenda (eventos sincronizados + criar evento direto no Google Agenda)
        for (const ev of this._calendarItems(q, needle))
            items.push(ev);

        // Produtos Google + YouTube + GitHub
        for (const gi of this._googleItems(q))
            items.push(gi);

        // Resultados nativos do sistema (Contatos sync Google, Arquivos, Configurações, Firefox…)
        for (const rem of this._remoteItems)
            items.push(rem);

        // Ações rápidas & Toggles diretos do ShellDeck / Galaxy
        for (const a of this._builtInActions()) {
            if (this._matchText(`${a.title} ${a.sub} ${a.kw}`, needle)) {
                items.push(a.preview?.kind === 'toggle' ? a : {...a, tag: ''});
                if (items.length >= max) break;
            }
        }

        // Notas, Tarefas, Cópias e Snippets
        if (needle.length >= 2 && items.length < max && this._searchCache) {
            const {prof, tasksLines, notesLines} = this._searchCache;
            for (let i = 0; i < tasksLines.length; i++) {
                const line = tasksLines[i];
                if (this._matchText(line, needle)) {
                    const clean = line.replace(/^\s*[-*]\s+\[[ xX]\]\s+/, '').trim();
                    const ctx = tasksLines.slice(Math.max(0, i - 1), Math.min(tasksLines.length, i + 4))
                        .map(l => l.trim()).filter(Boolean);
                    items.push({
                        tag: 'TAREFA',
                        icon: 'checkbox-checked-symbolic',
                        title: clean.slice(0, 56),
                        sub: `Tarefa (${prof})`,
                        run: () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, clean),
                        preview: {kind: 'note', badge: `Tarefa · ${prof}`, text: clean, context: ctx},
                    });
                    break;
                }
            }
            for (let i = 0; i < notesLines.length; i++) {
                const line = notesLines[i];
                if (line.trim() && this._matchText(line, needle)) {
                    const clean = line.trim();
                    const ctx = notesLines.slice(Math.max(0, i - 1), Math.min(notesLines.length, i + 5))
                        .map(l => l.trim()).filter(Boolean);
                    items.push({
                        tag: 'NOTA',
                        icon: 'document-edit-symbolic',
                        title: clean.slice(0, 56),
                        sub: `Nota (${prof})`,
                        run: () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, clean),
                        preview: {kind: 'note', badge: `Nota · ${prof}`, text: clean, context: ctx},
                    });
                    break;
                }
            }
            if (needle.length >= 3 && items.length < max) {
                for (const cl of this._clipboardItems(needle).slice(0, 2))
                    items.push(cl);
            }
            for (const sn of this._snippetItems(needle).slice(0, 2))
                items.push(sn);
        }

        if (!items.length && q.length >= 2) {
            if (this._settings.get_boolean('palette-system-search')) {
                items.push({
                    tag: 'Google',
                    icon: 'web-browser-symbolic',
                    title: q.slice(0, 58),
                    sub: 'Pesquisar no Google',
                    run: () => openWebUri(`https://www.google.com/search?q=${encodeURIComponent(q)}`),
                    preview: {kind: 'web', service: 'Google', query: q, domain: 'google.com', actionLabel: 'Pesquisar'},
                });
            } else {
                items.push({
                    tag: '',
                    icon: 'system-search-symbolic',
                    title: 'Nenhum resultado',
                    sub: '',
                    run: () => {},
                });
            }
        }

        return items.slice(0, max);
    }

    _renderResults(query, {skipRemote = false, preserveSel = false} = {}) {
        if (!this._list) return;
        const [px, py] = global.get_pointer();
        this._hoverGuardPos = [px, py];

        if (!skipRemote) {
            if (query.trim() !== this._lastQuery) {
                this._remoteItems = [];
                this._lastQuery = query.trim();
            }
            this._queryRemoteProviders(query);
        }

        const prevSel = preserveSel ? this._selIdx : 0;
        this._list.destroy_all_children();
        this._results = this._buildResults(query);
        this._rowBtns = [];
        this._selIdx = Math.max(0, Math.min(Math.max(0, this._results.length - 1), prevSel));

        this._results.forEach((it, idx) => {
            const row = new St.BoxLayout({style_class: 'sd-palette-row-inner', x_expand: true});
            if (it.color) {
                row.add_child(new St.Widget({
                    style_class: 'sd-palette-color-dot',
                    style: `background-color: ${it.color.hex};`,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            } else if (it.emoji) {
                row.add_child(new St.Label({
                    text: it.emoji,
                    style_class: 'sd-palette-emoji-ico',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            } else if (typeof it.createIcon === 'function') {
                const ic = it.createIcon();
                if (ic) {
                    ic.y_align = Clutter.ActorAlign.CENTER;
                    row.add_child(ic);
                }
            } else if (it.app) {
                const ic = it.app.create_icon_texture(26);
                ic.y_align = Clutter.ActorAlign.CENTER;
                row.add_child(ic);
            } else {
                const badge = new St.Bin({
                    style_class: 'sd-palette-ico-badge',
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({icon_name: it.icon || 'system-run-symbolic', icon_size: 15}),
                });
                row.add_child(badge);
            }

            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            const tLbl = new St.Label({text: it.title, style_class: 'sd-palette-item-title'});
            tLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(tLbl);
            if (it.sub) {
                const sLbl = new St.Label({text: it.sub, style_class: 'sd-palette-item-sub'});
                sLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                col.add_child(sLbl);
            }
            row.add_child(col);

            if (it.tag) {
                row.add_child(new St.Label({
                    text: it.tag,
                    style_class: 'sd-palette-tag',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            const b = new St.Button({
                style_class: idx === this._selIdx ? 'button sd-palette-row sd-palette-row-on' : 'button sd-palette-row',
                can_focus: true,
                x_expand: true,
                child: row,
            });
            b.connect('clicked', () => {
                this._selIdx = idx;
                this._runSelected(false);
            });
            b.connect('notify::hover', () => {
                if (!b.hover) return;
                const [mx, my] = global.get_pointer();
                if (this._hoverGuardPos && mx === this._hoverGuardPos[0] && my === this._hoverGuardPos[1])
                    return;
                this._hoverGuardPos = null;
                this._userNavigated = true;
                this._select(idx, false);
            });
            this._list.add_child(b);
            this._rowBtns.push(b);
        });

        this._renderPreview(this._results[this._selIdx] ?? null);
    }

    _select(idx, ensureVisible = true) {
        if (!this._rowBtns.length) return;
        const nextIdx = Math.max(0, Math.min(this._rowBtns.length - 1, idx));
        const changed = nextIdx !== this._selIdx;
        this._selIdx = nextIdx;
        for (let i = 0; i < this._rowBtns.length; i++) {
            if (i === this._selIdx)
                this._rowBtns[i].add_style_class_name('sd-palette-row-on');
            else
                this._rowBtns[i].remove_style_class_name('sd-palette-row-on');
        }
        if (ensureVisible && this._scroll && this._rowBtns[this._selIdx]) {
            try { ensureActorVisibleInScrollView(this._scroll, this._rowBtns[this._selIdx]); } catch (_e) {}
        }
        if (changed || this._showingAgora)
            this._renderPreview(this._results[this._selIdx] ?? null);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // PAINEL LATERAL DE VISUALIZAÇÃO AO VIVO (CONTROL CENTER GLASS)
    // ═══════════════════════════════════════════════════════════════════════════

    _setPreviewActions(actions) {
        if (!this._previewActions) return;
        this._previewActions.destroy_all_children();
        if (!actions || !actions.length) {
            this._previewActions.visible = false;
            return;
        }
        for (const a of actions) {
            const btn = new St.Button({
                label: a.label,
                style_class: `button sd-pv-btn${a.primary ? ' sd-pv-btn-primary' : ''}${a.danger ? ' sd-pv-btn-danger' : ''}`,
                can_focus: false,
                x_expand: true,
            });
            btn.connect('clicked', () => {
                if (a.keepOpen) {
                    try { a.onClick(); } catch (e) { console.error(`[meny] preview action: ${e.message}`); }
                } else {
                    this.close();
                    try { a.onClick(); } catch (e) { console.error(`[meny] preview action: ${e.message}`); }
                }
            });
            this._previewActions.add_child(btn);
        }
        this._previewActions.visible = true;
    }

    _makeWindowClone(win, maxW, maxH) {
        try {
            const actor = win?.get_compositor_private?.();
            if (!actor || !actor.get_stage?.()) return null;
            const rect = win.get_frame_rect?.();
            const sw = actor.width > 0 ? actor.width : (rect?.width || 1280);
            const sh = actor.height > 0 ? actor.height : (rect?.height || 720);
            const scale = Math.min(maxW / sw, maxH / sh, 1);
            const cw = Math.max(48, Math.round(sw * scale));
            const ch = Math.max(36, Math.round(sh * scale));
            const clone = new Clutter.Clone({source: actor, width: cw, height: ch});
            return new St.Bin({
                style_class: 'sd-pv-win-frame',
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                child: clone,
            });
        } catch (_e) {
            return null;
        }
    }

    _addPvMetaRow(parent, chips) {
        if (!chips.length) return;
        const row = new St.BoxLayout({style_class: 'sd-pv-chips', x_align: Clutter.ActorAlign.CENTER});
        for (const text of chips) {
            row.add_child(new St.Label({text, style_class: 'sd-pv-chip'}));
        }
        parent.add_child(row);
    }

    _addWrappedLabel(parent, text, styleClass) {
        const lbl = new St.Label({text, style_class: styleClass, x_expand: true});
        lbl.clutter_text.line_wrap = true;
        lbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        lbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        parent.add_child(lbl);
        return lbl;
    }

    _renderPreview(item) {
        if (!this._previewBody) return;
        this._cancelPreview();
        this._previewBody.destroy_all_children();
        this._setPreviewActions([]);

        const q = (this._entry?.get_text() || '').trim();
        if (!this._userNavigated && !q && this._activeChip === 'all') {
            this._showingAgora = true;
            this._renderAgoraDashboard();
            return;
        }
        this._showingAgora = false;

        if (!item) {
            const empty = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-pv-center',
            });
            empty.add_child(new St.Icon({icon_name: 'system-search-symbolic', icon_size: 36, style_class: 'sd-pv-dim-ico'}));
            this._previewBody.add_child(empty);
            return;
        }

        const pv = item.preview || {};
        switch (pv.kind) {
        case 'color':
            this._renderColorPreview(pv.color);
            break;
        case 'window':
            this._renderWindowPreview(item, pv);
            break;
        case 'app':
            this._renderAppPreview(item, pv);
            break;
        case 'file':
            this._renderFilePreview(item, pv);
            break;
        case 'clipboard':
            this._renderClipboardPreview(item, pv);
            break;
        case 'calc':
            this._renderCalcPreview(item, pv);
            break;
        case 'event':
            this._renderEventPreview(item, pv);
            break;
        case 'web':
            this._renderWebPreview(item, pv);
            break;
        case 'toggle':
            this._renderTogglePreview(pv);
            break;
        case 'snippet':
            this._renderSnippetPreview(item, pv);
            break;
        case 'note':
            this._renderNotePreview(item, pv);
            break;
        case 'emoji':
            this._renderEmojiPreview(item, pv);
            break;
        case 'gemini':
            this._renderGeminiPreview(item, pv);
            break;
        default:
            this._renderGenericPreview(item, pv);
            break;
        }
    }

    // ── Dashboard "Agora" (exibido ao abrir vazio) ───────────────────────────
    _renderAgoraDashboard() {
        const body = this._previewBody;
        const now = new Date();
        const hr = now.getHours();
        const greet = hr < 12 ? 'Bom dia' : (hr < 18 ? 'Boa tarde' : 'Boa noite');
        const hhmm = now.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'});
        const dateStr = `${DOW_SHORT[now.getDay()]}, ${now.getDate()} ${MONTH_SHORT[now.getMonth()]}`;

        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-pv-agora-hdr'});
        const hdrCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        hdrCol.add_child(new St.Label({text: greet, style_class: 'sd-pv-agora-greet'}));
        hdrCol.add_child(new St.Label({text: dateStr, style_class: 'sd-pv-sub'}));
        hdr.add_child(hdrCol);
        hdr.add_child(new St.Label({text: hhmm, style_class: 'sd-pv-agora-clock', y_align: Clutter.ActorAlign.CENTER}));
        body.add_child(hdr);

        // 1) Card Clima
        const w = this._searchCache?.weather;
        if (w) {
            const wCard = new St.BoxLayout({x_expand: true, style_class: 'sd-pv-card'});
            wCard.add_child(new St.Icon({
                icon_name: w.icon || 'weather-few-clouds-symbolic',
                icon_size: 26,
                style_class: 'sd-pv-accent-ico',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const wc = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            wc.add_child(new St.Label({text: `${Math.round(Number(w.temp))}° · ${w.desc || ''}`, style_class: 'sd-pv-card-title'}));
            const loc = [w.neighborhood, w.city].filter(Boolean).join(', ');
            if (loc) {
                const l = new St.Label({text: loc, style_class: 'sd-pv-card-sub'});
                l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                wc.add_child(l);
            }
            wCard.add_child(wc);
            body.add_child(wCard);
        }

        // 2) Card Próximo compromisso
        const events = global._shelldeck?.getAgendaEvents?.() ?? [];
        const upcoming = events.find(e => e?.date instanceof Date && e.date.getTime() >= Date.now() - 15 * 60000);
        const evBtn = new St.Button({style_class: 'button sd-pv-card-btn', x_expand: true, can_focus: false});
        const evBox = new St.BoxLayout({x_expand: true, style_class: 'sd-pv-card-inner'});
        evBox.add_child(new St.Icon({
            icon_name: 'x-office-calendar-symbolic',
            icon_size: 20,
            style_class: 'sd-pv-accent-ico',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const evCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        if (upcoming) {
            const tStr = upcoming.allDay ? 'Dia todo'
                : upcoming.date.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'});
            const cd = fmtCountdown(upcoming.date);
            const sumLbl = new St.Label({text: String(upcoming.summary || '').slice(0, 44), style_class: 'sd-pv-card-title'});
            sumLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            evCol.add_child(sumLbl);
            evCol.add_child(new St.Label({text: [tStr, cd].filter(Boolean).join(' · '), style_class: 'sd-pv-card-sub'}));
        } else {
            evCol.add_child(new St.Label({text: 'Agenda livre', style_class: 'sd-pv-card-title'}));
            evCol.add_child(new St.Label({text: 'Nenhum evento próximo', style_class: 'sd-pv-card-sub'}));
        }
        evBox.add_child(evCol);
        evBtn.set_child(evBox);
        evBtn.connect('clicked', () => {
            this.close();
            openWebUri('https://calendar.google.com/calendar/u/0/r');
        });
        body.add_child(evBtn);

        // 3) Card Baterias (Notebook + Ecossistema Mobile — layout em grade 2 colunas com barra de nível)
        const gHub = global._shelldeck?.galaxy;
        const gState = gHub?.state;
        const nbBat = Number.isFinite(gState?.notebook?.battery)
            ? {pct: gState.notebook.battery, charging: Boolean(gState.notebook.charging)}
            : this._searchCache?.notebookBat;
        const bats = [];
        if (nbBat && Number.isFinite(nbBat.pct))
            bats.push({ico: 'computer-symbolic', label: 'Notebook', pct: Math.round(nbBat.pct), charging: nbBat.charging});
        if (Number.isFinite(gState?.s26?.battery))
            bats.push({ico: 'phone-symbolic', label: gState.s26.name || 'Smartphone', pct: Math.round(gState.s26.battery), charging: Boolean(gState.s26.charging)});
        if (Number.isFinite(gState?.watch?.battery))
            bats.push({ico: 'preferences-system-time-symbolic', label: gState.watch.name || 'Watch', pct: Math.round(gState.watch.battery), charging: Boolean(gState.watch.charging)});
        if (Number.isFinite(gState?.buds?.battery))
            bats.push({ico: 'audio-headphones-symbolic', label: gState.buds.name || 'Buds', pct: Math.round(gState.buds.battery), charging: false});

        if (bats.length) {
            const bCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-pv-card-col'});
            bCard.add_child(new St.Label({text: 'BATERIAS', style_class: 'sd-pv-kicker'}));
            const shown = bats.slice(0, 4);
            for (let i = 0; i < shown.length; i += 2) {
                const row = new St.BoxLayout({x_expand: true, style_class: 'sd-pv-bat-row'});
                row.layout_manager.homogeneous = true;
                for (const b of shown.slice(i, i + 2)) {
                    const pct = Math.max(0, Math.min(100, b.pct));
                    const cell = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        x_expand: true,
                        style_class: 'sd-pv-bat-cell',
                    });
                    const topRow = new St.BoxLayout({x_expand: true, style_class: 'sd-pv-bat-top'});
                    topRow.add_child(new St.Icon({
                        icon_name: b.ico,
                        icon_size: 14,
                        style_class: 'sd-pv-bat-ico',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                    const nameLbl = new St.Label({
                        text: b.label,
                        style_class: 'sd-pv-bat-lbl',
                        x_expand: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    topRow.add_child(nameLbl);
                    topRow.add_child(new St.Label({
                        text: `${pct}%${b.charging ? ' ⚡' : ''}`,
                        style_class: 'sd-pv-bat-val',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                    cell.add_child(topRow);

                    const barColor = (b.charging || pct >= 30) ? '#30d158'
                        : (pct >= 15 ? '#ff9f0a' : '#ff453a');
                    const track = new St.Widget({style_class: 'sd-pv-bat-track', x_expand: true, height: 4});
                    const fill = new St.Widget({
                        style_class: 'sd-pv-bat-fill',
                        height: 4,
                        width: 0,
                        style: `background-color: ${barColor};`,
                    });
                    track.add_child(fill);
                    track.connect('notify::allocation', () => {
                        const tw = track.width;
                        if (tw > 0)
                            fill.width = Math.max(4, Math.round((tw * pct) / 100));
                    });
                    cell.add_child(track);
                    row.add_child(cell);
                }
                bCard.add_child(row);
            }
            body.add_child(bCard);
        }

        // 4) Atalhos rápidos em grade 2×2 alinhada (keycap + rótulo na mesma linha)
        const qCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-pv-card-col'});
        qCard.add_child(new St.Label({text: 'ATALHOS', style_class: 'sd-pv-kicker'}));
        const quickRows = [
            [[',', 'Cópias'], [';', 'Snippets']],
            [[':', 'Emojis'], ['?', 'Gemini']],
        ];
        for (const pair of quickRows) {
            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-pv-bat-row'});
            row.layout_manager.homogeneous = true;
            for (const [pfx, lbl] of pair) {
                const hb = new St.Button({style_class: 'button sd-pv-quick-pill', can_focus: false, x_expand: true});
                const inner = new St.BoxLayout({x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-pv-quick-inner'});
                const keycap = new St.Bin({
                    style_class: 'sd-pv-quick-keycap',
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Label({
                        text: pfx,
                        style_class: 'sd-pv-quick-key',
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                    }),
                });
                inner.add_child(keycap);
                inner.add_child(new St.Label({
                    text: lbl,
                    style_class: 'sd-pv-quick-lbl',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                hb.set_child(inner);
                hb.connect('clicked', () => {
                    if (this._entry) {
                        this._entry.set_text(pfx);
                        this._entry.grab_key_focus();
                    }
                });
                row.add_child(hb);
            }
            qCard.add_child(row);
        }
        body.add_child(qCard);
    }

    // ── Cor ao vivo (#HEX / RGB / HSL + contraste) ───────────────────────────
    _renderColorPreview(col) {
        const body = this._previewBody;
        const swatch = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-pv-swatch',
            style: `background-color: ${col.hex};`,
        });
        swatch.add_child(new St.Label({
            text: col.hex,
            style_class: 'sd-pv-swatch-hex',
            style: `color: ${col.textOnColor};`,
        }));
        swatch.add_child(new St.Label({
            text: `Branco ${col.contrastWhite}:1 · Preto ${col.contrastBlack}:1`,
            style_class: 'sd-pv-swatch-sub',
            style: `color: ${col.textOnColor};`,
        }));
        body.add_child(swatch);

        for (const [k, val] of [['HEX', col.hex], ['RGB', col.rgb], ['HSL', col.hsl]]) {
            const btn = new St.Button({style_class: 'button sd-pv-card-btn', x_expand: true, can_focus: false});
            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-pv-kv-row'});
            row.add_child(new St.Label({text: k, style_class: 'sd-pv-kicker', y_align: Clutter.ActorAlign.CENTER}));
            row.add_child(new St.Label({text: val, style_class: 'sd-pv-kv-val', x_expand: true, x_align: Clutter.ActorAlign.END}));
            btn.set_child(row);
            btn.connect('clicked', () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, val);
                Main.notify('Cor copiada', val);
            });
            body.add_child(btn);
        }

        this._setPreviewActions([
            {label: 'Copiar HEX', primary: true, onClick: () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, col.hex);
                Main.notify('Cor copiada', col.hex);
            }},
            {label: 'Copiar RGB', onClick: () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, col.rgb);
                Main.notify('Cor copiada', col.rgb);
            }},
        ]);
    }

    // ── Prévia ao vivo de Janela (Clutter.Clone) ─────────────────────────────
    _renderWindowPreview(item, pv) {
        const body = this._previewBody;
        const w = pv.win;
        const maxW = Math.max(180, this._previewWidth - 32);
        const clone = this._makeWindowClone(w, maxW, 168);
        if (clone) {
            body.add_child(clone);
        } else {
            const icBox = new St.Bin({style_class: 'sd-pv-hero-box', x_expand: true, x_align: Clutter.ActorAlign.CENTER});
            icBox.set_child(pv.app ? pv.app.create_icon_texture(52) : new St.Icon({icon_name: 'focus-windows-symbolic', icon_size: 44}));
            body.add_child(icBox);
        }

        const fullTitle = w?.get_title?.() || item.title;
        this._addWrappedLabel(body, fullTitle, 'sd-pv-title');
        this._addWrappedLabel(body, pv.app?.get_name?.() || pv.cls || '', 'sd-pv-sub');

        const chips = [`Área ${pv.wsIdx + 1}`];
        try {
            if (w.is_maximized?.()) chips.push('Maximizada');
            if (w.minimized) chips.push('Minimizada');
            if (w.above) chips.push('No topo');
        } catch (_e) {}
        this._addPvMetaRow(body, chips);

        this._setPreviewActions([
            {label: 'Focar', primary: true, onClick: () => item.run()},
            {
                label: w?.above ? 'Desfixar' : 'Fixar',
                keepOpen: true,
                onClick: () => {
                    try {
                        if (w.above) w.unmake_above();
                        else w.make_above();
                    } catch (_e) {}
                    this._renderPreview(item);
                },
            },
            {
                label: 'Fechar',
                danger: true,
                keepOpen: true,
                onClick: () => {
                    try { w.delete(global.get_current_time()); } catch (_e) {}
                    if (this._entry)
                        this._renderResults(this._entry.get_text(), {skipRemote: true, preserveSel: true});
                },
            },
        ]);
    }

    // ── Prévia de Aplicativo (+ miniaturas das janelas abertas) ──────────────
    _renderAppPreview(item, pv) {
        const body = this._previewBody;
        const app = pv.app;
        const wins = app?.get_windows?.() ?? [];

        const hero = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-pv-hero',
        });
        hero.add_child(app.create_icon_texture(56));
        hero.add_child(new St.Label({text: app.get_name() || item.title, style_class: 'sd-pv-title-center'}));
        body.add_child(hero);

        if (pv.fullDesc)
            this._addWrappedLabel(body, pv.fullDesc, 'sd-pv-desc');

        if (wins.length) {
            const maxW = Math.max(180, this._previewWidth - 32);
            const live = this._makeWindowClone(wins[0], maxW, 132);
            if (live) body.add_child(live);
            this._addPvMetaRow(body, [wins.length === 1 ? '1 janela aberta' : `${wins.length} janelas abertas`]);
        }

        const actions = [{label: wins.length ? 'Focar' : 'Abrir', primary: true, onClick: () => item.run()}];
        if (item.altRun)
            actions.push({label: 'Nova janela', onClick: () => item.altRun()});
        this._setPreviewActions(actions);
    }

    // ── Prévia segura e assíncrona de Arquivo / Pasta ────────────────────────
    _renderFilePreview(item, pv) {
        const body = this._previewBody;
        const seq = ++this._previewSeq;
        const canc = new Gio.Cancellable();
        this._previewCanc = canc;
        const filePath = pv.path;

        body.add_child(new St.Label({text: 'Carregando prévia…', style_class: 'sd-pv-sub'}));

        const baseActions = [
            {label: 'Abrir', primary: true, onClick: () => openFilePath(filePath)},
            {label: 'Pasta', onClick: () => revealParentFolder(filePath)},
        ];
        this._setPreviewActions(baseActions);

        const f = Gio.File.new_for_path(filePath);
        queryInfoAsync(f, 'standard::type,standard::size,standard::content-type,time::modified', canc).then(async info => {
            if (this._destroyed || seq !== this._previewSeq || !this._previewBody) return;
            const ftype = info.get_file_type();
            const size = info.get_size();
            const ctype = info.get_content_type() || '';
            const mtime = info.get_attribute_uint64('time::modified') || 0;
            const name = pv.name || GLib.path_get_basename(filePath);

            if (ftype === Gio.FileType.REGULAR) {
                const regActions = [...baseActions];
                if (global._shelldeck?.dropShelf?.addFiles) {
                    regActions.push({
                        label: 'Prateleira',
                        onClick: () => global._shelldeck.dropShelf.addFiles([filePath]),
                    });
                }
                if (global._shelldeck?.galaxy?.sendFilesToS26) {
                    regActions.push({
                        label: global._shelldeck.galaxy.getPhoneShortName?.() || 'Celular',
                        onClick: () => global._shelldeck.galaxy.sendFilesToS26([filePath]),
                    });
                }
                this._setPreviewActions(regActions);
            }

            // Diretório
            if (ftype === Gio.FileType.DIRECTORY) {
                let entries = [];
                try {
                    entries = await listDirHeadAsync(f, 12, canc);
                } catch (_e) {}
                if (this._destroyed || seq !== this._previewSeq || !this._previewBody) return;
                this._previewBody.destroy_all_children();
                const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-pv-file-hdr'});
                hdr.add_child(new St.Icon({icon_name: 'folder-symbolic', icon_size: 28, style_class: 'sd-pv-accent-ico'}));
                const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                col.add_child(new St.Label({text: name, style_class: 'sd-pv-title'}));
                col.add_child(new St.Label({text: shortenHome(filePath), style_class: 'sd-pv-sub'}));
                hdr.add_child(col);
                this._previewBody.add_child(hdr);

                if (entries.length) {
                    const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-pv-card-col'});
                    for (const e of entries) {
                        const er = new St.BoxLayout({x_expand: true, style_class: 'sd-pv-dir-row'});
                        er.add_child(new St.Icon({icon_name: e.isDir ? 'folder-symbolic' : 'text-x-generic-symbolic', icon_size: 14, style_class: 'sd-pv-bat-ico'}));
                        const el = new St.Label({text: e.name, style_class: 'sd-pv-dir-lbl', x_expand: true});
                        el.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                        er.add_child(el);
                        box.add_child(er);
                    }
                    this._previewBody.add_child(box);
                } else {
                    this._addWrappedLabel(this._previewBody, 'Pasta vazia', 'sd-pv-sub');
                }
                return;
            }

            // Apenas arquivos regulares para leitura de conteúdo (protege contra FIFO/dispositivos)
            const isRegular = ftype === Gio.FileType.REGULAR;
            const maxW = Math.max(180, this._previewWidth - 32);

            // Imagem
            if (isRegular && (IMG_EXT.test(filePath) || ctype.startsWith('image/'))) {
                const content = await thumbContentAsync(filePath, maxW, 178, mtime);
                if (this._destroyed || seq !== this._previewSeq || !this._previewBody) return;
                this._previewBody.destroy_all_children();
                if (content) {
                    const [ok, pw, ph] = content.get_preferred_size();
                    const img = new St.Widget({
                        style_class: 'sd-pv-img',
                        content,
                        width: ok && pw > 0 ? Math.min(maxW, Math.round(pw)) : maxW,
                        height: ok && ph > 0 ? Math.min(178, Math.round(ph)) : 140,
                        x_align: Clutter.ActorAlign.CENTER,
                    });
                    this._previewBody.add_child(new St.Bin({x_expand: true, x_align: Clutter.ActorAlign.CENTER, child: img}));
                }
                this._addWrappedLabel(this._previewBody, name, 'sd-pv-title');
                this._addWrappedLabel(this._previewBody, shortenHome(filePath), 'sd-pv-sub');
                this._addPvMetaRow(this._previewBody, [fmtSize(size), ctype.replace('image/', '').toUpperCase()].filter(Boolean));
                return;
            }

            // Arquivos sensíveis (.env, chaves privadas, cofres) — nunca exibe conteúdo passivamente
            if (isRegular && SENSITIVE_FILE_RE.test(filePath)) {
                this._previewBody.destroy_all_children();
                const hero = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-pv-hero'});
                hero.add_child(new St.Icon({icon_name: 'channel-secure-symbolic', icon_size: 46, style_class: 'sd-pv-accent-ico'}));
                this._previewBody.add_child(hero);
                this._addWrappedLabel(this._previewBody, name, 'sd-pv-title-center');
                this._addWrappedLabel(this._previewBody, 'Arquivo sensível — prévia oculta por segurança', 'sd-pv-desc');
                this._addPvMetaRow(this._previewBody, [fmtSize(size), shortenHome(GLib.path_get_dirname(filePath))].filter(Boolean));
                return;
            }

            // Código / Texto (leitura segura limitada a 8 KB via readHeadBytesAsync)
            const isText = isRegular && !PDF_EXT.test(filePath) && (
                CODE_EXT.test(filePath) || ctype.startsWith('text/') ||
                ctype === 'application/json' || ctype === 'application/xml' || ctype === 'application/javascript'
            );
            if (isText) {
                let raw = '';
                try {
                    const bytes = await readHeadBytesAsync(f, MAX_PREVIEW_CODE_BYTES, canc);
                    raw = DEC.decode(bytes);
                } catch (_e) {}
                if (this._destroyed || seq !== this._previewSeq || !this._previewBody) return;
                this._previewBody.destroy_all_children();
                this._addWrappedLabel(this._previewBody, name, 'sd-pv-title');
                this._addPvMetaRow(this._previewBody, [fmtSize(size), shortenHome(GLib.path_get_dirname(filePath))].filter(Boolean));
                if (raw.trim()) {
                    const codeBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-pv-code-box'});
                    const lbl = new St.Label({style_class: 'sd-pv-code', x_expand: true});
                    lbl.clutter_text.line_wrap = true;
                    lbl.clutter_text.line_wrap_mode = Pango.WrapMode.CHAR;
                    try {
                        lbl.clutter_text.set_markup(highlightCodeMarkup(raw));
                    } catch (_e) {
                        lbl.text = raw.slice(0, 1200);
                    }
                    codeBox.add_child(lbl);
                    this._previewBody.add_child(codeBox);
                }
                return;
            }

            // PDF (somente metadados — nunca executa pdftoppm automaticamente em navegação passiva) ou arquivo genérico
            this._previewBody.destroy_all_children();
            const hero = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-pv-hero'});
            hero.add_child(new St.Icon({
                icon_name: PDF_EXT.test(filePath) ? 'application-pdf-symbolic' : 'text-x-generic-symbolic',
                icon_size: 48,
                style_class: 'sd-pv-accent-ico',
            }));
            this._previewBody.add_child(hero);
            this._addWrappedLabel(this._previewBody, name, 'sd-pv-title');
            this._addWrappedLabel(this._previewBody, shortenHome(filePath), 'sd-pv-sub');
            this._addPvMetaRow(this._previewBody, [fmtSize(size), ctype].filter(Boolean));
        }).catch(() => {
            if (this._destroyed || seq !== this._previewSeq || !this._previewBody) return;
            this._previewBody.destroy_all_children();
            this._addWrappedLabel(this._previewBody, pv.name || item.title, 'sd-pv-title');
            this._addWrappedLabel(this._previewBody, shortenHome(filePath), 'sd-pv-sub');
        });
    }

    // ── Prévia do Histórico da Área de Transferência ─────────────────────────
    _renderClipboardPreview(item, pv) {
        const body = this._previewBody;
        const clip = pv.clip;

        if (clip.kind === 'image' && pv.imagePath) {
            const seq = ++this._previewSeq;
            const maxW = Math.max(180, this._previewWidth - 32);
            body.add_child(new St.Label({text: 'Carregando imagem…', style_class: 'sd-pv-sub'}));
            thumbContentAsync(pv.imagePath, maxW, 196, 0).then(content => {
                if (this._destroyed || seq !== this._previewSeq || !this._previewBody) return;
                this._previewBody.destroy_all_children();
                if (content) {
                    const [ok, pw, ph] = content.get_preferred_size();
                    const img = new St.Widget({
                        style_class: 'sd-pv-img',
                        content,
                        width: ok && pw > 0 ? Math.min(maxW, Math.round(pw)) : maxW,
                        height: ok && ph > 0 ? Math.min(196, Math.round(ph)) : 140,
                    });
                    this._previewBody.add_child(new St.Bin({x_expand: true, x_align: Clutter.ActorAlign.CENTER, child: img}));
                }
                this._addPvMetaRow(this._previewBody, [
                    fmtSize(clip.size || 0),
                    fmtRelTime(clip.ts),
                    clip.pinned ? 'Fixada' : '',
                ].filter(Boolean));
            }).catch(() => {});
            this._setPreviewActions([{label: 'Copiar imagem', primary: true, onClick: () => item.run()}]);
            return;
        }

        const txt = String(clip.text || '');
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-pv-card-col'});
        box.add_child(new St.Label({text: pv.isLink ? 'LINK COPIADO' : 'ÁREA DE TRANSFERÊNCIA', style_class: 'sd-pv-kicker'}));
        this._addWrappedLabel(box, txt.slice(0, 1400), 'sd-pv-text-block');
        body.add_child(box);
        this._addPvMetaRow(body, [
            `${txt.length} caracteres`,
            fmtRelTime(clip.ts),
            clip.pinned ? 'Fixado' : '',
        ].filter(Boolean));

        const actions = [{label: 'Copiar novamente', primary: true, onClick: () => item.run()}];
        if (pv.isLink && item.altRun)
            actions.push({label: 'Abrir link', onClick: () => item.altRun()});
        this._setPreviewActions(actions);
    }

    // ── Prévia Calculadora / Moeda / Unidades / Fuso ─────────────────────────
    _renderCalcPreview(item, pv) {
        const body = this._previewBody;
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-pv-center',
        });
        card.add_child(new St.Label({text: (pv.category || 'Resultado').toUpperCase(), style_class: 'sd-pv-kicker'}));
        card.add_child(new St.Label({text: pv.bigValue || item.title, style_class: 'sd-pv-big-val'}));
        if (pv.detail)
            this._addWrappedLabel(card, pv.detail, 'sd-pv-desc');
        body.add_child(card);

        this._setPreviewActions([
            {label: 'Copiar resultado', primary: true, onClick: () => item.run()},
        ]);
    }

    // ── Prévia Evento Google Agenda ──────────────────────────────────────────
    _renderEventPreview(item, pv) {
        const body = this._previewBody;
        const d = pv.date instanceof Date ? pv.date : new Date();
        const badge = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-pv-cal-badge',
        });
        badge.add_child(new St.Label({text: DOW_SHORT[d.getDay()].toUpperCase(), style_class: 'sd-pv-cal-dow'}));
        badge.add_child(new St.Label({text: String(d.getDate()), style_class: 'sd-pv-cal-day'}));
        badge.add_child(new St.Label({text: MONTH_SHORT[d.getMonth()].toUpperCase(), style_class: 'sd-pv-cal-mon'}));
        body.add_child(new St.Bin({x_expand: true, x_align: Clutter.ActorAlign.CENTER, child: badge}));

        this._addWrappedLabel(body, pv.summary || item.title, 'sd-pv-title-center');
        const cd = fmtCountdown(d);
        this._addPvMetaRow(body, [pv.dayLabel, pv.timeLabel, cd].filter(Boolean));

        this._setPreviewActions([
            {label: 'Abrir no Google Agenda', primary: true, onClick: () => item.run()},
        ]);
    }

    // ── Prévia Atalhos Google / YouTube / GitHub ─────────────────────────────
    _renderWebPreview(item, pv) {
        const body = this._previewBody;
        const hero = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-pv-center',
        });
        hero.add_child(new St.Icon({icon_name: item.icon || 'web-browser-symbolic', icon_size: 46, style_class: 'sd-pv-accent-ico'}));
        hero.add_child(new St.Label({text: (pv.service || 'Web').toUpperCase(), style_class: 'sd-pv-kicker'}));
        this._addWrappedLabel(hero, pv.query || item.title, 'sd-pv-title-center');
        if (pv.domain)
            hero.add_child(new St.Label({text: pv.domain, style_class: 'sd-pv-sub'}));
        body.add_child(hero);

        const actions = [{label: pv.actionLabel || 'Abrir', primary: true, onClick: () => item.run()}];
        if (item.altRun)
            actions.push({label: pv.altLabel || 'Alternativa', onClick: () => item.altRun()});
        this._setPreviewActions(actions);
    }

    // ── Prévia Toggle Direto de Recurso do ShellDeck ─────────────────────────
    _renderTogglePreview(pv) {
        const body = this._previewBody;
        const isOn = Boolean(pv.get());
        const hero = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-pv-center',
        });
        hero.add_child(new St.Icon({
            icon_name: pv.icon || 'preferences-system-symbolic',
            icon_size: 46,
            style_class: isOn ? 'sd-pv-accent-ico' : 'sd-pv-dim-ico',
        }));
        hero.add_child(new St.Label({text: pv.title, style_class: 'sd-pv-title-center'}));
        if (pv.desc)
            this._addWrappedLabel(hero, pv.desc, 'sd-pv-desc');
        hero.add_child(new St.Label({
            text: isOn ? 'ATIVADO' : 'DESATIVADO',
            style_class: isOn ? 'sd-pv-state-on' : 'sd-pv-state-off',
        }));
        body.add_child(hero);

        this._setPreviewActions([
            {
                label: isOn ? 'Desativar agora' : 'Ativar agora',
                primary: !isOn,
                keepOpen: true,
                onClick: () => {
                    pv.set(!isOn);
                    if (this._entry)
                        this._renderResults(this._entry.get_text(), {skipRemote: true, preserveSel: true});
                },
            },
        ]);
    }

    // ── Prévia de Snippet (sem ler {clipboard} passivamente) ─────────────────
    _renderSnippetPreview(item, pv) {
        const body = this._previewBody;
        const s = pv.snippet;
        this._addPvMetaRow(body, [s.label || 'Snippet', 'Texto rápido']);
        if (s.desc)
            this._addWrappedLabel(body, s.desc, 'sd-pv-sub');

        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-pv-card-col'});
        box.add_child(new St.Label({text: 'PRÉVIA EXPANDIDA', style_class: 'sd-pv-kicker'}));
        this._addWrappedLabel(box, previewSnippetText(s.text), 'sd-pv-text-block');
        body.add_child(box);

        this._setPreviewActions([
            {label: 'Copiar expandido', primary: true, onClick: () => item.run()},
        ]);
    }

    // ── Prévia de Nota / Tarefa com contexto ─────────────────────────────────
    _renderNotePreview(item, pv) {
        const body = this._previewBody;
        this._addPvMetaRow(body, [pv.badge || 'Nota']);
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-pv-card-col'});
        this._addWrappedLabel(box, pv.text || item.title, 'sd-pv-title');
        if (Array.isArray(pv.context) && pv.context.length > 1) {
            box.add_child(new St.Label({text: 'CONTEXTO', style_class: 'sd-pv-kicker'}));
            this._addWrappedLabel(box, pv.context.join('\n'), 'sd-pv-text-block');
        }
        body.add_child(box);

        this._setPreviewActions([
            {label: 'Copiar texto', primary: true, onClick: () => item.run()},
        ]);
    }

    // ── Prévia de Emoji gigante ──────────────────────────────────────────────
    _renderEmojiPreview(item, pv) {
        const body = this._previewBody;
        const hero = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-pv-center',
        });
        hero.add_child(new St.Label({text: pv.glyph, style_class: 'sd-pv-emoji-big'}));
        this._addPvMetaRow(hero, [pv.cat, emojiCodepoints(pv.glyph)].filter(Boolean));
        this._addWrappedLabel(hero, pv.kw.split(' ').join(' · '), 'sd-pv-desc');
        body.add_child(hero);

        this._setPreviewActions([
            {label: 'Copiar emoji', primary: true, onClick: () => item.run()},
        ]);
    }

    // ── Prévia Gemini direto ─────────────────────────────────────────────────
    _renderGeminiPreview(item, pv) {
        const body = this._previewBody;
        const hero = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-pv-center',
        });
        hero.add_child(new St.Icon({icon_name: 'starred-symbolic', icon_size: 46, style_class: 'sd-pv-accent-ico'}));
        hero.add_child(new St.Label({text: 'GEMINI IA', style_class: 'sd-pv-kicker'}));
        this._addWrappedLabel(hero, pv.prompt || 'Digite sua pergunta após "?"', 'sd-pv-title-center');
        body.add_child(hero);

        this._setPreviewActions([
            {label: 'Perguntar ao Gemini', primary: true, onClick: () => item.run()},
        ]);
    }

    // ── Prévia genérica (RemoteSearch Contatos/Configs/Firefox & Ações) ──────
    _renderGenericPreview(item, pv) {
        const body = this._previewBody;
        const hero = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-pv-center',
        });
        if (typeof item.createLargeIcon === 'function') {
            const ic = item.createLargeIcon();
            if (ic) hero.add_child(ic);
        } else if (item.app) {
            hero.add_child(item.app.create_icon_texture(52));
        } else {
            hero.add_child(new St.Icon({icon_name: item.icon || 'system-run-symbolic', icon_size: 44, style_class: 'sd-pv-accent-ico'}));
        }
        if (pv.providerName || item.tag)
            hero.add_child(new St.Label({text: String(pv.providerName || item.tag).toUpperCase(), style_class: 'sd-pv-kicker'}));
        this._addWrappedLabel(hero, pv.fullTitle || item.title, 'sd-pv-title-center');
        const desc = pv.fullDesc || item.sub;
        if (desc)
            this._addWrappedLabel(hero, desc, 'sd-pv-desc');
        body.add_child(hero);

        if (item.title !== 'Nenhum resultado' && item.title !== 'Nenhuma cópia encontrada') {
            this._setPreviewActions([
                {label: 'Abrir', primary: true, onClick: () => item.run()},
            ]);
        }
    }

    _runSelected(secondary = false) {
        const chosen = this._results[this._selIdx];
        if (!chosen) {
            this.close();
            return;
        }
        const fn = (secondary && typeof chosen.altRun === 'function') ? chosen.altRun : chosen.run;
        this.close();
        if (fn) {
            try { fn(); } catch (e) { console.error(`[meny] palette action: ${e.message}`); }
        }
    }

    destroy() {
        this._destroyed = true;
        this._unbindKey();
        this._unbindSuperKey();
        this.close();
        try { this._searchSettings?.disconnectObject(this); } catch (_e) {}
        this._searchSettings = null;
        this._remoteProviders = [];
        try { this._appSystem?.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._a11ySettings = null;
    }
}
