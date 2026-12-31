// Estúdio de Wallpapers Unificado (Onda 2):
// - Galeria com prévia ao vivo no hover, Favoritos e Histórico/Desfazer
// - Papel por horário e luz do dia (Amanhecer / Dia / Entardecer / Noite + slider de teste 00h–24h)
// - Fontes online (Bing, Wallhaven, NASA APOD, Picsum) com cache limitado e filtro Ultrawide
// - Gerador procedural nativo (Mesh Glass, Aurora, Topográfico, Grain, Derivado do Acento)
// - Sincronização Desktop + Tela de Bloqueio (blur/dim) + GDM
// - Efeito de Profundidade (Depth Effect) com elemento atrás do sujeito, ajuste fino e prévia do recorte
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    applyWallpaperPath,
    captureBackgroundState,
    clearOnlineCache,
    fetchOnlineWallpaper,
    generateProceduralWallpaper,
    getCurrentWallpaperPath,
    getDaySlotForHour,
    getDaySlotLabel,
    getFavorites,
    getWallpaperHistory,
    isFavorite,
    listLocalWallpapers,
    readSolarHours,
    resolveDaySlotPath,
    restoreBackgroundState,
    setPreviewLock,
    syncWallpaperTargets,
    toggleFavorite,
    undoLastWallpaper,
} from '../wallpaperCore.js';
import {
    addSearchKeywords,
    comboRow,
    escMarkup,
    newGroup,
    registerPageKey,
    spinRow,
    switchRow,
} from './helpers.js';

const DEPTH_CACHE_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'depth-masks']);

function chooseImageFile(window, title, onPicked) {
    try {
        const dialog = new Gtk.FileDialog({title});
        const filter = new Gtk.FileFilter();
        filter.set_name('Imagens (JPG, PNG, WebP)');
        filter.add_mime_type('image/jpeg');
        filter.add_mime_type('image/png');
        filter.add_mime_type('image/webp');
        const filters = new Gio.ListStore({item_type: Gtk.FileFilter.$gtype});
        filters.append(filter);
        dialog.set_filters(filters);
        dialog.open(window, null, (d, res) => {
            try {
                const f = d.open_finish(res);
                const p = f?.get_path();
                if (p)
                    onPicked(p);
            } catch (_e) {}
        });
    } catch (_e) {}
}

function chooseFolder(window, title, onPicked) {
    try {
        const dialog = new Gtk.FileDialog({title});
        dialog.select_folder(window, null, (d, res) => {
            try {
                const f = d.select_folder_finish(res);
                const p = f?.get_path();
                if (p)
                    onPicked(p);
            } catch (_e) {}
        });
    } catch (_e) {}
}

function loadScaledTextureAsync(filePath, w, h, cancellable) {
    return new Promise(resolve => {
        if (!filePath || !GLib.file_test(filePath, GLib.FileTest.IS_REGULAR)) {
            resolve(null);
            return;
        }
        const f = Gio.File.new_for_path(filePath);
        f.read_async(GLib.PRIORITY_DEFAULT, cancellable, (file, res) => {
            let stream;
            try {
                stream = file.read_finish(res);
            } catch (_e) {
                resolve(null);
                return;
            }
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, w, h, true, cancellable, (_obj, r2) => {
                try { stream.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                try {
                    const pb = GdkPixbuf.Pixbuf.new_from_stream_finish(r2);
                    resolve(Gdk.Texture.new_for_pixbuf(pb));
                } catch (_e) {
                    resolve(null);
                }
            });
        });
    });
}

