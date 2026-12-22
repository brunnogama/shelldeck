// Tradução embutida: usa o catálogo (.mo) desta pasta, independente do Meny.
import GLib from 'gi://GLib';
import Gettext from 'gettext';

const DOMAIN = 'dynamic-music-pill';
const dir = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
Gettext.bindtextdomain(DOMAIN, GLib.build_filenamev([dir, 'locale']));

export const gettext = s => Gettext.dgettext(DOMAIN, s);
export const ngettext = (a, b, n) => Gettext.dngettext(DOMAIN, a, b, n);
export const pgettext = (ctx, s) => {
    const key = `${ctx}\u0004${s}`;
    const out = Gettext.dgettext(DOMAIN, key);
    return out === key ? s : out;
};
