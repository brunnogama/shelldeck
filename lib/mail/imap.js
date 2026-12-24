// Cliente IMAP mínimo (somente leitura): lista e-mails não lidos e lidos
// recentes de uma caixa. Suporta XOAUTH2 (Google/Microsoft) e senha.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {extractPreview, imapDate, parseDate, parseHeaders} from './parse.js';

Gio._promisify(Gio.SocketClient.prototype, 'connect_to_host_async',
    'connect_to_host_finish');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async',
    'read_line_finish');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async',
    'read_bytes_finish');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async',
    'write_all_finish');
Gio._promisify(Gio.IOStream.prototype, 'close_async', 'close_finish');

const TIMEOUT_SECONDS = 25;
const COMMAND_DEADLINE_MS = 60_000;
const MAX_COMMAND_LINES = 50_000;
const MAX_LITERAL_BYTES = 10 * 1024 * 1024;
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', {fatal: false});

const quote = s => `"${String(s).replace(/[\r\n]/g, '').replace(/(["\\])/g, '\\$1')}"`;
const checkUid = uid => {
    const n = Number(uid);
    if (!Number.isInteger(n) || n <= 0)
        throw new ImapError('UID inválido');
    return n;
};

export class ImapError extends Error {}

export class ImapClient {
    constructor({host, port = 993, acceptBadCert = false}) {
        this._host = host;
        this._port = port;
        this._acceptBadCert = acceptBadCert;
        this._tag = 0;
        this._cancellable = new Gio.Cancellable();
        this._caps = new Set();
    }

