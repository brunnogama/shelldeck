// Memória pessoal, histórico persistente unificado, importador do Google Takeout
// e leitor de contexto local do ShellDeck para o Gemini (100% local, permissão 0600).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {getNotesFile, getTasksFile, getWorkspaceProfile} from './profilesStore.js';

const DATA_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny']);
const MEMORY_PATH = GLib.build_filenamev([DATA_DIR, 'gemini-memory.txt']);
const HISTORY_PATH = GLib.build_filenamev([DATA_DIR, 'gemini-history.json']);
const IMPORTED_PATH = GLib.build_filenamev([DATA_DIR, 'gemini-imported.json']);
const DEADLINES_PATH = GLib.build_filenamev([DATA_DIR, 'deadlines.json']);

const DEC = new TextDecoder();
const ENC = new TextEncoder();

const STOPWORDS = new Set([
    'a', 'o', 'e', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'nos', 'nas',
    'um', 'uma', 'uns', 'umas', 'para', 'por', 'com', 'sem', 'que', 'qual', 'quais',
    'como', 'onde', 'quando', 'quem', 'porque', 'porquê', 'mas', 'ou', 'se', 'ao',
    'aos', 'à', 'às', 'pelo', 'pela', 'pelos', 'pelas', 'isso', 'isto', 'esse', 'essa',
    'este', 'esta', 'meu', 'minha', 'meus', 'minhas', 'seu', 'sua', 'seus', 'suas',
    'eu', 'vc', 'voce', 'você', 'ele', 'ela', 'nos', 'nós', 'eles', 'elas', 'me', 'te',
    'ser', 'estar', 'ter', 'fazer', 'ir', 'vai', 'vou', 'pode', 'posso', 'quero', 'preciso',
    'sobre', 'mais', 'menos', 'muito', 'muita', 'tambem', 'também', 'ja', 'já', 'nao', 'não',
    'sim', 'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'are', 'was', 'what',
    'how', 'can', 'you', 'your', 'about', 'into', 'just', 'like', 'help',
]);

function ensureDir() {
    try {
        GLib.mkdir_with_parents(DATA_DIR, 0o700);
    } catch (_e) {}
}

function readTextSync(path) {
    try {
        if (!GLib.file_test(path, GLib.FileTest.EXISTS))
            return '';
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? DEC.decode(bytes) : '';
    } catch (_e) {
        return '';
    }
}

function writePrivateSync(path, text) {
    try {
        ensureDir();
        const f = Gio.File.new_for_path(path);
        f.replace_contents(
            ENC.encode(text),
            null,
            false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
            null
        );
        try { GLib.chmod(path, 0o600); } catch (_e) {}
        return true;
    } catch (e) {
        console.error(`[meny] gemini storage (${path}): ${e.message}`);
        return false;
    }
}

// ── Memória pessoal fixa ("Sobre mim") ───────────────────────────────────
export function readMemory() {
    return readTextSync(MEMORY_PATH).trim();
}

export function saveMemory(text) {
    return writePrivateSync(MEMORY_PATH, String(text ?? '').trim());
}

export function appendMemory(fact) {
    const clean = String(fact ?? '').trim();
    if (!clean) return false;
    const cur = readMemory();
    const next = cur ? `${cur}\n- ${clean}` : `- ${clean}`;
    return saveMemory(next);
}

// ── Histórico persistente unificado da cápsula ───────────────────────────
export function readHistory() {
    try {
        const raw = readTextSync(HISTORY_PATH);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter(m => m && (m.role === 'user' || m.role === 'model') && typeof m.text === 'string')
            .slice(-40);
    } catch (_e) {
        return [];
    }
}

export function saveHistory(messages) {
    const clean = (messages ?? [])
        .filter(m => m && !m.error && (m.role === 'user' || m.role === 'model') && typeof m.text === 'string')
        .slice(-40)
        .map(m => ({
            role: m.role,
            text: m.text.slice(0, 12000),
            ...(m.raw && m.raw !== m.text ? {raw: m.raw.slice(0, 12000)} : {}),
            ...(Array.isArray(m.sources) && m.sources.length ? {sources: m.sources.slice(0, 6)} : {}),
        }));
    return writePrivateSync(HISTORY_PATH, JSON.stringify(clean));
}

// ── Histórico importado do Google Takeout / JSON / HTML / TXT ────────────
let _importedCache = null;

