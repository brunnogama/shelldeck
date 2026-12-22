// Integração com a extensão BetterTrayIcons (BTI): permite "fixar" apps da
// bandeja FORA do grupo. Os ícones fixados saem do indicador da BTI e ficam
// numa caixa própria, sempre visível ao lado do botão da bandeja.
//
// A BTI decide sozinha onde cada ícone fica (inline ou menu de excedentes);
// aqui interceptamos só duas funções internas dela e devolvemos tudo ao
// normal quando a integração é desligada.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BTI_ROLE = 'bti-tray';

export class BtiBridge {
    constructor(settings, host) {
        this._settings = settings;
        this._host = host; // {place(actor), releaseAll(), sweep()}
        this._ind = null;
        this._inPlace = false;
        this._settings.connectObject('changed::tray-pinned',
            () => this._relayout(), this);
    }

    _pinned() {
        return new Set(this._settings.get_strv('tray-pinned'));
    }

    _isPinned(actor) {
        return !!actor?._appId && this._pinned().has(actor._appId);
    }

    /** Procura o indicador da BTI e instala os ganchos (pode ser chamado várias vezes). */
    attach() {
        if (this._ind)
            return;
        const button = Main.panel.statusArea[BTI_ROLE];
        const ind = button?.get_first_child?.();
        if (!ind || typeof ind._placeIntoContainers !== 'function' ||
            typeof ind._visibleCountFor !== 'function' ||
            typeof ind._updateLayout !== 'function') {
            return;
        }

        const self = this;
        const origPlace = ind._placeIntoContainers;

        // Quantos ícones cabem "inline": os fixados não contam no limite.
        ind._visibleCountFor = function (total) {
            const limit = this._settings.get_int('visible-icon-limit');
            if (self._inPlace)
                return Math.min(total, limit);
            const pinned = [...this._icons.values()]
                .filter(a => self._isPinned(a) && a.visible).length;
            return pinned + Math.min(total - pinned, limit);
        };

        ind._placeIntoContainers = function (actors, ...rest) {
            const pinned = actors.filter(a => self._isPinned(a));
            const others = actors.filter(a => !self._isPinned(a));
            self._inPlace = true;
            try {
                origPlace.call(this, others, ...rest);
            } finally {
                self._inPlace = false;
            }
            pinned.forEach((actor, index) => self._putPinned(actor, index));
        };

        this._ind = ind;
        console.log('[meny] bandeja: motor nativo de ícones conectado');
        this._relayout();
    }

    _putPinned(actor, _index) {
        this._host.place(actor);
    }

    _relayout() {
        try {
            this._ind?._updateLayout();
        } catch (e) {
            console.error(`[meny] BTI relayout: ${e.message}`);
        }
        this._host.sweep();
    }

    destroy() {
        this._settings.disconnectObject(this);
        const ind = this._ind;
        this._ind = null;
        if (!ind)
            return;
        // volta às funções originais da BTI e deixa ela reorganizar tudo
        delete ind._visibleCountFor;
        delete ind._placeIntoContainers;
        this._host.releaseAll();
        try {
            if (ind._toggleButton)
                ind._updateLayout();
        } catch (e) {
            console.error(`[meny] BTI restaurar: ${e.message}`);
        }
    }
}
