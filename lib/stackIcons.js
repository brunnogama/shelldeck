// Biblioteca de ícones personalizáveis para as Stacks da Dock (usada pela Dock e pelas Preferências).

export const DOWNLOADS_STACK_KEY = '__downloads__';

export const STACK_ICONS = [
    ['folder-symbolic',                   'Pasta padrão'],
    ['folder-download-symbolic',          'Downloads'],
    ['folder-documents-symbolic',         'Documentos'],
    ['folder-pictures-symbolic',          'Imagens'],
    ['folder-music-symbolic',             'Músicas'],
    ['folder-videos-symbolic',            'Vídeos'],
    ['folder-publicshare-symbolic',       'Compartilhados'],
    ['folder-templates-symbolic',         'Modelos'],
    ['user-home-symbolic',                'Pasta pessoal'],
    ['user-desktop-symbolic',             'Área de trabalho'],
    ['starred-symbolic',                  'Favoritos'],
    ['user-bookmarks-symbolic',           'Salvos'],
    ['accessories-text-editor-symbolic',  'Notas / Texto'],
    ['x-office-document-symbolic',        'Arquivos'],
    ['utilities-terminal-symbolic',       'Código / Terminal'],
    ['applications-science-symbolic',     'Estudos / Ciência'],
    ['applications-engineering-symbolic', 'Projetos / Dev'],
    ['applications-graphics-symbolic',    'Design / Arte'],
    ['applications-multimedia-symbolic',  'Mídia'],
    ['camera-photo-symbolic',             'Fotos'],
    ['drive-harddisk-symbolic',           'Disco / Arquivos'],
    ['shelldeck-google-drive-symbolic',   'Google Drive'],
    ['network-server-symbolic',           'Servidor / Nuvem'],
    ['package-x-generic-symbolic',        'Pacotes'],
    ['bookmark-new-symbolic',             'Marcadores'],
];

function basenameOf(p) {
    if (!p) return '';
    const clean = String(p).replace(/\/+$/, '');
    const idx = clean.lastIndexOf('/');
    return (idx >= 0 ? clean.slice(idx + 1) : clean).toLowerCase();
}

export function defaultStackIcon(dirPath) {
    if (dirPath === DOWNLOADS_STACK_KEY)
        return 'folder-download-symbolic';
    const base = basenameOf(dirPath);
    if (/^(documents|documentos|docs)$/.test(base)) return 'folder-documents-symbolic';
    if (/^(pictures|imagens|fotos|photos)$/.test(base)) return 'folder-pictures-symbolic';
    if (/^(music|músicas|musicas)$/.test(base)) return 'folder-music-symbolic';
    if (/^(videos|vídeos)$/.test(base)) return 'folder-videos-symbolic';
    if (/^(downloads)$/.test(base)) return 'folder-download-symbolic';
    if (/^(google drive|gdrive)$/.test(base)) return 'shelldeck-google-drive-symbolic';
    if (/^(projetos|projects|dev|code|workspace|src|repos)$/.test(base)) return 'utilities-terminal-symbolic';
    if (/^(desktop|área de trabalho|area de trabalho)$/.test(base)) return 'user-desktop-symbolic';
    return 'folder-symbolic';
}

export function readStackIconsMap(settings) {
    try {
        const parsed = JSON.parse(settings.get_string('dock-stack-icons') || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            return parsed;
    } catch (_e) {}
    return {};
}

export function getCustomStackIcon(settings, key, altKey = null) {
    const map = readStackIconsMap(settings);
    const hit = (key && map[key]) || (altKey && map[altKey]);
    return typeof hit === 'string' && hit.trim() ? hit.trim() : null;
}

export function resolveStackIcon(settings, key, altKey = null) {
    return getCustomStackIcon(settings, key, altKey) || defaultStackIcon(key || altKey);
}

export function saveStackIcon(settings, key, iconName, altKey = null) {
    const map = readStackIconsMap(settings);
    if (altKey && altKey !== key)
        delete map[altKey];
    if (iconName && iconName.trim())
        map[key] = iconName.trim();
    else
        delete map[key];
    settings.set_string('dock-stack-icons', JSON.stringify(map));
}
