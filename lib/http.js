// HTTP JSON seguro (Soup 3): NO_REDIRECT, HTTPS obrigatório para credenciais externas,
// leitura em fluxo com teto real de 16 MB, prazo global e suporte a Gio.Cancellable.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const CHUNK_SIZE = 65536;
const LOCAL_HOST_RE = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|[a-z0-9-]+\.local)(?::\d+)?(?:\/|$)/i;

let session = null;
const activeCancellables = new Set();

// Em GJS + Libsoup 3, códigos fora do enum Soup.Status (como HTTP 429) lançam exceção em get_status().
function readSoupStatus(msg) {
    try {
        return Number(msg.get_status());
    } catch (e) {
        const m = /^(\d{3})\b/.exec(String(e?.message ?? ''));
        return m ? Number(m[1]) : 0;
    }
}

function hasSensitiveHeaders(headers) {
    if (!headers || typeof headers !== 'object')
        return false;
    return Object.keys(headers).some(k => /^(authorization|x-goog-api-key|apikey|x-api-key)$/i.test(k));
}

function validateUrl(url, headers) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url))
        throw new Error('URL inválida');
    if (hasSensitiveHeaders(headers) && /^http:\/\//i.test(url) && !LOCAL_HOST_RE.test(url))
        throw new Error('HTTPS obrigatório para envio de credenciais a hosts externos');
}

function readStreamBounded(stream, cancellable) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        const pump = () => {
            stream.read_bytes_async(CHUNK_SIZE, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                let bytes;
                try {
                    bytes = s.read_bytes_finish(res);
                } catch (e) {
                    try { s.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                    reject(e);
                    return;
                }
                const arr = bytes.toArray();
                if (!arr.length) {
                    try { s.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                    const merged = new Uint8Array(total);
                    let off = 0;
                    for (const c of chunks) {
                        merged.set(c, off);
                        off += c.length;
                    }
                    resolve(merged);
                    return;
                }
                total += arr.length;
                if (total > MAX_RESPONSE_BYTES) {
                    try { cancellable?.cancel(); } catch (_e) {}
                    try { s.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                    reject(new Error('Resposta HTTP excede o limite seguro (16 MB)'));
                    return;
                }
                chunks.push(arr);
                pump();
            });
        };
        pump();
    });
}

async function sendJsonRequest(method, url, body, headers, timeoutSec, externalCancellable) {
    validateUrl(url, headers);
    session ??= new Soup.Session({timeout: 20, idle_timeout: 30});

    const msg = Soup.Message.new(method, url);
    if (!msg)
        throw new Error('URL inválida');
    // Nunca seguir redirecionamentos 3xx (evita vazamento de x-goog-api-key / PAT)
    msg.set_flags(Soup.MessageFlags.NO_REDIRECT);

    if (headers && typeof headers === 'object') {
        for (const [k, v] of Object.entries(headers)) {
            if (k && v != null)
                msg.request_headers.replace(String(k), String(v));
        }
    }
    if (body !== undefined && body !== null) {
        const payload = new TextEncoder().encode(JSON.stringify(body));
        msg.set_request_body_from_bytes('application/json', new GLib.Bytes(payload));
    }

    const cancel = new Gio.Cancellable();
    activeCancellables.add(cancel);
    let extId = 0;
    if (externalCancellable) {
        if (externalCancellable.is_cancelled()) {
            activeCancellables.delete(cancel);
            throw new Error('Requisição cancelada');
        }
        extId = externalCancellable.connect(() => {
            extId = 0;
            cancel.cancel();
        });
    }

    let timedOut = false;
    let tid = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, Math.max(5, Math.round(timeoutSec)), () => {
        tid = 0;
        timedOut = true;
        cancel.cancel();
        return GLib.SOURCE_REMOVE;
    });

    try {
        const stream = await new Promise((resolve, reject) => {
            session.send_async(msg, GLib.PRIORITY_DEFAULT, cancel, (s, res) => {
                try {
                    resolve(s.send_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
        });
        const arr = await readStreamBounded(stream, cancel);
        const status = readSoupStatus(msg);
        const raw = new TextDecoder().decode(arr);
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (_e) {}

        if (status < 200 || status >= 300) {
            const detail = parsed?.error?.message || `HTTP ${status}`;
            const err = new Error(detail);
            err.status = status;
            throw err;
        }
        return parsed ?? {};
    } catch (e) {
        if (timedOut)
            throw new Error(`Tempo esgotado (${timeoutSec}s)`);
        throw e;
    } finally {
        if (tid) {
            GLib.source_remove(tid);
            tid = 0;
        }
        if (extId && externalCancellable && !externalCancellable.is_cancelled()) {
            const id = extId;
            extId = 0;
            try { externalCancellable.disconnect(id); } catch (_e) {}
        }
        activeCancellables.delete(cancel);
    }
}

export async function getJson(url, headers = null, timeoutSec = 15, cancellable = null) {
    return await sendJsonRequest('GET', url, null, headers, timeoutSec, cancellable);
}

export async function postJson(url, body, headers = null, timeoutSec = 45, cancellable = null) {
    return await sendJsonRequest('POST', url, body ?? {}, headers, timeoutSec, cancellable);
}

export function closeHttp() {
    for (const c of [...activeCancellables]) {
        try { c.cancel(); } catch (_e) {}
    }
    activeCancellables.clear();
    session?.abort();
    session = null;
}
