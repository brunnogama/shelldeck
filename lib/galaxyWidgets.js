// Cartões reutilizáveis do Ecossistema Samsung Galaxy (usados no Applet da Barra, Painel Lateral e Widgets do Desktop).
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {attachFileDrag} from './fileDrag.js';
import {BUDS_ANC_MODES, BUDS_EQ_PRESETS, parsePinnedApps} from './galaxyConfig.js';

function getHub() {
    return global._shelldeck?.galaxy ?? null;
}

function hexRgb(hex) {
    return [
        parseInt(hex.slice(1, 3), 16) / 255,
        parseInt(hex.slice(3, 5), 16) / 255,
        parseInt(hex.slice(5, 7), 16) / 255,
    ];
}

export function makeBatteryRing(title, pct, colorHex, {charging = false, size = 50, sub = ''} = {}) {
    const col = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_align: Clutter.ActorAlign.CENTER,
        style_class: 'sd-galaxy-ring-col',
    });
    const val = typeof pct === 'number' ? Math.max(0, Math.min(100, Math.round(pct))) : null;
    const hex = (val !== null && val <= 20 && !charging) ? '#ff6961' : (charging ? '#30d158' : colorHex);
    const [r, g, b] = hexRgb(hex);

    const stack = new St.Widget({layout_manager: new Clutter.BinLayout(), width: size, height: size});
    const area = new St.DrawingArea({width: size, height: size});
    area.connect('repaint', a => {
        const cr = a.get_context();
        const [w, h] = a.get_surface_size();
        const cx = w / 2, cy = h / 2, rad = Math.min(w, h) / 2 - 4;
        cr.arc(cx, cy, rad, 0, Math.PI * 2);
        cr.setSourceRGBA(1, 1, 1, 0.13);
        cr.setLineWidth(3.6);
        cr.stroke();
        if (val !== null) {
            const start = -Math.PI / 2;
            cr.arc(cx, cy, rad, start, start + (val / 100) * Math.PI * 2);
            cr.setSourceRGBA(r, g, b, 0.96);
            cr.setLineWidth(4.0);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.stroke();
        }
        cr.$dispose();
    });
    stack.add_child(area);
    stack.add_child(new St.Label({
        text: val !== null ? `${val}%${charging ? '⚡' : ''}` : '—',
        style_class: 'sd-galaxy-ring-val',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    }));
    col.add_child(stack);
    col.add_child(new St.Label({
        text: title,
        style_class: 'sd-galaxy-ring-lbl',
        x_align: Clutter.ActorAlign.CENTER,
    }));
    if (sub) {
        col.add_child(new St.Label({
            text: sub,
            style_class: 'sd-galaxy-ring-sub',
            x_align: Clutter.ActorAlign.CENTER,
        }));
    }
    return col;
}

function makeActionTile(iconName, label, active, onClick) {
    const inner = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        style_class: 'sd-galaxy-tile-inner',
    });
    inner.add_child(new St.Icon({icon_name: iconName, icon_size: 16}));
    const lbl = new St.Label({text: label, style_class: 'sd-galaxy-tile-lbl', x_align: Clutter.ActorAlign.CENTER});
    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    inner.add_child(lbl);
    const b = new St.Button({
        style_class: active ? 'button sd-galaxy-tile sd-galaxy-tile-on' : 'button sd-galaxy-tile',
        can_focus: true,
        x_expand: true,
        child: inner,
    });
    b.connect('clicked', onClick);
    return b;
}

function makeMiniBtn(iconName, label, active, onClick) {
    const row = new St.BoxLayout({style_class: 'sd-galaxy-mini-inner', x_align: Clutter.ActorAlign.CENTER});
    if (iconName)
        row.add_child(new St.Icon({icon_name: iconName, icon_size: 13}));
    const lbl = new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER});
    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    row.add_child(lbl);
    const b = new St.Button({
        style_class: active ? 'button sd-galaxy-pill sd-galaxy-pill-on' : 'button sd-galaxy-pill',
        can_focus: true,
        x_expand: true,
        child: row,
    });
    b.connect('clicked', onClick);
    return b;
}

