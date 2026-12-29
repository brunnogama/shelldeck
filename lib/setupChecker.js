// Verificador automático de pós-atualização (git pull) do ShellDeck:
// Compara setup-manifest.json com o estado real da máquina atual (pacotes RPM faltantes,
// extensões conflitantes ativas, schema desatualizado e versão de setup) e avisa via notificação
// nativa com botões de 1 clique para atualizar no terminal, copiar comando ou dispensar.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const DEC = new TextDecoder();

function runCmdAsync(argv) {
    return new Promise(resolve => {
        try {
            const p = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            p.communicate_utf8_async(null, null, (proc, res) => {
                try {
                    const [, out, err] = proc.communicate_utf8_finish(res);
                    resolve({ok: proc.get_successful(), out: out || '', err: err || ''});
                } catch (e) {
                    resolve({ok: false, out: '', err: e.message || ''});
                }
            });
        } catch (e) {
            resolve({ok: false, out: '', err: e.message || ''});
        }
    });
}

function shQuote(s) {
    return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function findTerminalCmd(scriptPath) {
    const runUpdate = `bash ${shQuote(scriptPath)} --atualizar; echo ""; read -rp "Pressione Enter para fechar..."`;
    if (GLib.find_program_in_path('ptyxis'))
        return ['ptyxis', '--', 'bash', '-lc', runUpdate];
    if (GLib.find_program_in_path('kgx'))
        return ['kgx', '--', 'bash', '-lc', runUpdate];
    if (GLib.find_program_in_path('gnome-terminal'))
        return ['gnome-terminal', '--', 'bash', '-lc', runUpdate];
    if (GLib.find_program_in_path('alacritty'))
        return ['alacritty', '-e', 'bash', '-lc', runUpdate];
    if (GLib.find_program_in_path('kitty'))
        return ['kitty', 'bash', '-lc', runUpdate];
    return null;
}

export class SetupChecker {
    constructor(settings, extensionDir) {
        this._settings = settings;
        this._dir = extensionDir;
        this._destroyed = false;
        this._timerId = 0;
        this._source = null;
    }

    enable() {
        this._destroyed = false;
        if (this._timerId)
            GLib.source_remove(this._timerId);
        // Aguarda 6s após o login/reinício do shell para não competir com o boot
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, 6, () => {
            this._timerId = 0;
            if (!this._destroyed)
                this._check().catch(e => console.error(`[meny] setupChecker: ${e.message}`));
            return GLib.SOURCE_REMOVE;
        });
    }

    _readManifest() {
        try {
            const f = this._dir?.get_child('setup-manifest.json');
            if (!f?.query_exists(null))
                return null;
            const [ok, bytes] = f.load_contents(null);
            if (!ok)
                return null;
            const parsed = JSON.parse(DEC.decode(bytes));
            return (parsed && typeof parsed === 'object') ? parsed : null;
        } catch (_e) {
            return null;
        }
    }

    async _findMissingPackages(pkgs) {
        if (!Array.isArray(pkgs) || !pkgs.length)
            return [];
        if (!GLib.find_program_in_path('rpm'))
            return [];
        const safe = pkgs.filter(p => typeof p === 'string' && /^[a-zA-Z0-9._+-]+$/.test(p));
        if (!safe.length)
            return [];
        const res = await runCmdAsync(['env', 'LC_ALL=C', 'rpm', '-q', ...safe]);
        if (res.ok)
            return [];
        const missing = [];
        for (const line of `${res.out}\n${res.err}`.split('\n')) {
            const m = line.match(/^package\s+(\S+)\s+is not installed/i);
            if (m)
                missing.push(m[1]);
        }
        return missing;
    }

    _findActiveConflicts(conflicts) {
        if (!Array.isArray(conflicts) || !conflicts.length)
            return [];
        const active = [];
        for (const uuid of conflicts) {
            try {
                const ext = Main.extensionManager?.lookup?.(uuid);
                // ExtensionState.ACTIVE === 1
                if (ext && ext.state === 1)
                    active.push(uuid);
            } catch (_e) {}
        }
        return active;
    }

    _isSchemaOutdated() {
        try {
            const schemasDir = this._dir?.get_child('schemas');
            const xml = schemasDir?.get_child('org.gnome.shell.extensions.meny.gschema.xml');
            const bin = schemasDir?.get_child('gschemas.compiled');
            if (!xml?.query_exists(null))
                return false;
            if (!bin?.query_exists(null))
                return true;
            const xmlM = xml.query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint64('time::modified');
            const binM = bin.query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint64('time::modified');
            return xmlM > binM + 1;
        } catch (_e) {
            return false;
        }
    }

    async _check() {
        if (this._destroyed)
            return;
        if (Main.sessionMode.isLocked) {
            // Reagenda para rodar assim que o usuário desbloquear a tela
            Main.sessionMode.connectObject('updated', () => {
                if (!this._destroyed && !Main.sessionMode.isLocked) {
                    try { Main.sessionMode.disconnectObject(this); } catch (_e) {}
                    this._check().catch(e => console.error(`[meny] setupChecker: ${e.message}`));
                }
            }, this);
            return;
        }
        const manifest = this._readManifest();
        if (!manifest)
            return;

        const targetVer = Number(manifest.setupVersion) || 0;
        let lastVer = 0;
        try {
            lastVer = this._settings.get_int('last-setup-version');
        } catch (_e) {
            return;
        }

        const versionBumped = targetVer > lastVer;
        const schemaOutdated = this._isSchemaOutdated();
        // Se esta versão já foi sincronizada ou ignorada, só avisa novamente se o schema estiver desatualizado
        if (!versionBumped && !schemaOutdated)
            return;

        const missingPkgs = await this._findMissingPackages(manifest.packages);
        if (this._destroyed)
            return;
        const activeConflicts = this._findActiveConflicts(manifest.conflicts);

        const hasActionable = missingPkgs.length > 0 || activeConflicts.length > 0 || schemaOutdated;
        const hasServices = Array.isArray(manifest.restartServices) && manifest.restartServices.length > 0;
        if (!hasActionable && !hasServices) {
            try { this._settings.set_int('last-setup-version', targetVer); } catch (_e) {}
            return;
        }

        const parts = [];
        if (missingPkgs.length) {
            const sample = missingPkgs.slice(0, 4).join(', ');
            const more = missingPkgs.length > 4 ? ` (+${missingPkgs.length - 4})` : '';
            parts.push(`${missingPkgs.length} pacote(s) faltando: ${sample}${more}`);
        }
        if (activeConflicts.length)
            parts.push(`${activeConflicts.length} extensão(ões) conflitante(s) ativa(s)`);
        if (schemaOutdated)
            parts.push('schema GSettings precisa ser recompilado');
        if (versionBumped && hasServices)
            parts.push('serviços locais precisam ser atualizados/reiniciados');

        const body = `${parts.join(' · ')}.\nClique em "Atualizar no Terminal" para sincronizar esta máquina.`;
        this._notify(targetVer, body);
    }

    _notify(targetVer, body) {
        if (this._destroyed)
            return;
        const scriptPath = this._dir?.get_child('instalar.sh')?.get_path()
            || GLib.build_filenamev([GLib.get_home_dir(), '.local', 'share', 'gnome-shell', 'extensions', 'meny@brunogama', 'instalar.sh']);
        const cliCmd = `bash "${scriptPath}" --atualizar`;

        try {
            const source = new MessageTray.Source({
                title: 'ShellDeck · Atualização',
                iconName: 'software-update-available-symbolic',
            });
            Main.messageTray.add(source);
            this._source = source;
            source.connect('destroy', () => {
                if (this._source === source)
                    this._source = null;
            });

            const notif = new MessageTray.Notification({
                source,
                title: 'ShellDeck: atualização pendente nesta máquina',
                body,
                // CRITICAL mantém o banner fixo e expandido na tela até o usuário clicar em uma ação
                urgency: MessageTray.Urgency.CRITICAL,
                resident: true,
                forFeedback: false,
            });

            notif.addAction('Atualizar no Terminal', () => {
                const argv = findTerminalCmd(scriptPath);
                if (argv) {
                    try {
                        Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
                    } catch (e) {
                        Main.notify('ShellDeck', `Não foi possível abrir o terminal: ${e.message}`);
                    }
                } else {
                    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, cliCmd);
                    Main.notify('ShellDeck', `Comando copiado para a área de transferência:\n${cliCmd}`);
                }
                try { notif.destroy(); } catch (_e) {}
            });

            notif.addAction('Copiar comando', () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, cliCmd);
                try { notif.destroy(); } catch (_e) {}
                Main.notify('ShellDeck', 'Comando copiado! Cole no terminal para atualizar.');
            });

            notif.addAction('Ignorar', () => {
                try { this._settings.set_int('last-setup-version', targetVer); } catch (_e) {}
                try { notif.destroy(); } catch (_e) {}
                try { this._source?.destroy?.(); } catch (_e) {}
            });

            source.addNotification(notif);
        } catch (_e) {
            // Fallback seguro caso API do MessageTray varie
            Main.notify('ShellDeck: atualização pendente', `${body}\nComando: ${cliCmd}`);
        }
    }

    destroy() {
        this._destroyed = true;
        try { Main.sessionMode.disconnectObject(this); } catch (_e) {}
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        const src = this._source;
        this._source = null;
        try { src?.destroy?.(); } catch (_e) {}
    }
}
