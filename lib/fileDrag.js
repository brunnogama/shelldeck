// Arrastar arquivos de dentro de applets/widgets do ShellDeck para qualquer janela ou para o Desktop (Wayland).
// - Usa Main.pushModal(ghost) + watchdog via global.get_pointer() para nunca ficar preso sobre janelas Wayland.
// - Usa St.Clipboard.set_content nativo do GNOME Shell (com limite seguro de 32 MB em imagens).
// - Confirma foco na janela destino antes de enviar Ctrl+V (com liberação garantida de Ctrl em finally).
// - Ao soltar no Desktop vazio (fora da barra/dock), NUNCA sobrescreve arquivos existentes: gera nome único.
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 24_000_000;

let _kbd = null;
function getVirtualKbd() {
    if (!_kbd) {
        const seat = global.stage.get_context().get_backend().get_default_seat();
        _kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }
    return _kbd;
}

let _ptr = null;
function getVirtualPtr() {
    if (!_ptr) {
        const seat = global.stage.get_context().get_backend().get_default_seat();
        _ptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    }
    return _ptr;
}

function sendClickAt(x, y, onDone) {
    let ptr = null;
    try {
        ptr = getVirtualPtr();
    } catch (_e) {
        onDone?.();
        return;
    }
    const nowUs = () => GLib.get_monotonic_time();
    try {
        ptr.notify_absolute_motion(nowUs(), x, y);
        ptr.notify_button(nowUs(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
    } catch (_e) {
        onDone?.();
        return;
    }
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
        try {
            ptr.notify_button(nowUs(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
        } catch (_e) {}
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 70, () => {
            onDone?.();
            return GLib.SOURCE_REMOVE;
        });
        return GLib.SOURCE_REMOVE;
    });
}

let _sendingCtrlV = false;
function sendCtrlV() {
    if (_sendingCtrlV)
        return;
    let kbd = null;
    try {
        kbd = getVirtualKbd();
    } catch (e) {
        console.error(`[meny] fileDrag kbd: ${e.message}`);
        return;
    }
    const nowUs = () => GLib.get_monotonic_time();
    try {
        kbd.notify_keyval(nowUs(), Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
    } catch (e) {
        console.error(`[meny] fileDrag Ctrl down: ${e.message}`);
        return;
    }
    _sendingCtrlV = true;
    // Espaça os eventos (25 ms) para que Mutter e clientes Wayland (GTK4/Electron)
    // processem o modificador Control antes da tecla 'v' e nunca engulam o Ctrl+V.
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
        try {
            kbd.notify_keyval(nowUs(), Clutter.KEY_v, Clutter.KeyState.PRESSED);
        } catch (e) {
            console.error(`[meny] fileDrag v down: ${e.message}`);
        }
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
            try {
                kbd.notify_keyval(nowUs(), Clutter.KEY_v, Clutter.KeyState.RELEASED);
            } catch (_e) {}
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
                try {
                    kbd.notify_keyval(nowUs(), Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
                } catch (_e) {}
                _sendingCtrlV = false;
                return GLib.SOURCE_REMOVE;
            });
            return GLib.SOURCE_REMOVE;
        });
        return GLib.SOURCE_REMOVE;
    });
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

