// Funções puras de decodificação de cabeçalhos de e-mail (RFC 2047 etc.).
import GLib from 'gi://GLib';

export function decodeBytes(bytes, charset) {
    const cs = (charset || 'utf-8').toLowerCase();
    try {
        return new TextDecoder(cs).decode(bytes);
    } catch (_e) {
        try {
            const data = GLib.convert(bytes, -1, 'UTF-8', cs);
            return new TextDecoder('utf-8').decode(data);
        } catch (_e2) {
            return new TextDecoder('utf-8', {fatal: false}).decode(bytes);
        }
    }
}

function qDecode(text) {
    const out = [];
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '_') {
            out.push(0x20);
        } else if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(text.substr(i + 1, 2))) {
            out.push(parseInt(text.substr(i + 1, 2), 16));
            i += 2;
        } else {
            out.push(ch.charCodeAt(0) & 0xff);
        }
    }
    return Uint8Array.from(out);
}

/** Decodifica "=?UTF-8?B?...?=" / "=?ISO-8859-1?Q?...?=" dentro de um cabeçalho. */
export function decodeMimeWords(value) {
    if (!value)
        return '';
    // palavras codificadas adjacentes: espaço entre elas é descartado
    const joined = value.replace(/(\?=)\s+(=\?)/g, '$1$2');
    return joined.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
        (_m, charset, enc, text) => {
            try {
                const bytes = enc.toUpperCase() === 'B'
                    ? GLib.base64_decode(text)
                    : qDecode(text);
                return decodeBytes(bytes, charset.split('*')[0]);
            } catch (_e) {
                return text;
            }
        });
}

/** Separa "Nome <end@dominio>" em {name, address}. */
export function parseAddress(value) {
    const text = decodeMimeWords(value ?? '').trim();
    const m = text.match(/^(.*?)\s*<([^>]+)>\s*$/);
    if (m) {
        const name = m[1].replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1').trim();
        return {name: name || m[2], address: m[2]};
    }
    return {name: text, address: text};
}

/** Transforma o bloco de cabeçalhos em {from, subject, date}. */
export function parseHeaders(raw) {
    const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ');
    const headers = {};
    for (const line of unfolded.split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i <= 0)
            continue;
        const key = line.slice(0, i).trim().toLowerCase();
        if (!(key in headers))
            headers[key] = line.slice(i + 1).trim();
    }
    return {
        from: parseAddress(headers['from']),
        subject: decodeMimeWords(headers['subject'] ?? '') || '(sem assunto)',
        date: headers['date'] ?? null,
        contentType: headers['content-type'] ?? 'text/plain',
        encoding: (headers['content-transfer-encoding'] ?? '7bit').toLowerCase(),
    };
}

function decodeQuotedPrintable(text) {
    const joined = text.replace(/=\r?\n/g, '');
    const out = [];
    for (let i = 0; i < joined.length; i++) {
        const ch = joined[i];
        if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(joined.substr(i + 1, 2))) {
            out.push(parseInt(joined.substr(i + 1, 2), 16));
            i += 2;
        } else {
            out.push(ch.charCodeAt(0) & 0xff);
        }
    }
    return Uint8Array.from(out);
}

function decodeBody(raw, encoding, charset) {
    try {
        let bytes;
        if (encoding === 'base64') {
            const clean = raw.replace(/[^A-Za-z0-9+/=]/g, '');
            const usable = clean.slice(0, clean.length - (clean.length % 4));
            bytes = GLib.base64_decode(usable);
        } else if (encoding === 'quoted-printable') {
            bytes = decodeQuotedPrintable(raw);
        } else {
            bytes = new TextEncoder().encode(raw);
        }
        return decodeBytes(bytes, charset);
    } catch (_e) {
        return '';
    }
}

function htmlToText(html) {
    return html
        .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>|<\/li>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function charsetOf(contentType) {
    return contentType.match(/charset="?([^";\s]+)"?/i)?.[1] ?? 'utf-8';
}

/**
 * Prévia (texto simples, ~140 caracteres) a partir do início do corpo.
 *
 * @param {{contentType: string, encoding: string}} h cabeçalhos da mensagem
 * @param {string} body primeiros bytes do corpo (BODY[TEXT])
 */
export function extractPreview(h, body, max = 140) {
    let text = '';
    const ct = h.contentType ?? 'text/plain';
    if (/multipart\//i.test(ct)) {
        const boundary = ct.match(/boundary="?([^";\r\n]+)"?/i)?.[1];
        if (boundary) {
            const parts = body.split(`--${boundary}`).slice(1);
            let plain = null;
            let html = null;
            for (const part of parts) {
                const idx = part.search(/\r?\n\r?\n/);
                if (idx < 0)
                    continue;
                const head = part.slice(0, idx);
                const content = part.slice(idx).replace(/^\r?\n\r?\n/, '');
                const pct = head.match(/content-type:\s*([^\r\n;]+)/i)?.[1]?.toLowerCase() ?? '';
                const cte = head.match(/content-transfer-encoding:\s*(\S+)/i)?.[1]?.toLowerCase() ?? '7bit';
                const cs = charsetOf(head);
                if (pct.includes('text/plain') && plain === null)
                    plain = decodeBody(content, cte, cs);
                else if (pct.includes('text/html') && html === null)
                    html = htmlToText(decodeBody(content, cte, cs));
                else if (pct.includes('multipart/') && plain === null) {
                    // alternativa aninhada: tenta de novo com o conteúdo interno
                    plain = extractPreview({contentType: head.match(/content-type:\s*([\s\S]*?)\r?\n(?!\s)/i)?.[1] ?? '', encoding: cte}, content, 400);
                }
            }
            text = plain || html || '';
        }
    } else if (/text\/html/i.test(ct)) {
        text = htmlToText(decodeBody(body, h.encoding, charsetOf(ct)));
    } else if (/text\//i.test(ct)) {
        text = decodeBody(body, h.encoding, charsetOf(ct));
    }
    // sem citações, links longos e espaços repetidos
    text = text.split(/\r?\n/).filter(l => !l.startsWith('>')).join(' ')
        .replace(/https?:\/\/\S+/g, '')
        .replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** "Fri, 18 Dec 2026 21:00:00 -0300" -> Date (ou null). */
export function parseDate(value) {
    if (!value)
        return null;
    const cleaned = value.replace(/\s*\(.*\)\s*$/, '');
    const t = Date.parse(cleaned);
    return Number.isNaN(t) ? null : new Date(t);
}

export function formatShortDate(date, now = new Date()) {
    if (!date)
        return '';
    const sameDay = date.toDateString() === now.toDateString();
    const pad = n => String(n).padStart(2, '0');
    if (sameDay)
        return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString())
        return 'ontem';
    const sameYear = date.getFullYear() === now.getFullYear();
    return sameYear
        ? `${pad(date.getDate())}/${pad(date.getMonth() + 1)}`
        : `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${String(date.getFullYear()).slice(2)}`;
}

/** Data no formato IMAP (SINCE): 18-Dec-2026 */
export function imapDate(date) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug',
        'Sep', 'Oct', 'Nov', 'Dec'];
    return `${date.getDate()}-${months[date.getMonth()]}-${date.getFullYear()}`;
}
