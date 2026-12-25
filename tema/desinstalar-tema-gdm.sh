#!/usr/bin/env bash
# Restaura o tema original do GNOME Shell / GDM (e o logo padrão). Rode com: sudo bash desinstalar-tema-gdm.sh
set -eu
[ "$EUID" -eq 0 ] || { echo "Rode com sudo"; exit 1; }
DEST=/usr/share/gnome-shell/gnome-shell-theme.gresource
SHELL_VER=$(rpm -q --qf '%{VERSION}-%{RELEASE}' gnome-shell 2>/dev/null || echo "unknown")
BKP_VER="$DEST.meny-original.$SHELL_VER"
if [ -e "$BKP_VER" ]; then
  install -m 644 "$BKP_VER" "$DEST.new" && mv -f "$DEST.new" "$DEST"
  command -v restorecon >/dev/null && restorecon -F "$DEST" 2>/dev/null || true
  echo "Original ($SHELL_VER) restaurado."
elif [ -e "$DEST.meny-original" ]; then
  echo "Aviso: backup existente pode ser de outra versão do gnome-shell; restaurando mesmo assim (se houver problema, rode: sudo dnf reinstall gnome-shell)."
  install -m 644 "$DEST.meny-original" "$DEST.new" && mv -f "$DEST.new" "$DEST"
  command -v restorecon >/dev/null && restorecon -F "$DEST" 2>/dev/null || true
  echo "Original restaurado."
else
  echo "Sem backup; para reinstalar o original: sudo dnf reinstall gnome-shell"
fi
rm -rf /etc/dconf/db/gdm.d/90-meny-logo /etc/dconf/db/gdm.d/95-shelldeck-gdm \
       /usr/share/pixmaps/meny-gdm-logo.png \
       /usr/share/gnome-shell/extensions/shelldeck-gdm@brunogama \
       /usr/share/shelldeck-gdm \
       /var/cache/shelldeck-gdm
dconf update 2>/dev/null || true