function loadImageAsPngBytes(filePath) {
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
                    GdkPixbuf.Pixbuf.get_file_info_async(filePath, null, (_hdrSrc, hdrRes) => {
                        try {
                            const [fmt, w, h] = GdkPixbuf.Pixbuf.get_file_info_finish(hdrRes);
                            if (!fmt || w <= 0 || h <= 0 || w * h > MAX_IMAGE_PIXELS) {
                                resolve(null);
                                return;
                            }
                        } catch (_eHdr) {
                            resolve(null);
                            return;
                        }
                        file.read_async(GLib.PRIORITY_DEFAULT, null, (f2, r2) => {
                            let stream = null;
                            try {
                                stream = f2.read_finish(r2);
                            } catch (_e2) {
                                resolve(null);
                                return;
                            }
                            try {
                                GdkPixbuf.Pixbuf.new_from_stream_async(stream, null, (_src, r3) => {
                                    try {
                                        const pb = GdkPixbuf.Pixbuf.new_from_stream_finish(r3);
                                        try { stream.close(null); } catch (_ec) {}
                                        if (!pb || pb.get_width() * pb.get_height() > MAX_IMAGE_PIXELS) {
                                            resolve(null);
                                            return;
                                        }
                                        const oriented = pb.apply_embedded_orientation?.() ?? pb;
                                        const out = Gio.MemoryOutputStream.new_resizable();
                                        oriented.save_to_streamv_async(out, 'png', ['compression'], ['1'], null, (_s, r4) => {
                                            try {
                                                const ok = GdkPixbuf.Pixbuf.save_to_stream_finish(r4);
                                                try { out.close(null); } catch (_ec2) {}
                                                if (!ok) {
                                                    resolve(null);
                                                    return;
                                                }
                                                const bytes = out.steal_as_bytes();
                                                resolve(bytes?.get_size?.() ? bytes : null);
                                            } catch (_e4) {
                                                try { out.close(null); } catch (_ec2) {}
                                                resolve(null);
                                            }
                                        });
                                    } catch (_e3) {
                                        try { stream.close(null); } catch (_ec) {}
                                        resolve(null);
                                    }
                                });
                            } catch (_eSync) {
                                try { stream.close(null); } catch (_ec) {}
                                resolve(null);
                            }
                        });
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
            // Nautilus 48–51 rejeita linha vazia no final de x-special/gnome-copied-files (sem \n final).
            cb.set_content(
                St.ClipboardType.CLIPBOARD,
                'x-special/gnome-copied-files',
                new GLib.Bytes(enc.encode(`copy\n${uri}`))
            );
            return;
        }
        const imgMime = imageMimeForPath(filePath);
        if (imgMime) {
            // Chromium/Electron no Wayland só lê image/png em Ctrl+V (ignora image/jpeg etc.).
            if (imgMime === 'image/png') {
                const bytes = await loadFileBytes(filePath);
                if (bytes?.length) {
                    cb.set_content(St.ClipboardType.CLIPBOARD, 'image/png', new GLib.Bytes(bytes));
                    return;
                }
            } else {
                const pngBytes = await loadImageAsPngBytes(filePath);
                if (pngBytes?.get_size?.()) {
                    cb.set_content(St.ClipboardType.CLIPBOARD, 'image/png', pngBytes);
                    return;
                }
                const rawBytes = await loadFileBytes(filePath);
                if (rawBytes?.length) {
                    cb.set_content(St.ClipboardType.CLIPBOARD, imgMime, new GLib.Bytes(rawBytes));
                    return;
                }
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

function hitActorRect(actor, x, y, pad = 10) {
    if (!actor?.visible || !actor.get_stage?.())
        return false;
    const [ax, ay] = actor.get_transformed_position();
    const [aw, ah] = actor.get_transformed_size();
    return x >= ax - pad && x <= ax + aw + pad && y >= ay - pad && y <= ay + ah + pad;
}

function isOverDropShelf(x, y) {
    const dockShelf = global._shelldeck?.dock?._shelfBtn;
    if (hitActorRect(dockShelf, x, y, 14))
        return true;
    const shelfWrap = global._shelldeck?.dropShelf?._wrap;
    if (hitActorRect(shelfWrap, x, y, 10))
        return true;
    return false;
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
    actor.connect('captured-event', (_a, ev) => {
        if (ev.type() !== Clutter.EventType.BUTTON_PRESS || ev.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        actor._sdDragged = false;
        const [startX, startY] = ev.get_coords();
        let dragging = false;
        let finished = false;
        let ghost = null;
        let grab = null;
        let ghostCapId = 0;
        let modalRoot = null;
        let modalCapId = 0;
        let stageCapId = 0;
        let watchId = 0;
        let targetLbl = null;

        // No GNOME 51, quando um popover detém Main.pushModal(popover), captured-event começa no popover,
        // não em global.stage — então conectamos no ancestral modal também!
        try {
            let p = actor.get_parent();
            while (p && p !== Main.uiGroup && p !== global.stage) {
                modalRoot = p;
                p = p.get_parent();
            }
        } catch (_e) {
            modalRoot = null;
        }

        const cleanup = () => {
            if (finished) return;
            finished = true;
            if (watchId) {
                GLib.source_remove(watchId);
                watchId = 0;
            }
            if (stageCapId) {
                try { global.stage.disconnect(stageCapId); } catch (_e) {}
                stageCapId = 0;
            }
            if (modalRoot && modalCapId) {
                try { modalRoot.disconnect(modalCapId); } catch (_e) {}
                modalCapId = 0;
            }
            modalRoot = null;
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
            if (isOverDropShelf(rx, ry)) {
                const shelf = global._shelldeck?.dropShelf;
                const dock = global._shelldeck?.dock;
                if (shelf?.addPaths) {
                    shelf.addPaths([path], {autoOpen: false});
                    if (dock?._shelfBtn)
                        dock._bounceIcon?.(dock._shelfBtn);
                }
                return;
            }
            const win = findWindowAt(rx, ry);
            if (win) {
                // Foca a janela destino primeiro e só depois grava o clipboard + envia Ctrl+V espaçado,
                // garantindo que o cliente Wayland receba a oferta wl_data_device.selection já focado.
                Main.activateWindow(win, global.get_current_time());
                let tries = 0;
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 45, () => {
                    tries++;
                    if (win.has_focus()) {
                        const doPaste = () => {
                            copyFileToClipboard(path, win).then(() => {
                                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 90, () => {
                                    if (win.has_focus())
                                        sendCtrlV();
                                    return GLib.SOURCE_REMOVE;
                                });
                            }).catch(() => {});
                        };
                        // Em apps não-gerenciadores de arquivo (ex.: Electron/Chromium/Antigravity/chat),
                        // clica no ponto onde o arquivo foi solto apenas na metade inferior da janela
                        // (onde fica o campo de mensagem/entrada), evitando abas, menus e botões do topo.
                        const rect = win.get_frame_rect();
                        const minY = rect ? rect.y + Math.max(120, Math.round(rect.height * 0.45)) : 0;
                        const inInputZone = rect && rx > rect.x + 24 && rx < rect.x + rect.width - 24 &&
                            ry >= minY && ry < rect.y + rect.height - 16;
                        if (!isFileManagerWindow(win) && inInputZone)
                            sendClickAt(rx, ry, doPaste);
                        else
                            doPaste();
                        return GLib.SOURCE_REMOVE;
                    }
                    if (tries >= 20) {
                        // Fallback: pelo menos deixa o arquivo no clipboard para Ctrl+V manual
                        copyFileToClipboard(path, win)
                            .then(() => Main.notify('ShellDeck', `${name} copiado — pressione Ctrl+V para colar`))
                            .catch(() => {});
                        return GLib.SOURCE_REMOVE;
                    }
                    return GLib.SOURCE_CONTINUE;
                });
            } else if (!isOverShellChrome(rx, ry)) {
                copyToDesktop(path, name);
            }
        };

        const updateGhost = (mx, my) => {
            if (!ghost) return;
            ghost.set_position(Math.round(mx + 14), Math.round(my - 26));
            // Se passar o arquivo sobre a pilha recolhida de utilitários da Dock, desempilha na hora
            const dock = global._shelldeck?.dock;
            if (dock?._utilPileBtn?.visible && hitActorRect(dock._utilPileBtn, mx, my, 18))
                dock.expandUtilForDrag?.();
            if (targetLbl) {
                if (isOverDropShelf(mx, my)) {
                    targetLbl.text = 'Guardar na Prateleira';
                    return;
                }
                const win = findWindowAt(mx, my);
                if (win)
                    targetLbl.text = `Soltar em: ${(win.get_title() || 'Janela').slice(0, 26)}`;
                else if (isOverShellChrome(mx, my))
                    targetLbl.text = 'Solte sobre a Prateleira, janela ou Desktop';
                else
                    targetLbl.text = 'Copiar para a Área de Trabalho';
            }
        };

        const beginDrag = (mx, my) => {
            if (dragging || finished) return;
            dragging = true;
            actor._sdDragged = true;
            try { actor.fake_release?.(); } catch (_e) {}

            // Desconecta o popover antes de fechá-lo para evitar eventos sintéticos no meio da troca de modal
            if (modalRoot && modalCapId) {
                try { modalRoot.disconnect(modalCapId); } catch (_e) {}
                modalCapId = 0;
            }
            modalRoot = null;

            // Pré-aquece os dispositivos virtuais durante o arraste para já estarem registrados no seat Wayland ao soltar
            try { getVirtualKbd(); } catch (_e) {}
            try { getVirtualPtr(); } catch (_e) {}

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

            updateGhost(mx, my);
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
                    if (Math.hypot(mx - startX, my - startY) < 9)
                        return Clutter.EVENT_PROPAGATE;
                    beginDrag(mx, my);
                    return Clutter.EVENT_STOP;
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

        stageCapId = global.stage.connect('captured-event', (_s, e) => handleEvent(e));
        if (modalRoot)
            modalCapId = modalRoot.connect('captured-event', (_m, e) => handleEvent(e));

        // Watchdog leve (28ms) via global.get_pointer() garante início e soltura do arraste mesmo sob grab modal do popover
        watchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 28, () => {
            if (finished) {
                watchId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const [px, py, mods] = global.get_pointer();
            const pressed = Boolean(mods & Clutter.ModifierType.BUTTON1_MASK);
            if (!dragging) {
                if (!pressed) {
                    cleanup();
                    return GLib.SOURCE_REMOVE;
                }
                if (Math.hypot(px - startX, py - startY) >= 9)
                    beginDrag(px, py);
                return GLib.SOURCE_CONTINUE;
            }
            if (!pressed) {
                finishDrop(px, py);
                return GLib.SOURCE_REMOVE;
            }
            updateGhost(px, py);
            return GLib.SOURCE_CONTINUE;
        });

        return Clutter.EVENT_PROPAGATE;
    });
}