// ── 1) Card Unificado: Galaxy Hub (Baterias + Modo Foco) ─────────────────
export function buildGalaxyHubCard(box, {compact = false} = {}) {
    const hub = getHub();
    if (!hub) {
        box.add_child(new St.Label({text: 'Galaxy Hub carregando…', style_class: 'casa-state'}));
        return;
    }
    const st = hub.state;
    const budsBat = st.buds.batteryL !== null && st.buds.batteryR !== null
        ? Math.min(st.buds.batteryL, st.buds.batteryR)
        : st.buds.battery;
    const budsSub = st.buds.batteryCase !== null ? `Estojo ${st.buds.batteryCase}%` : (st.buds.connected ? 'Conectado' : '');

    if (compact) {
        const r1 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-rings-row'});
        r1.layout_manager.homogeneous = true;
        r1.add_child(makeBatteryRing('PC', st.notebook.battery, '#a8b3cf', {charging: st.notebook.charging, size: 44}));
        r1.add_child(makeBatteryRing('S26', st.s26.battery, '#64d2ff', {charging: st.s26.charging, size: 44}));
        box.add_child(r1);

        const r2 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-rings-row'});
        r2.layout_manager.homogeneous = true;
        r2.add_child(makeBatteryRing('Buds', budsBat, '#bf5af2', {size: 44}));
        r2.add_child(makeBatteryRing('Watch', st.watch.battery, '#30d158', {charging: st.watch.charging, size: 44}));
        box.add_child(r2);
    } else {
        const rings = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-rings-row'});
        rings.layout_manager.homogeneous = true;
        rings.add_child(makeBatteryRing('Notebook', st.notebook.battery, '#a8b3cf', {charging: st.notebook.charging}));
        rings.add_child(makeBatteryRing('S26 Ultra', st.s26.battery, '#64d2ff', {
            charging: st.s26.charging,
            sub: st.s26.adbSerial ? (st.s26.wifi ? 'Wi-Fi' : 'USB') : (st.s26.haPrefix ? 'HA' : ''),
        }));
        rings.add_child(makeBatteryRing('Buds 4 Pro', budsBat, '#bf5af2', {sub: budsSub}));
        rings.add_child(makeBatteryRing('Watch', st.watch.battery, '#30d158', {
            charging: st.watch.charging,
            sub: st.watch.steps !== null ? `${st.watch.steps.toLocaleString('pt-BR')} p.` : '',
        }));
        box.add_child(rings);
    }

    // Modo Foco do Ecossistema (DND no S26 + Watch + ANC nos Buds)
    const focusBtn = makeMiniBtn(
        'notifications-disabled-symbolic',
        st.focusActive ? 'Modo Foco Ecossistema: ATIVO (DND + ANC)' : 'Ativar Modo Foco Ecossistema (DND + ANC)',
        st.focusActive,
        () => hub.setEcosystemFocus(!st.focusActive, 'manual')
    );
    box.add_child(focusBtn);

    if (!compact) {
        const sources = [];
        if (st.s26.adbSerial) sources.push(`ADB (${st.s26.wifi ? 'Wi-Fi' : 'USB'})`);
        if (st.buds.connected) sources.push('Buds BT');
        if (st.watch.connected) sources.push('Watch BT');
        if (st.haConfigured) sources.push('Home Assistant');
        box.add_child(new St.Label({
            text: sources.length ? `Conectado via: ${sources.join(' · ')}` : 'Aguardando S26 (USB/Wi-Fi/HA), Buds ou Watch',
            style_class: 'sd-galaxy-hint',
        }));
    }
}

