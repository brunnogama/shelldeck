// Motor compartilhado de categorização inteligente, agrupamento por conversa
// e resumo natural para a Central de Notificações v2 (Sino + Popup).

const MESSAGES_APP_RE = /\b(?:whatsapp|telegram|signal|discord|slack|teams|messenger|messages|mensagens|gsconnect|kde\s*connect|sms|mail|e-mail|thunderbird|geary|evolution|gmail|outlook|element|matrix|chat)\b/i;
const IMPORTANT_RE = /\b(?:urgente|urgent|cr[ií]tico|critical|alerta|alert|reuni[aã]o|meeting|meet\.google|zoom\.us|teams\.microsoft|c[oó]digo|otp|2fa|verifica[cç][aã]o|seguran[cç]a|security|bateria\s+(?:baixa|cr[ií]tica)|falha|erro\s+cr[ií]tico|chamada|ligando|calling)\b/i;

export const NOTIF_CATEGORIES = [
    ['all', 'Todas'],
    ['important', 'Importantes'],
    ['messages', 'Mensagens'],
    ['system', 'Sistema'],
];

/**
 * Classifica uma notificação em 'important' | 'messages' | 'system'.
 */
export function classifyNotification(app, title, body) {
    const appStr = String(app || '');
    const text = `${title || ''} ${body || ''}`;
    if (IMPORTANT_RE.test(text))
        return 'important';
    if (MESSAGES_APP_RE.test(appStr) || MESSAGES_APP_RE.test(title || ''))
        return 'messages';
    return 'system';
}

/**
 * Extrai a chave de conversa/remetente para agrupar mensagens por thread dentro de cada app.
 * Ex.: title "Maria (Grupo Família)" -> sender "Maria", ou "WhatsApp" + body "João: oi" -> "João".
 */
export function extractConversationSender(app, title, body) {
    const cleanApp = String(app || 'Sistema').trim();
    const cleanTitle = String(title || '').trim();
    const cleanBody = String(body || '').trim();

    if (cleanTitle && cleanTitle.toLowerCase() !== cleanApp.toLowerCase()) {
        // Remove contadores comuns no título como "(3 mensagens)" ou " - 2 novas"
        const stripped = cleanTitle
            .replace(/\s*\(\d+\s+(?:mensage(?:m|ns)|messages?|novas?)\)\s*$/i, '')
            .replace(/\s*[:·-]\s*\d+\s+(?:mensage(?:m|ns)|novas?)\s*$/i, '')
            .trim();
        if (stripped)
            return stripped.slice(0, 64);
    }

    // Fallback: prefixo "Remetente: mensagem" no corpo
    const m = cleanBody.match(/^([A-Za-zÀ-ÿ0-9 ._]{2,32}):\s+/);
    if (m)
        return m[1].trim();

    return cleanApp.slice(0, 64);
}

/**
 * Gera resumo natural para um grupo de notificações.
 * Ex.: "5 mensagens de Maria" ou "3 avisos em Downloads".
 */
export function formatConversationSummary(count, sender, category = 'system') {
    const n = Math.max(1, Number(count) || 1);
    const who = String(sender || '').trim();
    if (category === 'messages') {
        if (n === 1)
            return who || '1 mensagem';
        return who ? `${n} mensagens de ${who}` : `${n} mensagens`;
    }
    if (category === 'important') {
        if (n === 1)
            return who || '1 alerta importante';
        return who ? `${n} alertas de ${who}` : `${n} alertas importantes`;
    }
    if (n === 1)
        return who || '1 aviso';
    return who ? `${n} avisos de ${who}` : `${n} avisos`;
}

/**
 * Calcula quantos minutos faltam até as próximas 09:00 (hoje se antes das 9h, senão amanhã).
 */
export function minutesUntilTomorrow9am() {
    const now = new Date();
    const target = new Date(now.getTime());
    target.setHours(9, 0, 0, 0);
    if (target.getTime() <= now.getTime() + 10 * 60000)
        target.setDate(target.getDate() + 1);
    return Math.max(15, Math.round((target.getTime() - now.getTime()) / 60000));
}

/**
 * Formata rótulo legível para duração de soneca em minutos.
 */
export function formatSnoozeDuration(minutes) {
    const m = Math.max(1, Math.round(Number(minutes) || 15));
    if (m >= 60) {
        const h = Math.round(m / 60);
        return h === 1 ? '1 hora' : `${h} horas`;
    }
    return `${m} min`;
}
