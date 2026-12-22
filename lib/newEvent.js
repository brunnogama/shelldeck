// Abre a janela "Novo evento" do GNOME Calendário (ação win.new-event).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const BUS = 'org.gnome.Calendar';

function call(path, iface, method, params, type) {
    return new Promise((resolve, reject) => Gio.DBus.session.call(
        BUS, path, iface, method, params, type, Gio.DBusCallFlags.NONE, 3000, null,
        (c, r) => { try { resolve(c.call_finish(r)); } catch (e) { reject(e); } }));
}

async function findWindow() {
    const r = await call('/org/gnome/Calendar', 'org.freedesktop.DBus.Introspectable', 'Introspect',
        null, new GLib.VariantType('(s)'));
    // a janela principal aparece como /org/gnome/Calendar/window/N
    const [xml] = r.deepUnpack();
    const m = /node name="window"/.test(xml);
    if (!m)
        return null;
    const r2 = await call('/org/gnome/Calendar/window', 'org.freedesktop.DBus.Introspectable', 'Introspect',
        null, new GLib.VariantType('(s)'));
    const id = /node name="(\d+)"/.exec(r2.deepUnpack()[0]);
    return id ? `/org/gnome/Calendar/window/${id[1]}` : null;
}

export async function openNewEvent() {
    try {
        // inicia/traz o app para frente
        const app = Gio.DesktopAppInfo.new('org.gnome.Calendar.desktop');
        for (let i = 0; i < 24; i++) {
            let win = null;
            try { win = await findWindow(); } catch { /* app ainda não está no barramento */ }
            if (win) {
                try {
                    await call('/org/gnome/Calendar', 'org.freedesktop.Application', 'Activate',
                        new GLib.Variant('(a{sv})', [{}]), null);
                } catch { /* só traz a janela para frente */ }
                await call(win, 'org.gtk.Actions', 'Activate',
                    new GLib.Variant('(sava{sv})', ['new-event', [], {}]), null);
                return;
            }
            if (i === 0)
                app?.launch([], null);
            await new Promise(res => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => { res(); return GLib.SOURCE_REMOVE; }));
        }
        console.error('[meny] Calendário não respondeu');
    } catch (e) {
        console.error(`[meny] novo evento: ${e.message}`);
    }
}
