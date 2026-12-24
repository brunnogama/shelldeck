// Arrastar arquivos de dentro de applets/widgets do ShellDeck para qualquer janela ou para o Desktop (Wayland).
// - Usa Main.pushModal(ghost) + watchdog via global.get_pointer() para nunca ficar preso sobre janelas Wayland.
// - Usa St.Clipboard.set_content nativo do GNOME Shell (com limite seguro de 32 MB em imagens).
// - Confirma foco na janela destino antes de enviar Ctrl+V (com liberação garantida de Ctrl em finally).
// - Ao soltar no Desktop vazio (fora da barra/dock), NUNCA sobrescreve arquivos existentes: gera nome único.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

let _kbd = null;
function getVirtualKbd() {
    if (!_kbd) {
        const seat = global.stage.context.get_backend().get_default_seat();
        _kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }
    return _kbd;
}

function sendCtrlV() {
    let ctrlDown = false;
    let kbd = null;
    try {
        kbd = getVirtualKbd();
        const t = () => GLib.get_monotonic_time();
        kbd.notify_keyval(t(), Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
        ctrlDown = true;
        kbd.notify_keyval(t(), Clutter.KEY_v, Clutter.KeyState.PRESSED);
        kbd.notify_keyval(t(), Clutter.KEY_v, Clutter.KeyState.RELEASED);
    } catch (e) {
        console.error(`[meny] fileDrag Ctrl+V: ${e.message}`);
    } finally {
        if (ctrlDown && kbd) {
            try {
                kbd.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
            } catch (_e) {}
        }
    }
}

function isFileManagerWindow(win) {
    if (!win) return false;
    const id = `${win.get_gtk_application_id?.() ?? ''} ${win.get_wm_class?.() ?? ''}`;
    return /nautilus|dolphin|thunar|nemo|pcmanfm|caja|files/i.test(id);
}

function imageMimeForPath(filePath) {
    const lower = (filePath ?? '').toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.bmp')) return 'image/bmp';
    return null;
}

function loadFileBytes(filePath) {
    return new Promise(resolve => {
        try {
            const file = Gio.File.new_for_path(filePath);
            file.query_info_async('standard::size', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (f, res) => {
                try {
                    const info = f.query_info_finish(res);
                    if ((info?.get_size?.() ?? 0) > MAX_IMAGE_BYTES) {
                        resolve(null);
                        return;
                    }
                    file.load_contents_async(null, (f2, r2) => {
                        try {
                            const [, bytes] = f2.load_contents_finish(r2);
                            resolve(bytes);
                        } catch (_e2) {
                            resolve(null);
                        }
                    });
                } catch (_e) {
                    resolve(null);
                }
            });
        } catch (_e) {
            resolve(null);
        }
    });
}

export async function copyFileToClipboard(filePath, targetWin = null) {
    const cb = St.Clipboard.get_default();
    const uri = Gio.File.new_for_path(filePath).get_uri();
    const enc = new TextEncoder();

    try {
        if (isFileManagerWindow(targetWin)) {
            cb.set_content(
                St.ClipboardType.CLIPBOARD,
                'x-special/gnome-copied-files',
                new GLib.Bytes(enc.encode(`copy\n${uri}\n`))
            );
            return;
        }
        const imgMime = imageMimeForPath(filePath);
        if (imgMime) {
            const bytes = await loadFileBytes(filePath);
            if (bytes?.length) {
                cb.set_content(St.ClipboardType.CLIPBOARD, imgMime, new GLib.Bytes(bytes));
                return;
            }
        }
        cb.set_content(
            St.ClipboardType.CLIPBOARD,
            'text/uri-list',
            new GLib.Bytes(enc.encode(`${uri}\r\n`))
        );
    } catch (_e) {
        try { cb.set_text(St.ClipboardType.CLIPBOARD, uri); } catch (_e2) {}
    }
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

function isOverShellChrome(x, y) {
    const mon = Main.layoutManager.primaryMonitor;
    if (mon) {
        const panelH = Main.panel?.height ?? 32;
        if (x >= mon.x && x <= mon.x + mon.width && y >= mon.y && y <= mon.y + panelH + 4)
            return true;
        // Margem inferior da Dock
        if (x >= mon.x && x <= mon.x + mon.width && y >= mon.y + mon.height - 84)
            return true;
    }
    return false;
}

function uniqueDesktopFile(deskDir, basename) {
    let candidate = GLib.build_filenamev([deskDir, basename]);
    if (!GLib.file_test(candidate, GLib.FileTest.EXISTS))
        return Gio.File.new_for_path(candidate);
    const dot = basename.lastIndexOf('.');
    const stem = dot > 0 ? basename.slice(0, dot) : basename;
    const ext = dot > 0 ? basename.slice(dot) : '';
    for (let i = 2; i < 1000; i++) {
        candidate = GLib.build_filenamev([deskDir, `${stem} (${i})${ext}`]);
        if (!GLib.file_test(candidate, GLib.FileTest.EXISTS))
            return Gio.File.new_for_path(candidate);
    }
    return null;
}

function copyToDesktop(filePath, displayName) {
    const deskDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP) ||
        GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
    const src = Gio.File.new_for_path(filePath);
    const dst = uniqueDesktopFile(deskDir, GLib.path_get_basename(filePath));
    if (!dst) {
        Main.notify('ShellDeck', 'Não foi possível criar um nome único na Área de Trabalho.');
        return;
    }
    src.copy_async(dst, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null, (f, res) => {
        try {
            f.copy_finish(res);
            const finalName = dst.get_basename() || displayName;
            Main.notify('ShellDeck', `${finalName} copiado para a Área de Trabalho`);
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
        let finished = false;
        let ghost = null;
        let grab = null;
        let ghostCapId = 0;
        let watchId = 0;
        let targetLbl = null;

        const cleanup = () => {
            if (finished) return;
            finished = true;
            if (watchId) {
                GLib.source_remove(watchId);
                watchId = 0;
            }
            try { global.stage.disconnect(stageCapId); } catch (_e) {}
            if (ghost && ghostCapId) {
                try { ghost.disconnect(ghostCapId); } catch (_e) {}
                ghostCapId = 0;
            }
            if (grab) {
                try { Main.popModal(grab); } catch (_e) {}
                grab = null;
            }
            if (ghost) {
                try { Main.layoutManager.removeChrome(ghost); } catch (_e) {}
                try { ghost.destroy(); } catch (_e) {}
                ghost = null;
            }
        };

        const finishDrop = (rx, ry) => {
            cleanup();
            const win = findWindowAt(rx, ry);
            if (win) {
                copyFileToClipboard(path, win).then(() => {
                    Main.activateWindow(win);
                    let tries = 0;
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 45, () => {
                        tries++;
                        if (win.has_focus()) {
                            sendCtrlV();
                            return GLib.SOURCE_REMOVE;
                        }
                        if (tries >= 14)
                            return GLib.SOURCE_REMOVE; // Aborta sem colar na janela errada
                        return GLib.SOURCE_CONTINUE;
                    });
                });
            } else if (!isOverShellChrome(rx, ry)) {
                copyToDesktop(path, name);
            }
        };

        const updateGhost = (mx, my) => {
            if (!ghost) return;
            ghost.set_position(Math.round(mx + 14), Math.round(my - 26));
            const win = findWindowAt(mx, my);
            if (targetLbl) {
                if (win)
                    targetLbl.text = `Soltar em: ${(win.get_title() || 'Janela').slice(0, 26)}`;
                else if (isOverShellChrome(mx, my))
                    targetLbl.text = 'Solte sobre uma janela ou Desktop';
                else
                    targetLbl.text = 'Copiar para a Área de Trabalho';
            }
        };

        const handleEvent = e => {
            if (finished)
                return Clutter.EVENT_PROPAGATE;
            const t = e.type();

            if (t === Clutter.EventType.MOTION) {
                const [mx, my] = e.get_coords();
                if (dragging && !(e.get_state() & Clutter.ModifierType.BUTTON1_MASK)) {
                    finishDrop(mx, my);
                    return Clutter.EVENT_STOP;
                }
                if (!dragging) {
                    if (Math.hypot(mx - startX, my - startY) < 10)
                        return Clutter.EVENT_PROPAGATE;
                    dragging = true;
                    onDragStart?.();

                    ghost = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        style_class: 'sd-dw-picker',
                        style: 'width: 240px; padding: 10px 12px; spacing: 4px;',
                        reactive: true,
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

                    try {
                        grab = Main.pushModal(ghost, {actionMode: Shell.ActionMode.POPUP});
                        ghostCapId = ghost.connect('captured-event', (_g, ev2) => handleEvent(ev2));
                    } catch (_e) {
                        grab = null;
                    }

                    watchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                        if (finished) {
                            watchId = 0;
                            return GLib.SOURCE_REMOVE;
                        }
                        const [px, py, mods] = global.get_pointer();
                        if (!(mods & Clutter.ModifierType.BUTTON1_MASK)) {
                            finishDrop(px, py);
                            return GLib.SOURCE_REMOVE;
                        }
                        updateGhost(px, py);
                        return GLib.SOURCE_CONTINUE;
                    });
                }
                updateGhost(mx, my);
                return Clutter.EVENT_STOP;
            }

            if (t === Clutter.EventType.BUTTON_RELEASE) {
                if (!dragging) {
                    cleanup();
                    return Clutter.EVENT_PROPAGATE;
                }
                const [rx, ry] = e.get_coords();
                finishDrop(rx, ry);
                return Clutter.EVENT_STOP;
            }

            if (t === Clutter.EventType.KEY_PRESS && e.get_key_symbol() === Clutter.KEY_Escape) {
                cleanup();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        };

        const stageCapId = global.stage.connect('captured-event', (_s, e) => handleEvent(e));
        return Clutter.EVENT_PROPAGATE;
    });
}
