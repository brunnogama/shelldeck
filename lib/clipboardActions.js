// Ações Rápidas Inteligentes para a Área de Transferência (ShellDeck)
// Transformações locais O(n) (JSON preservando inteiros 64-bit e ordem das chaves,
// HEX ↔ RGB, limpeza de rastreadores em URLs, limpeza segura de texto, extração de links/e-mails)
// e integrações com Drop Shelf e Gemini.

const MAX_JSON_LEN = 120_000;
const MAX_SCAN_LEN = 8_000;

const TRACKING_PARAMS = new Set([
    'fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'igshid',
    'gbraid', 'wbraid', 'ttclid', 'twclid', 'mkt_tok',
    'mc_cid', 'mc_eid', 'ref_src', '_hsenc', '_hsmi',
    'tt_medium', 'tt_content',
]);

const HTML_TAG_RE = /<\/?(?:div|span|p|br|a|b|i|u|em|strong|h[1-6]|ul|ol|li|table|tr|td|th|pre|code|blockquote|img|hr|section|article|header|footer|nav|main|font|style|script)(?:\s*\/?|\s+[a-zA-Z_:][\w:.-]*\s*=[^<>]{0,140})>/gi;
const EMAIL_TOKEN_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
const RETINA_ASSET_RE = /@[1-4]x\.(?:png|jpe?g|webp|svg|gif)$/i;

export function parseColor(text) {
    const t = (text ?? '').trim();
    const hex = t.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    if (hex) {
        let h = hex[1];
        if (h.length === 3)
            h = h.split('').map(c => c + c).join('');
        const r = parseInt(h.slice(0, 2), 16);
        const g = parseInt(h.slice(2, 4), 16);
        const b = parseInt(h.slice(4, 6), 16);
        const a = h.length === 8 ? Math.round((parseInt(h.slice(6, 8), 16) / 255) * 100) / 100 : 1;
        return {format: 'hex', r, g, b, a};
    }
    const rgb = t.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)$/i);
    if (rgb) {
        const r = Number(rgb[1]);
        const g = Number(rgb[2]);
        const b = Number(rgb[3]);
        const a = rgb[4] !== undefined ? Number(rgb[4]) : 1;
        if (r > 255 || g > 255 || b > 255 || !Number.isFinite(a) || a < 0 || a > 1)
            return null;
        return {format: 'rgb', r, g, b, a};
    }
    return null;
}

export function convertColor(text) {
    const c = parseColor(text);
    if (!c)
        return null;
    if (c.format === 'hex') {
        if (c.a < 1)
            return {label: 'Para RGBA', value: `rgba(${c.r}, ${c.g}, ${c.b}, ${c.a})`};
        return {label: 'Para RGB', value: `rgb(${c.r}, ${c.g}, ${c.b})`};
    }
    const toHex = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    const base = `#${toHex(c.r)}${toHex(c.g)}${toHex(c.b)}`;
    if (c.a < 1)
        return {label: 'Para HEX', value: `${base}${toHex(c.a * 255)}`};
    return {label: 'Para HEX', value: base};
}

export function cleanTrackingParams(rawUrl) {
    const t = (rawUrl ?? '').trim();
    const hashIdx = t.indexOf('#');
    const qIdx = t.indexOf('?');
    // Ignora '?' que apareça apenas dentro do fragmento (#/rota?...)
    if (qIdx < 0 || (hashIdx >= 0 && qIdx > hashIdx))
        return null;
    const base = t.slice(0, qIdx);
    const query = hashIdx >= 0 ? t.slice(qIdx + 1, hashIdx) : t.slice(qIdx + 1);
    const hash = hashIdx >= 0 ? t.slice(hashIdx) : '';

    const parts = query.split('&').filter(Boolean);
    const kept = [];
    let removed = 0;
    for (const part of parts) {
        const eq = part.indexOf('=');
        const key = (eq >= 0 ? part.slice(0, eq) : part).toLowerCase();
        if (key.startsWith('utm_') || TRACKING_PARAMS.has(key)) {
            removed++;
            continue;
        }
        kept.push(part);
    }
    if (!removed)
        return null;
    return kept.length ? `${base}?${kept.join('&')}${hash}` : `${base}${hash}`;
}

export function isValidJsonContainer(text) {
    const t = (text ?? '').trim();
    if (t.length < 2 || t.length > MAX_JSON_LEN)
        return false;
    const first = t[0];
    if (first !== '{' && first !== '[')
        return false;
    try {
        JSON.parse(t);
        return true;
    } catch (_e) {
        return false;
    }
}

