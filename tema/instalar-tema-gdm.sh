#!/usr/bin/env bash
# Instala o tema ShellDeck na TELA DE LOGIN (GDM):
#   --estilo glass-card    (padrão: iOS / HyperOS Cartão de Vidro Líquido v1)
#   --estilo hyperos-float (iOS / HyperOS Flutuante limpo sem caixa)
#   --estilo whitesur      (WhiteSur clássico original)
#   sudo bash instalar-tema-gdm.sh [--estilo glass-card|hyperos-float|whitesur] [--wallpaper ARQUIVO] [--blur N] [--logo ARQUIVO | --logo-simbolo | --logo-padrao] [--sessao-padrao]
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
  glass-card|hyperos-float|whitesur) ;;
  *) echo "Estilo desconhecido: $ESTILO (use glass-card, hyperos-float ou whitesur)"; exit 1 ;;
esac

if [ -z "$BLUR" ]; then
  if [ "$ESTILO" = "whitesur" ]; then BLUR=0; else BLUR=16; fi
fi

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
  glass-card)    EXTRA_CSS="$TMP/hyperos-card.css" ;;
  hyperos-float) EXTRA_CSS="$TMP/hyperos-login.css" ;;
  whitesur)      EXTRA_CSS="" ;;
  *) echo "Estilo desconhecido: $ESTILO (use glass-card, hyperos-float ou whitesur)"; exit 1 ;;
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
  if [ "$ESTILO" != "whitesur" ]; then
    # Escurecimento suave para destacar o vidro/texto sobre o papel de parede
    ARGS+=(-modulate 82,106,100)
  fi
  OUT_BG="$TMP/bg-out.png"
  : > "$OUT_BG"; [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$OUT_BG"
  run_im -- "${WALL}[0]" "${ARGS[@]}" "PNG32:${OUT_BG}"
  mv -f "$OUT_BG" "$TMP/background.png"
  echo "Papel de parede aplicado (blur $BLUR)"
elif [ "$BLUR" -gt 0 ] 2>/dev/null; then
  [ -n "$IM" ] || { echo "Instale o ImageMagick"; exit 1; }
  ARGS=(-blur "0x$BLUR")
  [ "$ESTILO" != "whitesur" ] && ARGS+=(-modulate 82,106,100)
  OUT_BG="$TMP/bg-out.png"
  : > "$OUT_BG"; [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$OUT_BG"
  run_im -- "$TMP/background.png" "${ARGS[@]}" "PNG32:${OUT_BG}"
  mv -f "$OUT_BG" "$TMP/background.png"
  echo "Blur $BLUR aplicado ao papel de parede do tema"
fi

glib-compile-resources --sourcedir="$TMP" --target="$TMP/novo.gresource" "$TMP/gnome-shell-theme.gresource.xml"
# Instalação atômica + restauração de contexto SELinux (evita GDM sem tema em caso de queda no meio)
install -m 644 "$TMP/novo.gresource" "$DEST.new"
mv -f "$DEST.new" "$DEST"
command -v restorecon >/dev/null && restorecon -F "$DEST" 2>/dev/null || true

# logo da tela de login (configuração do GDM)
GDM_D=/etc/dconf/db/gdm.d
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
