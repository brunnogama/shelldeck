// Arrastar arquivos de dentro de applets/widgets do ShellDeck para qualquer janela ou para o Desktop (Wayland).
// - Ao arrastar (> 10px): mostra um cartão fantasma seguindo o cursor e coloca o arquivo como URI no clipboard Wayland.
// - Ao soltar sobre uma janela: foca a janela e envia Ctrl+V (cola/anexa no Nautilus, WhatsApp, Gmail, navegador, etc.).
// - Ao soltar sobre o Desktop vazio: copia o arquivo diretamente para a pasta Desktop.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

let _kbd = null;
function getVirtualKbd() {
    if (!_kbd) {
        const seat = global.stage.context.get_backend().get_default_seat();
        _kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }
    return _kbd;
}

function sendCtrlV() {
    try {
        const kbd = getVirtualKbd();
        const t = () => GLib.get_monotonic_time();
        kbd.notify_keyval(t(), Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
        kbd.notify_keyval(t(), Clutter.KEY_v, Clutter.KeyState.PRESSED);
        kbd.notify_keyval(t(), Clutter.KEY_v, Clutter.KeyState.RELEASED);
        kbd.notify_keyval(t(), Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
    } catch (e) {
        console.error(`[meny] fileDrag Ctrl+V: ${e.message}`);
    }
}

export function copyFileToClipboard(filePath) {
    const uri = Gio.File.new_for_path(filePath).get_uri();
    const payload = `copy\n${uri}\n`;
    try {
        const proc = Gio.Subprocess.new(
            ['wl-copy', '--type', 'x-special/gnome-copied-files'],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
        );
        proc.communicate_utf8_async(payload, null, null);
    } catch (_e) {
        try {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, uri);
        } catch (_e2) {}
    }
    try {
        // Também disponibiliza como text/uri-list para navegadores / apps web
        const proc2 = Gio.Subprocess.new(
            ['wl-copy', '--type', 'text/uri-list'],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
        );
        proc2.communicate_utf8_async(`${uri}\r\n`, null, null);
    } catch (_e) {}
}

function findWindowAt(x, y) {
    const ws = global.workspace_manager.get_active_workspace();
    const wins = global.display.sort_windows_by_stacking(
        ws.list_windows().filter(w =>
            !w.minimized &&
            w.showing_on_its_workspace() &&
            w.get_window_type() === Meta.WindowType.NORMAL &&
            !/com\.desktop\.ding/i.test(w.get_gtk_application_id?.() ?? '')
        )
    ).reverse();
    for (const w of wins) {
        const r = w.get_frame_rect();
        if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height)
            return w;
    }
    return null;
}

function copyToDesktop(filePath, displayName) {
    const deskDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP) ||
        GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
    const src = Gio.File.new_for_path(filePath);
    const dst = Gio.File.new_for_path(GLib.build_filenamev([deskDir, GLib.path_get_basename(filePath)]));
    src.copy_async(dst, Gio.FileCopyFlags.OVERWRITE, GLib.PRIORITY_DEFAULT, null, null, (f, res) => {
        try {
            f.copy_finish(res);
            Main.notify('Downloads', `${displayName} copiado para a Área de Trabalho`);
        } catch (e) {
            console.error(`[meny] copiar para desktop: ${e.message}`);
        }
    });
}

/**
 * Habilita arraste de arquivo em qualquer botão/linha de arquivo.
 * Se o usuário apenas clicar (< 10px), o clique normal acontece intacto.
 */
export function attachFileDrag(actor, {path, name, gicon, onDragStart}) {
    actor.connect('button-press-event', (_a, ev) => {
        if (ev.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        const [startX, startY] = ev.get_coords();
        let dragging = false;
        let ghost = null;
        let targetLbl = null;

        const cleanup = () => {
            try { global.stage.disconnect(capId); } catch (_e) {}
            if (ghost) {
                try { Main.layoutManager.removeChrome(ghost); } catch (_e) {}
                try { ghost.destroy(); } catch (_e) {}
                ghost = null;
            }
        };

        const capId = global.stage.connect('captured-event', (_s, e) => {
            const t = e.type();
            if (t === Clutter.EventType.MOTION) {
                const [mx, my] = e.get_coords();
                if (!dragging) {
                    if (Math.hypot(mx - startX, my - startY) < 10)
                        return Clutter.EVENT_PROPAGATE;
                    dragging = true;
                    copyFileToClipboard(path);
                    onDragStart?.();

                    ghost = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        style_class: 'sd-dw-picker',
                        style: 'width: 230px; padding: 10px 12px; spacing: 4px;',
                        reactive: false,
                    });
                    const top = new St.BoxLayout({style_class: 'sd-sp-tile-inner'});
                    top.add_child(new St.Icon({
                        gicon: gicon ?? Gio.ThemedIcon.new('text-x-generic-symbolic'),
                        icon_size: 20,
                    }));
                    top.add_child(new St.Label({
                        text: name.length > 24 ? `${name.slice(0, 23)}…` : name,
                        style_class: 'agenda-title',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                    targetLbl = new St.Label({text: 'Solte em uma janela ou no Desktop', style_class: 'sd-res-cpu'});
                    ghost.add_child(top);
                    ghost.add_child(targetLbl);
                    Main.layoutManager.addTopChrome(ghost, {affectsStruts: false, trackFullscreen: false});
                }

                ghost.set_position(Math.round(mx + 14), Math.round(my - 26));
                const win = findWindowAt(mx, my);
                if (targetLbl) {
                    targetLbl.text = win
                        ? `Soltar em: ${(win.get_title() || 'Janela').slice(0, 26)}`
                        : 'Soltar na Área de Trabalho';
                }
                return Clutter.EVENT_STOP;
            }

            if (t === Clutter.EventType.BUTTON_RELEASE) {
                if (!dragging) {
                    cleanup();
                    return Clutter.EVENT_PROPAGATE;
                }
                const [rx, ry] = e.get_coords();
                cleanup();
                const win = findWindowAt(rx, ry);
                if (win) {
                    Main.activateWindow(win);
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 160, () => {
                        sendCtrlV();
                        return GLib.SOURCE_REMOVE;
                    });
                } else {
                    copyToDesktop(path, name);
                }
                return Clutter.EVENT_STOP;
            }

            if (t === Clutter.EventType.KEY_PRESS && e.get_key_symbol() === Clutter.KEY_Escape) {
                cleanup();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        return Clutter.EVENT_PROPAGATE;
    });
}