// Formata ou minifica JSON por tokenização direta (O(n)):
// preserva inteiros de 64 bits, decimais (1.0) e ordem original das chaves sem corrupção.
export function formatJsonSafe(text, pretty = true) {
    const t = (text ?? '').trim();
    if (!isValidJsonContainer(t))
        return null;

    const out = [];
    let depth = 0;
    let i = 0;
    const n = t.length;

    const nextNonWs = pos => {
        let j = pos;
        while (j < n && (t[j] === ' ' || t[j] === '\t' || t[j] === '\n' || t[j] === '\r'))
            j++;
        return j < n ? t[j] : '';
    };

    while (i < n) {
        const ch = t[i];
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            i++;
            continue;
        }
        if (ch === '"') {
            let j = i + 1;
            while (j < n) {
                if (t[j] === '\\') {
                    j += 2;
                    continue;
                }
                if (t[j] === '"') {
                    j++;
                    break;
                }
                j++;
            }
            out.push(t.slice(i, j));
            i = j;
            continue;
        }
        if (ch === '{' || ch === '[') {
            const close = ch === '{' ? '}' : ']';
            if (nextNonWs(i + 1) === close) {
                out.push(ch + close);
                i = t.indexOf(close, i + 1) + 1;
                continue;
            }
            depth++;
            out.push(pretty ? `${ch}\n${'  '.repeat(depth)}` : ch);
            i++;
            continue;
        }
        if (ch === '}' || ch === ']') {
            depth = Math.max(0, depth - 1);
            out.push(pretty ? `\n${'  '.repeat(depth)}${ch}` : ch);
            i++;
            continue;
        }
        if (ch === ',') {
            out.push(pretty ? `,\n${'  '.repeat(depth)}` : ',');
            i++;
            continue;
        }
        if (ch === ':') {
            out.push(pretty ? ': ' : ':');
            i++;
            continue;
        }
        // Números, true, false, null — copiados exatamente como vieram
        let j = i;
        while (j < n && !' \t\n\r{}[],:"'.includes(t[j]))
            j++;
        out.push(t.slice(i, j));
        i = j;
    }
    return out.join('');
}

// Limpeza segura em tempo linear O(n): remove apenas tags HTML conhecidas, espaços à direita
// e linhas em branco excessivas, preservando indentação inicial, genéricos (List<T>) e e-mails.
export function cleanPlainText(text) {
    if (!text)
        return '';
    const stripped = text.replace(HTML_TAG_RE, '').replace(/\r\n/g, '\n');
    const lines = stripped.split('\n').map(line => {
        const trimmedEnd = line.trimEnd();
        const leadMatch = trimmedEnd.match(/^[ \t]*/);
        const lead = leadMatch ? leadMatch[0] : '';
        const body = trimmedEnd.slice(lead.length).replace(/[ \t]{2,}/g, ' ');
        return lead + body;
    });
    const out = [];
    let blankRun = 0;
    for (const line of lines) {
        if (line.trim() === '') {
            blankRun++;
            if (blankRun <= 1)
                out.push('');
        } else {
            blankRun = 0;
            out.push(line);
        }
    }
    return out.join('\n').trim();
}

