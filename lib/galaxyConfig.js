// Constantes e helpers puros do Ecossistema Mobile (Google Pixel, Samsung Galaxy e Android).

export function detectBrand(text) {
    const s = String(text ?? '').toLowerCase().replace(/[_-]+/g, ' ');
    if (!s) return 'generic';
    if (/\bpixel\d*|\bkomodo\b|\bcaiman\b|\btokay\b|\bcomet\b|\bshiba\b|\bhusky\b|\bakita\b|\btangorpro\b/.test(s))
        return 'pixel';
    if (/\bgalaxy\b|\bsamsung\b|\bsm\s+[a-z0-9]{3,}|\bs2[2-9]\b|\bz\s?fold|\bz\s?flip/.test(s))
        return 'samsung';
    return 'generic';
}

export function friendlyDeviceModel(raw, kind = 'phone') {
    const s = String(raw ?? '').trim();
    if (!s) {
        if (kind === 'buds') return 'Fones Buds';
        if (kind === 'watch') return 'Smartwatch';
        return 'Smartphone';
    }
    const low = s.toLowerCase().replace(/_/g, ' ');
    if (/\bcomet\b|pixel\s*9\s*pro\s*fold/.test(low)) return 'Pixel 9 Pro Fold';
    if (/\bkomodo\b|pixel\s*9\s*pro\s*xl/.test(low)) return 'Pixel 9 Pro XL';
    if (/\bcaiman\b|pixel\s*9\s*pro\b/.test(low)) return 'Pixel 9 Pro';
    if (/\btokay\b|pixel\s*9\b/.test(low)) return 'Pixel 9';
    if (/\bhusky\b|pixel\s*8\s*pro/.test(low)) return 'Pixel 8 Pro';
    if (/\bshiba\b|pixel\s*8\b/.test(low)) return 'Pixel 8';
    if (/\bakita\b|pixel\s*8a/.test(low)) return 'Pixel 8a';
    if (/pixel\s*buds\s*pro\s*2|pixel\s*buds\s*2\s*pro/.test(low)) return 'Pixel Buds Pro 2';
    if (/pixel\s*buds\s*pro/.test(low)) return 'Pixel Buds Pro';
    if (/pixel\s*buds\s*a/.test(low)) return 'Pixel Buds A-Series';
    if (/pixel\s*watch\s*3/.test(low)) return 'Pixel Watch 3';
    if (/pixel\s*watch\s*2/.test(low)) return 'Pixel Watch 2';
    if (/pixel\s*watch/.test(low)) return 'Pixel Watch';
    if (/s948|s26\s*ultra|\bs26\b/.test(low)) return 'Galaxy S26 Ultra';
    if (/galaxy\s*buds\s*4\s*pro/.test(low)) return 'Galaxy Buds 4 Pro';
    if (/galaxy\s*watch/.test(low)) return 'Galaxy Watch';
    return s.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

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
    'sudo dnf install -y v4l2loopback && sudo modprobe v4l2loopback video_nr=10 card_label="Webcam Mobile" exclusive_caps=1';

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

export const MULTICONTROL_MODES = [
    ['uhid', 'Sem fio / USB (ADB UHID — recomendado)'],
    ['otg',  'USB direto sem Depuração (OTG HID)'],
];

export const MULTICONTROL_EDGES = [
    ['off',   'Desativado (ativar só pelo botão)'],
    ['right', 'Borda direita da tela (celular à direita)'],
    ['left',  'Borda esquerda da tela (celular à esquerda)'],
];

export const KNOWN_ANDROID_APPS = {
    'com.whatsapp':                     'WhatsApp',
    'com.whatsapp.w4b':                 'WhatsApp Bus.',
    'org.telegram.messenger':           'Telegram',
    'com.instagram.android':            'Instagram',
    'com.samsung.android.app.notes':    'Samsung Notes',
    'com.sec.android.gallery3d':        'Galeria',
    'com.google.android.apps.photos':   'Google Fotos',
    'com.google.android.youtube':       'YouTube',
    'com.spotify.music':                'Spotify',
    'com.ubercab':                      'Uber',
    'com.mercadolibre':                 'Mercado Livre',
    'com.nu.production':                'Nubank',
    'com.itau':                         'Itaú',
    'br.com.intermedium':               'Inter',
    'com.twitter.android':              'X',
    'com.zhiliaoapp.musically':         'TikTok',
    'com.microsoft.teams':              'Teams',
    'com.discord':                      'Discord',
    'com.google.android.gm':            'Gmail',
    'com.android.chrome':               'Chrome',
    'com.sec.android.app.sbrowser':     'Samsung Internet',
    'com.google.android.apps.maps':     'Maps',
    'com.waze':                         'Waze',
    'com.openai.chatgpt':               'ChatGPT',
    'com.google.android.apps.bard':     'Gemini',
    'com.google.android.keep':          'Google Keep',
    'com.google.android.apps.recorder': 'Gravador Pixel',
    'com.google.android.GoogleCamera':  'Câmera Pixel',
    'com.google.android.dialer':        'Telefone',
    'com.google.android.deskclock':     'Relógio',
    'com.google.android.apps.fitness':  'Google Fit',
    'com.fitbit.FitbitMobile':          'Fitbit',
    'com.google.android.apps.pixel.agent': 'Pixel Screenshots',
    'com.sec.android.app.myfiles':      'Meus Arquivos',
    'com.samsung.android.messaging':    'Mensagens',
    'com.google.android.apps.messaging':'Mensagens',
    'com.samsung.android.calendar':     'Calendário',
    'com.netflix.mediaclient':          'Netflix',
    'com.amazon.mShop.android.shopping':'Amazon',
    'com.ifood.driver':                 'iFood',
    'br.com.brainweb.ifood':            'iFood',
};

export function friendlyAndroidAppName(pkg) {
    if (!pkg) return '';
    if (KNOWN_ANDROID_APPS[pkg])
        return KNOWN_ANDROID_APPS[pkg];
    const parts = pkg.split('.').filter(p => p && !/^(com|org|net|br|android|app|apps|sec|samsung|google|mobile|prod|production)$/i.test(p));
    const base = parts[parts.length - 1] || pkg.split('.').pop() || pkg;
    return base.charAt(0).toUpperCase() + base.slice(1);
}

// Extrai código 2FA / OTP (4 a 8 dígitos) apenas quando há contexto explícito de verificação/segurança.
export function extractOtpCode(title, body) {
    const text = `${title || ''}\n${body || ''}`.trim();
    if (!text || text.length > 600) return null;

    // Exige contexto explícito de código 2FA/OTP (sem palavras genéricas como "confirma", "login", "entrar", "acesso")
    const kwRe = /\b(c[oó]digo|code|verific\w*|autentica\w*|token|otp|2fa|two[\s-]factor|passcode|pin|one[\s-]time|valida[cç][aã]o)\b/gi;
    const kwPositions = [];
    let km;
    while ((km = kwRe.exec(text)) !== null)
        kwPositions.push(km.index + km[0].length);
    if (!kwPositions.length) return null;

    // Substitui valores monetários, datas, horas e telefones por espaços (preservando índices aproximados)
    const blank = m => ' '.repeat(m.length);
    const cleaned = text
        .replace(/R\$\s*[\d.,]+|\$\s*[\d.,]+/gi, blank)
        .replace(/\b\d{1,2}[/:]\d{2}(?:[/:]\d{2,4})?\b/g, blank)
        .replace(/\+?\d{2,3}[\s-]?\(?\d{2}\)?[\s-]?\d{4,5}-?\d{4}/g, blank);

    const candRe = /(?<!\d)(\d{3}[- ]\d{3}|\d{2}-\d{2}-\d{2}|\d{4,8})(?!\d)/g;
    const candidates = [];
    let cm;
    while ((cm = candRe.exec(cleaned)) !== null) {
        const raw = cm[1];
        const digits = raw.replace(/[- ]/g, '');
        // Ignora anos (2010–2039) e datas YYYYMMDD (ex.: 20240101)
        if (/^20[1-3]\d$/.test(digits)) continue;
        if (/^20[1-3]\d(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(digits)) continue;
        candidates.push({digits, index: cm.index});
    }
    if (!candidates.length) return null;

    // Prefere o primeiro candidato que aparece até 35 caracteres depois de uma palavra-chave OTP
    let best = null;
    let bestDist = Infinity;
    for (const c of candidates) {
        for (const kEnd of kwPositions) {
            const dist = c.index - kEnd;
            if (dist >= -2 && dist <= 35 && dist < bestDist) {
                bestDist = dist;
                best = c.digits;
            }
        }
    }
    if (best) return best;

    // Se nenhum candidato está próximo da keyword e a mensagem parece compra/pedido/fatura, rejeita
    if (/\b(compra|pedido|fatura|boleto|protocolo|valor|parcela|r\$)\b/i.test(text))
        return null;

    return candidates[0].digits;
}

// Filtro conservador de segredos para o Universal Clipboard (não envia senhas/tokens automaticamente)
export function looksLikeSecret(text) {
    const t = (text ?? '').trim();
    if (!t) return true;
    if (t.length > 8192) return true;
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(t)) return true;
    if (/\b(AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/.test(t))
        return true;
    if (/(bearer\s+[A-Za-z0-9._-]{20,}|password\s*[:=]|senha\s*[:=]|api[_-]?key\s*[:=]|secret\s*[:=]|token\s*[:=])/i.test(t))
        return true;

    const isUrl = /^https?:\/\//i.test(t);
    const isPath = t.startsWith('/') || t.startsWith('~/') || t.startsWith('file://');
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t);
    const isFilename = /^[A-Za-z0-9._-]+\.(png|jpe?g|webp|gif|pdf|txt|md|js|ts|py|json|zip|mp4|mp3)$/i.test(t);

    if (!/\s/.test(t) && !isUrl && !isPath && !isEmail && !isFilename) {
        const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^a-zA-Z0-9]/].filter(r => r.test(t)).length;
        // Token longo (hex/base64/chave >= 20 chars com >= 2 classes)
        if (t.length >= 20 && classes >= 2) return true;
        // Senha típica sem espaço (8–64 chars com >= 3 classes, ex.: AbCdEfGh12, Passw0rd, Abc$1234)
        if (t.length >= 8 && t.length <= 64 && classes >= 3) return true;
    }
    return false;
}

export function isLocalSyncthingUrl(raw) {
    const s = (raw ?? '').trim();
    const m = s.match(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?(\/[^\s]*)?$/i);
    if (!m) return false;
    if (m[2] !== undefined) {
        const port = Number(m[2]);
        if (!Number.isInteger(port) || port < 1 || port > 65535)
            return false;
    }
    return true;
}

export function isValidMac(mac) {
    return /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/.test((mac ?? '').trim());
}