    _arm() {
        this._disarm();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            TIMEOUT_SECONDS, () => {
                this._timer = 0;
                this._cancellable.cancel();
                return GLib.SOURCE_REMOVE;
            });
    }

    _disarm() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
    }

    async connect() {
        const client = new Gio.SocketClient({tls: true});
        if (this._acceptBadCert) {
            // Aceita exclusivamente CA desconhecida via accept-certificate (mantém validação de host, expiração e revogação)
            client.connect('event', (_client, event, _connectable, connection) => {
                if (event === Gio.SocketClientEvent.TLS_HANDSHAKING && connection) {
                    connection.connect('accept-certificate', (_conn, _peerCert, errors) =>
                        errors === Gio.TlsCertificateFlags.UNKNOWN_CA);
                }
            });
            console.warn(`[meny] IMAP ${this._host}: conta GOA marcada para aceitar CA desconhecida (validação de host/expiração mantida)`);
        }
        this._arm();
        try {
            this._conn = await client.connect_to_host_async(
                `${this._host}:${this._port}`, this._port, this._cancellable);
        } finally {
            this._disarm();
        }
        this._in = new Gio.DataInputStream({
            base_stream: this._conn.get_input_stream(),
            close_base_stream: false,
            newline_type: Gio.DataStreamNewlineType.ANY,
        });
        this._out = this._conn.get_output_stream();

        const greeting = await this._readLine();
        if (!greeting.startsWith('* OK') && !greeting.startsWith('* PREAUTH'))
            throw new ImapError(`Resposta inesperada: ${greeting.slice(0, 60)}`);
    }

    async _readLine() {
        this._arm();
        try {
            const [bytes] = await this._in.read_line_async(
                GLib.PRIORITY_DEFAULT, this._cancellable);
            if (bytes === null)
                throw new ImapError('Conexão encerrada pelo servidor');
            return dec.decode(bytes);
        } finally {
            this._disarm();
        }
    }

    async _readBytes(n) {
        if (!Number.isFinite(n) || n < 0 || n > MAX_LITERAL_BYTES)
            throw new ImapError(`Literal IMAP inválido (${n} bytes)`);
        const chunks = [];
        let got = 0;
        while (got < n) {
            this._arm();
            let bytes;
            try {
                bytes = await this._in.read_bytes_async(
                    n - got, GLib.PRIORITY_DEFAULT, this._cancellable);
            } finally {
                this._disarm();
            }
            const chunk = bytes.toArray();
            if (chunk.length === 0)
                throw new ImapError('Conexão encerrada durante leitura');
            chunks.push(chunk);
            got += chunk.length;
        }
        const out = new Uint8Array(got);
        let off = 0;
        for (const c of chunks) {
            out.set(c, off);
            off += c.length;
        }
        return out;
    }

    async _write(text) {
        this._arm();
        try {
            await this._out.write_all_async(enc.encode(text),
                GLib.PRIORITY_DEFAULT, this._cancellable);
        } finally {
            this._disarm();
        }
    }

    /**
     * Envia um comando e lê tudo até a resposta marcada.
     *
     * @returns {{status: string, text: string, untagged: Array}}
     */
    async command(text) {
        const tag = `A${String(++this._tag).padStart(3, '0')}`;
        await this._write(`${tag} ${text}\r\n`);

        const deadline = Date.now() + COMMAND_DEADLINE_MS;
        let lineCount = 0;
        const untagged = [];
        for (;;) {
            if (Date.now() > deadline)
                throw new ImapError('Tempo limite total excedido no comando IMAP');
            if (++lineCount > MAX_COMMAND_LINES)
                throw new ImapError('Resposta IMAP excedeu o limite seguro de linhas');
            let line = await this._readLine();

            if (line.startsWith('+')) {
                // falha de SASL: o servidor espera uma linha vazia
                await this._write('\r\n');
                continue;
            }
            if (line.startsWith(`${tag} `)) {
                const m = line.slice(tag.length + 1).match(/^(\w+)\s*(.*)$/);
                return {status: m?.[1] ?? 'BAD', text: m?.[2] ?? '', untagged};
            }
            if (!line.startsWith('*'))
                continue;

            const item = {lines: [], literals: []};
            for (;;) {
                if (Date.now() > deadline)
                    throw new ImapError('Tempo limite total excedido no comando IMAP');
                if (++lineCount > MAX_COMMAND_LINES)
                    throw new ImapError('Resposta IMAP excedeu o limite seguro de linhas');
                item.lines.push(line);
                const lit = line.match(/\{(\d+)\}$/);
                if (!lit)
                    break;
                item.literals.push(await this._readBytes(parseInt(lit[1], 10)));
                line = await this._readLine();
            }
            untagged.push(item);
        }
    }

    _ok(res, what) {
        if (res.status !== 'OK')
            throw new ImapError(`${what}: ${res.status} ${res.text}`);
        return res;
    }

    async capability() {
        const res = this._ok(await this.command('CAPABILITY'), 'CAPABILITY');
        for (const item of res.untagged) {
            const m = item.lines[0].match(/^\* CAPABILITY (.*)$/i);
            if (m)
                m[1].split(/\s+/).forEach(c => this._caps.add(c.toUpperCase()));
        }
    }

    async login(auth) {
        let res;
        if (auth.type === 'oauth2') {
            const sasl = `user=${auth.user}\x01auth=Bearer ${auth.token}\x01\x01`;
            const b64 = GLib.base64_encode(enc.encode(sasl));
            res = await this.command(`AUTHENTICATE XOAUTH2 ${b64}`);
        } else {
            res = await this.command(`LOGIN ${quote(auth.user)} ${quote(auth.password)}`);
        }
        this._ok(res, 'Autenticação');
    }

    async examine(mailbox = 'INBOX') {
        const res = this._ok(await this.command(`EXAMINE ${quote(mailbox)}`), 'EXAMINE');
        for (const item of res.untagged) {
            const m = item.lines[0].match(/^\* (\d+) EXISTS/i);
            if (m)
                return parseInt(m[1], 10);
        }
        return 0;
    }

    async select(mailbox = 'INBOX') {
        this._ok(await this.command(`SELECT ${quote(mailbox)}`), 'SELECT');
    }

    async markSeen(uid) {
        this._ok(await this.command(`UID STORE ${checkUid(uid)} +FLAGS.SILENT (\\Seen)`), 'STORE');
    }

    async search(criteria) {
        const res = this._ok(await this.command(`UID SEARCH ${criteria}`), 'SEARCH');
        const uids = [];
        for (const item of res.untagged) {
            const m = item.lines[0].match(/^\* SEARCH ?(.*)$/i);
            if (m && m[1].trim())
                uids.push(...m[1].trim().split(/\s+/).map(Number));
        }
        return uids.sort((a, b) => a - b);
    }

    async fetchHeaders(uids, withPreview = false) {
        if (!uids.length)
            return [];
        const gm = this._caps.has('X-GM-EXT-1') ? ' X-GM-THRID' : '';
        const prev = withPreview ? ' BODY.PEEK[TEXT]<0.2500>' : '';
        const res = this._ok(await this.command(
            `UID FETCH ${uids.join(',')} (UID FLAGS${gm} ` +
            'BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE CONTENT-TYPE CONTENT-TRANSFER-ENCODING)]' +
            `${prev})`), 'FETCH');

        const out = [];
        for (const item of res.untagged) {
            const joined = item.lines.join(' ');
            if (!/^\* \d+ FETCH/i.test(joined))
                continue;
            const uid = joined.match(/\bUID (\d+)/i)?.[1];
            if (!uid)
                continue;
            const flags = joined.match(/\bFLAGS \(([^)]*)\)/i)?.[1] ?? '';
            const thrid = joined.match(/\bX-GM-THRID (\d+)/i)?.[1] ?? null;
            // o servidor devolve os trechos em qualquer ordem: casa cada literal
            // com o rótulo da linha que o anuncia (BODY[TEXT] ou BODY[HEADER...])
            let raw = '';
            let bodyRaw = '';
            let k = 0;
            for (const line of item.lines) {
                if (!/\{\d+\}$/.test(line))
                    continue;
                const label = line.match(/BODY\[([^\]]*)\]/i)?.[1] ?? '';
                const text = item.literals[k] ? dec.decode(item.literals[k]) : '';
                k++;
                if (/^HEADER/i.test(label))
                    raw = text;
                else if (/^TEXT/i.test(label))
                    bodyRaw = text;
            }
            const h = parseHeaders(raw);
            out.push({
                preview: withPreview ? extractPreview(h, bodyRaw) : '',
                contentType: h.contentType,
                encoding: h.encoding,
                uid: Number(uid),
                seen: /\\Seen/i.test(flags),
                from: h.from,
                subject: h.subject,
                date: parseDate(h.date),
                threadId: thrid,
            });
        }
        return out;
    }

    /** Pasta com atributo especial (\\Trash, \\Archive, \\All...). */
    async specialFolder(attr) {
        const res = this._ok(await this.command('LIST "" "*"'), 'LIST');
        for (const item of res.untagged) {
            const line = item.lines.join(' ');
            const m = line.match(/^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (?:"([^"]*)"|(\S+))/i);
            if (m && m[1].split(/\s+/).some(a => a.toLowerCase() === attr.toLowerCase()))
                return m[2] ?? m[3];
        }
        return null;
    }

    /** Tira da caixa de entrada sem apagar (Gmail: remove o marcador Inbox). */
    async archive(uid) {
        const id = checkUid(uid);
        if (this._caps.has('X-GM-EXT-1')) {
            this._ok(await this.command(`UID STORE ${id} -X-GM-LABELS (\\Inbox)`), 'Arquivar');
            return;
        }
        const folder = await this.specialFolder('\\Archive') ?? await this.specialFolder('\\All');
        if (!folder || !this._caps.has('MOVE'))
            throw new ImapError('Este servidor não tem pasta de arquivo');
        this._ok(await this.command(`UID MOVE ${id} ${quote(folder)}`), 'Arquivar');
    }

    /** Move para a lixeira (reversível). */
    async trash(uid) {
        const id = checkUid(uid);
        const folder = await this.specialFolder('\\Trash');
        if (!folder)
            throw new ImapError('Pasta Lixeira não encontrada');
        if (this._caps.has('MOVE')) {
            this._ok(await this.command(`UID MOVE ${id} ${quote(folder)}`), 'Excluir');
            return;
        }
        this._ok(await this.command(`UID COPY ${id} ${quote(folder)}`), 'Excluir');
        if (this._caps.has('X-GM-EXT-1')) {
            this._ok(await this.command(`UID STORE ${id} -X-GM-LABELS (\\Inbox)`), 'Excluir');
        } else {
            this._ok(await this.command(`UID STORE ${id} +FLAGS.SILENT (\\Deleted)`), 'Excluir');
            try {
                // Nunca envia EXPUNGE global sem UIDPLUS para não apagar mensagens marcadas por outros clientes
                if (this._caps.has('UIDPLUS'))
                    await this.command(`UID EXPUNGE ${id}`);
            } catch (_e) {}
        }
    }

    async logout() {
        try {
            this._cancellable = new Gio.Cancellable();
            await this.command('LOGOUT');
        } catch (_e) {
            // ignorar: já estamos saindo
        }
        this.close();
    }

    close() {
        this._disarm();
        try {
            this._conn?.close(null);
        } catch (_e) {
            // sem conexão
        }
        this._conn = null;
    }
}

