// Cartões reutilizáveis do Ecossistema Mobile (usados no Applet da Barra, Painel Lateral e Widgets do Desktop).
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeExpander} from './expander.js';
import {attachFileDrag} from './fileDrag.js';
import {BUDS_ANC_MODES, BUDS_EQ_PRESETS, parsePinnedApps} from './galaxyConfig.js';
import {attachQuickLook} from './quickLook.js';

let _budsEqOpen = false;
const _budsGIconCache = new Map();

export function getBudsGIcon(name = '', brand = '') {
    const low = String(name || '');
    let key = null;
    if (/pixel\s*buds/i.test(low) || brand === 'pixel')
        key = 'pixel-buds';
    else if (/buds\s*4\s*pro/i.test(low))
        key = 'galaxy-buds4-pro';
    if (!key)
        return null;
    if (_budsGIconCache.has(key))
        return _budsGIconCache.get(key);
    try {
        const file = Gio.File.new_for_uri(import.meta.url)
            .get_parent().get_parent().resolve_relative_path(`icons/${key}-symbolic.svg`);
        if (file.query_exists(null)) {
            const gicon = new Gio.FileIcon({file});
            _budsGIconCache.set(key, gicon);
            return gicon;
        }
    } catch (_e) {}
    return null;
}

function capitalizeLabel(str) {
    const s = String(str || '').trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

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

export function batteryColorHex(pct, charging = false, fallbackHex = '#30d158') {
    if (charging)
        return '#34d399';
    if (typeof pct !== 'number' || !Number.isFinite(pct))
        return fallbackHex;
    if (pct <= 20)
        return '#ff453a';
    if (pct <= 45)
        return '#ff9f0a';
    return fallbackHex;
}

export function batteryColorTuple(pct, charging = false, fallbackHex = '#30d158') {
    const hex = batteryColorHex(pct, charging, fallbackHex);
    return [
        parseInt(hex.slice(1, 3), 16),
        parseInt(hex.slice(3, 5), 16),
        parseInt(hex.slice(5, 7), 16),
    ];
}

// Ícone vetorial Cairo de smartphone moderno (estilo Galaxy S26 Ultra) com nível e cor de bateria
export function paintPhoneBatteryIcon(cr, w, h, pct, charging, connected) {
    const s = Math.min(w, h);
    const cx = w / 2;
    const cy = h / 2;
    const pw = s * 0.56;
    const ph = s * 0.86;
    const x = cx - pw / 2;
    const y = cy - ph / 2;
    const rad = Math.max(2.0, s * 0.14);

    const drawRoundRect = (rx, ry, rw, rh, rr) => {
        const r = Math.min(rr, rw / 2, rh / 2);
        cr.newPath();
        cr.arc(rx + rw - r, ry + r, r, -Math.PI / 2, 0);
        cr.arc(rx + rw - r, ry + rh - r, r, 0, Math.PI / 2);
        cr.arc(rx + r, ry + rh - r, r, Math.PI / 2, Math.PI);
        cr.arc(rx + r, ry + r, r, Math.PI, Math.PI * 1.5);
        cr.closePath();
    };

    const hasPct = connected && typeof pct === 'number' && Number.isFinite(pct);
    const val = hasPct ? Math.max(0, Math.min(100, Math.round(pct))) : null;
    const [r, g, b] = hasPct ? batteryColorTuple(val, charging, '#30d158') : [255, 255, 255];

    // Fundo interno escuro translúcido do aparelho
    drawRoundRect(x, y, pw, ph, rad);
    cr.setSourceRGBA(r / 255, g / 255, b / 255, hasPct ? 0.16 : 0.08);
    cr.fill();

    // Preenchimento interno proporcional ao nível da bateria (de baixo para cima)
    if (val !== null && val > 0) {
        const pad = Math.max(1.5, s * 0.09);
        const ix = x + pad;
        const iy = y + pad;
        const iw = pw - pad * 2;
        const ih = ph - pad * 2;
        const fillH = Math.max(2.2, (ih * val) / 100);
        cr.save();
        drawRoundRect(ix, iy, iw, ih, Math.max(1, rad - pad * 0.6));
        cr.clip();
        cr.rectangle(ix, iy + ih - fillH, iw, fillH);
        cr.setSourceRGBA(r / 255, g / 255, b / 255, charging ? 0.92 : 0.82);
        cr.fill();
        cr.restore();
    }

    // Contorno elegante do smartphone
    drawRoundRect(x, y, pw, ph, rad);
    cr.setLineWidth(Math.max(1.25, s * 0.08));
    cr.setSourceRGBA(
        hasPct ? (r * 0.45 + 255 * 0.55) / 255 : 1,
        hasPct ? (g * 0.45 + 255 * 0.55) / 255 : 1,
        hasPct ? (b * 0.45 + 255 * 0.55) / 255 : 1,
        hasPct ? 0.96 : 0.72
    );
    cr.stroke();

    // Punch-hole discreto da câmera no topo
    cr.setSourceRGBA(1, 1, 1, hasPct ? 0.85 : 0.55);
    cr.arc(cx, y + ph * 0.14, Math.max(0.75, s * 0.045), 0, Math.PI * 2);
    cr.fill();

    // Mini raio vetorial no centro quando carregando
    if (charging && hasPct) {
        cr.setSourceRGBA(0.05, 0.10, 0.08, 0.92);
        cr.moveTo(cx + s * 0.04, cy - s * 0.16);
        cr.lineTo(cx - s * 0.10, cy + s * 0.02);
        cr.lineTo(cx - s * 0.01, cy + s * 0.02);
        cr.lineTo(cx - s * 0.05, cy + s * 0.18);
        cr.lineTo(cx + s * 0.10, cy - s * 0.02);
        cr.lineTo(cx + s * 0.01, cy - s * 0.02);
        cr.closePath();
        cr.fill();
    }
}

export function makeBatteryRing(title, pct, colorHex, {charging = false, size = 58, sub = ''} = {}) {
    const col = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_align: Clutter.ActorAlign.CENTER,
        style_class: 'sd-galaxy-ring-col',
    });
    const val = typeof pct === 'number' && Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : null;
    const hex = batteryColorHex(val, charging, colorHex);
    const [r, g, b] = hexRgb(hex);

    const stack = new St.Widget({layout_manager: new Clutter.BinLayout(), width: size, height: size});
    const area = new St.DrawingArea({width: size, height: size});
    area.connect('repaint', a => {
        const cr = a.get_context();
        try {
            const [w, h] = a.get_surface_size();
            const cx = w / 2, cy = h / 2, rad = Math.min(w, h) / 2 - 4;
            cr.arc(cx, cy, rad, 0, Math.PI * 2);
            cr.setSourceRGBA(1, 1, 1, 0.13);
            cr.setLineWidth(3.4);
            cr.stroke();
            if (val !== null) {
                const start = -Math.PI / 2;
                cr.arc(cx, cy, rad, start, start + (val / 100) * Math.PI * 2);
                cr.setSourceRGBA(r, g, b, 0.96);
                cr.setLineWidth(3.8);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.stroke();
            }
            // Mini raio vetorial na parte inferior interna do anel (nunca invade o texto nem a borda)
            if (charging && val !== null) {
                const by = cy + rad * 0.44;
                const bs = Math.max(3.6, size * 0.085);
                cr.setSourceRGBA(0.20, 0.88, 0.56, 0.98);
                cr.moveTo(cx + bs * 0.25, by - bs);
                cr.lineTo(cx - bs * 0.65, by + bs * 0.1);
                cr.lineTo(cx - bs * 0.05, by + bs * 0.1);
                cr.lineTo(cx - bs * 0.30, by + bs);
                cr.lineTo(cx + bs * 0.65, by - bs * 0.1);
                cr.lineTo(cx + bs * 0.05, by - bs * 0.1);
                cr.closePath();
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    });
    stack.add_child(area);
    const valLbl = new St.Label({
        text: val !== null ? `${val}%` : '—',
        style_class: val === 100 ? 'sd-galaxy-ring-val sd-galaxy-ring-val-sm' : 'sd-galaxy-ring-val',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
    if (charging && val !== null)
        valLbl.set_style('margin-bottom: 7px;');
    stack.add_child(valLbl);
    col.add_child(stack);
    if (title) {
        const titleLbl = new St.Label({
            text: title,
            style_class: 'sd-galaxy-ring-lbl',
            x_align: Clutter.ActorAlign.CENTER,
        });
        titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(titleLbl);
    }
    if (sub) {
        const subLbl = new St.Label({
            text: sub,
            style_class: 'sd-galaxy-ring-sub',
            x_align: Clutter.ActorAlign.CENTER,
        });
        subLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(subLbl);
    }
    return col;
}

function makeActionTile(iconName, label, active, onClick) {
    const inner = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        x_expand: true,
        y_expand: true,
        style_class: 'sd-galaxy-tile-inner',
    });
    const iconBadge = new St.Bin({
        style_class: active ? 'sd-galaxy-tile-ic sd-galaxy-tile-ic-on' : 'sd-galaxy-tile-ic',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        child: new St.Icon({icon_name: iconName, icon_size: 16}),
    });
    inner.add_child(iconBadge);
    const lbl = new St.Label({
        text: label,
        style_class: 'sd-galaxy-tile-lbl',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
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
    const row = new St.BoxLayout({
        style_class: 'sd-galaxy-mini-inner',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
    if (iconName)
        row.add_child(new St.Icon({icon_name: iconName, icon_size: 13, y_align: Clutter.ActorAlign.CENTER}));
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

function addTwoColGrid(parent, items, makeBtnFn) {
    for (let i = 0; i < items.length; i += 2) {
        const row = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        row.layout_manager.homogeneous = true;
        row.add_child(makeBtnFn(items[i]));
        if (i + 1 < items.length)
            row.add_child(makeBtnFn(items[i + 1]));
        else
            row.add_child(new St.Widget({x_expand: true, reactive: false}));
        parent.add_child(row);
    }
}

// ── 1) Card Unificado: Galaxy Hub (Baterias + Modo Foco) ─────────────────
export function buildGalaxyHubCard(box, {compact = false, inApplet = false} = {}) {
    const hub = getHub();
    if (!hub) {
        box.add_child(new St.Label({text: 'Ecossistema Mobile carregando…', style_class: 'casa-state'}));
        return;
    }
    const st = hub.state;
    const phoneShort = hub.getPhoneShortName?.() || 'Celular';
    const budsBat = st.buds.batteryL !== null && st.buds.batteryR !== null
        ? Math.min(st.buds.batteryL, st.buds.batteryR)
        : st.buds.battery;
    const budsSub = st.buds.batteryCase !== null ? `Estojo ${st.buds.batteryCase}%` : (st.buds.connected ? 'Conectado' : '');

    // Cartão limpo com anéis de bateria (Applet, Widget e Sidebar)
    const ringsCard = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
        style_class: 'sd-galaxy-card',
    });

    if (compact) {
        const r1 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-rings-row'});
        r1.layout_manager.homogeneous = true;
        r1.add_child(makeBatteryRing('PC', st.notebook.battery, '#a8b3cf', {charging: st.notebook.charging, size: 52}));
        r1.add_child(makeBatteryRing(phoneShort, st.s26.battery, '#64d2ff', {charging: st.s26.charging, size: 52}));
        ringsCard.add_child(r1);

        const r2 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-rings-row'});
        r2.layout_manager.homogeneous = true;
        r2.add_child(makeBatteryRing('Buds', budsBat, '#bf5af2', {size: 52}));
        r2.add_child(makeBatteryRing('Watch', st.watch.battery, '#30d158', {charging: st.watch.charging, size: 52}));
        ringsCard.add_child(r2);
    } else {
        const rings = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-rings-row'});
        rings.layout_manager.homogeneous = true;
        rings.add_child(makeBatteryRing('Notebook', st.notebook.battery, '#a8b3cf', {charging: st.notebook.charging, size: 56}));
        rings.add_child(makeBatteryRing(phoneShort, st.s26.battery, '#64d2ff', {
            charging: st.s26.charging,
            size: 56,
            sub: st.s26.adbSerial ? (st.s26.wifi ? 'Wi-Fi' : 'USB') : (st.s26.haPrefix ? 'HA' : ''),
        }));
        rings.add_child(makeBatteryRing('Buds', budsBat, '#bf5af2', {size: 56, sub: budsSub}));
        rings.add_child(makeBatteryRing('Watch', st.watch.battery, '#30d158', {
            charging: st.watch.charging,
            size: 56,
            sub: st.watch.steps !== null ? `${st.watch.steps.toLocaleString('pt-BR')} p.` : '',
        }));
        ringsCard.add_child(rings);
    }
    box.add_child(ringsCard);

    // Barra rápida de ANC dos Buds direto no Hub quando conectados
    if (st.buds.connected && typeof hub.setBudsAnc === 'function') {
        const ancRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        ancRow.layout_manager.homogeneous = true;
        const ambLbl = st.buds.brand === 'pixel' ? 'Transparência' : 'Ambiente';
        for (const [modeId, modeLbl] of [['anc', 'ANC'], ['ambient', ambLbl], ['off', 'Normal']]) {
            ancRow.add_child(makeMiniBtn(
                null,
                modeLbl,
                st.buds.ancMode === modeId,
                () => hub.setBudsAnc(modeId)
            ));
        }
        box.add_child(ancRow);
    }

    // No popup do applet, o Modo Foco fica como botão-ícone no cabeçalho slim (mantido em widgets/sidebar)
    if (!inApplet) {
        const focusBtn = makeMiniBtn(
            'notifications-disabled-symbolic',
            st.focusActive ? 'Modo Foco · ATIVO' : 'Modo Foco (DND + ANC)',
            st.focusActive,
            () => hub.setEcosystemFocus(!st.focusActive, 'manual')
        );
        box.add_child(focusBtn);
    }

    if (!compact) {
        if (st.s26.networkOffline) {
            const offBtn = makeMiniBtn(
                'network-wireless-signal-excellent-symbolic',
                `Sem Wi-Fi — Conectar ao Hotspot (${phoneShort})`,
                true,
                () => hub.openHotspotS26()
            );
            box.add_child(offBtn);
        }
        if (!inApplet) {
            const sources = [];
            if (st.s26.gsconnectConnected) sources.push('GSConnect');
            if (st.s26.adbSerial) sources.push(`ADB ${st.s26.wifi ? 'Wi-Fi' : 'USB'}`);
            if (st.buds.connected) sources.push('Buds BT');
            if (st.watch.connected) sources.push('Watch BT');
            if (st.haConfigured) sources.push('Home Assistant');
            if (st.s26.syncthingOnline) sources.push('Syncthing');
            if (sources.length) {
                const connRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-conn-row'});
                for (const src of sources.slice(0, 4))
                    connRow.add_child(new St.Label({text: src, style_class: 'sd-galaxy-conn-chip'}));
                box.add_child(connRow);
            } else {
                box.add_child(new St.Label({
                    text: 'Aguardando Smartphone (GSConnect/ADB/HA), Buds ou Watch',
                    style_class: 'sd-galaxy-hint',
                }));
            }
        }
    }
}

// ── 2) Card Galaxy S26 Ultra ─────────────────────────────────────────────
export function buildGalaxyS26Card(box, {compact = false, settings = null, onCloseMenu = null, onReplyModeChange = null} = {}) {
    const hub = getHub();
    if (!hub) return;
    const s = hub.state.s26;

    // Cartão Hero do S26 Ultra com ícone vetorial Cairo da bateria real
    const hero = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-hero'});
    const heroIcon = new St.DrawingArea({width: 28, height: 28, y_align: Clutter.ActorAlign.CENTER});
    heroIcon.connect('repaint', area => {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            paintPhoneBatteryIcon(cr, w, h, s.battery, s.charging, s.connected);
        } finally {
            cr.$dispose();
        }
    });
    hero.add_child(heroIcon);

    const heroCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
    const phoneName = s.name || 'Smartphone';
    const phoneShort = hub.getPhoneShortName?.() || 'Celular';
    const isPixel = s.brand === 'pixel';
    const isSamsung = s.brand === 'samsung';
    const heroTitle = new St.Label({text: phoneName, style_class: 'sd-galaxy-hero-title'});
    heroTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    const meta = [];
    if (typeof s.battery === 'number' && Number.isFinite(s.battery))
        meta.push(`${Math.round(s.battery)}%${s.charging ? ' · Carregando' : ''}`);
    if (s.tempC !== null) meta.push(`${s.tempC}°C`);
    if (s.network) meta.push(s.network);
    const heroSub = new St.Label({
        text: meta.length ? meta.join(' · ') : (s.connected ? 'Conectado' : 'Offline'),
        style_class: 'sd-galaxy-hero-sub',
    });
    heroSub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    heroCol.add_child(heroTitle);
    heroCol.add_child(heroSub);
    hero.add_child(heroCol);

    const connTag = s.gsconnectConnected ? 'GSConnect'
        : s.adbSerial ? (s.wifi ? 'ADB Wi-Fi' : 'ADB USB')
        : s.haPrefix ? 'HA' : 'Offline';
    hero.add_child(new St.Label({
        text: connTag,
        style_class: 'sd-galaxy-conn-chip',
        y_align: Clutter.ActorAlign.CENTER,
    }));
    box.add_child(hero);

    // Banner de chamada recebida (se tocando agora)
    if (s.incomingCall) {
        const callBar = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-banner'});
        callBar.add_child(new St.Icon({icon_name: 'call-start-symbolic', icon_size: 15, y_align: Clutter.ActorAlign.CENTER}));
        const cLbl = new St.Label({
            text: `Chamada: ${s.incomingCall.caller}`,
            style_class: 'agenda-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        cLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        callBar.add_child(cLbl);
        const muteB = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Silenciar chamada',
            child: new St.Icon({icon_name: 'audio-volume-muted-symbolic', icon_size: 14}),
        });
        muteB.connect('clicked', () => hub.muteCall());
        callBar.add_child(muteB);
        box.add_child(callBar);
    }

    // Banner de Instant Hotspot quando o notebook ficar sem internet
    if (s.networkOffline && !compact) {
        box.add_child(makeMiniBtn(
            'network-wireless-symbolic',
            'Notebook offline — Ativar Instant Hotspot 5G',
            true,
            () => hub.openHotspotS26()
        ));
    }

    // Grade 3x2 de ações principais (adaptada à marca: Pixel vs Galaxy vs Android)
    const desktopOnLbl = isSamsung ? 'Fechar DeX' : 'Fechar Desktop';
    const desktopOffLbl = isSamsung ? 'Modo DeX' : 'Modo Desktop';
    const r1 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-tile-row'});
    r1.layout_manager.homogeneous = true;
    r1.add_child(makeActionTile('video-display-symbolic', s.dexRunning ? desktopOnLbl : desktopOffLbl, s.dexRunning, () => {
        onCloseMenu?.();
        hub.launchDex();
    }));
    r1.add_child(makeActionTile('input-mouse-symbolic', s.multiControlRunning ? 'Parar Control' : 'Multi Control', s.multiControlRunning, () => {
        onCloseMenu?.();
        hub.toggleMultiControl();
    }));
    r1.add_child(makeActionTile('camera-video-symbolic', s.camRunning ? 'Parar Cam' : 'Webcam 4K', s.camRunning, () => {
        onCloseMenu?.();
        hub.toggleWebcam();
    }));
    box.add_child(r1);

    const r2 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-tile-row'});
    r2.layout_manager.homogeneous = true;
    if (isPixel) {
        r2.add_child(makeActionTile('document-edit-symbolic', 'Keep · Notas', false, () => {
            onCloseMenu?.();
            hub.launchPixelKeep();
        }));
        r2.add_child(makeActionTile('audio-input-microphone-symbolic', 'Gravador', false, () => {
            onCloseMenu?.();
            hub.launchPixelRecorder();
        }));
    } else {
        r2.add_child(makeActionTile('document-edit-symbolic', isSamsung ? 'S Pen · Notas' : 'Keep · Notas', false, () => {
            onCloseMenu?.();
            if (isSamsung) hub.launchSPenPad();
            else hub.launchPixelKeep();
        }));
        r2.add_child(makeActionTile('audio-speakers-symbolic', s.audioRunning ? 'Parar Áudio' : 'Áudio no PC', s.audioRunning, () => {
            hub.toggleAudioRelay();
        }));
    }
    r2.add_child(makeActionTile('folder-remote-symbolic', s.sftpMounted ? `Abrir ${phoneShort}` : 'Arquivos', s.sftpMounted, () => {
        onCloseMenu?.();
        hub.openSftpFiles();
    }));
    box.add_child(r2);

    // Barra Quick Share & Continuidade
    const cont1 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    cont1.layout_manager.homogeneous = true;
    cont1.add_child(makeMiniBtn('document-send-symbolic', 'Quick Share', false, () => {
        onCloseMenu?.();
        hub.pickAndShareFile();
    }));
    cont1.add_child(makeMiniBtn('edit-copy-symbolic', 'Enviar cópia', false, () => hub.sendClipboardToS26()));
    cont1.add_child(makeMiniBtn('edit-paste-symbolic', 'Puxar cópia', false, () => hub.pullClipboardFromS26()));
    box.add_child(cont1);

    const cont2 = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    cont2.layout_manager.homogeneous = true;
    cont2.add_child(makeMiniBtn('phone-symbolic', s.mirrorRunning ? 'Parar Espelho' : 'Espelhar tela', s.mirrorRunning, () => {
        onCloseMenu?.();
        hub.launchMirror();
    }));
    if (isPixel) {
        cont2.add_child(makeMiniBtn('audio-speakers-symbolic', s.audioRunning ? 'Parar Áudio' : 'Áudio PC', s.audioRunning, () => hub.toggleAudioRelay()));
    }
    cont2.add_child(makeMiniBtn('network-wireless-symbolic', 'Hotspot 5G', s.networkOffline, () => hub.openHotspotS26()));
    cont2.add_child(makeMiniBtn('find-location-symbolic', 'Localizar', false, () => hub.ringS26()));
    box.add_child(cont2);

    if (compact) return;

    // Notificações recentes do S26 (GSConnect — com 2FA OTP, resposta rápida e descarte sincronizado)
    if (s.recentNotifications.length) {
        box.add_child(new St.Label({
            text: `Notificações de ${phoneShort} (${s.recentNotifications.length})`,
            style_class: 'sd-galaxy-subhdr',
        }));
        const nList = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list'});
        for (const n of s.recentNotifications.slice(0, 3)) {
            const card = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                style_class: 'sd-galaxy-notif-row',
            });
            const otpRe = n.otpCode ? new RegExp(n.otpCode.split('').join('[- ]?'), 'g') : null;
            const titleTxt = otpRe ? (n.title || 'Notificação').replace(otpRe, '••••••') : (n.title || 'Notificação');
            const top = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-mini-inner'});
            const tLbl = new St.Label({
                text: titleTxt,
                style_class: 'sd-galaxy-notif-title',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            tLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            top.add_child(tLbl);
            top.add_child(new St.Label({
                text: n.time || '',
                style_class: 'sd-galaxy-notif-time',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const disBtn = new St.Button({
                style_class: 'button sd-galaxy-photo-act',
                can_focus: true,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 11}),
            });
            disBtn.connect('clicked', () => hub.dismissNotification(n));
            top.add_child(disBtn);
            card.add_child(top);

            if (n.body) {
                // Redige dígitos do código 2FA no texto do painel para evitar exposição visual (B3)
                const bodyTxt = otpRe ? n.body.replace(otpRe, '••••••') : n.body;
                const bLbl = new St.Label({
                    text: bodyTxt.length > 90 ? `${bodyTxt.slice(0, 89)}…` : bodyTxt,
                    style_class: 'sd-galaxy-notif-body',
                });
                bLbl.clutter_text.line_wrap = true;
                card.add_child(bLbl);
            }

            if (n.otpCode || n.replyId || n.canActivate) {
                const nActs = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
                if (n.otpCode) {
                    const otpBtn = new St.Button({
                        style_class: 'button sd-galaxy-otp-btn',
                        can_focus: true,
                        label: 'Copiar código 2FA',
                    });
                    otpBtn.connect('clicked', () => {
                        if (hub.copyOtpCode(n.otpCode))
                            otpBtn.label = 'Copiado (60 s) ✓';
                    });
                    nActs.add_child(otpBtn);
                }
                if (n.replyId) {
                    const replyBox = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-mini-inner', visible: false});
                    const entry = new St.Entry({
                        hint_text: 'Responder…',
                        can_focus: true,
                        x_expand: true,
                        style_class: 'sd-galaxy-reply-entry',
                    });
                    const sendReply = () => {
                        const txt = entry.text.trim();
                        if (!txt) return;
                        onReplyModeChange?.(false);
                        hub.replyToNotification(n, txt);
                    };
                    entry.clutter_text.connect('activate', sendReply);
                    const sendBtn = new St.Button({
                        style_class: 'button sd-dl-act',
                        can_focus: true,
                        label: 'Enviar',
                    });
                    sendBtn.connect('clicked', sendReply);
                    replyBox.add_child(entry);
                    replyBox.add_child(sendBtn);

                    const openReplyBtn = new St.Button({
                        style_class: 'button sd-dl-act',
                        can_focus: true,
                        label: 'Responder',
                    });
                    openReplyBtn.connect('clicked', () => {
                        openReplyBtn.visible = false;
                        replyBox.visible = true;
                        onReplyModeChange?.(true);
                        try { entry.grab_key_focus(); } catch (_e) {}
                    });
                    nActs.add_child(openReplyBtn);
                    card.add_child(nActs);
                    card.add_child(replyBox);
                } else if (n.canActivate) {
                    const actBtn = new St.Button({
                        style_class: 'button sd-dl-act',
                        can_focus: true,
                        label: 'Abrir / Responder',
                    });
                    actBtn.connect('clicked', () => {
                        onCloseMenu?.();
                        hub.replyToNotification(n, '');
                    });
                    nActs.add_child(actBtn);
                    card.add_child(nActs);
                } else {
                    card.add_child(nActs);
                }
            }
            nList.add_child(card);
        }
        box.add_child(nList);
    }

    // Apps em janela nativa (--new-display --start-app): Fixados + Recentes detectados no aparelho
    const rawPinned = parsePinnedApps(settings?.get_strv('galaxy-s26-pinned-apps') ?? []);
    const pinned = isPixel
        ? rawPinned.map(a => {
            if (a.pkg === 'com.samsung.android.app.notes')
                return {pkg: 'com.google.android.keep', label: 'Google Keep'};
            if (a.pkg === 'com.sec.android.gallery3d')
                return {pkg: 'com.google.android.apps.photos', label: 'Google Fotos'};
            return a;
        })
        : rawPinned;
    if (pinned.length) {
        box.add_child(new St.Label({text: 'Apps em janela independente', style_class: 'sd-galaxy-subhdr'}));
        addTwoColGrid(box, pinned.slice(0, 4), app => makeMiniBtn('application-x-executable-symbolic', app.label, false, () => {
            onCloseMenu?.();
            hub.launchApp(app.pkg, app.label);
        }));
    }

    const pinnedSet = new Set(pinned.map(a => a.pkg));
    const recents = (s.recentApps ?? []).filter(a => !pinnedSet.has(a.pkg)).slice(0, 4);
    if (recents.length) {
        box.add_child(new St.Label({text: `Recentes em ${phoneName}`, style_class: 'sd-galaxy-subhdr'}));
        addTwoColGrid(box, recents, app => makeMiniBtn('view-app-grid-symbolic', app.label, false, () => {
            onCloseMenu?.();
            hub.launchApp(app.pkg, app.label);
        }));
    }

    // Galeria Sincronizada (~/Imagens/Fotos → Fotos/Loupe + Copiar imagem + Arrastar + Quick Look)
    const galTitle = s.galleryCount > 0
        ? `Galeria Sincronizada (${s.galleryCount})`
        : 'Galeria Sincronizada';
    box.add_child(new St.Label({
        text: galTitle,
        style_class: 'sd-galaxy-subhdr',
    }));

    const galActions = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    galActions.layout_manager.homogeneous = true;
    galActions.add_child(makeMiniBtn('folder-pictures-symbolic', 'Abrir Fotos', false, () => {
        onCloseMenu?.();
        hub.openGalleryInPhotos();
    }));
    const syncBtn = makeMiniBtn(
        'emblem-synchronizing-symbolic',
        s.gallerySyncing ? 'Sincronizando…' : 'Sincronizar todas',
        Boolean(s.gallerySyncing),
        () => {
            if (hub.state.s26.gallerySyncing) return;
            hub.pullRecentPhotos(0).catch(() => {});
        }
    );
    galActions.add_child(syncBtn);
    box.add_child(galActions);
    if (s.syncthingOnline) {
        box.add_child(makeMiniBtn('emblem-shared-symbolic', 'Abrir Syncthing', false, () => {
            onCloseMenu?.();
            hub.openSyncthingUi();
        }));
    }

    if (s.recentPhotos.length) {
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list'});
        for (const ph of s.recentPhotos.slice(0, 5)) {
            const outer = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-photo-row'});
            const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
            row.add_child(new St.Icon({
                gicon: ph.icon ?? Gio.ThemedIcon.new('image-x-generic-symbolic'),
                icon_size: 16,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const lbl = new St.Label({
                text: ph.name.length > 24 ? `${ph.name.slice(0, 23)}…` : ph.name,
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
            attachQuickLook(btn, ph.path);

            const copyBtn = new St.Button({
                style_class: 'button sd-galaxy-photo-act',
                can_focus: true,
                child: new St.Icon({icon_name: 'edit-copy-symbolic', icon_size: 12}),
            });
            copyBtn.connect('clicked', () => hub.copyPhotoToClipboard(ph.path));

            const shelfBtn = new St.Button({
                style_class: 'button sd-galaxy-photo-act',
                can_focus: true,
                child: new St.Icon({icon_name: 'view-grid-symbolic', icon_size: 12}),
            });
            shelfBtn.connect('clicked', () => {
                try { global._shelldeck?.dropShelf?.addFiles?.([ph.path]); } catch (_e) {}
                onCloseMenu?.();
            });

            outer.add_child(btn);
            outer.add_child(copyBtn);
            outer.add_child(shelfBtn);
            list.add_child(outer);
        }
        box.add_child(list);
        if (s.galleryLastSync) {
            box.add_child(new St.Label({
                text: `Última sincronização às ${s.galleryLastSync} · passe o mouse p/ prévia ou arraste p/ colar`,
                style_class: 'sd-galaxy-hint',
            }));
        }
    } else {
        box.add_child(new St.Label({
            text: `Fotos sincronizadas aparecem aqui e no Fotos (Loupe). Conecte ${phoneShort} ou clique em "Sincronizar".`,
            style_class: 'sd-galaxy-hint',
        }));
    }
}

// ── 3) Card Fones Buds (Pixel Buds Pro 2 / Galaxy Buds) ──────────────────
export function buildGalaxyBudsCard(box, {compact = false} = {}) {
    const hub = getHub();
    if (!hub) return;
    const b = hub.state.buds;
    const phoneShort = hub.getPhoneShortName?.() || 'Celular';
    const isPixelBuds = b.brand === 'pixel' || /pixel\s*buds/i.test(b.name || '');
    const budsGIcon = getBudsGIcon(b.name, b.brand);
    const ancLabels = isPixelBuds
        ? {anc: 'ANC', ambient: 'Transparência', off: 'Desligado'}
        : {anc: 'ANC', adaptive: 'Adaptativo', ambient: 'Ambiente', off: 'Desligado'};
    const ancText = ancLabels[b.ancMode] || '';
    const hasSplitBat = b.batteryL !== null || b.batteryR !== null;

    // Cartão Hero horizontal com o mesmo ícone da notificação + nome completo + bateria
    const hero = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-hero'});
    const iconBadge = new St.Bin({
        style_class: 'sd-galaxy-buds-badge',
        y_align: Clutter.ActorAlign.CENTER,
        child: new St.Icon({
            ...(budsGIcon ? {gicon: budsGIcon} : {icon_name: 'audio-headphones-symbolic'}),
            icon_size: 24,
        }),
    });
    hero.add_child(iconBadge);

    const heroCol = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
    const heroTitle = new St.Label({
        text: b.name || (isPixelBuds ? 'Pixel Buds' : 'Fones Buds'),
        style_class: 'sd-galaxy-hero-title',
    });
    heroTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    const subText = b.connected
        ? (ancText ? `Conectado · ${ancText}` : 'Conectado')
        : (b.mac ? 'Desconectado' : 'Não pareado');
    const heroSub = new St.Label({text: subText, style_class: 'sd-galaxy-hero-sub'});
    heroSub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    heroCol.add_child(heroTitle);
    heroCol.add_child(heroSub);
    hero.add_child(heroCol);

    if (!hasSplitBat) {
        hero.add_child(makeBatteryRing('', b.battery, '#bf5af2', {size: compact ? 38 : 44}));
    }
    box.add_child(hero);

    // Anéis individuais L / R / Estojo apenas quando disponíveis via protocolo avançado
    if (hasSplitBat) {
        const rings = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-rings-row'});
        rings.layout_manager.homogeneous = true;
        const rSize = compact ? 40 : 46;
        rings.add_child(makeBatteryRing('Esq', b.batteryL, '#64d2ff', {size: rSize}));
        rings.add_child(makeBatteryRing('Dir', b.batteryR, '#64d2ff', {size: rSize}));
        rings.add_child(makeBatteryRing('Estojo', b.batteryCase, '#30d158', {size: rSize}));
        box.add_child(rings);
    }

    // Ações principais compactas: Conexão + Localizar
    const actRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    actRow.layout_manager.homogeneous = true;
    actRow.add_child(makeMiniBtn(
        b.connected ? 'bluetooth-active-symbolic' : 'bluetooth-symbolic',
        b.connected ? `Devolver p/ ${phoneShort}` : 'Conectar ao PC',
        b.connected,
        () => hub.toggleBudsConnection()
    ));
    const isFinding = Boolean(b.finding);
    actRow.add_child(makeMiniBtn(
        isFinding ? 'audio-volume-high-symbolic' : 'find-location-symbolic',
        isFinding ? 'Parar som' : 'Localizar',
        isFinding,
        () => hub.findBuds(isFinding ? 'stop' : 'both')
    ));
    box.add_child(actRow);

    // Controle Acústico (ANC / Transparência / Desligado)
    const ancRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    ancRow.layout_manager.homogeneous = true;
    const ancModes = isPixelBuds
        ? [['anc', 'ANC'], ['ambient', 'Transparência'], ['off', 'Desligado']]
        : BUDS_ANC_MODES;
    for (const [id, shortLbl] of ancModes) {
        ancRow.add_child(makeMiniBtn(null, shortLbl, b.ancMode === id, () => hub.setBudsAnc(id)));
    }
    box.add_child(ancRow);

    if (compact) return;

    // Nível do Som Ambiente (apenas Samsung Galaxy Buds)
    if (!isPixelBuds && b.ancMode === 'ambient') {
        const lvlRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        lvlRow.add_child(new St.Label({text: 'Ambiente:', style_class: 'sd-galaxy-hint', y_align: Clutter.ActorAlign.CENTER}));
        for (let lv = 1; lv <= 4; lv++) {
            lvlRow.add_child(makeMiniBtn(null, `${lv}`, b.ambientLevel === lv, () => hub.setBudsAmbientLevel(lv)));
        }
        box.add_child(lvlRow);
    }

    // Recursos inteligentes em linha enxuta
    const togRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    togRow.layout_manager.homogeneous = true;
    togRow.add_child(makeMiniBtn(
        'audio-input-microphone-symbolic',
        isPixelBuds ? (b.voiceDetect ? 'Conversa: ON' : 'Detecção de Conversa') : 'Voz',
        b.voiceDetect,
        () => hub.setBudsVoiceDetect(!b.voiceDetect)
    ));
    if (!isPixelBuds) {
        togRow.add_child(makeMiniBtn('input-gaming-symbolic', 'Jogo', b.gaming, () => hub.setBudsGaming(!b.gaming)));
        togRow.add_child(makeMiniBtn('changes-prevent-symbolic', 'Toques', b.lockTouch, () => hub.setBudsLockTouch(!b.lockTouch)));
    }
    box.add_child(togRow);

    // Equalizador recolhível (apenas fones com suporte via RFCOMM Samsung; Pixel Buds não suportam eq via CLI)
    if (!isPixelBuds) {
        const activeEqEntry = BUDS_EQ_PRESETS.find(([id]) => id === b.eq);
        const activeEqLabel = activeEqEntry
            ? capitalizeLabel(activeEqEntry[1].replace(/^Reforço de /i, ''))
            : 'Normal';
        const eqExp = makeExpander('Equalizador', 'multimedia-equalizer-symbolic', {open: _budsEqOpen});
        eqExp.setDetail(activeEqLabel);
        eqExp.onChange = v => { _budsEqOpen = Boolean(v); };
        eqExp.content.add_style_class_name('sd-galaxy-eq-body');
        for (let i = 0; i < BUDS_EQ_PRESETS.length; i += 3) {
            const eqRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
            eqRow.layout_manager.homogeneous = true;
            for (const [id, label] of BUDS_EQ_PRESETS.slice(i, i + 3)) {
                const cleanLbl = capitalizeLabel(label.replace(/^Reforço de /i, ''));
                eqRow.add_child(makeMiniBtn(null, cleanLbl, b.eq === id, () => hub.setBudsEq(id)));
            }
            eqExp.content.add_child(eqRow);
        }
        box.add_child(eqExp.actor);

        // Localizar individualmente (Esq / Dir — suportado via protocolo RFCOMM Samsung)
        const findRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        findRow.layout_manager.homogeneous = true;
        findRow.add_child(makeMiniBtn('audio-volume-high-symbolic', b.finding === 'left' ? 'Parar Esq' : 'Tocar Esq', b.finding === 'left', () => hub.findBuds('left')));
        findRow.add_child(makeMiniBtn('audio-volume-high-symbolic', b.finding === 'right' ? 'Parar Dir' : 'Tocar Dir', b.finding === 'right', () => hub.findBuds('right')));
        box.add_child(findRow);
    }

    // Aviso discreto com quebra de linha (sem truncar) quando pbpctrl/hpctl não estiver instalado
    if (isPixelBuds && b.needsPbpctrl) {
        const hint = new St.Label({
            text: 'Instale pbpctrl ou hpctl para controlar ANC, Conversa e bateria L/R/Estojo no Linux.',
            style_class: 'sd-galaxy-hint',
        });
        hint.clutter_text.line_wrap = true;
        box.add_child(hint);
    }
}

// ── 4) Card Galaxy Watch (Saúde + Proximidade) ───────────────────────────
export function buildGalaxyWatchCard(box, {compact = false, settings = null, onCloseMenu = null} = {}) {
    const hub = getHub();
    if (!hub) return;
    const w = hub.state.watch;

    const topRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-watch-top'});
    topRow.add_child(makeBatteryRing(
        compact ? 'Watch' : (w.name || 'Smartwatch'),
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
        text: w.steps !== null
            ? `${steps.toLocaleString('pt-BR')} / ${goal.toLocaleString('pt-BR')} passos`
            : (w.haConnected ? 'HA conectado · passos inativos' : 'Passos: aguardando HA'),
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
        text: kpis.length
            ? kpis.join(' · ')
            : (w.connected
                ? `Bluetooth ativo${w.rssi !== null ? ` (${w.rssi} dBm)` : ''}`
                : (w.haConnected
                    ? 'Ative Passos e BPM no app HA do relógio'
                    : 'Conecte via HA Companion ou Bluetooth')),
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

    const actRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
    actRow.layout_manager.homogeneous = true;
    actRow.add_child(makeMiniBtn('find-location-symbolic', 'Localizar', false, () => {
        hub.findWatch?.();
    }));
    actRow.add_child(makeMiniBtn('system-lock-screen-symbolic', 'Bloquear PC', false, () => {
        onCloseMenu?.();
        try { Main.screenShield.lock(true); } catch (_e) {}
    }));
    box.add_child(actRow);

    if (dndOn && w.haConnected && !w.dndSensorAvailable) {
        const dndHint = new St.Label({
            text: 'DND Watch → PC: ative o sensor "Não Perturbe" no app Home Assistant do relógio (e conceda acesso ao Não Perturbe).',
            style_class: 'sd-galaxy-hint',
        });
        dndHint.clutter_text.line_wrap = true;
        box.add_child(dndHint);
    }
}
