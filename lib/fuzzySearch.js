// Pesquisa Fuzzy unificada (incorpora gnome-fuzzy-app-search@gnome-shell-extensions.Czarlie.gitlab.com):
// - Motor leve sem dependências com tolerância a erros de digitação (Damerau-Levenshtein),
//   subsequência com bônus de início de palavra/sigla e normalização sem acentos.
// - Patch nativo no AppSearchProvider do GNOME Shell (Overview e App Grid) via InjectionManager.
// - Exporta fuzzyScore / fuzzyMatch para uso no Launcher (Command Palette), Glass Switcher,
//   Clipboard, Picker de Applets e demais campos de busca do ShellDeck.
import Shell from 'gi://Shell';

import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

export function normalizeText(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function damerauLevenshtein(a, b, maxDist) {
    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > maxDist)
        return maxDist + 1;
    if (la === 0) return lb;
    if (lb === 0) return la;

    const prev2 = new Int32Array(lb + 1);
    const prev1 = new Int32Array(lb + 1);
    const curr = new Int32Array(lb + 1);

    for (let j = 0; j <= lb; j++)
        prev1[j] = j;

    for (let i = 1; i <= la; i++) {
        curr[0] = i;
        let rowMin = i;
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= lb; j++) {
            const cb = b.charCodeAt(j - 1);
            const cost = ca === cb ? 0 : 1;
            let val = Math.min(
                prev1[j] + 1,
                curr[j - 1] + 1,
                prev1[j - 1] + cost
            );
            if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb)
                val = Math.min(val, prev2[j - 2] + 1);
            curr[j] = val;
            if (val < rowMin) rowMin = val;
        }
        if (rowMin > maxDist)
            return maxDist + 1;
        prev2.set(prev1);
        prev1.set(curr);
    }
    return prev1[lb];
}

function scoreSingleToken(hay, words, token) {
    if (!token) return 1;
    if (!hay) return 0;

    // 1. Match exato ou prefixo
    if (hay === token)
        return 1000;
    if (hay.startsWith(token))
        return 620 - Math.min(120, hay.length - token.length);

    // 2. Substring exata (com bônus se começa no início de uma palavra)
    const subIdx = hay.indexOf(token);
    if (subIdx !== -1) {
        const atBoundary = subIdx === 0 || /[\s._\-/]/.test(hay[subIdx - 1]);
        return (atBoundary ? 460 : 320) - Math.min(100, subIdx * 2);
    }

    // Consultas de 1 caractere: não faz fuzzy solto para evitar ruído
    if (token.length < 2)
        return 0;

    // 3. Subsequência (ex.: "frfx" -> "firefox", "gcr" -> "google chrome", "vsc" -> "visual studio code")
    let ti = 0;
    let consecutive = 0;
    let maxConsecutive = 0;
    let boundaryHits = 0;
    let firstMatch = -1;
    let lastMatch = -1;

    for (let hi = 0; hi < hay.length && ti < token.length; hi++) {
        if (hay.charCodeAt(hi) === token.charCodeAt(ti)) {
            if (firstMatch === -1) firstMatch = hi;
            const atBoundary = hi === 0 || /[\s._\-/]/.test(hay[hi - 1]);
            if (atBoundary) boundaryHits++;
            if (lastMatch === hi - 1) {
                consecutive++;
                if (consecutive > maxConsecutive) maxConsecutive = consecutive;
            } else {
                consecutive = 1;
            }
            lastMatch = hi;
            ti++;
        }
    }

    if (ti === token.length) {
        const span = Math.max(1, lastMatch - firstMatch + 1);
        const density = token.length / span;
        // Evita subsequências muito espalhadas em textos longos (ex.: descrições)
        if (density >= 0.22 || boundaryHits >= Math.min(2, token.length)) {
            return Math.round(
                140 +
                density * 110 +
                maxConsecutive * 18 +
                boundaryHits * 28 -
                Math.min(60, firstMatch)
            );
        }
    }

    // 4. Tolerância a erros de digitação (Damerau-Levenshtein) por palavra
    if (token.length >= 3) {
        const maxDist = token.length >= 6 ? 2 : 1;
        let bestDist = maxDist + 1;
        for (const w of words) {
            if (w.length < 2) continue;
            // Compara contra a palavra inteira e também contra o prefixo do mesmo tamanho
            const dFull = damerauLevenshtein(token, w, maxDist);
            if (dFull < bestDist) bestDist = dFull;
            if (w.length > token.length) {
                const pref = w.slice(0, token.length + 1);
                const dPref = damerauLevenshtein(token, pref, maxDist);
                if (dPref < bestDist) bestDist = dPref;
            }
            if (bestDist === 1) break;
        }
        if (bestDist <= maxDist)
            return bestDist === 1 ? 185 : 115;
    }

    return 0;
}

/**
 * Pontua quão bem `query` combina (fuzzy) com `haystack`.
 * Retorna 0 se não combinar; valores maiores indicam melhor correspondência.
 */
