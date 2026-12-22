// GET simples que devolve JSON (Soup 3), usado pelo Clima e pelo IP público.
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

let session = null;

export async function getJson(url) {
    session ??= new Soup.Session({timeout: 12, idle_timeout: 30});
    const msg = Soup.Message.new('GET', url);
    const bytes = await new Promise((resolve, reject) => {
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, res) => {
            try {
                resolve(s.send_and_read_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
    if (msg.get_status() !== 200)
        throw new Error(`HTTP ${msg.get_status()}`);
    return JSON.parse(new TextDecoder().decode(bytes.toArray()));
}

export function closeHttp() {
    session?.abort();
    session = null;
}
