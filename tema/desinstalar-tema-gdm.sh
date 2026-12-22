#!/usr/bin/env bash
# Restaura o tema original do GNOME Shell / GDM (e o logo padrão). Rode com: sudo bash desinstalar-tema-gdm.sh
set -eu
[ "$EUID" -eq 0 ] || { echo "Rode com sudo"; exit 1; }
DEST=/usr/share/gnome-shell/gnome-shell-theme.gresource
if [ -e "$DEST.meny-original" ]; then
  install -m 644 "$DEST.meny-original" "$DEST" && echo "Original restaurado."
else
  echo "Sem backup; para reinstalar o original: sudo dnf reinstall gnome-shell"
fi
rm -f /etc/dconf/db/gdm.d/90-meny-logo /usr/share/pixmaps/meny-gdm-logo.png
dconf update 2>/dev/null || true
