// Extensões embutidas (Blur my Shell e Music Pill em vendor/) + motor nativo da bandeja (lib/trayEngine/).
import GLib from 'gi://GLib';

const EMBEDDED = [
    // motor nativo de ícones da bandeja (StatusNotifierItem / XEmbed / DBusMenu): vem primeiro
    {id: 'tray-engine', root: 'lib', dir: 'trayEngine', key: 'embed-bti'},
    // motor nativo de cantos e bordas (com ações do ShellDeck)
    {id: 'hot-corners', root: 'lib', dir: 'hotCornersEngine', key: 'embed-hot-corners', external: 'custom-hot-corners-extended@G-dH.github.com'},
    // desfoque dos menus, diálogos e notificações (Blur my Shell)
    {id: 'bms', root: 'vendor', dir: 'blur-my-shell', key: 'embed-bms', external: 'blur-my-shell@aunetx'},
    {id: 'music-pill', root: 'vendor', dir: 'music-pill', key: 'embed-music-pill'},
];

export function loadMetadata(hostDir, def) {
    const dir = hostDir.get_child(def.root ?? 'vendor').get_child(def.dir);
    const [, bytes] = dir.get_child('metadata.json').load_contents(null);
    const meta = JSON.parse(new TextDecoder().decode(bytes));
    meta.dir = dir;
    meta.path = dir.get_path();
    return meta;
}

export class EmbeddedExtensions {
    /**
     * @param {Extension} host a própria extensão Meny
     * @param {Gio.Settings} settings
     */
    constructor(host, settings) {
        this._host = host;
        this._settings = settings;
        this._running = new Map();
        this._enabled = true;
    }

    async enable() {
        for (const def of EMBEDDED) {
            if (!this._enabled)
                return;
            if (this._settings.get_boolean(def.key))
                await this._start(def);
        }
        await this._watchExternals();
    }

    // Se a extensão original for ligada/desligada com o Shell já aberto, a embutida assume ou sai do caminho
    // (os ícones da bandeja, por exemplo, não somem ao desligar a BetterTrayIcons original).
    async _watchExternals() {
        const Main = await import('resource:///org/gnome/shell/ui/main.js');
        if (!this._enabled)
            return;
        Main.extensionManager.connectObject('extension-state-changed', (_m, ext) => {
            const def = EMBEDDED.find(d => d.external === ext.uuid);
            if (!def || !this._settings.get_boolean(def.key))
                return;
            if (ext.state === 1 && this._running.has(def.id)) {
                // a original ligou: libera o nome no D-Bus e os ganchos
                try {
                    this._running.get(def.id).disable();
                } catch (e) {
                    console.error(`[meny] desligar embutida ${def.id}: ${e.message}`);
                }
                this._running.delete(def.id);
            } else if (ext.state === 2 && !this._running.has(def.id)) {
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
                    this._restartIds?.delete(id);
                    if (this._enabled && !this._running.has(def.id))
                        this._start(def);
                    return GLib.SOURCE_REMOVE;
                });
                (this._restartIds ??= new Set()).add(id);
            }
        }, this);
    }

    async _start(def) {
        // se a extensão original estiver ligada, ela é quem manda (evita duplicar)
        // (importado aqui porque as preferências também usam este arquivo e não têm o Shell)
        const Main = def.external ? await import('resource:///org/gnome/shell/ui/main.js') : null;
        if (def.external && Main.extensionManager.lookup(def.external)?.state === 1) {
            console.log(`[meny] ${def.external} já está ativa; usando a original`);
            return;
        }
        try {
            const meta = loadMetadata(this._host.dir, def);
            const mod = await import(`${meta.dir.get_uri()}/extension.js`);
            if (!this._enabled)
                return;
            const instance = new mod.default(meta);
            // "Configurações" dessas extensões abre as preferências do Meny
            instance.openPreferences = () => this._host.openPreferences();
            this._running.set(def.id, instance);
            await instance.enable();
            console.log(`[meny] embutida ativa: ${meta.name}`);
        } catch (e) {
            console.error(`[meny] embutida ${def.id}: ${e.message}\n${e.stack}`);
            this._running.delete(def.id);
        }
    }

    disable() {
        this._enabled = false;
        for (const id of this._restartIds ?? [])
            GLib.source_remove(id);
        this._restartIds?.clear();
        import('resource:///org/gnome/shell/ui/main.js').then(M => M.extensionManager.disconnectObject(this)).catch(() => {});
        for (const [id, instance] of [...this._running].reverse()) {
            try {
                instance.disable();
            } catch (e) {
                console.error(`[meny] desligar embutida ${id}: ${e.message}`);
            }
        }
        this._running.clear();
    }
}
