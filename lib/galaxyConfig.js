// Constantes e helpers puros do Ecossistema Samsung Galaxy (usados pela extensão e pelas Preferências).

export const DEX_PRESETS = [
    ['uw',      'Ultrawide 21:9 (2560×1080)', '2560x1080/220'],
    ['fhd',     'Full HD 16:9 (1920×1080)',   '1920x1080/220'],
    ['qhd',     'Quad HD (2560×1440)',        '2560x1440/260'],
    ['compact', 'Compacto (1440×900)',        '1440x900/200'],
];

export const CAM_FACINGS = [
    ['back',  'Traseira Principal (200 MP / 4K)'],
    ['front', 'Frontal (Selfie)'],
];

export const CAM_SIZES = [
    ['3840x2160', '4K UHD (3840×2160)'],
    ['1920x1080', 'Full HD (1920×1080)'],
    ['1280x720',  'HD leve (1280×720)'],
];

export const BUDS_ANC_MODES = [
    ['anc',      'ANC',        'Cancelamento de Ruído', 'audio-headphones-symbolic'],
    ['adaptive', 'Adaptativo', 'Ajuste inteligente',    'audio-headset-symbolic'],
    ['ambient',  'Ambiente',   'Ouvir ao redor',        'audio-volume-high-symbolic'],
    ['off',      'Desligado',  'Sem filtro',            'audio-volume-muted-symbolic'],
];

export const BUDS_EQ_PRESETS = [
    ['normal',  'Normal'],
    ['bass',    'Reforço de graves'],
    ['soft',    'Suave'],
    ['dynamic', 'Dinâmico'],
    ['clear',   'Nítido (Voz)'],
    ['treble',  'Reforço de agudos'],
];

export const V4L2_SETUP_CMD =
    'sudo dnf install -y v4l2loopback && sudo modprobe v4l2loopback video_nr=10 card_label="Galaxy S26 Ultra" exclusive_caps=1';

export function dexSpecForPreset(id) {
    return (DEX_PRESETS.find(p => p[0] === id) ?? DEX_PRESETS[0])[2];
}

export function parsePinnedApps(rawList) {
    const out = [];
    for (const entry of rawList ?? []) {
        const str = String(entry ?? '').trim();
        if (!str) continue;
        const idx = str.indexOf('|');
        const pkg = (idx >= 0 ? str.slice(0, idx) : str).trim();
        const label = (idx >= 0 ? str.slice(idx + 1) : pkg.split('.').pop()).trim() || pkg;
        if (/^[a-zA-Z0-9_.-]{2,128}$/.test(pkg))
            out.push({pkg, label});
    }
    return out;
}

export function isValidMac(mac) {
    return /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/.test((mac ?? '').trim());
}
