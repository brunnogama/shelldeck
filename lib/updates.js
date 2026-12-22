// Atualizações do sistema (Fedora / dnf5):
//  - UpdateChecker: verifica manual e automaticamente (dnf5 check-upgrade).
//  - UpdateTransaction: aplica as atualizações pelo dnf5daemon (D-Bus), com
//    progresso de download e instalação. A autorização (senha) é pedida pelo
//    polkit do próprio GNOME.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async', 'communicate_utf8_finish');
Gio._promisify(Gio.DBusConnection.prototype, 'call', 'call_finish');

const NO_TIMEOUT = 2147483647; // o padrão do D-Bus é 25 s e estourava durante download/instalação
const DNF_BUS = 'org.rpm.dnf.v0';
const DNF_PATH = '/org/rpm/dnf/v0';

export function parseCheckUpgrade(out) {
    const pkgs = [];
    let inUpgrades = false;
    for (const line of out.split('\n')) {
        const t = line.trim();
        if (/^Upgrades$/i.test(t) || /^Atualiza/i.test(t)) {
            inUpgrades = true;
            continue;
        }
        if (!t) {
            if (inUpgrades && pkgs.length)
                break;
            continue;
        }
        if (/^(Obsoleting|Obsoletes|Substitu)/i.test(t))
            break;
        const m = t.match(/^(\S+)\.([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)$/);
        if (m)
            pkgs.push({name: m[1], arch: m[2], version: m[3], repo: m[4]});
    }
    return pkgs;
}

export class UpdateChecker extends Signals.EventEmitter {
    constructor(settings) {
        super();
        this._settings = settings;
        this.packages = [];
        this.checking = false;
        this.error = null;
        this.lastCheck = null;
        this._timerId = 0;
        this._firstId = 0;
        this._known = new Set();
    }

    get count() {
        return this.packages.length;
    }

    enable() {
        this._settings.connectObject(
            'changed::update-auto', () => this._schedule(),
            'changed::update-interval-hours', () => this._schedule(),
            this);
        // primeira verificação um pouco depois do login, para não pesar nele
        this._firstId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 90, () => {
            this._firstId = 0;
            if (this._settings.get_boolean('update-auto'))
                this.check();
            return GLib.SOURCE_REMOVE;
        });
        this._schedule();
    }

    _schedule() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        if (!this._settings.get_boolean('update-auto'))
            return;
        const hours = this._settings.get_int('update-interval-hours');
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, hours * 3600, () => {
            this.check();
            return GLib.SOURCE_CONTINUE;
        });
    }

    /** @param {boolean} refresh força baixar de novo os metadados dos repositórios */
    async check(refresh = false) {
        if (this.checking)
            return;
        this.checking = true;
        this.error = null;
        this.emit('changed');
        try {
            const argv = ['dnf5', 'check-upgrade', '-q'];
            if (refresh)
                argv.push('--refresh');
            const proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            const [out, err] = await proc.communicate_utf8_async(null, null);
            const code = proc.get_exit_status();
            if (code === 100 || code === 0) {
                this.packages = code === 100 ? parseCheckUpgrade(out ?? '') : [];
            } else {
                throw new Error((err ?? '').trim().split('\n').pop() || `dnf5 saiu com código ${code}`);
            }
            this.lastCheck = new Date();
            this._notifyNew();
        } catch (e) {
            this.error = e.message;
            console.error(`[meny] atualizações: ${e.message}`);
        } finally {
            this.checking = false;
            this.emit('changed');
        }
    }

    _notifyNew() {
        const names = new Set(this.packages.map(p => `${p.name}-${p.version}`));
        const fresh = [...names].filter(n => !this._known.has(n));
        this._known = names;
        if (fresh.length && this._settings.get_boolean('update-notify')) {
            Main.notify('Atualizações disponíveis',
                `${this.count} pacote${this.count > 1 ? 's' : ''} para atualizar. Abra o menu do logo para atualizar.`);
        }
    }

    disable() {
        this._settings.disconnectObject(this);
        for (const id of [this._timerId, this._firstId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._timerId = this._firstId = 0;
    }
}

/**
 * Aplica todas as atualizações pelo dnf5daemon, emitindo:
 *  'phase'    (fase: 'metadados' | 'resolvendo' | 'baixando' | 'verificando' | 'instalando')
 *  'progress' (fração 0..1, texto)
 */
export class UpdateTransaction extends Signals.EventEmitter {
    constructor() {
        super();
        this._bus = Gio.DBus.system;
        this._session = null;
        this._subs = [];
        this._downloads = new Map();
        this._cancelled = false;
    }

    _call(path, iface, method, args, signature, replySig, timeout = NO_TIMEOUT) {
        return this._bus.call(DNF_BUS, path, iface, method,
            new GLib.Variant(signature, args), new GLib.VariantType(replySig),
            Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION, timeout, null);
    }

    _watch() {
        const on = (name, fn) => this._subs.push(this._bus.signal_subscribe(
            DNF_BUS, null, name, this._session, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => fn(params.deepUnpack())));

        on('download_add_new', ([, id, , total]) => {
            this._downloads.set(id, {total: Number(total), done: 0});
            this._downloadProgress();
        });
        on('download_progress', ([, id, total, done]) => {
            this._downloads.set(id, {total: Number(total), done: Number(done)});
            this._downloadProgress();
        });
        on('download_end', () => this._downloadProgress());
        on('transaction_verify_progress', ([, done, total]) => {
            this.emit('phase', 'verificando');
            this.emit('progress', 0.45 + 0.05 * (Number(done) / Math.max(1, Number(total))), 'Verificando os pacotes…');
        });
        on('transaction_action_start', ([, nevra]) => {
            this.emit('phase', 'instalando');
            this._current = nevra;
        });
        on('transaction_transaction_progress', ([, done, total]) => {
            const frac = Number(done) / Math.max(1, Number(total));
            this.emit('progress', 0.5 + 0.5 * frac, `Instalando ${this._current ?? ''}`.trim());
        });
    }

    _downloadProgress() {
        let total = 0;
        let done = 0;
        for (const d of this._downloads.values()) {
            total += d.total;
            done += d.done;
        }
        if (!total)
            return;
        this.emit('phase', 'baixando');
        const mb = n => (n / 1048576).toFixed(0);
        this.emit('progress', 0.45 * (done / total), `Baixando… ${mb(done)} de ${mb(total)} MB`);
    }

    // Pede a senha de administrador logo no início. No Fedora, quem é do grupo
    // "wheel" pode instalar pacotes assinados SEM senha (regra do polkit); como
    // aqui a senha é desejada, usamos a ação genérica de executar como root, que
    // sempre pede autenticação. O agente do GNOME mostra a janela da senha.
    async _authorize() {
        const name = this._bus.get_unique_name();
        const reply = await this._bus.call(
            'org.freedesktop.PolicyKit1', '/org/freedesktop/PolicyKit1/Authority',
            'org.freedesktop.PolicyKit1.Authority', 'CheckAuthorization',
            new GLib.Variant('((sa{sv})sa{ss}us)', [
                ['system-bus-name', {name: GLib.Variant.new_string(name)}],
                'org.freedesktop.policykit.exec', {}, 1, '']),
            new GLib.VariantType('((bba{ss}))'),
            Gio.DBusCallFlags.NONE, NO_TIMEOUT, null);
        const [[authorized]] = reply.deepUnpack();
        if (!authorized)
            throw new Error('Autorização negada: a senha de administrador não foi confirmada.');
    }

    async run() {
        try {
            this.emit('phase', 'autorizando');
            this.emit('progress', 0, 'Aguardando a senha de administrador…');
            await this._authorize();
            this.emit('phase', 'metadados');
            this.emit('progress', 0.01, 'Lendo os repositórios…');
            const res = await this._call(DNF_PATH, 'org.rpm.dnf.v0.SessionManager',
                'open_session', [{}], '(a{sv})', '(o)');
            [this._session] = res.deepUnpack();
            this._watch();

            await this._call(this._session, 'org.rpm.dnf.v0.Base', 'read_all_repos', [], '()', '(b)');
            if (this._cancelled)
                throw new Error('Cancelado');

            this.emit('phase', 'resolvendo');
            this.emit('progress', 0.03, 'Calculando o que será atualizado…');
            await this._call(this._session, 'org.rpm.dnf.v0.rpm.Rpm', 'upgrade',
                [[], {}], '(asa{sv})', '()');
            const [items, result] = (await this._call(this._session, 'org.rpm.dnf.v0.Goal', 'resolve',
                [{}], '(a{sv})', '(a(sssa{sv}a{sv})u)')).deepUnpack();
            if (result === 2) {
                const [problems] = (await this._call(this._session, 'org.rpm.dnf.v0.Goal',
                    'get_transaction_problems_string', [], '()', '(as)')).deepUnpack();
                throw new Error(problems.join('\n') || 'Não foi possível resolver as dependências');
            }
            this.itemCount = items.length;
            if (this._cancelled)
                throw new Error('Cancelado');

            this.emit('progress', 0.05, 'Iniciando a atualização…');
            await this._call(this._session, 'org.rpm.dnf.v0.Goal', 'do_transaction',
                [{}], '(a{sv})', '()');
            this.emit('progress', 1, 'Concluído');
        } finally {
            await this._close();
        }
    }

    async cancel() {
        this._cancelled = true;
        try {
            if (this._session) {
                await this._call(this._session, 'org.rpm.dnf.v0.Goal', 'cancel', [], '()', '(bs)');
            }
        } catch (_e) {
            // já terminou
        }
    }

    async _close() {
        for (const id of this._subs)
            this._bus.signal_unsubscribe(id);
        this._subs = [];
        if (!this._session)
            return;
        try {
            await this._call(DNF_PATH, 'org.rpm.dnf.v0.SessionManager', 'close_session',
                [this._session], '(o)', '(b)', 10000);
        } catch (_e) {
            // sessão já encerrada
        }
        this._session = null;
    }
}

/** Texto legível para os erros mais comuns do D-Bus/dnf. */
export function friendlyError(message) {
    if (/Timeout|NoReply|Tempo/i.test(message))
        return 'A operação demorou mais do que o esperado e foi interrompida. Tente de novo.';
    if (/not authorized|NotAuthorized|AuthFailed|Autoriza/i.test(message))
        return 'Sem autorização: a senha de administrador não foi confirmada.';
    if (/ServiceUnknown|dnf5daemon/i.test(message))
        return 'O serviço de atualização (dnf5daemon) não está disponível.';
    return message.replace(/^GDBus\.Error:[^:]+:\s*/, '');
}
