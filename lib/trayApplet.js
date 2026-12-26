// Bandeja: um botão (‹ / ›) que agrupa os ícones da bandeja do lado direito
// da barra. Os ícones são levados para uma "gaveta" ao lado do botão, que
// abre e fecha com um clique. Nada é escondido via visibilidade dos itens,
// então não há briga com extensões que mostram/escondem os próprios ícones.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Applet} from './applet.js';
import {BtiBridge} from './btiBridge.js';
import {blurPlainActor} from './blur.js';
import {computeSlot} from './drag.js';
import {PinnedIcon} from './pinnedIcon.js';

// Itens do próprio GNOME que nunca são agrupados.
const BUILTIN_ROLES = new Set([
    'activities', 'dateMenu', 'quickSettings', 'screenRecording', 'screenSharing',
    'a11y', 'keyboard', 'dwellClick', 'appMenu',
]);

class TrayGroup {
    constructor(settings, drawer, onChange, onScanned) {
        this._onScanned = onScanned;
        this._settings = settings;
        this._drawer = drawer;
        this._onChange = onChange;
        this._recs = new Map(); // container -> {role, name, parent, next}
        this._adopting = false;
        this._box = Main.panel._rightBox;

        this._box.connectObject(
            'child-added', () => this._scheduleScan(),
            this);
        this._drawer.connectObject(
            'child-removed', (_d, child) => {
                if (!this._adopting && this._recs.delete(child))
                    this._publish();
            },
            this);
        settings.connectObject('changed::tray-excluded', () => this.scan(), this);

        this.scan();
        this._scheduleScan();
    }

    get count() {
        return this._recs.size;
    }

    /** {role, name} do item da barra (fora o contêiner da BetterTrayIcons) que contém `actor`. */
    itemFor(actor) {
        let c = actor;
        while (c && c.get_parent() !== this._drawer)
            c = c.get_parent();
        const rec = c ? this._recs.get(c) : null;
        return rec ? {container: c, role: rec.role, name: rec.name} : null;
    }

    hasVisibleItems() {
        return this._drawer.get_children().some(c => c.visible);
    }

    _scheduleScan() {
        if (this._scanId)
            return;
        // várias extensões criam seus ícones logo após o login
        this._scanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._scanId = 0;
            this.scan();
            return GLib.SOURCE_REMOVE;
        });
    }

    _roleOf(container) {
        for (const [role, ind] of Object.entries(Main.panel.statusArea)) {
            if (ind?.container === container)
                return [role, ind];
        }
        return [null, null];
    }

    scan() {
        const excluded = new Set(this._settings.get_strv('tray-excluded'));

        // 1) itens da barra que devem entrar na gaveta
        for (const container of [...this._box.get_children()]) {
            const [role, ind] = this._roleOf(container);
            if (!role || BUILTIN_ROLES.has(role) || role.startsWith('meny-'))
                continue;
            if (excluded.has(role))
                continue;
            const name = ind.accessible_name || role;
            this._adopt(container, role, name);
        }

        // 2) itens que passaram a ser excluídos voltam para a barra
        for (const [container, rec] of [...this._recs]) {
            if (excluded.has(rec.role))
                this._release(container);
        }
        this._publish();
        this._onScanned?.();
    }

    _adopt(container, role, name) {
        if (this._recs.has(container))
            return;
        this._adopting = true;
        const rec = {role, name, next: container.get_next_sibling()};
        this._recs.set(container, rec);
        container.connectObject('notify::visible', () => this._onChange?.(), this);
        this._box.remove_child(container);
        this._drawer.add_child(container);
        this._adopting = false;
    }

    _release(container) {
        const rec = this._recs.get(container);
        if (!rec)
            return;
        this._adopting = true;
        this._recs.delete(container);
        container.disconnectObject(this);
        if (container.get_parent() === this._drawer) {
            this._drawer.remove_child(container);
            if (rec.next && rec.next.get_parent() === this._box)
                this._box.insert_child_below(container, rec.next);
            else
                this._box.add_child(container);
        }
        this._adopting = false;
    }

    // Lista para a tela de configurações (inclui os que já estão na gaveta).
    _publish() {
        const known = new Map();
        for (const container of this._box.get_children()) {
            const [role, ind] = this._roleOf(container);
            if (role && !BUILTIN_ROLES.has(role) && !role.startsWith('meny-'))
                known.set(role, ind.accessible_name || role);
        }
        for (const rec of this._recs.values())
            known.set(rec.role, rec.name);
        const list = [...known].map(([r, n]) => `${r}|${n}`);
        if (JSON.stringify(list) !== JSON.stringify(this._settings.get_strv('tray-known')))
            this._settings.set_strv('tray-known', list);
        this._onChange?.();
    }

    destroy() {
        if (this._scanId)
            GLib.source_remove(this._scanId);
        this._scanId = 0;
        this._box.disconnectObject(this);
        this._drawer.disconnectObject(this);
        this._settings.disconnectObject(this);
        for (const container of [...this._recs.keys()])
            this._release(container);
    }
}

