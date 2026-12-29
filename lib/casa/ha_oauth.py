#!/usr/bin/env python3
"""
Fluxo OAuth2 nativo do Home Assistant / Nabu Casa para o applet Casa do ShellDeck.
Abre o navegador no endereço informado (ex.: https://xxxx.ui.nabu.casa),
recebe o callback em 127.0.0.1, troca o código por access_token + refresh_token
e salva em ~/.config/meny/casa.json (modo 600).
"""
import html
import http.server
import json
import os
import secrets
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

CONFIG_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "meny")
CONFIG_FILE = os.path.join(CONFIG_DIR, "casa.json")

SUCCESS_HTML = """<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>ShellDeck · Casa</title>
<style>
  body { font-family: system-ui, sans-serif; background: #14161e; color: #f5f5f7;
         display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
  .card { background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.14);
          border-radius: 20px; padding: 32px 38px; text-align: center; max-width: 420px; }
  h1 { font-size: 20px; margin: 0 0 10px; color: #30d158; }
  p { font-size: 14px; color: rgba(255,255,255,0.75); margin: 0; line-height: 1.5; }
</style></head>
<body><div class="card">
  <h1>Conectado ao ShellDeck!</h1>
  <p>Sua conta do Home Assistant / Nabu Casa foi autorizada com sucesso.<br>Você já pode fechar esta aba.</p>
</div></body></html>
"""

ERROR_HTML = """<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>ShellDeck · Casa</title>
<style>
  body { font-family: system-ui, sans-serif; background: #14161e; color: #f5f5f7;
         display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
  .card { background: rgba(255,255,255,0.06); border: 1px solid rgba(255,69,58,0.45);
          border-radius: 20px; padding: 32px 38px; text-align: center; max-width: 420px; }
  h1 { font-size: 20px; margin: 0 0 10px; color: #ff453a; }
  p { font-size: 14px; color: rgba(255,255,255,0.75); margin: 0; }
</style></head>
<body><div class="card">
  <h1>Autorização não concluída</h1>
  <p>%s</p>
</div></body></html>
"""


def normalize_url(raw: str) -> str:
    u = (raw or "").strip()
    if not u:
        return ""
    if not u.startswith(("http://", "https://")):
        # Nabu Casa ou domínios públicos usam https; IPs locais/homeassistant.local usam http
        if ".nabu.casa" in u or ("." in u and not u[0].isdigit() and ".local" not in u):
            u = "https://" + u
        else:
            u = "http://" + u
    p = urllib.parse.urlsplit(u)
    if not p.netloc:
        return ""
    # Mantém somente esquema + host[:porta], descartando /home/overview, /lovelace/0, etc.
    return f"{p.scheme}://{p.netloc}".rstrip("/")


def save_config_atomic(data: dict):
    os.makedirs(CONFIG_DIR, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=CONFIG_DIR, prefix=".casa-")
    try:
        os.chmod(tmp, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        os.replace(tmp, CONFIG_FILE)
        os.chmod(CONFIG_FILE, 0o600)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def exchange_code(base_url: str, client_id: str, code: str) -> dict:
    body = urllib.parse.urlencode({
        "grant_type": "authorization_code",
        "code": code,
        "client_id": client_id,
    }).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url}/auth/token",
        data=body,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    if len(sys.argv) < 2:
        print("Informe o endereço do Home Assistant / Nabu Casa", file=sys.stderr)
        sys.exit(2)

    base_url = normalize_url(sys.argv[1])
    if not base_url:
        print("Endereço inválido", file=sys.stderr)
        sys.exit(2)

    state = secrets.token_urlsafe(16)
    result = {"ok": False, "error": "Tempo esgotado aguardando login no navegador"}
    done_ev = threading.Event()

    class CallbackHandler(http.server.BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            try:
                self.connection.settimeout(15.0)
            except OSError:
                pass

        def log_message(self, _fmt, *_args):
            pass

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path in ("/", ""):
                meta = (f'<!doctype html><html><head><link rel="redirect_uri" href="{redirect_uri}"></head>'
                        '<body>ShellDeck Home Assistant OAuth</body></html>').encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(meta)))
                self.end_headers()
                self.wfile.write(meta)
                return
            if parsed.path != "/callback":
                self.send_response(404)
                self.end_headers()
                return
            qs = urllib.parse.parse_qs(parsed.query)
            code = (qs.get("code") or [""])[0]
            got_state = (qs.get("state") or [""])[0]
            err = (qs.get("error") or [""])[0]

            if got_state != state:
                msg = "Estado OAuth inválido (requisição ignorada)."
                body = (ERROR_HTML % html.escape(msg)).encode("utf-8")
                self.send_response(400)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if err or not code:
                msg = err or "Código de autorização inválido"
                result["error"] = msg
                body = (ERROR_HTML % html.escape(msg)).encode("utf-8")
                self.send_response(400)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                done_ev.set()
                return

            try:
                tok = exchange_code(base_url, client_id, code)
                access_token = tok.get("access_token", "").strip()
                refresh_token = tok.get("refresh_token", "").strip()
                expires_in = int(tok.get("expires_in") or 1800)
                if not access_token:
                    raise RuntimeError("Home Assistant não retornou access_token")
                save_config_atomic({
                    "url": base_url,
                    "token": access_token,
                    "refresh_token": refresh_token,
                    "client_id": client_id,
                    "expires_at": int(time.time()) + expires_in,
                    "auth_type": "oauth",
                })
                result["ok"] = True
                result["error"] = ""
                body = SUCCESS_HTML.encode("utf-8")
                self.send_response(200)
            except Exception as e:
                result["error"] = str(e)
                body = (ERROR_HTML % html.escape(str(e))).encode("utf-8")
                self.send_response(500)

            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            done_ev.set()

    class ThreadingOAuthServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
        allow_reuse_address = True
        daemon_threads = True

    httpd = ThreadingOAuthServer(("127.0.0.1", 0), CallbackHandler)
    port = httpd.server_address[1]
    client_id = f"http://127.0.0.1:{port}/"
    redirect_uri = f"http://127.0.0.1:{port}/callback"

    auth_url = (
        f"{base_url}/auth/authorize?"
        + urllib.parse.urlencode({
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "state": state,
        })
    )

    srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    srv_thread.start()

    try:
        subprocess.Popen(["xdg-open", auth_url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as e:
        httpd.shutdown()
        print(f"Não foi possível abrir o navegador: {e}", file=sys.stderr)
        sys.exit(1)

    done_ev.wait(timeout=180)
    httpd.shutdown()
    httpd.server_close()

    if not result["ok"]:
        print(result["error"], file=sys.stderr)
        sys.exit(1)

    print(json.dumps({"ok": True, "url": base_url}))


if __name__ == "__main__":
    main()