export function fuzzyScore(haystack, query) {
    const nq = normalizeText(query).trim();
    if (!nq) return 1;
    const hay = normalizeText(haystack);
    if (!hay) return 0;

    const tokens = nq.split(/\s+/).filter(Boolean);
    if (!tokens.length) return 1;

    const words = hay.split(/[\s._\-/]+/).filter(Boolean);
    let total = 0;
    for (const tok of tokens) {
        const s = scoreSingleToken(hay, words, tok);
        if (s <= 0)
            return 0;
        total += s;
    }
    return Math.round(total / tokens.length);
}

/**
 * Retorna true se `haystack` combina com `query`.
 * Se `fuzzy` for false, usa apenas busca substring normalizada (sem acentos).
 */
export function fuzzyMatch(haystack, query, fuzzy = true) {
    const nq = normalizeText(query).trim();
    if (!nq) return true;
    const hay = normalizeText(haystack);
    if (!hay) return false;
    if (hay.includes(nq)) return true;
    if (!fuzzy) return false;
    return fuzzyScore(hay, nq) > 0;
}

/**
 * Pontua um Shell.App considerando nome (peso alto), nome genérico, descrição, palavras-chave e ID.
 */
export function scoreApp(app, query) {
    if (!app) return 0;
    const info = app.get_app_info?.();
    const name = app.get_name?.() || '';
    const desc = app.get_description?.() || '';
    const id = (app.get_id?.() || '').replace(/\.desktop$/, '');
    const generic = info?.get_generic_name?.() || '';
    const exec = info?.get_executable?.() || '';
    let keywords = '';
    try {
        const kw = info?.get_keywords?.();
        if (Array.isArray(kw) && kw.length)
            keywords = kw.join(' ');
    } catch (_e) {}

    let best = 0;
    const sName = fuzzyScore(name, query);
    if (sName > 0) best = Math.max(best, sName * 1.45);

    const sGeneric = generic ? fuzzyScore(generic, query) : 0;
    if (sGeneric > 0) best = Math.max(best, sGeneric * 1.15);

    const sId = fuzzyScore(id, query);
    if (sId > 0) best = Math.max(best, sId * 1.05);

    const sExec = exec ? fuzzyScore(exec, query) : 0;
    if (sExec > 0) best = Math.max(best, sExec * 1.0);

    const sKw = keywords ? fuzzyScore(keywords, query) : 0;
    if (sKw > 0) best = Math.max(best, sKw * 0.92);

    const sDesc = desc ? fuzzyScore(desc, query) : 0;
    if (sDesc > 0) best = Math.max(best, sDesc * 0.72);

    return Math.round(best);
}

/**
 * Controlador que injeta pesquisa fuzzy no AppSearchProvider nativo do GNOME Shell
 * (Overview e App Grid) quando `fuzzy-search-enabled` está ativo.
 */
export class FuzzySearchController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._injectionManager = new InjectionManager();
    }

    enable() {
        this._destroyed = false;
        const self = this;

        const runFuzzyAppSearch = (terms, baseIds = []) => {
            const query = (Array.isArray(terms) ? terms.join(' ') : String(terms || '')).trim();
            if (!query)
                return baseIds;

            const appSystem = Shell.AppSystem.get_default();
            const appUsage = Shell.AppUsage.get_default();
            const scored = new Map();

            // Mantém prioridade natural para resultados exatos do GNOME Shell
            baseIds.forEach((id, idx) => {
                scored.set(id, 2000 - Math.min(400, idx * 12));
            });

            const installed = appSystem.get_installed?.() ?? [];
            for (const info of installed) {
                if (!info?.should_show?.())
                    continue;
                const id = info.get_id?.();
                if (!id) continue;
                const app = appSystem.lookup_app(id);
                if (!app) continue;
                const s = scoreApp(app, query);
                if (s > 0) {
                    const prev = scored.get(id) ?? 0;
                    if (s > prev)
                        scored.set(id, s);
                }
            }

            return [...scored.entries()]
                .sort((a, b) => {
                    if (Math.abs(b[1] - a[1]) > 45)
                        return b[1] - a[1];
                    return appUsage.compare(a[0], b[0]) || (b[1] - a[1]);
                })
                .map(([id]) => id);
        };

        const patchProviderMethod = methodName => {
            if (typeof AppDisplay.AppSearchProvider?.prototype?.[methodName] !== 'function')
                return;
            this._injectionManager.overrideMethod(
                AppDisplay.AppSearchProvider.prototype,
                methodName,
                original => {
                    return function (...args) {
                        const res = original.apply(this, args);
                        if (self._destroyed || !self._settings?.get_boolean('fuzzy-search-enabled'))
                            return res;
                        const terms = methodName === 'getSubsearchResultSet' ? args[1] : args[0];
                        if (res && typeof res.then === 'function') {
                            return res.then(baseIds => {
                                try {
                                    return runFuzzyAppSearch(terms, Array.isArray(baseIds) ? baseIds : []);
                                } catch (_e) {
                                    return baseIds;
                                }
                            });
                        }
                        try {
                            return runFuzzyAppSearch(terms, Array.isArray(res) ? res : []);
                        } catch (_e) {
                            return res;
                        }
                    };
                }
            );
        };

        patchProviderMethod('getInitialResultSet');
        patchProviderMethod('getSubsearchResultSet');
    }

    destroy() {
        this._destroyed = true;
        try { this._injectionManager.clear(); } catch (_e) {}
    }
}
