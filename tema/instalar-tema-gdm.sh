#!/usr/bin/env bash
# Instala o tema ShellDeck na TELA DE LOGIN (GDM):
#   --estilo depth-seamless (Seamless Desktop: relógio dinâmico com profundidade + avatar e senha)
#   --estilo glass-card     (iOS / HyperOS Cartão de Vidro Líquido v1)
#   --estilo hyperos-float  (iOS / HyperOS Flutuante limpo sem caixa)
#   --estilo whitesur       (WhiteSur clássico original)
#   sudo bash instalar-tema-gdm.sh [--estilo depth-seamless|glass-card|hyperos-float|whitesur] [--wallpaper ARQUIVO] [--blur N] [--logo ARQUIVO | --logo-simbolo | --logo-padrao] [--sessao-padrao]
set -eu
[ "$EUID" -eq 0 ] || { echo "Rode com sudo: sudo bash $0"; exit 1; }
DIR=$(dirname "$(readlink -f "$0")")
DEST=/usr/share/gnome-shell/gnome-shell-theme.gresource
BKP="$DEST.meny-original"
command -v glib-compile-resources >/dev/null || { echo "Instale glib2-devel (glib-compile-resources)"; exit 1; }
IM=$(command -v magick || command -v convert || true)

ESTILO="glass-card"; WALL=""; BLUR=""; LOGO=""; LOGOMODE=""; SESSAO=0
while [ $# -gt 0 ]; do
  case "$1" in
    --estilo) [ $# -ge 2 ] || { echo "Faltou o valor de --estilo"; exit 1; }; ESTILO="$2"; shift 2;;
    --wallpaper) [ $# -ge 2 ] || { echo "Faltou o valor de --wallpaper"; exit 1; }; WALL="$2"; shift 2;;
    --blur) [ $# -ge 2 ] || { echo "Faltou o valor de --blur"; exit 1; }; BLUR="$2"; shift 2;;
    --logo) [ $# -ge 2 ] || { echo "Faltou o valor de --logo"; exit 1; }; LOGO="$2"; LOGOMODE=arquivo; shift 2;;
    --logo-simbolo) LOGOMODE=simbolo; shift;;
    --logo-padrao) LOGOMODE=padrao; shift;;
    --sessao-padrao) SESSAO=1; shift;;
    *) echo "opção desconhecida: $1"; exit 1;;
  esac
done

# Compatibilidade com valor legado 'hyperos' + validação imediata antes de qualquer backup
[ "$ESTILO" = "hyperos" ] && ESTILO="glass-card"
case "$ESTILO" in
  depth-seamless|glass-card|hyperos-float|whitesur) ;;
  *) echo "Estilo desconhecido: $ESTILO (use depth-seamless, glass-card, hyperos-float ou whitesur)"; exit 1 ;;
esac

if [ -z "$BLUR" ]; then
  if [ "$ESTILO" = "whitesur" ] || [ "$ESTILO" = "depth-seamless" ]; then BLUR=0; else BLUR=16; fi
fi
case "$BLUR" in
  ''|*[!0-9]*|????*) echo "Valor de --blur inválido: $BLUR (use inteiro entre 0 e 40)"; exit 1 ;;
esac
[ "$BLUR" -gt 40 ] && BLUR=40

# Backup versionado pelo pacote gnome-shell (evita restaurar gresource antigo após upgrade do sistema)
SHELL_VER=$(rpm -q --qf '%{VERSION}-%{RELEASE}' gnome-shell 2>/dev/null || echo "unknown")
BKP_VER="$DEST.meny-original.$SHELL_VER"
if [ ! -e "$BKP_VER" ]; then
  # Só faz backup se o arquivo atual for o original do pacote RPM (ou ainda não existir nenhum backup)
  IS_ORIG=0
  if command -v rpm >/dev/null && ! rpm -V gnome-shell 2>/dev/null | grep -Fq "$DEST"; then
    IS_ORIG=1
  elif [ ! -e "$BKP" ]; then
    IS_ORIG=1
  fi
  if [ "$IS_ORIG" = 1 ]; then
    cp -a "$DEST" "$BKP_VER"
    ln -sfn "$(basename "$BKP_VER")" "$BKP"
    echo "Backup ($SHELL_VER): $BKP_VER"
  fi