/**
 * Lê a caixa de entrada: não lidos primeiro, lidos recentes depois.
 *
 * @param {object} p
 * @param {string} p.host
 * @param {number} p.port
 * @param {object} p.auth {type:'oauth2',user,token} ou {type:'password',user,password}
 * @param {number} p.max máximo de itens por grupo
 */
export async function fetchInbox({host, port, auth, max = 15, acceptBadCert = false, preview = false}) {
    const client = new ImapClient({host, port, acceptBadCert});
    try {
        await client.connect();
        await client.capability();
        await client.login(auth);
        await client.examine('INBOX');

        const unseen = await client.search('UNSEEN');
        const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
        const seen = await client.search(`SEEN SINCE ${imapDate(since)}`);

        const readMax = Math.max(3, Math.floor(max / 2));
        const wanted = [...unseen.slice(-max), ...seen.slice(-readMax)];
        const msgs = await client.fetchHeaders(wanted, preview);

        const byDate = (a, b) => (b.date?.getTime() ?? b.uid) - (a.date?.getTime() ?? a.uid);
        const unread = msgs.filter(m => !m.seen).sort(byDate);
        const read = msgs.filter(m => m.seen).sort(byDate);
        return {unreadCount: unseen.length, unread, read};
    } finally {
        await client.logout();
    }
}

/** Marca uma mensagem como lida (única operação que escreve na caixa). */
export async function markSeen({host, port, auth, uid, acceptBadCert = false}) {
    const client = new ImapClient({host, port, acceptBadCert});
    try {
        await client.connect();
        await client.login(auth);
        await client.select('INBOX');
        await client.markSeen(uid);
    } finally {
        await client.logout();
    }
}

/** Arquiva ou exclui (lixeira) uma mensagem: action = 'archive' | 'trash'. */
export async function mailAction({host, port, auth, uid, action, acceptBadCert = false}) {
    const client = new ImapClient({host, port, acceptBadCert});
    try {
        await client.connect();
        await client.capability();
        await client.login(auth);
        await client.select('INBOX');
        if (action === 'archive')
            await client.archive(uid);
        else
            await client.trash(uid);
    } finally {
        await client.logout();
    }
}