function findLatestDepthMaskPng(settings) {
    const custom = (settings.get_string('desktop-clock-depth-custom-mask') || '').trim();
    if (custom && GLib.file_test(custom, GLib.FileTest.IS_REGULAR))
        return custom;
    try {
        const dir = Gio.File.new_for_path(DEPTH_CACHE_DIR);
        if (!dir.query_exists(null))
            return '';
        const en = dir.enumerate_children('standard::name,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        let best = '';
        let bestMtime = 0;
        let info;
        while ((info = en.next_file(null)) !== null) {
            const name = info.get_name();
            if (!name.endsWith('.png') || name.includes('.tmp.'))
                continue;
            const mt = info.get_attribute_uint64('time::modified') || 0;
            if (mt >= bestMtime) {
                bestMtime = mt;
                best = GLib.build_filenamev([DEPTH_CACHE_DIR, name]);
            }
        }
        en.close(null);
        return best;
    } catch (_e) {
        return '';
    }
}

export function buildWallpapersStudioPage(page, settings, window, extPath = '') {
    const cancellable = new Gio.Cancellable();
    let previewOriginalState = null;
    let previewActive = false;

    const beginPreview = () => {
        if (!previewActive) {
            previewOriginalState = captureBackgroundState();
            previewActive = true;
        }
        setPreviewLock(true);
    };

    const restorePreviewIfNeeded = () => {
        if (!previewActive) {
            setPreviewLock(false);
            return;
        }
        previewActive = false;
        if (previewOriginalState)
            restoreBackgroundState(previewOriginalState);
        previewOriginalState = null;
        setPreviewLock(false);
    };

    page.connect('destroy', () => {
        restorePreviewIfNeeded();
        try { cancellable.cancel(); } catch (_e) {}
    });

    // ── 1. Galeria com Prévia ao Vivo, Favoritos e Histórico/Desfazer ────────
    const gGal = newGroup(
        page,
        'Galeria de Wallpapers (Prévia ao Vivo)',
        'Passe o mouse sobre uma miniatura para pré-visualizar no desktop sem salvar; clique para aplicar definitivamente.',
        'galeria preview hover favoritos historico desfazer wallpaper'
    );

    let activeFilter = 'all'; // 'all' | 'favorites' | 'history'
    const galleryFlow = new Gtk.FlowBox({
        valign: Gtk.Align.START,
        max_children_per_line: 4,
        min_children_per_line: 2,
        selection_mode: Gtk.SelectionMode.NONE,
        column_spacing: 10,
        row_spacing: 10,
        homogeneous: true,
        margin_top: 8,
        margin_bottom: 6,
    });

    const filterRow = new Adw.ActionRow({
        title: 'Biblioteca e ações rápidas',
        subtitle: settings.get_string('wallpaper-gallery-folder') || 'Pasta Imagens + Cache + Sistema',
    });
    registerPageKey(page, 'wallpaper-gallery-folder');

    const filterBox = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
    filterBox.add_css_class('linked');
    const btnAll = new Gtk.ToggleButton({label: 'Meus papéis', active: true});
    const btnFav = new Gtk.ToggleButton({label: 'Favoritos', group: btnAll});
    const btnHist = new Gtk.ToggleButton({label: 'Histórico', group: btnAll});
    filterBox.append(btnAll);
    filterBox.append(btnFav);
    filterBox.append(btnHist);

    const undoBtn = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        tooltip_text: 'Desfazer: voltar ao papel de parede anterior',
        valign: Gtk.Align.CENTER,
    });
    undoBtn.add_css_class('flat');

    const folderBtn = new Gtk.Button({
        icon_name: 'folder-open-symbolic',
        tooltip_text: 'Escolher pasta de wallpapers',
        valign: Gtk.Align.CENTER,
    });
    folderBtn.add_css_class('flat');

    filterRow.add_suffix(filterBox);
    filterRow.add_suffix(folderBtn);
    filterRow.add_suffix(undoBtn);
    gGal.add(filterRow);

    const galContainerRow = new Adw.PreferencesRow({activatable: false, selectable: false});
    const galBox = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6, margin_start: 8, margin_end: 8, margin_bottom: 8});
    const galStatus = new Gtk.Label({label: '', xalign: 0, visible: false});
    galStatus.add_css_class('caption');
    galStatus.add_css_class('dim-label');
    galBox.append(galleryFlow);
    galBox.append(galStatus);
    galContainerRow.set_child(galBox);
    gGal.add(galContainerRow);

    let galleryRenderGen = 0;

    const renderGallery = () => {
        const gen = ++galleryRenderGen;
        let child;
        while ((child = galleryFlow.get_first_child()))
            galleryFlow.remove(child);

        let items = [];
        if (activeFilter === 'favorites') {
            items = getFavorites(settings)
                .filter(p => GLib.file_test(p, GLib.FileTest.IS_REGULAR))
                .map(p => ({path: p, name: GLib.path_get_basename(p)}));
        } else if (activeFilter === 'history') {
            items = getWallpaperHistory(settings)
                .filter(it => GLib.file_test(it.path, GLib.FileTest.IS_REGULAR))
                .map(it => ({path: it.path, name: GLib.path_get_basename(it.path)}));
        } else {
            items = listLocalWallpapers(settings.get_string('wallpaper-gallery-folder') || '', 36);
        }

        if (!items.length) {
            galStatus.label = activeFilter === 'favorites'
                ? 'Nenhum wallpaper favoritado ainda. Clique na estrela ★ de qualquer imagem para salvar aqui.'
                : activeFilter === 'history'
                    ? 'Histórico vazio. Aplique um wallpaper pela galeria, fontes online ou gerador procedural.'
                    : 'Nenhuma imagem encontrada. Clique no ícone de pasta acima para escolher sua pasta de papéis.';
            galStatus.visible = true;
            return;
        }
        galStatus.visible = false;

        const currentPath = getCurrentWallpaperPath();

        for (const item of items.slice(0, 28)) {
            const card = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 4,
            });
            card.add_css_class('card');

            const overlay = new Gtk.Overlay();
            const pic = new Gtk.Picture({
                width_request: 170,
                height_request: 98,
                content_fit: Gtk.ContentFit.COVER,
                can_shrink: true,
            });
            overlay.set_child(pic);

            const favBtn = new Gtk.Button({
                icon_name: isFavorite(settings, item.path) ? 'starred-symbolic' : 'non-starred-symbolic',
                halign: Gtk.Align.END,
                valign: Gtk.Align.START,
                margin_top: 4,
                margin_end: 4,
                tooltip_text: 'Favoritar / desfavoritar',
            });
            favBtn.add_css_class('osd');
            favBtn.add_css_class('circular');
            favBtn.connect('clicked', () => {
                const nowFav = toggleFavorite(settings, item.path);
                favBtn.icon_name = nowFav ? 'starred-symbolic' : 'non-starred-symbolic';
                if (activeFilter === 'favorites')
                    renderGallery();
            });
            overlay.add_overlay(favBtn);

            if (item.path === currentPath) {
                const activeBadge = new Gtk.Label({
                    label: 'Atual',
                    halign: Gtk.Align.START,
                    valign: Gtk.Align.START,
                    margin_top: 5,
                    margin_start: 6,
                });
                activeBadge.add_css_class('osd');
                activeBadge.add_css_class('caption');
                overlay.add_overlay(activeBadge);
            }

            const clickBtn = new Gtk.Button({
                child: overlay,
                tooltip_text: `${item.name} — passe o mouse para prévia, clique para aplicar`,
            });
            clickBtn.add_css_class('flat');

            // Prévia ao vivo no hover (preserva estado claro/escuro e bloqueia sync durante hover)
            const motion = new Gtk.EventControllerMotion();
            motion.connect('enter', () => {
                beginPreview();
                applyWallpaperPath(settings, item.path, {
                    recordHistory: false,
                    syncTargets: false,
                });
            });
            motion.connect('leave', () => {
                restorePreviewIfNeeded();
            });
            clickBtn.add_controller(motion);

            clickBtn.connect('clicked', () => {
                const origPath = previewOriginalState?.path ?? getCurrentWallpaperPath();
                previewActive = false;
                previewOriginalState = null;
                setPreviewLock(false);
                applyWallpaperPath(settings, item.path, {
                    recordHistory: true,
                    syncTargets: true,
                    source: 'gallery',
                    previousPath: origPath,
                });
                renderGallery();
            });

            const lbl = new Gtk.Label({
                label: item.name,
                xalign: 0.5,
                ellipsize: 3,
                max_width_chars: 18,
                margin_bottom: 4,
                margin_start: 6,
                margin_end: 6,
            });
            lbl.add_css_class('caption');
            lbl.add_css_class('dim-label');

            card.append(clickBtn);
            card.append(lbl);
            galleryFlow.append(card);

            loadScaledTextureAsync(item.path, 320, 180, cancellable).then(tex => {
                if (gen !== galleryRenderGen || !tex)
                    return;
                try { pic.set_paintable(tex); } catch (_e) {}
            });
        }
    };

    btnAll.connect('toggled', () => { if (btnAll.active) { activeFilter = 'all'; renderGallery(); } });
    btnFav.connect('toggled', () => { if (btnFav.active) { activeFilter = 'favorites'; renderGallery(); } });
    btnHist.connect('toggled', () => { if (btnHist.active) { activeFilter = 'history'; renderGallery(); } });

    folderBtn.connect('clicked', () => {
        chooseFolder(window, 'Escolher pasta de wallpapers', folderPath => {
            settings.set_string('wallpaper-gallery-folder', folderPath);
            filterRow.subtitle = escMarkup(folderPath);
            renderGallery();
        });
    });

    undoBtn.connect('clicked', () => {
        restorePreviewIfNeeded();
        const res = undoLastWallpaper(settings);
        galStatus.label = res.ok
            ? `Restaurado: ${GLib.path_get_basename(res.path)}`
            : (res.reason || 'Sem histórico anterior');
        galStatus.visible = true;
        renderGallery();
    });

    renderGallery();

    // ── 2. Papel por Horário & Luz do Dia (Item 1) ───────────────────────────
    const gDay = newGroup(
        page,
        'Papel por Horário e Luz do Dia',
        'Alterna automaticamente entre Amanhecer, Dia, Entardecer e Noite usando o nascer/pôr do sol (com transição suave).',
        'horario luz dia amanhecer entardecer noite dinamico sol'
    );
    gDay.add(switchRow(settings, 'wallpaper-day-enabled', 'Ativar troca automática por horário do dia'));

    const daySlots = [
        ['wallpaper-day-dawn', 'Amanhecer', 'Início da manhã (próximo ao nascer do sol)'],
        ['wallpaper-day-day', 'Dia', 'Período diurno completo'],
        ['wallpaper-day-dusk', 'Entardecer', 'Final da tarde (próximo ao pôr do sol)'],
        ['wallpaper-day-night', 'Noite', 'Período noturno e madrugada'],
    ];
    for (const [key, label, desc] of daySlots) {
        registerPageKey(page, key);
        const cur = settings.get_string(key) || '';
        const row = new Adw.ActionRow({
            title: escMarkup(label),
            subtitle: escMarkup(cur ? GLib.path_get_basename(cur) : `${desc} · não definido`),
        });
        const pickBtn = new Gtk.Button({label: 'Escolher', valign: Gtk.Align.CENTER});
        pickBtn.connect('clicked', () => {
            chooseImageFile(window, `Wallpaper para ${label}`, p => {
                settings.set_string(key, p);
                row.subtitle = escMarkup(GLib.path_get_basename(p));
            });
        });
        const clrBtn = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Limpar',
        });
        clrBtn.add_css_class('flat');
        clrBtn.connect('clicked', () => {
            settings.set_string(key, '');
            row.subtitle = escMarkup(`${desc} · não definido`);
        });
        row.add_suffix(pickBtn);
        row.add_suffix(clrBtn);
        gDay.add(row);
    }

    // Slider interativo "Testar ciclo do dia (00h–24h)"
    const solar = readSolarHours();
    const simRow = new Adw.ActionRow({
        title: 'Testar ciclo do dia (00h–24h)',
        subtitle: `Nascer do sol ~${Math.floor(solar.sunrise)}h · Pôr do sol ~${Math.floor(solar.sunset)}h`,
    });
    const simScale = new Gtk.Scale({
        orientation: Gtk.Orientation.HORIZONTAL,
        adjustment: new Gtk.Adjustment({lower: 0, upper: 23.5, step_increment: 0.5, value: new Date().getHours()}),
        draw_value: false,
        width_request: 180,
        valign: Gtk.Align.CENTER,
    });
    const simLbl = new Gtk.Label({label: '', valign: Gtk.Align.CENTER, width_chars: 16});
    simLbl.add_css_class('caption');
    simLbl.add_css_class('accent');
    const updateSimLabel = applyPreview => {
        const hv = simScale.get_value();
        const hh = String(Math.floor(hv)).padStart(2, '0');
        const mm = hv % 1 >= 0.5 ? '30' : '00';
        const slot = getDaySlotForHour(hv, solar);
        simLbl.label = `${hh}:${mm} · ${getDaySlotLabel(slot)}`;
        if (applyPreview) {
            const p = resolveDaySlotPath(settings, slot);
            if (p) {
                beginPreview();
                applyWallpaperPath(settings, p, {recordHistory: false, syncTargets: false});
            }
        }
    };
    updateSimLabel(false);
    simScale.connect('value-changed', () => updateSimLabel(true));
    const simRestoreBtn = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: 'Restaurar papel original após testar',
    });
    simRestoreBtn.add_css_class('flat');
    simRestoreBtn.connect('clicked', () => restorePreviewIfNeeded());
    simRow.add_suffix(simLbl);
    simRow.add_suffix(simScale);
    simRow.add_suffix(simRestoreBtn);
    gDay.add(simRow);

    // ── 3. Fontes Online (Item 6) ────────────────────────────────────────────
    const gOnline = newGroup(
        page,
        'Fontes Online de Wallpaper',
        'Baixa papéis de parede em alta resolução com cache local limitado em ~/.cache/shelldeck/wallpapers/online.',
        'online bing wallhaven nasa apod picsum ultrawide cache download'
    );
    gOnline.add(comboRow(settings, 'wallpaper-online-source', 'Fonte de imagens', [
        ['bing', 'Bing Foto do Dia (UHD 4K)'],
        ['wallhaven', 'Wallhaven (Top do mês)'],
        ['nasa', 'NASA APOD (Astronomia do dia)'],
        ['picsum', 'Picsum (Fotografia aleatória)'],
    ]));
    gOnline.add(switchRow(settings, 'wallpaper-online-ultrawide', 'Priorizar resolução Ultrawide (21:9)',
        'Filtra resultados 21:9 no Wallhaven e solicita 3440×1440 no Picsum'));
    gOnline.add(switchRow(settings, 'wallpaper-online-auto', 'Atualizar automaticamente em segundo plano'));
    gOnline.add(spinRow(settings, 'wallpaper-online-interval-hours', 'Intervalo de atualização automática (horas)',
        'Com que frequência buscar um novo wallpaper online', 1, 168, 1));
    gOnline.add(spinRow(settings, 'wallpaper-online-cache-mb', 'Limite máximo do cache online (MB)',
        'Arquivos mais antigos são removidos automaticamente ao exceder este tamanho', 30, 1000, 10));

    const fetchRow = new Adw.ActionRow({
        title: 'Baixar e aplicar agora',
        subtitle: 'Busca uma nova imagem da fonte selecionada e aplica imediatamente',
    });
    const fetchBtn = new Gtk.Button({label: 'Baixar agora', valign: Gtk.Align.CENTER});
    fetchBtn.add_css_class('suggested-action');
    const clearCacheBtn = new Gtk.Button({
        label: 'Limpar cache',
        valign: Gtk.Align.CENTER,
    });
    clearCacheBtn.add_css_class('flat');

    fetchBtn.connect('clicked', async () => {
        fetchBtn.sensitive = false;
        fetchBtn.label = 'Baixando…';
        try {
            const source = settings.get_string('wallpaper-online-source') || 'bing';
            const res = await fetchOnlineWallpaper(source, {
                ultrawide: settings.get_boolean('wallpaper-online-ultrawide'),
                maxCacheMb: settings.get_int('wallpaper-online-cache-mb'),
                settings,
                cancellable,
            });
            restorePreviewIfNeeded();
            applyWallpaperPath(settings, res.path, {
                recordHistory: true,
                syncTargets: true,
                source: `online:${source}`,
            });
            settings.set_string('wallpaper-online-last-ts', String(Date.now()));
            fetchRow.subtitle = escMarkup(`Aplicado: ${res.title}`);
            renderGallery();
        } catch (e) {
            fetchRow.subtitle = escMarkup(`Erro ao baixar: ${e.message}`);
        } finally {
            fetchBtn.label = 'Baixar agora';
            fetchBtn.sensitive = true;
        }
    });

    clearCacheBtn.connect('clicked', () => {
        const removed = clearOnlineCache(settings);
        fetchRow.subtitle = `Cache limpo (${removed} ${removed === 1 ? 'arquivo removido' : 'arquivos removidos'}; favoritos e atual preservados)`;
        renderGallery();
    });

    fetchRow.add_suffix(clearCacheBtn);
    fetchRow.add_suffix(fetchBtn);
    gOnline.add(fetchRow);

    // ── 4. Papéis Procedurais (Item 9) ───────────────────────────────────────
    const gProc = newGroup(
        page,
        'Papéis Procedurais (Liquid Glass)',
        'Gera papéis de parede exclusivos localmente em Cairo — leves, nítidos e sem depender de internet.',
        'procedural mesh aurora topografico grain gradiente acento'
    );
    gProc.add(comboRow(settings, 'wallpaper-procedural-preset', 'Estilo procedural', [
        ['mesh', 'Mesh Glass (degradês líquidos multicoloridos)'],
        ['aurora', 'Aurora Boreal (ondas luminosas + estrelas)'],
        ['topo', 'Topográfico (curvas de nível com cor de acento)'],
        ['grain', 'Grain Minimal (editorial escuro granulado)'],
        ['accent', 'Derivado do Acento do Sistema'],
    ]));
    gProc.add(comboRow(settings, 'wallpaper-procedural-resolution', 'Resolução gerada', [
        ['1920x1080', 'Full HD (1920 × 1080 · 16:9)'],
        ['2560x1440', 'QHD (2560 × 1440 · 16:9)'],
        ['3440x1440', 'Ultrawide (3440 × 1440 · 21:9)'],
    ]));

    const procRow = new Adw.ActionRow({
        title: 'Gerar nova variação',
        subtitle: 'Cada clique gera uma nova composição única em alta definição',
    });
    const procBtn = new Gtk.Button({label: 'Gerar e aplicar', valign: Gtk.Align.CENTER});
    procBtn.add_css_class('suggested-action');
    procBtn.connect('clicked', () => {
        try {
            const preset = settings.get_string('wallpaper-procedural-preset') || 'mesh';
            const resolution = settings.get_string('wallpaper-procedural-resolution') || '2560x1440';
            const outPath = generateProceduralWallpaper(preset, {resolution, settings});
            restorePreviewIfNeeded();
            applyWallpaperPath(settings, outPath, {
                recordHistory: true,
                syncTargets: true,
                source: `procedural:${preset}`,
            });
            procRow.subtitle = escMarkup(`Gerado e aplicado: ${GLib.path_get_basename(outPath)}`);
            renderGallery();
        } catch (e) {
            procRow.subtitle = escMarkup(`Erro ao gerar: ${e.message}`);
        }
    });
    procRow.add_suffix(procBtn);
    gProc.add(procRow);

    // ── 5. Sincronia Desktop + Bloqueio + GDM (Item 7) ───────────────────────
    const gSync = newGroup(
        page,
        'Sincronização: Desktop, Tela de Bloqueio e GDM',
        'Mantém o mesmo papel de parede sincronizado em todo o sistema, com opção de desfoque automático no bloqueio.',
        'sincronizar bloqueio lock screen gdm blur desfoque escurecer'
    );
    gSync.add(switchRow(settings, 'wallpaper-sync-lock', 'Usar o mesmo papel na Tela de Bloqueio',
        'Atualiza automaticamente a Tela de Bloqueio sempre que o wallpaper do desktop mudar'));
    gSync.add(spinRow(settings, 'wallpaper-lock-blur', 'Desfoque na Tela de Bloqueio (0 = nítido)',
        'Gera automaticamente uma versão desfocada (requer ImageMagick)', 0, 30, 2));
    gSync.add(spinRow(settings, 'wallpaper-lock-dim', 'Escurecimento na Tela de Bloqueio (%)',
        'Reduz o brilho da imagem sincronizada para destacar o relógio e o campo de senha', 0, 60, 5));
    gSync.add(switchRow(settings, 'wallpaper-sync-gdm', 'Sincronizar caminho com o tema do GDM',
        'Atualiza automaticamente o caminho usado em Aparência & Wallpapers → Bloqueio & Login (GDM)'));

    const syncNowRow = new Adw.ActionRow({
        title: 'Sincronizar papel atual agora',
        subtitle: 'Aplica as regras de desfoque e sincronização usando o wallpaper ativo neste momento',
    });
    const syncNowBtn = new Gtk.Button({label: 'Sincronizar agora', valign: Gtk.Align.CENTER});
    syncNowBtn.connect('clicked', async () => {
        const cur = getCurrentWallpaperPath();
        if (!cur) {
            syncNowRow.subtitle = 'Nenhum wallpaper ativo detectado';
            return;
        }
        syncNowBtn.sensitive = false;
        await syncWallpaperTargets(settings, cur);
        syncNowBtn.sensitive = true;
        syncNowRow.subtitle = escMarkup(`Sincronizado: ${GLib.path_get_basename(cur)}`);
    });
    syncNowRow.add_suffix(syncNowBtn);
    gSync.add(syncNowRow);

    // Botão direto para aplicar o papel atual na tela de login (GDM) via pkexec
    const applyGdmRow = new Adw.ActionRow({
        title: 'Aplicar papel atual na tela de login (GDM)',
        subtitle: GLib.find_program_in_path('glib-compile-resources')
            ? 'Compila e grava o wallpaper atual no tema do GDM (pede senha de administrador)'
            : 'Dependência faltando: instale glib2-devel (sudo dnf install glib2-devel)',
    });
    const applyGdmBtn = new Gtk.Button({
        label: 'Aplicar no GDM',
        valign: Gtk.Align.CENTER,
    });
    applyGdmBtn.add_css_class('suggested-action');
    applyGdmBtn.connect('clicked', () => {
        const cur = getCurrentWallpaperPath();
        if (cur && settings.settings_schema?.has_key('gdm-wallpaper'))
            settings.set_string('gdm-wallpaper', cur);

        const script = GLib.build_filenamev([extPath, 'tema', 'instalar-tema-gdm.sh']);
        if (!extPath || !GLib.file_test(script, GLib.FileTest.IS_REGULAR)) {
            applyGdmRow.subtitle = 'Instalador do GDM não encontrado nesta extensão.';
            return;
        }

        const rawStyle = settings.get_string('gdm-theme-style') || 'depth-seamless';
        const styleArg = rawStyle === 'hyperos' ? 'glass-card' : rawStyle;
        const args = ['--estilo', styleArg];
        const wall = cur || settings.get_string('gdm-wallpaper') || '';
        if (wall)
            args.push('--wallpaper', wall);
        args.push('--blur', `${settings.get_int('gdm-blur')}`);
        const mode = settings.get_string('gdm-logo-mode');
        const logo = settings.get_string('gdm-logo-file');
        if (mode === 'arquivo' && logo)
            args.push('--logo', logo);
        else if (mode === 'simbolo')
            args.push('--logo-simbolo');
        else
            args.push('--logo-padrao');

        const sysScript = '/usr/share/gnome-shell/extensions/meny@brunogama/tema/instalar-tema-gdm.sh';
        const effectiveScript = GLib.file_test(sysScript, GLib.FileTest.IS_REGULAR) ? sysScript : script;
        if (!effectiveScript.startsWith('/usr/share/')) {
            applyGdmRow.subtitle = 'Por segurança, instale o ShellDeck via pacote RPM (/usr/share/) para aplicar no GDM com pkexec.';
            return;
        }

        applyGdmBtn.sensitive = false;
        applyGdmBtn.label = 'Aplicando…';
        applyGdmRow.subtitle = 'Compilando e aplicando wallpaper no GDM (confirme a senha)…';
        try {
            const proc = Gio.Subprocess.new(
                ['pkexec', 'bash', effectiveScript, ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, cancellable, (p, res) => {
                applyGdmBtn.sensitive = true;
                applyGdmBtn.label = 'Aplicar no GDM';
                try {
                    const [, out, err] = p.communicate_utf8_finish(res);
                    if (p.get_successful()) {
                        applyGdmRow.subtitle = 'Wallpaper aplicado no GDM com sucesso! Visível no próximo login.';
                    } else {
                        const msg = ((err || out || '').trim().split('\n').pop() || 'Cancelado ou falhou');
                        applyGdmRow.subtitle = escMarkup(`Erro: ${msg}`);
                    }
                } catch (e) {
                    applyGdmRow.subtitle = escMarkup(`Erro: ${e.message}`);
                }
            });
        } catch (e) {
            applyGdmBtn.sensitive = true;
            applyGdmBtn.label = 'Aplicar no GDM';
            applyGdmRow.subtitle = escMarkup(`Erro: ${e.message}`);
        }
    });
    applyGdmRow.add_suffix(applyGdmBtn);
    gSync.add(applyGdmRow);

    // ── 6. Depth Effect Expandido (Item 10) ──────────────────────────────────
    const gDepth = newGroup(
        page,
        'Efeito de Profundidade (Depth Effect)',
        'Escolha o elemento exibido atrás do recorte de primeiro plano de qualquer papel e ajuste posição/escala.',
        'depth profundidade recorte sujeito relogio saudacao agenda clima mascara'
    );
    gDepth.add(comboRow(settings, 'desktop-clock-depth-element', 'Elemento atrás do sujeito', [
        ['clock', 'Relógio + Data (padrão)'],
        ['greeting', 'Relógio + Saudação personalizada'],
        ['agenda', 'Relógio + Próximo prazo da Agenda'],
        ['weather', 'Relógio + Clima atual'],
    ]));
    gDepth.add(spinRow(settings, 'desktop-clock-depth-y-offset', 'Ajuste fino vertical (%)',
        'Desloca o conjunto para cima (negativo) ou para baixo (positivo) atrás do recorte', -25, 35, 1));
    gDepth.add(spinRow(settings, 'desktop-clock-depth-scale', 'Escala do conjunto (%)',
        'Aumenta ou reduz proporcionalmente o relógio/elemento no modo Profundidade', 70, 130, 2));

    // Pré-visualização da máscara recortada atual
    const maskPreviewRow = new Adw.ActionRow({
        title: 'Pré-visualização do recorte atual',
        subtitle: 'Mostra a camada de primeiro plano recortada para o papel atual',
    });
    const maskPic = new Gtk.Picture({
        width_request: 136,
        height_request: 76,
        content_fit: Gtk.ContentFit.CONTAIN,
        valign: Gtk.Align.CENTER,
    });
    const refreshMaskPreview = () => {
        const maskPath = findLatestDepthMaskPng(settings);
        if (!maskPath) {
            maskPreviewRow.subtitle = 'Nenhum recorte em cache ainda (ative o Relógio Profundidade no desktop)';
            maskPic.set_paintable(null);
            return;
        }
        maskPreviewRow.subtitle = escMarkup(`Recorte ativo: ${GLib.path_get_basename(maskPath)}`);
        loadScaledTextureAsync(maskPath, 240, 135, cancellable).then(tex => {
            if (tex) {
                try { maskPic.set_paintable(tex); } catch (_e) {}
            }
        });
    };
    const refreshMaskBtn = new Gtk.Button({
        icon_name: 'view-refresh-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: 'Atualizar prévia do recorte',
    });
    refreshMaskBtn.add_css_class('flat');
    refreshMaskBtn.connect('clicked', refreshMaskPreview);
    maskPreviewRow.add_suffix(maskPic);
    maskPreviewRow.add_suffix(refreshMaskBtn);
    gDepth.add(maskPreviewRow);
    refreshMaskPreview();

    addSearchKeywords(page, 'wallpaper papel de parede galeria preview horario online bing wallhaven nasa procedural mesh aurora depth profundidade sincronizar desfazer');
}
