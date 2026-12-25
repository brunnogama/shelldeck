// Sincroniza metadados leves e privados (clima, contagem de e-mails não lidos e próximo evento)
// para /var/cache/shelldeck-gdm/status.json (criado pelo instalador GDM) para exibição nas
// pílulas Liquid Glass da tela de login sem depender de rede no GDM.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const GDM_CACHE_DIR = '/var/cache/shelldeck-gdm';
const GDM_STATUS_PATH = `${GDM_CACHE_DIR}/status.json`;
const DEC = new TextDecoder();
const ENC = new TextEncoder();

let _state = null;
let _writePending = false;
let _writing = false;

function _canPublish() {
    return GLib.file_test(GDM_CACHE_DIR, GLib.FileTest.IS_DIR) &&
        GLib.access(GDM_CACHE_DIR, 2) === 0; // W_OK
}

function _flush() {
    if (_writing || !_writePending || !_state || !_canPublish())
        return;
    _writing = true;
    _writePending = false;
    try {
        const f = Gio.File.new_for_path(GDM_STATUS_PATH);
        const bytes = new GLib.Bytes(ENC.encode(JSON.stringify(_state)));
        f.replace_contents_bytes_async(bytes, null, false, Gio.FileCreateFlags.NONE, null, (file, res) => {
            _writing = false;
            try {
                file.replace_contents_finish(res);
                GLib.chmod(GDM_STATUS_PATH, 0o644);
            } catch (_e) {}
            if (_writePending)
                _flush();
        });
    } catch (_e) {
        _writing = false;
    }
}

export function publishGdmStatus(patch) {
    if (!patch || typeof patch !== 'object' || !_canPublish())
        return;
    if (_state === null) {
        _state = {};
        try {
            const f = Gio.File.new_for_path(GDM_STATUS_PATH);
            if (f.query_exists(null)) {
                const [ok, bytes] = f.load_contents(null);
                if (ok) {
                    const parsed = JSON.parse(DEC.decode(bytes));
                    if (parsed && typeof parsed === 'object')
                        _state = parsed;
                }
            }
        } catch (_e) {}
    }
    Object.assign(_state, patch);
    _writePending = true;
    _flush();
}
