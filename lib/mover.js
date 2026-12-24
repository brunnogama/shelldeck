// Move indicadores e itens do menu rápido padrão do GNOME para os applets
// desta extensão e sabe devolvê-los ao lugar original.
import Clutter from 'gi://Clutter';
import St from 'gi://St';

export class ItemMover {
    constructor(quickSettings) {
        this._qs = quickSettings;
        this._indicators = [];
        this._items = [];
        this._headers = [];
    }

    /** Move um SystemIndicator (os ícones da barra) para `parent`. */
    moveIndicator(indicator, parent) {
        if (!indicator || !parent)
            return false;
        const oldParent = indicator.get_parent();
        if (!oldParent)
            return false;
        this._indicators.push({
            indicator,
            parent: oldParent,
            next: indicator.get_next_sibling(),
        });
        oldParent.remove_child(indicator);
        parent.add_child(indicator);
        return true;
    }

    /**
     * Move um item do grid do menu rápido (e o submenu dele, se houver)
     * para dentro de `container`.
     *
     * @returns {St.BoxLayout|null} o invólucro criado
     */
    moveItem(item, container, {hidePill = false} = {}) {
        const grid = this._qs.menu._grid;
        const overlay = this._qs.menu._overlay;
        if (!item || item.get_parent() !== grid)
            return null;

        const rec = {
            item,
            grid,
            overlay,
            next: item.get_next_sibling(),
            menuActor: item.menu?.actor ?? null,
            hadMenuEnabled: Boolean(item.menuEnabled),
        };

        const wrapper = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'painel-hosted',
        });
        rec.wrapper = wrapper;

        grid.remove_child(item);
        if (hidePill) {
            // o item continua vivo (ele cuida do estado), só não aparece
            const holder = new St.Bin({visible: false});
            holder.set_child(item);
            wrapper.add_child(holder);
            rec.holder = holder;
            if (rec.menuActor) {
                rec.constraints = rec.menuActor.get_constraints();
                rec.menuActor.clear_constraints();
            }
        } else {
            wrapper.add_child(item);
        }

        if (rec.menuActor && rec.menuActor.get_parent() === overlay) {
            overlay.remove_child(rec.menuActor);
            wrapper.add_child(rec.menuActor);
        }

        // some quando o item some (ex.: sem cabo de rede) ou está sem título
        const sync = () => {
            const needsTitle = !item.slider && 'title' in item;
            wrapper.visible = hidePill
                ? true
                : item.visible && (!needsTitle || !!item.title);
        };
        item.connectObject(
            'notify::visible', sync,
            'notify::title', sync,
            wrapper);
        sync();

        container.add_child(wrapper);
        this._items.push(rec);
        return wrapper;
    }

    /** Esconde o cabeçalho grande do submenu (o título já aparece na linha). */
    hideMenuHeader(item) {
        const menu = item?.menu;
        if (!menu?._header || !menu.setHeader)
            return;
        const orig = menu.setHeader;
        menu.setHeader = function (...args) {
            orig.apply(this, args);
            this._header.hide();
        };
        menu._header.hide();
        this._headers.push(menu);
    }

    restore() {
        for (const menu of this._headers) {
            delete menu.setHeader;
            menu._header?.show();
        }
        this._headers = [];

        for (const rec of this._items.reverse()) {
            try {
                rec.item.disconnectObject(rec.wrapper);
                rec.item.menu?.close({animate: false});
                if (rec.holder) {
                    rec.holder.set_child(null);
                    rec.wrapper.remove_child(rec.holder);
                    rec.holder.destroy();
                    for (const c of rec.constraints ?? [])
                        rec.menuActor?.add_constraint(c);
                } else {
                    rec.item.get_parent()?.remove_child(rec.item);
                }
                if (rec.menuActor) {
                    // Em modo dropdown o menuActor foi reparentado para exp.content: desconecta do pai atual antes de destruir o wrapper!
                    rec.menuActor.get_parent()?.remove_child(rec.menuActor);
                    rec.overlay.add_child(rec.menuActor);
                }
                if ('menuEnabled' in rec.item && rec.hadMenuEnabled)
                    rec.item.menuEnabled = true;
                rec.wrapper.get_parent()?.remove_child(rec.wrapper);
                rec.wrapper.destroy();

                if (rec.next && rec.next.get_parent() === rec.grid)
                    rec.grid.insert_child_below(rec.item, rec.next);
                else
                    rec.grid.add_child(rec.item);
                // itens largos (sistema, volume, brilho) ocupam 2 colunas
                const wide = rec.item.slider ||
                    rec.item.has_style_class_name?.('quick-settings-system-item');
                const span = wide ? 2 : 1;
                rec.grid.layout_manager.child_set_property(
                    rec.grid, rec.item, 'column-span', span);
            } catch (e) {
                console.error(`[meny] devolver item: ${e}`);
            }
        }
        this._items = [];

        for (const rec of this._indicators.reverse()) {
            try {
                rec.indicator.get_parent()?.remove_child(rec.indicator);
                if (rec.next && rec.next.get_parent() === rec.parent)
                    rec.parent.insert_child_below(rec.indicator, rec.next);
                else
                    rec.parent.add_child(rec.indicator);
            } catch (e) {
                console.error(`[meny] devolver indicador: ${e}`);
            }
        }
        this._indicators = [];
    }
}