function sanitizeImported(arr) {
    if (!Array.isArray(arr)) return [];
    const clean = [];
    for (const it of arr) {
        if (!it || typeof it !== 'object')
            continue;
        const q = typeof it.q === 'string' ? it.q : '';
        const a = typeof it.a === 'string' ? it.a : '';
        if (!q && !a)
            continue;
        clean.push({
            q,
            a,
            t: typeof it.t === 'string' ? it.t : '',
        });
    }
    return clean;
}

export function readImported() {
    if (_importedCache !== null)
        return _importedCache;
    try {
        const raw = readTextSync(IMPORTED_PATH);
        if (!raw) {
            _importedCache = [];
            return _importedCache;
        }
        _importedCache = sanitizeImported(JSON.parse(raw));
        return _importedCache;
    } catch (_e) {
        _importedCache = [];
        return _importedCache;
    }
}

export function saveImported(items) {
    const clean = sanitizeImported(items ?? []);
    _importedCache = clean;
    return writePrivateSync(IMPORTED_PATH, JSON.stringify(clean));
}

export function clearImported() {
    _importedCache = [];
    return writePrivateSync(IMPORTED_PATH, '[]');
}

export function getImportedStats() {
    const items = readImported();
    return {count: items.length};
}

function stripHtml(html) {
    return (html ?? '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function cleanTakeoutPrompt(s) {
    return (s ?? '')
        .replace(/^(Prompted|Perguntou|Você perguntou|Asked|Used Gemini Apps:?)\s+/i, '')
        .trim();
}

function parseTakeoutJson(raw) {
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.conversations) ? parsed.conversations
            : (Array.isArray(parsed?.items) ? parsed.items : []));
    const out = [];
    for (const entry of arr) {
        if (!entry || typeof entry !== 'object')
            continue;
        // Formato oficial Google Takeout (MyActivity.json / MinhaAtividade.json)
        const prompt = cleanTakeoutPrompt(entry.title || entry.prompt || entry.question || '');
        let answer = '';
        if (Array.isArray(entry.safeHtmlItem) && entry.safeHtmlItem.length)
            answer = stripHtml(entry.safeHtmlItem.map(x => x?.html ?? '').join('\n'));
        else if (typeof entry.response === 'string')
            answer = entry.response.trim();
        else if (typeof entry.answer === 'string')
            answer = entry.answer.trim();
        else if (Array.isArray(entry.subtitles) && entry.subtitles.length)
            answer = entry.subtitles.map(s => s?.name ?? '').filter(Boolean).join(' · ');

        const time = String(entry.time || entry.timestamp || entry.date || '').slice(0, 25);
        const text = [prompt, answer].filter(Boolean).join('\n').trim();
        if (text.length >= 6) {
            out.push({
                t: time,
                q: prompt.slice(0, 600),
                a: answer.slice(0, 1200),
            });
        }
    }
    return out;
}

function parseTakeoutHtml(raw) {
    const out = [];
    // Blocos de atividade do Google Takeout HTML ficam em content-cell
    const cellRe = /<div[^>]*class="[^"]*content-cell[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
    let m;
    while ((m = cellRe.exec(raw)) !== null) {
        const txt = stripHtml(m[1]);
        if (!txt || txt.length < 12)
            continue;
        const lines = txt.split('\n').map(l => l.trim()).filter(Boolean);
        if (!lines.length) continue;
        const q = cleanTakeoutPrompt(lines[0]);
        const rest = lines.slice(1).join('\n').trim();
        if (q.length >= 6 || rest.length >= 12) {
            out.push({
                t: '',
                q: q.slice(0, 600),
                a: rest.slice(0, 1200),
            });
        }
    }
    if (out.length)
        return out;
    // Fallback para HTML simples: quebra em blocos de texto
    return parsePlainText(stripHtml(raw));
}

function parsePlainText(raw) {
    const blocks = (raw ?? '')
        .replace(/\r\n/g, '\n')
        .split(/\n{2,}/)
        .map(b => b.trim())
        .filter(b => b.length >= 12);
    return blocks.map(b => ({
        t: '',
        q: b.slice(0, 600),
        a: b.length > 600 ? b.slice(600, 1600) : '',
    }));
}

