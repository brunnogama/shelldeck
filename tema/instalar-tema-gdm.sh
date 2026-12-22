#!/usr/bin/env bash
# Instala o tema WhiteSur na TELA DE LOGIN (GDM) e, se pedido, troca papel de parede, logo e aplica blur.
#   sudo bash instalar-tema-gdm.sh [--wallpaper ARQUIVO] [--blur N] [--logo ARQUIVO | --logo-simbolo | --logo-padrao] [--sessao-padrao]
# - Faz backup do gresource original em <arquivo>.meny-original (só na primeira vez).
# - O mesmo arquivo é o tema padrão do GNOME Shell: a sessão também ficaria WhiteSur.
#   Com --sessao-padrao cria o tema de usuário "Meny-Padrao" (selecione em User Themes).
set -eu
[ "$EUID" -eq 0 ] || { echo "Rode com sudo: sudo bash $0"; exit 1; }
DIR=$(dirname "$(readlink -f "$0")")
DEST=/usr/share/gnome-shell/gnome-shell-theme.gresource
BKP="$DEST.meny-original"
command -v glib-compile-resources >/dev/null || { echo "Instale glib2-devel (glib-compile-resources)"; exit 1; }
IM=$(command -v magick || command -v convert || true)

WALL=""; BLUR=0; LOGO=""; LOGOMODE=""; SESSAO=0
while [ $# -gt 0 ]; do
  case "$1" in
    --wallpaper) WALL="$2"; shift 2;;
    --blur) BLUR="$2"; shift 2;;
    --logo) LOGO="$2"; LOGOMODE=arquivo; shift 2;;
    --logo-simbolo) LOGOMODE=simbolo; shift;;
    --logo-padrao) LOGOMODE=padrao; shift;;
    --sessao-padrao) SESSAO=1; shift;;
    *) echo "opção desconhecida: $1"; exit 1;;
  esac
done

[ -e "$BKP" ] || { cp -a "$DEST" "$BKP"; echo "Backup: $BKP"; }

CALLER_UID="${PKEXEC_UID:-${SUDO_UID:-}}"
CALLER_USER=""
if [ -n "$CALLER_UID" ]; then
  CALLER_USER=$(getent passwd "$CALLER_UID" | cut -d: -f1 || true)
fi

run_im() {
  if [ -n "$CALLER_USER" ]; then
    sudo -u "$CALLER_USER" -- "$IM" "$@"
  else
    "$IM" "$@"
  fi
}

if [ "$SESSAO" = 1 ] && [ -n "$CALLER_USER" ]; then
  UH=$(getent passwd "$CALLER_USER" | cut -d: -f6)
  T="$UH/.local/share/themes/Meny-Padrao/gnome-shell"
  sudo -u "$CALLER_USER" mkdir -p "$T"
  while IFS= read -r r; do
    [ -n "$r" ] || continue
    rel=${r#/org/gnome/shell/theme/}
    sudo -u "$CALLER_USER" mkdir -p "$T/$(dirname "$rel")"
    gresource extract "$BKP" "$r" | sudo -u "$CALLER_USER" tee "$T/$rel" >/dev/null
  done < <(gresource list "$BKP")
  sudo -u "$CALLER_USER" cp "$T/gnome-shell-dark.css" "$T/gnome-shell.css" 2>/dev/null || true
  echo "Tema de sessão 'Meny-Padrao' criado em $T"
fi

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
chmod 755 "$TMP"
cp "$DIR"/gdm/* "$TMP"/

# papel de parede (com blur opcional), assado na imagem (ImageMagick roda sem privilégios de root)
if [ -n "$WALL" ]; then
  [ -n "$IM" ] || { echo "Instale o ImageMagick"; exit 1; }
  WALL=$(realpath -e -- "$WALL") || { echo "Não consigo ler $WALL"; exit 1; }
  [ -f "$WALL" ] && [ -r "$WALL" ] || { echo "Não consigo ler $WALL"; exit 1; }
  ARGS=(-resize '2560x1600>')
  [ "$BLUR" -gt 0 ] 2>/dev/null && ARGS+=(-blur "0x$BLUR")
  OUT_BG="$TMP/bg-out.png"
  : > "$OUT_BG"; [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$OUT_BG"
  run_im -- "${WALL}[0]" "${ARGS[@]}" "PNG32:${OUT_BG}"
  mv -f "$OUT_BG" "$TMP/background.png"
  echo "Papel de parede aplicado (blur $BLUR)"
elif [ "$BLUR" -gt 0 ] 2>/dev/null; then
  [ -n "$IM" ] || { echo "Instale o ImageMagick"; exit 1; }
  OUT_BG="$TMP/bg-out.png"
  : > "$OUT_BG"; [ -n "$CALLER_USER" ] && chown "$CALLER_USER" "$OUT_BG"
  run_im -- "$TMP/background.png" -blur "0x$BLUR" "PNG32:${OUT_BG}"
  mv -f "$OUT_BG" "$TMP/background.png"
  echo "Blur $BLUR aplicado ao papel de parede do tema"
fi

glib-compile-resources --sourcedir="$TMP" --target="$TMP/novo.gresource" "$TMP/gnome-shell-theme.gresource.xml"
install -m 644 "$TMP/novo.gresource" "$DEST"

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

echo "Tema WhiteSur instalado. Reinicie para ver na tela de login."
echo "Para desfazer: sudo bash $DIR/desinstalar-tema-gdm.sh"