export function extractUrls(text) {
    if (!text)
        return [];
    const sample = text.length > MAX_SCAN_LEN ? text.slice(0, MAX_SCAN_LEN) : text;
    const tokens = sample.split(/[\s<>"']+/);
    const seen = new Set();
    const out = [];
    for (let tok of tokens) {
        if (!tok)
            continue;
        const h1 = tok.indexOf('https://');
        const h2 = tok.indexOf('http://');
        const start = h1 >= 0 && h2 >= 0 ? Math.min(h1, h2) : Math.max(h1, h2);
        if (start < 0)
            continue;
        tok = tok.slice(start);
        // Remove pontuação solta no final, preservando ')' balanceado (ex.: Wikipedia Foo_(bar))
        while (tok.length > 8) {
            const last = tok[tok.length - 1];
            if ('.,;:!?'.includes(last)) {
                tok = tok.slice(0, -1);
                continue;
            }
            if (last === ')') {
                const opens = (tok.match(/\(/g) ?? []).length;
                const closes = (tok.match(/\)/g) ?? []).length;
                if (closes > opens) {
                    tok = tok.slice(0, -1);
                    continue;
                }
            }
            if (last === ']' || last === '}') {
                tok = tok.slice(0, -1);
                continue;
            }
            break;
        }
        if (tok.length > 8 && !seen.has(tok)) {
            seen.add(tok);
            out.push(tok);
        }
    }
    return out;
}

export function extractEmails(text) {
    if (!text)
        return [];
    const sample = text.length > MAX_SCAN_LEN ? text.slice(0, MAX_SCAN_LEN) : text;
    const tokens = sample.split(/[\s<>,;()\[\]"']+/);
    const seen = new Set();
    const out = [];
    for (let tok of tokens) {
        if (!tok || tok.length > 120 || !tok.includes('@'))
            continue;
        if (/^mailto:/i.test(tok))
            tok = tok.slice(7);
        if (tok.includes(':'))
            continue;
        tok = tok.replace(/^[.,!?]+|[.,!?]+$/g, '');
        if (!tok || RETINA_ASSET_RE.test(tok))
            continue;
        if (EMAIL_TOKEN_RE.test(tok) && !seen.has(tok)) {
            seen.add(tok);
            out.push(tok);
        }
    }
    return out;
}

/**
 * Retorna até 3 ações inteligentes contextuais para um item da área de transferência.
 * Deve ser chamado sob demanda (lazy) ao clicar no botão de ações.
 */
export function getSmartActions(item) {
    if (!item)
        return [];
    const actions = [];

    if (item.kind === 'image' && item.file) {
        actions.push({
            id: 'dropshelf',
            label: 'Drop Shelf',
            icon: 'folder-download-symbolic',
            type: 'dropshelf',
        });
        if (!item.mime || item.mime === 'image/png') {
            actions.push({
                id: 'gemini-image',
                label: 'Gemini',
                icon: 'starred-symbolic',
                type: 'gemini-image',
            });
        }
        return actions;
    }

    const text = typeof item.text === 'string' ? item.text : '';
    const trimmed = text.trim();
    if (!trimmed)
        return [];

    if (item.kind === 'color') {
        const conv = convertColor(trimmed);
        if (conv) {
            actions.push({
                id: 'convert-color',
                label: conv.label,
                icon: 'color-select-symbolic',
                type: 'transform',
                run: () => conv.value,
            });
        }
        return actions;
    }

    if (item.kind === 'link') {
        const cleaned = cleanTrackingParams(trimmed);
        if (cleaned) {
            actions.push({
                id: 'clean-url',
                label: 'Limpar URL',
                icon: 'edit-clear-symbolic',
                type: 'transform',
                run: () => cleaned,
            });
        }
        actions.push({
            id: 'gemini-link',
            label: 'Gemini',
            icon: 'starred-symbolic',
            type: 'gemini-text',
            prompt: `Explique do que se trata este link ou sugira o que verificar nele:\n${trimmed.slice(0, 2000)}`,
        });
        return actions;
    }

    // kind === 'text'
    if (isValidJsonContainer(trimmed)) {
        const pretty = formatJsonSafe(trimmed, true);
        const mini = formatJsonSafe(trimmed, false);
        if (pretty && pretty !== trimmed) {
            actions.push({
                id: 'json-pretty',
                label: 'Formatar JSON',
                icon: 'format-indent-more-symbolic',
                type: 'transform',
                run: () => pretty,
            });
        }
        if (mini && mini !== trimmed) {
            actions.push({
                id: 'json-mini',
                label: 'Minificar',
                icon: 'format-justify-fill-symbolic',
                type: 'transform',
                run: () => mini,
            });
        }
    }

    const urls = extractUrls(text);
    if (urls.length > 0) {
        actions.push({
            id: 'extract-urls',
            label: urls.length > 1 ? `Links (${urls.length})` : 'Extrair link',
            icon: 'web-browser-symbolic',
            type: 'transform',
            run: () => urls.join('\n'),
        });
    }

    const emails = extractEmails(text);
    if (emails.length > 0) {
        actions.push({
            id: 'extract-emails',
            label: emails.length > 1 ? `E-mails (${emails.length})` : 'Extrair e-mail',
            icon: 'mail-unread-symbolic',
            type: 'transform',
            run: () => emails.join('\n'),
        });
    }

    const cleanedText = cleanPlainText(text);
    if (cleanedText && cleanedText !== text && cleanedText !== trimmed) {
        actions.push({
            id: 'clean-text',
            label: 'Limpar texto',
            icon: 'edit-clear-symbolic',
            type: 'transform',
            run: () => cleanedText,
        });
    }

    if (trimmed.length >= 40) {
        actions.push({
            id: 'gemini-text',
            label: 'Gemini',
            icon: 'starred-symbolic',
            type: 'gemini-text',
            prompt: `Resuma ou explique brevemente em português:\n\n${trimmed.slice(0, 4000)}`,
        });
    } else if (trimmed.length <= 240 && /[a-zA-ZÀ-ÿ]/.test(trimmed)) {
        const upper = trimmed.toUpperCase();
        const lower = trimmed.toLowerCase();
        if (trimmed !== upper) {
            actions.push({
                id: 'to-upper',
                label: 'MAIÚSCULAS',
                icon: 'format-text-larger-symbolic',
                type: 'transform',
                run: () => upper,
            });
        } else if (trimmed !== lower) {
            actions.push({
                id: 'to-lower',
                label: 'minúsculas',
                icon: 'format-text-smaller-symbolic',
                type: 'transform',
                run: () => lower,
            });
        }
    }

    return actions.slice(0, 3);
}