export function importTakeoutFile(filePath) {
    if (!filePath || !GLib.file_test(filePath, GLib.FileTest.IS_REGULAR))
        throw new Error('Arquivo não encontrado');
    try {
        const info = Gio.File.new_for_path(filePath).query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
        if ((info?.get_size?.() ?? 0) > 25 * 1024 * 1024)
            throw new Error('Arquivo excede o limite de 25 MB');
    } catch (e) {
        if (/25 MB/.test(e.message)) throw e;
    }
    const raw = readTextSync(filePath);
    if (!raw.trim())
        throw new Error('Arquivo vazio');

    const lower = filePath.toLowerCase();
    let parsed = [];
    if (lower.endsWith('.json')) {
        parsed = parseTakeoutJson(raw);
    } else if (lower.endsWith('.html') || lower.endsWith('.htm')) {
        parsed = parseTakeoutHtml(raw);
    } else {
        // Tenta JSON se começar com [ ou {, senão texto plano / Markdown
        const trimmed = raw.trim();
        if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
            try { parsed = parseTakeoutJson(raw); }
            catch (_e) { parsed = parsePlainText(raw); }
        } else {
            parsed = parsePlainText(raw);
        }
    }

    if (!parsed.length)
        throw new Error('Nenhuma conversa encontrada neste arquivo');

    // Mescla sem duplicatas (chave pelo início da pergunta + data) e mantém até 3000 registros
    const existing = readImported();
    const seen = new Set(existing.map(it => `${it.t}|${(it.q || '').slice(0, 120)}`));
    let added = 0;
    for (const it of parsed) {
        const key = `${it.t}|${(it.q || '').slice(0, 120)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        existing.push(it);
        added++;
    }
    const trimmedList = existing.slice(-3000);
    saveImported(trimmedList);
    return {added, total: trimmedList.length};
}

// ── Busca local leve nos históricos importados (RAG em memória) ──────────
function tokenize(text) {
    return (text ?? '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(w => w.length >= 3 && !STOPWORDS.has(w));
}

export function findRelevantImported(query, maxItems = 5, maxChars = 2600) {
    const items = readImported();
    if (!items.length)
        return '';
    const qTokens = [...new Set(tokenize(query))];
    if (!qTokens.length)
        return '';

    const scored = [];
    const total = items.length;
    for (let i = 0; i < total; i++) {
        const it = items[i];
        const hay = `${it.q || ''} ${it.a || ''}`
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '');
        let hits = 0;
        for (const tok of qTokens) {
            if (hay.includes(tok))
                hits += tok.length >= 6 ? 2.2 : 1.2;
        }
        if (hits > 0) {
            // Pequeno bônus para conversas mais recentes
            const recency = (i / Math.max(1, total)) * 0.4;
            scored.push({score: hits + recency, it});
        }
    }
    if (!scored.length)
        return '';
    scored.sort((a, b) => b.score - a.score);

    const lines = [];
    let used = 0;
    for (const {it} of scored.slice(0, maxItems)) {
        const dateTag = it.t ? `[${it.t.slice(0, 10)}] ` : '';
        const snippet = `${dateTag}Pergunta: ${(it.q || '').slice(0, 260)}${it.a ? `\nResumo: ${it.a.slice(0, 320)}` : ''}`;
        if (used + snippet.length > maxChars)
            break;
        lines.push(snippet);
        used += snippet.length;
    }
    return lines.join('\n---\n');
}

// ── Contexto vivo do ShellDeck (Notas, Tarefas e Prazos) ─────────────────
export function buildShellDeckContext(settings) {
    const sections = [];
    const profile = getWorkspaceProfile(settings);

    // 1) Tarefas abertas
    try {
        const tf = getTasksFile(settings, profile);
        const raw = readTextSync(tf.get_path());
        if (raw.trim()) {
            const open = raw.split('\n')
                .map(l => l.trim())
                .filter(l => l && !/^-?\s*\[[xX]\]/.test(l))
                .slice(0, 15);
            if (open.length)
                sections.push(`Tarefas pendentes (${profile}):\n${open.join('\n')}`);
        }
    } catch (_e) {}

    // 2) Notas rápidas
    try {
        const nf = getNotesFile(settings, profile);
        const raw = readTextSync(nf.get_path()).trim();
        if (raw)
            sections.push(`Notas rápidas (${profile}):\n${raw.slice(0, 1100)}`);
    } catch (_e) {}

    // 3) Prazos e provas
    try {
        const raw = readTextSync(DEADLINES_PATH);
        if (raw) {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr) && arr.length) {
                const lines = arr.slice(0, 10).map(d => `- ${d.title || 'Prazo'} (${d.date || ''})`);
                sections.push(`Prazos e provas:\n${lines.join('\n')}`);
            }
        }
    } catch (_e) {}

    return sections.join('\n\n').slice(0, 2500);
}