fi
BKP_SRC="$BKP"
[ -e "$BKP_VER" ] && BKP_SRC="$BKP_VER"

CALLER_UID="${PKEXEC_UID:-${SUDO_UID:-}}"
CALLER_USER=""
if [ -n "$CALLER_UID" ]; then
  CALLER_USER=$(getent passwd "$CALLER_UID" | cut -d: -f1 || true)
fi

run_im() {
  if [ -n "$CALLER_USER" ]; then
    sudo -u "$CALLER_USER" -- "$IM" -limit memory 512MiB -limit disk 1GiB "$@"
  else
    "$IM" -limit memory 512MiB -limit disk 1GiB "$@"
  fi
}

# Nos estilos iOS/HyperOS, se nenhum wallpaper foi passado, herda automaticamente o papel de parede atual do Desktop
if [ -z "$WALL" ] && [ "$ESTILO" != "whitesur" ] && [ -n "$CALLER_USER" ]; then
  RAW_URI=$(sudo -u "$CALLER_USER" gsettings get org.gnome.desktop.background picture-uri-dark 2>/dev/null || true)
  RAW_URI=${RAW_URI#\'}; RAW_URI=${RAW_URI%\'}
  if [ -z "$RAW_URI" ]; then
    RAW_URI=$(sudo -u "$CALLER_USER" gsettings get org.gnome.desktop.background picture-uri 2>/dev/null || true)
    RAW_URI=${RAW_URI#\'}; RAW_URI=${RAW_URI%\'}
  fi
  if [ -n "$RAW_URI" ]; then
    CAND=$(python3 -c 'import sys, urllib.parse; u=sys.argv[1]; print(urllib.parse.unquote(u[7:]) if u.startswith("file://") else u)' "$RAW_URI" 2>/dev/null || true)
    if [ -n "$CAND" ] && [ -f "$CAND" ]; then
      WALL="$CAND"
      echo "Usando papel de parede atual do Desktop: $WALL"
    fi
  fi
fi

if [ "$SESSAO" = 1 ] && [ -n "$CALLER_USER" ]; then
  UH=$(getent passwd "$CALLER_USER" | cut -d: -f6)
  T="$UH/.local/share/themes/Meny-Padrao/gnome-shell"
  sudo -u "$CALLER_USER" mkdir -p "$T"
  while IFS= read -r r; do
    [ -n "$r" ] || continue
    rel=${r#/org/gnome/shell/theme/}
    sudo -u "$CALLER_USER" mkdir -p "$T/$(dirname "$rel")"
    gresource extract "$BKP_SRC" "$r" | sudo -u "$CALLER_USER" tee "$T/$rel" >/dev/null
  done < <(gresource list "$BKP_SRC")
  sudo -u "$CALLER_USER" cp "$T/gnome-shell-dark.css" "$T/gnome-shell.css" 2>/dev/null || true
  echo "Tema de sessão 'Meny-Padrao' criado em $T"
fi

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
chmod 755 "$TMP"
cp "$DIR"/gdm/* "$TMP"/

# Aplica o CSS extra conforme o estilo escolhido (whitesur mantém o tema WhiteSur puro original)
EXTRA_CSS=""
case "$ESTILO" in
  depth-seamless) EXTRA_CSS="$TMP/depth-seamless.css" ;;
  glass-card)     EXTRA_CSS="$TMP/hyperos-card.css" ;;
  hyperos-float)  EXTRA_CSS="$TMP/hyperos-login.css" ;;
  whitesur)       EXTRA_CSS="" ;;
  *) echo "Estilo desconhecido: $ESTILO (use depth-seamless, glass-card, hyperos-float ou whitesur)"; exit 1 ;;
esac

if [ -n "$EXTRA_CSS" ] && [ -f "$EXTRA_CSS" ]; then
  printf '\n' >> "$TMP/gnome-shell-dark.css"
  cat "$EXTRA_CSS" >> "$TMP/gnome-shell-dark.css"
  printf '\n' >> "$TMP/gnome-shell-light.css"
  cat "$EXTRA_CSS" >> "$TMP/gnome-shell-light.css"
  echo "Estilo GDM '$ESTILO' aplicado ao tema"
else
  echo "Estilo GDM 'whitesur' (clássico original) aplicado ao tema"
fi

# papel de parede (com blur opcional), assado na imagem (ImageMagick roda sem privilégios de root)
if [ -n "$WALL" ]; then
  [ -n "$IM" ] || { echo "Instale o ImageMagick"; exit 1; }
  WALL=$(realpath -e -- "$WALL") || { echo "Não consigo ler $WALL"; exit 1; }
  [ -f "$WALL" ] && [ -r "$WALL" ] || { echo "Não consigo ler $WALL"; exit 1; }
  ARGS=(-resize '3440x1600>')
  [ "$BLUR" -gt 0 ] 2>/dev/null && ARGS+=(-blur "0x$BLUR")
  if [ "$ESTILO" != "whitesur" ] && [ "$ESTILO" != "depth-seamless" ]; then
    # Escurecimento suave para destacar o vidro/texto sobre o papel de parede
    ARGS+=(-modulate 82,106,100)
  fi
  OUT_BG="$TMP/bg-out.png"
  : > "$OUT_BG"; [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$OUT_BG"
  run_im -- "${WALL}[0]" "${ARGS[@]}" "PNG32:${OUT_BG}"
  mv -f "$OUT_BG" "$TMP/background.png"
  chmod 644 "$TMP/background.png"
  echo "Papel de parede aplicado (blur $BLUR)"
elif [ "$BLUR" -gt 0 ] 2>/dev/null; then
  [ -n "$IM" ] || { echo "Instale o ImageMagick"; exit 1; }
  ARGS=(-blur "0x$BLUR")
  [ "$ESTILO" != "whitesur" ] && [ "$ESTILO" != "depth-seamless" ] && ARGS+=(-modulate 82,106,100)
  OUT_BG="$TMP/bg-out.png"
  : > "$OUT_BG"; [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$OUT_BG"
  run_im -- "$TMP/background.png" "${ARGS[@]}" "PNG32:${OUT_BG}"
  mv -f "$OUT_BG" "$TMP/background.png"
  chmod 644 "$TMP/background.png"
  echo "Blur $BLUR aplicado ao papel de parede do tema"
fi

glib-compile-resources --sourcedir="$TMP" --target="$TMP/novo.gresource" "$TMP/gnome-shell-theme.gresource.xml"
# Instalação atômica + restauração de contexto SELinux (evita GDM sem tema em caso de queda no meio)
install -m 644 "$TMP/novo.gresource" "$DEST.new"
mv -f "$DEST.new" "$DEST"
command -v restorecon >/dev/null && restorecon -F "$DEST" 2>/dev/null || true

# Extensão exclusiva do GDM para o estilo Seamless Desktop (relógio com profundidade + avatar/senha lado a lado)
GDM_D=/etc/dconf/db/gdm.d
GDM_EXT_DEST=/usr/share/gnome-shell/extensions/shelldeck-gdm@brunogama
GDM_DATA_DEST=/usr/share/shelldeck-gdm
if [ "$ESTILO" = "depth-seamless" ]; then
  install -d -m 755 "$GDM_EXT_DEST" "$GDM_DATA_DEST" "$GDM_D"
  install -m 644 "$DIR/gdm-extension/metadata.json" "$GDM_EXT_DEST/metadata.json"
  install -m 644 "$DIR/gdm-extension/extension.js" "$GDM_EXT_DEST/extension.js"
  install -m 644 "$DIR/gdm-extension/stylesheet.css" "$GDM_EXT_DEST/stylesheet.css"
  install -m 644 "$TMP/background.png" "$GDM_DATA_DEST/wallpaper.png"
  rm -f "$GDM_DATA_DEST"/mask*.png "$GDM_DATA_DEST/config.json"

  # Exporta posição do relógio, stretch e máscaras de profundidade do usuário (lendo como CALLER_USER)
  EXPORT_DIR="$TMP/gdm-export"
  install -d -m 755 "$EXPORT_DIR"
  [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$EXPORT_DIR"
  if [ -n "$CALLER_USER" ]; then
    SCHEMADIR="$DIR/../schemas"
    sudo -H -u "$CALLER_USER" python3 - "$WALL" "$SCHEMADIR" "$EXPORT_DIR" <<'PYEOF' || echo "Aviso: falha ao exportar metadados do relógio; usando padrão."
import ast, hashlib, json, os, pwd, shutil, subprocess, sys

wall, schemadir, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
home = pwd.getpwuid(os.getuid()).pw_dir
cache_dir = os.path.join(home, ".cache", "shelldeck", "depth-masks")

def gget(key, default):
    try:
        r = subprocess.run(
            ["gsettings", "--schemadir", schemadir, "get", "org.gnome.shell.extensions.meny", key],
            capture_output=True, text=True, timeout=3
        )
        if r.returncode == 0:
            v = r.stdout.strip()
            if (v.startswith("'") and v.endswith("'")) or (v.startswith('"') and v.endswith('"')):
                try:
                    return str(ast.literal_eval(v))
                except Exception:
                    return v[1:-1]
            return v
    except Exception:
        pass
    return default

try:
    stretch = int(gget("desktop-clock-depth-stretch", "175"))
except Exception:
    stretch = 175
engine = gget("desktop-clock-depth-engine", "auto")
custom_mask = gget("desktop-clock-depth-custom-mask", "").strip()
custom_pos_raw = gget("desktop-clock-custom-positions", "{}")
try:
    custom_pos = json.loads(custom_pos_raw)
except Exception:
    custom_pos = {}

placement = None
if wall and isinstance(custom_pos, dict) and wall in custom_pos and isinstance(custom_pos[wall], dict):
    placement = custom_pos[wall]

masks = {}
if custom_mask and os.path.isfile(custom_mask):
    shutil.copy2(custom_mask, os.path.join(out_dir, "mask.png"))
    masks["default"] = "mask.png"
elif wall and os.path.isfile(wall) and os.path.isdir(cache_dir):
    mtime = str(int(os.path.getmtime(wall)))
    best_default = None
    best_mtime = -1
    for fname in os.listdir(cache_dir):
        if not fname.endswith(".png.json"):
            continue
        jpath = os.path.join(cache_dir, fname)
        try:
            with open(jpath, "r", encoding="utf-8") as f:
                meta = json.load(f)
        except Exception:
            continue
        if not meta.get("ok") or not meta.get("hasSubject"):
            continue
        mw, mh = int(meta.get("width") or 0), int(meta.get("height") or 0)
        if mw < 200 or mh < 200:
            continue
        key = f"{wall}|{mtime}|{mw}x{mh}|{engine}|s{stretch}|v6"
        h = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
        if fname != f"{h}.png.json":
            continue
        png_src = os.path.join(cache_dir, f"{h}.png")
        if not os.path.isfile(png_src):
            continue
        res_key = f"{mw}x{mh}"
        dst_name = f"mask-{res_key}.png"
        shutil.copy2(png_src, os.path.join(out_dir, dst_name))
        masks[res_key] = dst_name
        jm = os.path.getmtime(png_src)
        if jm > best_mtime:
            best_mtime = jm
            best_default = (dst_name, meta.get("placement"))
    if best_default:
        shutil.copy2(os.path.join(out_dir, best_default[0]), os.path.join(out_dir, "mask.png"))
        masks["default"] = "mask.png"
        if not placement and isinstance(best_default[1], dict):
            placement = best_default[1]

cfg = {
    "stretchPct": max(100, min(240, stretch)),
    "placement": placement or {"cx": 0.5, "topY": 0.14, "scale": 1.0, "bgLum": 95},
    "masks": masks,
}
with open(os.path.join(out_dir, "config.json"), "w", encoding="utf-8") as f:
    json.dump(cfg, f)
PYEOF
  fi
  chown root:root "$EXPORT_DIR"
  chmod 700 "$EXPORT_DIR"
  # Valida assinatura PNG e recusa symlinks antes de copiar para /usr/share/shelldeck-gdm como root
  for f in "$EXPORT_DIR"/mask*.png; do
    if [ ! -L "$f" ] && [ -f "$f" ]; then
      DIMS=$(python3 -c 'import struct,sys
d=open(sys.argv[1],"rb").read(24)
if len(d)==24 and d[:8]==b"\x89PNG\r\n\x1a\n" and d[12:16]==b"IHDR":
    w,h=struct.unpack(">II",d[16:24])
    if 1<=w<=16384 and 1<=h<=16384: print(f"{w} {h}")
' "$f" 2>/dev/null || true)
      if [ -n "$DIMS" ]; then
        SRC_MASK="$f"
        if [ "$BLUR" -gt 0 ] && [ -n "$IM" ] && [ -f "$TMP/background.png" ]; then
          MW=${DIMS%% *}
          MH=${DIMS##* }
          IN_MASK="$TMP/mask-in.png"
          OUT_MASK="$TMP/mask-out.png"
          cp -f "$f" "$IN_MASK"
          chmod 644 "$IN_MASK" "$TMP/background.png"
          rm -f "$OUT_MASK"
          : > "$OUT_MASK"; [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$OUT_MASK"
          # Reaproveita os pixels já desfocados do background.png preservando o recorte (canal alfa) da máscara,
          # mantendo o relógio 100% nítido enquanto fundo + primeiro plano ficam com blur uniforme.
          if run_im "$TMP/background.png" -resize "${MW}x${MH}^" -gravity center -extent "${MW}x${MH}" \
               -alpha off \( "$IN_MASK" -alpha extract \) -compose CopyOpacity -composite "PNG32:${OUT_MASK}" 2>/dev/null && \
             [ ! -L "$OUT_MASK" ] && [ -f "$OUT_MASK" ] && \
             python3 -c 'import sys; d=open(sys.argv[1],"rb").read(8); sys.exit(0 if d==b"\x89PNG\r\n\x1a\n" else 1)' "$OUT_MASK" 2>/dev/null; then
            SRC_MASK="$OUT_MASK"
          fi
          rm -f "$IN_MASK"
        fi
        install -m 644 "$SRC_MASK" "$GDM_DATA_DEST/$(basename "$f")"
        rm -f "$TMP/mask-out.png"
      fi
    fi
  done
  if [ ! -L "$EXPORT_DIR/config.json" ] && [ -f "$EXPORT_DIR/config.json" ] && \
     python3 -c 'import json,sys; json.load(open(sys.argv[1],encoding="utf-8"))' "$EXPORT_DIR/config.json" 2>/dev/null; then
    install -m 644 "$EXPORT_DIR/config.json" "$GDM_DATA_DEST/config.json"
  else
    printf '{"stretchPct":175,"placement":{"cx":0.5,"topY":0.14,"scale":1.0,"bgLum":95},"masks":{}}\n' > "$GDM_DATA_DEST/config.json"
    chmod 644 "$GDM_DATA_DEST/config.json"
  fi
  printf "[org/gnome/shell]\ndisable-user-extensions=false\nenabled-extensions=['shelldeck-gdm@brunogama']\n" > "$GDM_D/95-shelldeck-gdm"
  chmod 644 "$GDM_D/95-shelldeck-gdm"
  # Diretório gravável apenas pelo usuário da sessão e legível pelo GDM para pílulas (clima, e-mails, agenda)
  GDM_STATUS_DIR=/var/cache/shelldeck-gdm
  install -d -m 755 "$GDM_STATUS_DIR"
  if [ -n "$CALLER_USER" ]; then
    chown "$CALLER_USER":root "$GDM_STATUS_DIR"
    UH_CALLER=$(getent passwd "$CALLER_USER" | cut -d: -f6 || true)
    if [ -n "$UH_CALLER" ] && [ -f "$UH_CALLER/.cache/shelldeck/weather-last.json" ] && [ ! -L "$UH_CALLER/.cache/shelldeck/weather-last.json" ]; then
      sudo -u "$CALLER_USER" python3 -c '
import json, os, sys
src, dst = sys.argv[1], sys.argv[2]
try:
    w = json.load(open(src, encoding="utf-8"))
    if isinstance(w, dict) and isinstance(w.get("temp"), (int, float)):
        cur = {}
        if os.path.isfile(dst):
            try: cur = json.load(open(dst, encoding="utf-8"))
            except Exception: cur = {}
        cur["weather"] = {"temp": w["temp"], "desc": str(w.get("desc", ""))[:32], "icon": str(w.get("icon", "weather-few-clouds-symbolic")), "ts": w.get("ts", 0)}
        tmp = dst + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cur, f)
        os.chmod(tmp, 0o644)
        os.replace(tmp, dst)
except Exception:
    pass
' "$UH_CALLER/.cache/shelldeck/weather-last.json" "$GDM_STATUS_DIR/status.json" 2>/dev/null || true
    fi
  fi
  command -v restorecon >/dev/null && restorecon -RF "$GDM_EXT_DEST" "$GDM_DATA_DEST" "$GDM_STATUS_DIR" "$GDM_D/95-shelldeck-gdm" 2>/dev/null || true
  dconf update
  echo "Extensão GDM Seamless Depth Clock instalada em $GDM_EXT_DEST"
else
  if [ -e "$GDM_D/95-shelldeck-gdm" ] || [ -d "$GDM_EXT_DEST" ] || [ -d "$GDM_DATA_DEST" ] || [ -d /var/cache/shelldeck-gdm ]; then
    rm -rf "$GDM_D/95-shelldeck-gdm" "$GDM_EXT_DEST" "$GDM_DATA_DEST" /var/cache/shelldeck-gdm
    dconf update
  fi
fi

# logo da tela de login (configuração do GDM)
case "$LOGOMODE" in
  arquivo)
    [ -n "$IM" ] || { echo "Instale o ImageMagick"; exit 1; }
    LOGO=$(realpath -e -- "$LOGO") || { echo "Não consigo ler $LOGO"; exit 1; }
    [ -f "$LOGO" ] && [ -r "$LOGO" ] || { echo "Não consigo ler $LOGO"; exit 1; }
    OUT_LOGO="$TMP/logo-out.png"
    : > "$OUT_LOGO"; [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$OUT_LOGO"
    # o fundo transparente precisa ser declarado ANTES de ler a imagem (senão SVG/PNG ficam com fundo branco)
    run_im -background none -density 300 -- "${LOGO}[0]" -alpha set -resize 'x44>' "PNG32:${OUT_LOGO}"
    install -m 644 "$OUT_LOGO" /usr/share/pixmaps/meny-gdm-logo.png ;;
  simbolo)
    [ -n "$IM" ] || { echo "Instale o ImageMagick"; exit 1; }
    OUT_LOGO="$TMP/logo-out.png"
    : > "$OUT_LOGO"; [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$OUT_LOGO"
    run_im -background none -density 600 -- "$DIR/../assets/fedora-logo-symbolic.svg" -alpha set -fill white -colorize 100 -resize x36 "PNG32:${OUT_LOGO}"
    install -m 644 "$OUT_LOGO" /usr/share/pixmaps/meny-gdm-logo.png ;;
  padrao)
    rm -f "$GDM_D/90-meny-logo" /usr/share/pixmaps/meny-gdm-logo.png; dconf update; echo "Logo padrão restaurado" ;;
esac
if [ "$LOGOMODE" = arquivo ] || [ "$LOGOMODE" = simbolo ]; then
  mkdir -p "$GDM_D"
  printf "[org/gnome/login-screen]\nlogo='/usr/share/pixmaps/meny-gdm-logo.png'\n" > "$GDM_D/90-meny-logo"
  dconf update
  echo "Logo da tela de login atualizado"
fi

echo "Tema GDM ($ESTILO) instalado com sucesso. Reinicie para ver na tela de login."
echo "Para desfazer: sudo bash $DIR/desinstalar-tema-gdm.sh"
