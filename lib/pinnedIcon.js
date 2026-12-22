// Ícone de app da bandeja fixado FORA do grupo: um botão da barra que abriga o
// ícone da BetterTrayIcons e pode ficar em qualquer lugar da barra.
import GObject from 'gi://GObject';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

export const PinnedIcon = GObject.registerClass(
class MenyPinnedIcon extends PanelMenu.Button {
    _init(appId) {
        super._init(0.5, appId, true);
        this.appId = appId;
        this.appletId = `pin:${appId}`;
        this._clickGesture.set_enabled(false); // quem trata o clique é o próprio ícone
        this.add_style_class_name('painel-applet meny-pinned');
        this.set_style('-minimum-hpadding: 2px; -natural-hpadding: 2px;');
        this._actor = null;
    }

    setActor(actor) {
        actor.get_parent()?.remove_child(actor);
        this._actor = actor;
        this.add_child(actor);
    }

    /** Tira o ícone daqui sem destruí-lo (devolve à BetterTrayIcons). */
    releaseActor() {
        const actor = this._actor;
        this._actor = null;
        if (actor && actor.get_parent() === this)
            this.remove_child(actor);
        return actor;
    }

    // não arrastável pelo Meny: o ícone usa o arrastar da própria BetterTrayIcons
    isDragExcluded() {
        return true;
    }

    closeMenu() {
        // o menu do ícone é da BetterTrayIcons
    }
});