// ── 2) Card Galaxy S26 Ultra ─────────────────────────────────────────────
export function buildGalaxyS26Card(box, {compact = false, settings = null, onCloseMenu = null} = {}) {
    const hub = getHub();
    if (!hub) return;
    const s = hub.state.s26;

    // Status compacto
    const meta = [];
    if (s.battery !== null) meta.push(`${s.battery}%${s.charging ? ' ⚡' : ''}`);
    if (s.tempC !== null) meta.push(`${s.tempC}°C`);
    if (s.adbSerial) meta.push(s.wifi ? 'ADB Wi-Fi' : 'ADB USB');
    else if (s.haPrefix) meta.push('Home Assistant');
    else meta.push('Offline');
    if (s.network) meta.push(s.network);

    box.add_child(new St.Label({
        text: `${s.name} · ${meta.join(' · ')}`,
        style_class: 'sd-galaxy-status',
    }));

    // Grade 2x2 de ações principais (DeX, Webcam 4K, S Pen, Áudio)
    const r1 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-tile-row'});
    r1.layout_manager.homogeneous = true;
    r1.add_child(makeActionTile('video-display-symbolic', s.dexRunning ? 'Fechar DeX' : 'Modo DeX', s.dexRunning, () => {
        onCloseMenu?.();
        hub.launchDex();
    }));
    r1.add_child(makeActionTile('camera-video-symbolic', s.camRunning ? 'Parar Webcam' : 'Webcam 4K', s.camRunning, () => {
        onCloseMenu?.();
        hub.toggleWebcam();
    }));
    box.add_child(r1);

    const r2 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-tile-row'});
    r2.layout_manager.homogeneous = true;
    r2.add_child(makeActionTile('document-edit-symbolic', 'S Pen · Notas', false, () => {
        onCloseMenu?.();
        hub.launchSPenPad();
    }));
    r2.add_child(makeActionTile('audio-speakers-symbolic', s.audioRunning ? 'Parar Áudio' : 'Áudio no PC', s.audioRunning, () => {
        hub.toggleAudioRelay();
    }));
    box.add_child(r2);

    // Continuidade rápida
    const cont = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    cont.layout_manager.homogeneous = true;
    cont.add_child(makeMiniBtn('edit-copy-symbolic', 'Enviar cópia', false, () => hub.sendClipboardToS26()));
    cont.add_child(makeMiniBtn('network-wireless-symbolic', 'Hotspot 5G', false, () => hub.openHotspotS26()));
    cont.add_child(makeMiniBtn('alarm-symbolic', 'Tocar S26', false, () => hub.ringS26()));
    box.add_child(cont);

    if (compact) return;

    // Apps em janela nativa (--new-display --start-app)
    const pinned = parsePinnedApps(settings?.get_strv('galaxy-s26-pinned-apps') ?? []);
    if (pinned.length) {
        box.add_child(new St.Label({text: 'Abrir app em janela nativa', style_class: 'sd-galaxy-subhdr'}));
        const appRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        appRow.layout_manager.homogeneous = true;
        for (const app of pinned.slice(0, 4)) {
            appRow.add_child(makeMiniBtn(null, app.label, false, () => {
                onCloseMenu?.();
                hub.launchApp(app.pkg, app.label);
            }));
        }
        box.add_child(appRow);
    }

    // Galeria / Prints Recentes (arrastar e soltar direto para qualquer janela!)
    const galHdr = new St.BoxLayout({x_expand: true});
    galHdr.add_child(new St.Label({
        text: 'Fotos & Prints recentes (arraste p/ colar)',
        style_class: 'sd-galaxy-subhdr',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    }));
    const pullBtn = new St.Button({
        label: 'Puxar',
        style_class: 'button sd-dl-act',
        can_focus: true,
    });
    pullBtn.connect('clicked', () => {
        pullBtn.label = '…';
        hub.pullRecentPhotos(6).finally(() => {
            try { pullBtn.label = 'Puxar'; } catch (_e) {}
        });
    });
    galHdr.add_child(pullBtn);
    box.add_child(galHdr);

    if (s.recentPhotos.length) {
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list'});
        for (const ph of s.recentPhotos.slice(0, 4)) {
            const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
            row.add_child(new St.Icon({
                gicon: ph.icon ?? Gio.ThemedIcon.new('image-x-generic-symbolic'),
                icon_size: 16,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const lbl = new St.Label({
                text: ph.name.length > 28 ? `${ph.name.slice(0, 27)}…` : ph.name,
                style_class: 'agenda-title',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            row.add_child(lbl);
            const btn = new St.Button({
                style_class: 'button agenda-row',
                can_focus: true,
                x_expand: true,
                child: row,
            });
            btn.connect('clicked', () => {
                onCloseMenu?.();
                try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(ph.path).get_uri(), null); } catch (_e) {}
            });
            attachFileDrag(btn, {
                path: ph.path,
                name: ph.name,
                gicon: ph.icon,
                onDragStart: () => onCloseMenu?.(),
            });
            list.add_child(btn);
        }
        box.add_child(list);
    } else {
        box.add_child(new St.Label({
            text: 'Clique em "Puxar" com o S26 conectado para trazer seus últimos prints e fotos.',
            style_class: 'sd-galaxy-hint',
        }));
    }
}

// ── 3) Card Galaxy Buds 4 Pro ────────────────────────────────────────────
export function buildGalaxyBudsCard(box, {compact = false} = {}) {
    const hub = getHub();
    if (!hub) return;
    const b = hub.state.buds;

    // Cabeçalho com Auto-Switch ("Puxar pro PC" / "Devolver pro S26")
    const top = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    top.add_child(makeMiniBtn(
        b.connected ? 'bluetooth-active-symbolic' : 'audio-headphones-symbolic',
        b.connected ? 'Devolver pro S26' : 'Puxar Buds pro PC',
        b.connected,
        () => hub.toggleBudsConnection()
    ));
    if (!compact) {
        const popBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            child: new St.Icon({icon_name: 'view-reveal-symbolic', icon_size: 14}),
        });
        popBtn.connect('clicked', () => hub.showBudsPopup());
        top.add_child(popBtn);
    }
    box.add_child(top);

    // Anéis de bateria L / R / Case ou bateria BlueZ
    const rings = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-rings-row'});
    rings.layout_manager.homogeneous = true;
    const rSize = compact ? 42 : 48;
    if (b.batteryL !== null || b.batteryR !== null) {
        rings.add_child(makeBatteryRing('Esq', b.batteryL, '#64d2ff', {size: rSize}));
        rings.add_child(makeBatteryRing('Dir', b.batteryR, '#64d2ff', {size: rSize}));
        rings.add_child(makeBatteryRing('Estojo', b.batteryCase, '#30d158', {size: rSize}));
    } else {
        rings.add_child(makeBatteryRing(b.name || 'Buds 4 Pro', b.battery, '#bf5af2', {
            size: rSize,
            sub: b.connected ? 'Conectado' : (b.mac ? 'Desconectado' : 'Não pareado'),
        }));
    }
    box.add_child(rings);

    // Controle Acústico (ANC / Adaptativo / Ambiente / Desligado)
    const ancRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    ancRow.layout_manager.homogeneous = true;
    for (const [id, shortLbl] of BUDS_ANC_MODES) {
        ancRow.add_child(makeMiniBtn(null, shortLbl, b.ancMode === id, () => hub.setBudsAnc(id)));
    }
    box.add_child(ancRow);

    if (compact) return;

    // Nível do Som Ambiente (quando em modo Ambiente)
    if (b.ancMode === 'ambient') {
        const lvlRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        lvlRow.add_child(new St.Label({text: 'Ambiente:', style_class: 'sd-galaxy-hint', y_align: Clutter.ActorAlign.CENTER}));
        for (let lv = 1; lv <= 4; lv++) {
            lvlRow.add_child(makeMiniBtn(null, `${lv}`, b.ambientLevel === lv, () => hub.setBudsAmbientLevel(lv)));
        }
        box.add_child(lvlRow);
    }

    // Toggles inteligentes (Detecção de Voz, Modo Jogo, Travar Toques)
    const togRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    togRow.layout_manager.homogeneous = true;
    togRow.add_child(makeMiniBtn('audio-input-microphone-symbolic', 'Voz', b.voiceDetect, () => hub.setBudsVoiceDetect(!b.voiceDetect)));
    togRow.add_child(makeMiniBtn('input-gaming-symbolic', 'Jogo', b.gaming, () => hub.setBudsGaming(!b.gaming)));
    togRow.add_child(makeMiniBtn('changes-prevent-symbolic', 'Toques', b.lockTouch, () => hub.setBudsLockTouch(!b.lockTouch)));
    box.add_child(togRow);

    // Equalizador (2 linhas de 3)
    box.add_child(new St.Label({text: 'Equalizador', style_class: 'sd-galaxy-subhdr'}));
    for (let i = 0; i < BUDS_EQ_PRESETS.length; i += 3) {
        const eqRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        eqRow.layout_manager.homogeneous = true;
        for (const [id, label] of BUDS_EQ_PRESETS.slice(i, i + 3)) {
            eqRow.add_child(makeMiniBtn(null, label.replace('Reforço de ', ''), b.eq === id, () => hub.setBudsEq(id)));
        }
        box.add_child(eqRow);
    }

    // Encontrar meus Buds (Esq / Dir)
    const findRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    findRow.layout_manager.homogeneous = true;
    findRow.add_child(makeMiniBtn('audio-volume-high-symbolic', b.finding === 'left' ? 'Parar Esq' : 'Tocar Esq', b.finding === 'left', () => hub.findBuds('left')));
    findRow.add_child(makeMiniBtn('audio-volume-high-symbolic', b.finding === 'right' ? 'Parar Dir' : 'Tocar Dir', b.finding === 'right', () => hub.findBuds('right')));
    box.add_child(findRow);
}

// ── 4) Card Galaxy Watch (Saúde + Proximidade) ───────────────────────────
export function buildGalaxyWatchCard(box, {compact = false, settings = null, onCloseMenu = null} = {}) {
    const hub = getHub();
    if (!hub) return;
    const w = hub.state.watch;

    const topRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-watch-top'});
    topRow.add_child(makeBatteryRing(
        compact ? 'Watch' : (w.name || 'Galaxy Watch'),
        w.battery,
        '#30d158',
        {charging: w.charging, size: compact ? 44 : 52}
    ));

    const statsCol = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
        style_class: 'sd-galaxy-watch-stats',
    });
    const steps = w.steps ?? 0;
    const goal = w.stepGoal || 8000;
    const stepPct = w.steps !== null ? Math.min(100, Math.round((steps / goal) * 100)) : 0;
    statsCol.add_child(new St.Label({
        text: w.steps !== null ? `${steps.toLocaleString('pt-BR')} / ${goal.toLocaleString('pt-BR')} passos` : 'Passos: aguardando HA',
        style_class: 'agenda-title',
    }));
    const barTrack = new St.Widget({style_class: 'sd-galaxy-bar-track', x_expand: true, height: 6});
    const barFill = new St.Widget({
        style_class: 'sd-galaxy-bar-fill',
        height: 6,
        width: Math.max(4, Math.round((compact ? 90 : 185) * (stepPct / 100))),
    });
    barTrack.add_child(barFill);
    statsCol.add_child(barTrack);

    const kpis = [];
    if (w.heartRate !== null) kpis.push(`♥ ${w.heartRate} bpm`);
    if (w.sleepScore !== null) kpis.push(`☾ Sono ${w.sleepScore}`);
    if (w.energyScore !== null) kpis.push(`⚡ Energia ${w.energyScore}`);
    if (w.nextAlarm) kpis.push(`⏰ ${w.nextAlarm}`);
    statsCol.add_child(new St.Label({
        text: kpis.length ? kpis.join(' · ') : (w.connected ? `Bluetooth ativo${w.rssi !== null ? ` (${w.rssi} dBm)` : ''}` : 'Conecte via HA Companion ou Bluetooth'),
        style_class: 'sd-galaxy-hint',
    }));
    topRow.add_child(statsCol);
    box.add_child(topRow);

    if (compact) return;

    const proxOn = settings?.get_boolean('galaxy-watch-proximity-lock') ?? false;
    const dndOn = settings?.get_boolean('galaxy-watch-sync-dnd') ?? true;
    const row = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    row.layout_manager.homogeneous = true;
    row.add_child(makeMiniBtn('system-lock-screen-symbolic', proxOn ? 'Bloq. Proximidade: ON' : 'Bloq. Proximidade', proxOn, () => {
        settings?.set_boolean('galaxy-watch-proximity-lock', !proxOn);
    }));
    row.add_child(makeMiniBtn('notifications-disabled-symbolic', dndOn ? 'DND Sync: ON' : 'DND Sync', dndOn, () => {
        settings?.set_boolean('galaxy-watch-sync-dnd', !dndOn);
    }));
    box.add_child(row);

    box.add_child(makeMiniBtn('system-lock-screen-symbolic', 'Bloquear computador agora', false, () => {
        onCloseMenu?.();
        try { Main.screenShield.lock(true); } catch (_e) {}
    }));
}