export const TrayApplet = GObject.registerClass(
class TrayApplet extends Applet {
    _init(ctx) {
        super._init('tray', 'Bandeja');
        this._settings = ctx.settings;
        this._ctx = ctx;
        this._destroyed = false;
        this._watchedKids = new Set();
        this._pinHosts = new Map();  // ícone (ator da BetterTrayIcons) -> PinnedIcon
        this._pendingSlots = new Map();  // appId -> {boxName, before} (onde foi solto)

        // O botão inteiro não tem menu dropdown próprio (evita barra vazia ao passar o mouse): só o botão ‹ › age.
        this.setMenu(null);
        this._clickGesture.set_enabled(false);
        this.remove_style_class_name('panel-button');
        this.set_style('-minimum-hpadding: 0px; -natural-hpadding: 0px;');

        this.remove_child(this._iconBox);
        const row = new St.BoxLayout({style_class: 'meny-tray-row'});
        this.add_child(row);

        // Os ícones agrupados abrem numa faixa logo ABAIXO da barra (não esticam a barra).
        this._drawer = new St.BoxLayout({
            style_class: 'meny-tray-drawer',
            y_align: Clutter.ActorAlign.FILL,
            visible: false,
        });
        this._strip = new St.BoxLayout({
            style_class: 'popup-menu-content quick-settings painel-menu meny-tray-strip',
            reactive: true, visible: false,
        });
        this._emptyHint = new St.Label({
            text: 'Nenhum ícone agrupado',
            style_class: 'casa-state',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._strip.add_child(this._drawer);
        this._strip.add_child(this._emptyHint);
        Main.layoutManager.addTopChrome(this._strip, {affectsStruts: false, trackFullscreen: false});
        // o Shell chama show() em itens da "chrome" em certos eventos: não deixa a faixa aparecer sozinha
        this._strip.connect('notify::visible', () => {
            if (this._strip.visible && !this._stripShown)
                this._strip.hide();
        });
        this._strip.connect('notify::allocation', () => this._placeStrip());

        // Botão fixado no extremo direito com linha divisória + seta vazada simbólica (go-down/go-up)
        this._toggleBtn = new St.Button({
            style_class: 'panel-button meny-tray-edge-bar',
            can_focus: true,
            reactive: true,
            track_hover: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.FILL,
            accessible_name: 'Mostrar ou esconder ícones da bandeja',
        });
        const edgeInner = new St.BoxLayout({
            style_class: 'meny-tray-edge-inner',
            y_expand: true,
            y_align: Clutter.ActorAlign.FILL,
        });
        edgeInner.add_child(new St.Widget({
            style_class: 'meny-tray-edge-line',
            y_expand: true,
            y_align: Clutter.ActorAlign.FILL,
        }));
        this._icon = new St.Icon({
            icon_name: 'go-down-symbolic',
            icon_size: 13,
            style_class: 'meny-tray-edge-chevron',
            y_align: Clutter.ActorAlign.CENTER,
        });
        edgeInner.add_child(this._icon);
        this._toggleBtn.set_child(edgeInner);

        this._toggleBtn.connect('clicked', () => this._toggle());
        this._toggleBtn.connect('notify::allocation', () => this._placeStrip());
        row.add_child(this._toggleBtn);

        this._collapsed = this._settings.get_boolean('tray-collapsed');
        this._installDropTargets();
        this._bridge = new BtiBridge(this._settings, {
            place: actor => this._placePinned(actor),
            releaseAll: () => this._releaseAllPinned(),
            sweep: () => this._sweepPinned(),
        });
        this._group = new TrayGroup(this._settings, this._drawer,
            () => this._group && this._sync(),
            () => this._bridge?.attach());
        this._bridge.attach();
        this._sync();
        this._armAutoCollapse();
        console.log(`[meny] bandeja: ${this._group.count} ícones agrupados, ` +
            `${this._collapsed ? 'recolhida' : 'expandida'}`);
    }

    // ---- arrastar PARA FORA da gaveta = fixar (sempre visível) ----

    // Ícones de apps (BetterTrayIcons) usam o arrastar do próprio GNOME; aqui o
    // painel e o botão ‹ › viram "alvos de soltar": soltar na barra fixa o
    // app, soltar no botão ‹ › devolve ao grupo.
    _installDropTargets() {
        const appIdOf = source => source?.appId ?? source?._appId ?? null;
        const pinned = () => new Set(this._settings.get_strv('tray-pinned'));
        const setPinned = (id, on) => {
            const set = pinned();
            if (on)
                set.add(id);
            else
                set.delete(id);
            this._settings.set_strv('tray-pinned', [...set]);
        };

        // Soltar um ícone de app em QUALQUER ponto da barra o fixa ali (se já
        // estiver fixado, apenas muda de lugar).
        const pinTarget = prev => ({
            handleDragOver: (source, actor, x, y, time) => {
                if (appIdOf(source))
                    return DND.DragMotionResult.MOVE_DROP;
                return prev?.handleDragOver?.(source, actor, x, y, time) ?? DND.DragMotionResult.CONTINUE;
            },
            acceptDrop: (source, actor, x, y, time) => {
                const id = appIdOf(source);
                if (!id)
                    return prev?.acceptDrop?.(source, actor, x, y, time) ?? false;
                this._dropPinned(id, x);
                return true;
            },
        });
        const unpinTarget = {
            handleDragOver: source => {
                const id = appIdOf(source);
                return id && pinned().has(id) ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.CONTINUE;
            },
            acceptDrop: source => {
                const id = appIdOf(source);
                if (id && pinned().has(id)) {
                    setPinned(id, false);
                    return true;
                }
                return false;
            },
        };

        this._saved = [];
        for (const actor of [Main.panel, Main.panel._leftBox, Main.panel._centerBox, Main.panel._rightBox]) {
            this._saved.push([actor, actor._delegate]);
            actor._delegate = pinTarget(actor._delegate);
        }
        for (const actor of [this._toggleBtn, this._strip, this._drawer, this]) {
            if (!actor)
                continue;
            this._saved.push([actor, actor._delegate]);
            actor._delegate = unpinTarget;
        }
    }

    _isOverTrayDropZone(x, y) {
        if (!Number.isFinite(x) || !Number.isFinite(y))
            return false;
        const hit = (actor, pad = 12) => {
            if (!actor?.visible || !actor.get_stage?.())
                return false;
            const [ax, ay] = actor.get_transformed_position();
            const [aw, ah] = actor.get_transformed_size();
            return x >= ax - pad && x <= ax + aw + pad && y >= ay - pad && y <= ay + ah + pad;
        };
        return hit(this._toggleBtn, 16) || hit(this._strip, 12);
    }

    // ---- ícones fixados: cada um vira um botão próprio na barra ----

    _dropPinned(appId, x) {
        const host = [...this._pinHosts.values()].find(h => h.appId === appId);
        const slot = computeSlot(x, host?.container ?? null);
        if (host) {
            const c = host.container;
            const box = slot.box;
            c.get_parent()?.remove_child(c);
            if (slot.before && slot.before.get_parent() === box)
                box.insert_child_below(c, slot.before);
            else
                box.add_child(c);
            this._ctx.manager?.saveLayout();
            return;
        }
        this._pendingSlots.set(appId, {boxName: slot.boxName, before: slot.before});
        const set = new Set(this._settings.get_strv('tray-pinned'));
        set.add(appId);
        this._settings.set_strv('tray-pinned', [...set]);
    }

    _placePinned(actor) {
        const existing = this._pinHosts.get(actor);
        if (existing && actor.get_parent() === existing)
            return;
        const appId = actor._appId;
        const host = existing ?? new PinnedIcon(appId);
        host.setActor(actor);
        if (!existing) {
            this._pinHosts.set(actor, host);
            actor.connectObject('destroy', () => this._dropHost(actor), this);
            const slot = this._pendingSlots.get(appId) ?? null;
            this._pendingSlots.delete(appId);
            this._ctx.manager?.addExtraItem(host, slot, this.container);
        }
    }

    _dropHost(actor) {
        const host = this._pinHosts.get(actor);
        this._pinHosts.delete(actor);
        if (!host)
            return;
        host._actor = null; // o ícone já foi destruído
        this._ctx.manager?.removeExtraItem(host.appletId);
    }

    // hosts de ícones que deixaram de estar fixados voltam ao grupo
    _sweepPinned() {
        const pinned = new Set(this._settings.get_strv('tray-pinned'));
        for (const [actor, host] of [...this._pinHosts]) {
            if (!pinned.has(host.appId)) {
                actor.disconnectObject(this);
                this._pinHosts.delete(actor);
                // o ícone já foi movido de volta pela BetterTrayIcons; só remove o botão
                host.releaseActor();
                this._ctx.manager?.removeExtraItem(host.appletId);
            }
        }
    }

    _releaseAllPinned() {
        for (const [actor, host] of [...this._pinHosts]) {
            actor.disconnectObject(this);
            host.releaseActor();
            this._ctx.manager?.removeExtraItem(host.appletId);
        }
        this._pinHosts.clear();
    }

    _removeDropTargets() {
        for (const [actor, prev] of this._saved ?? []) {
            try {
                actor._delegate = prev;
            } catch (_e) {
                // ator já destruído
            }
        }
        this._saved = [];
    }

    /**
     * Itens da bandeja que NÃO são da BetterTrayIcons (atualizações, USB, painel lateral…)
     * arrastados para fora da gaveta OU de volta da barra para a gaveta.
     */
    dragItemFor(actor) {
        if (!this._group)
            return null;
        if (this._drawer.contains(actor)) {
            const item = this._group.itemFor(actor);
            if (!item || item.role === 'bti-tray')
                return null;
            return {
                actor: item.container,
                container: item.container,
                begin: () => {},
                drop: (boxName, before, x, y) => {
                    if (this._isOverTrayDropZone(x, y))
                        return;
                    this._pinItem(item, boxName, before);
                },
            };
        }
        // Permite arrastar itens já fixados na barra (tray-excluded) de volta para a bandeja
        const excluded = new Set(this._settings.get_strv('tray-excluded'));
        if (!excluded.size)
            return null;
        for (const role of excluded) {
            const ind = Main.panel.statusArea[role];
            const container = ind?.container;
            if (container && container.contains(actor)) {
                return {
                    actor: container,
                    container,
                    begin: () => {
                        try { ind.menu?.close?.(false); } catch (_e) {}
                    },
                    drop: (boxName, before, x, y) => {
                        if (this._isOverTrayDropZone(x, y) || before === this.container) {
                            this._unpinItem(role);
                            return;
                        }
                        const box = {
                            left: Main.panel._leftBox,
                            center: Main.panel._centerBox,
                            right: Main.panel._rightBox,
                        }[boxName];
                        if (!box || container.get_parent() === this._drawer)
                            return;
                        container.get_parent()?.remove_child(container);
                        if (before && before.get_parent() === box)
                            box.insert_child_below(container, before);
                        else
                            box.add_child(container);
                    },
                };
            }
        }
        return null;
    }

    _unpinItem(role) {
        const excluded = new Set(this._settings.get_strv('tray-excluded'));
        if (!excluded.delete(role))
            return;
        // Garante que o container esteja no _rightBox para o TrayGroup.scan() adotá-lo de volta
        const container = Main.panel.statusArea[role]?.container;
        if (container && container.get_parent() && container.get_parent() !== Main.panel._rightBox &&
            container.get_parent() !== this._drawer) {
            container.get_parent().remove_child(container);
            Main.panel._rightBox.add_child(container);
        }
        this._settings.set_strv('tray-excluded', [...excluded]);
    }

    _pinItem(item, boxName, before) {
        const excluded = new Set(this._settings.get_strv('tray-excluded'));
        excluded.add(item.role);
        this._settings.set_strv('tray-excluded', [...excluded]); // o grupo devolve o item à barra
        const box = {left: Main.panel._leftBox, center: Main.panel._centerBox,
            right: Main.panel._rightBox}[boxName];
        const c = item.container;
        if (!box || c.get_parent() === this._drawer)
            return;
        c.get_parent()?.remove_child(c);
        if (before && before.get_parent() === box)
            box.insert_child_below(c, before);
        else
            box.add_child(c);
    }

    // A barra de bandeja fica fixada no extremo direito (não é arrastável pela barra)
    isDragExcluded() {
        return true;
    }

    onDragBegin() {
        this._toggleBtn.fake_release();
    }

    _toggle() {
        this._collapsed = !this._collapsed;
        this._settings.set_boolean('tray-collapsed', this._collapsed);
        this._sync();
        this._armAutoCollapse();
    }

    _armAutoCollapse() {
        if (this._autoId) {
            GLib.source_remove(this._autoId);
            this._autoId = 0;
        }
        const secs = this._settings.get_int('tray-auto-collapse');
        if (this._collapsed || secs <= 0)
            return;
        this._autoId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._autoId = 0;
            if (!this._collapsed)
                this._toggle();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sync() {
        if (this._destroyed || !this._group)
            return;
        // só abre a faixa se houver ao menos um ícone visível (a BetterTrayIcons some quando não há apps)
        for (const kid of this._drawer.get_children()) {
            if (!this._watchedKids.has(kid)) {
                this._watchedKids.add(kid);
                kid.connectObject('notify::visible', () => this._group && this._sync(),
                    'destroy', () => this._watchedKids.delete(kid), this);
            }
        }
        const open = !this._collapsed;
        const hasItems = this._group.count > 0;
        this._drawer.visible = open && hasItems;
        this._emptyHint.visible = open && !hasItems;
        this._showStrip(open);
        if (open)
            this._toggleBtn.add_style_class_name('meny-tray-edge-open');
        else
            this._toggleBtn.remove_style_class_name('meny-tray-edge-open');
        if (this._icon)
            this._icon.icon_name = open ? 'go-up-symbolic' : 'go-down-symbolic';

        // mantém o botão sempre visível e fixado no extremo direito enquanto o applet Bandeja estiver ativo
        this.container.visible = this._shouldShow();
        this._ctx.manager?._pinTrayToFarRight?.();
    }

    _showStrip(show) {
        // enquanto expandida, confere a cada 1 s se algum ícone apareceu/sumiu e fecha ao clicar fora
        if (!this._collapsed && !this._recheckId) {
            this._recheckId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                if (this._collapsed || !this._group) {
                    this._recheckId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._sync();
                return GLib.SOURCE_CONTINUE;
            });
        }
        if (show === this._stripShown)
            return;
        this._stripShown = show;
        this._setOutsideDismiss(show);
        this._strip.remove_all_transitions();
        if (show) {
            this._strip.visible = true;
            this._placeStrip();
            this._strip.set({opacity: 0, translation_y: -8});
            this._strip.ease({opacity: 255, translation_y: 0, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        } else {
            this._strip.ease({opacity: 0, translation_y: -8, duration: 120, mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (!this._stripShown)
                        this._strip.visible = false;
                }});
        }
    }

    _setOutsideDismiss(on) {
        if (this._outsideId) {
            global.stage.disconnect(this._outsideId);
            this._outsideId = 0;
        }
        if (!on)
            return;
        this._outsideId = global.stage.connect('captured-event', (_s, event) => {
            const type = event.type();
            if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
                if (!this._collapsed)
                    this._toggle();
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS) {
                const actor = global.stage.get_event_actor(event);
                if (actor && !this._strip.contains(actor) && !this._toggleBtn.contains(actor)) {
                    if (!this._collapsed)
                        this._toggle();
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    // a faixa fica sob a barra, encostada na borda direita abaixo da barra da bandeja
    _placeStrip() {
        if (this._destroyed || !this._strip?.visible || !this._toggleBtn.get_stage())
            return;
        const [, py] = Main.panel.get_transformed_position();
        if (!Number.isFinite(py) || !this._toggleBtn.mapped)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        const w = this._strip.width;
        const x = Math.max(mon.x + 6, mon.x + mon.width - w - 6);
        const y = py + Main.panel.height + 4;
        if (this._strip.x !== x || this._strip.y !== y)
            this._strip.set_position(Math.round(x), Math.round(y));
    }

    setBlur(on) {
        blurPlainActor(this._strip, on);
    }

    _shouldShow() {
        return true;
    }

    // o painel força `visible` ao inserir o applet; aqui corrige em seguida
    afterPlace() {
        this._ctx.manager?.addDragSource?.(this._strip);
        this._sync();
    }

    destroy() {
        this._destroyed = true;
        this._setOutsideDismiss(false);
        if (this._recheckId)
            GLib.source_remove(this._recheckId);
        this._recheckId = 0;
        blurPlainActor(this._strip, false);
        if (this._strip) {
            Main.layoutManager.removeChrome(this._strip);
            this._strip.destroy();
            this._strip = null;
        }
        this._removeDropTargets();
        if (this._autoId)
            GLib.source_remove(this._autoId);
        this._autoId = 0;
        this._bridge?.destroy();
        this._bridge = null;
        this._group?.destroy();
        this._group = null;
        super.destroy();
    }
});
