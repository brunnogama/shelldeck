// Contas Online (GNOME Online Accounts) com e-mail habilitado.
import Gio from 'gi://Gio';
import Goa from 'gi://Goa?version=1.0';

Gio._promisify(Goa.Client, 'new', 'new_finish');
Gio._promisify(Goa.Account.prototype, 'call_ensure_credentials',
    'call_ensure_credentials_finish');
Gio._promisify(Goa.OAuth2Based.prototype, 'call_get_access_token',
    'call_get_access_token_finish');
Gio._promisify(Goa.PasswordBased.prototype, 'call_get_password',
    'call_get_password_finish');

export async function getClient() {
    return Goa.Client.new(null);
}

/** Contas com e-mail ativo: [{id, label, provider, email, obj}] */
export function mailAccounts(client, disabledIds = []) {
    const out = [];
    for (const obj of client.get_accounts()) {
        const account = obj.get_account();
        const mail = obj.get_mail();
        if (!mail || account.mail_disabled)
            continue;
        if (disabledIds.includes(account.id))
            continue;
        out.push({
            id: account.id,
            label: account.presentation_identity || account.identity,
            provider: account.provider_name,
            providerType: account.provider_type,
            email: mail.email_address || account.presentation_identity,
            obj,
        });
    }
    return out;
}

/** Dados de conexão IMAP + credenciais atualizadas. */
export async function imapSettings(obj) {
    const account = obj.get_account();
    const mail = obj.get_mail();
    await account.call_ensure_credentials(null);

    const host = mail.imap_host;
    if (!host)
        throw new Error('Conta sem servidor IMAP');

    // porta: SSL implícito = 993; STARTTLS não é suportado por este cliente
    if (!mail.imap_use_ssl && mail.imap_use_tls)
        throw new Error('IMAP com STARTTLS ainda não suportado');
    const port = mail.imap_use_ssl ? 993 : 143;
    if (!mail.imap_use_ssl)
        throw new Error('IMAP sem criptografia não é suportado');

    const user = mail.imap_user_name || mail.email_address;
    const oauth2 = obj.get_oauth2_based();
    if (oauth2) {
        const [token] = await oauth2.call_get_access_token(null);
        return {host, port, auth: {type: 'oauth2', user, token},
            acceptBadCert: mail.imap_accept_ssl_errors};
    }
    const pw = obj.get_password_based();
    if (pw) {
        const [password] = await pw.call_get_password('imap-password', null);
        return {host, port, auth: {type: 'password', user, password},
            acceptBadCert: mail.imap_accept_ssl_errors};
    }
    throw new Error('Tipo de autenticação não suportado');
}
