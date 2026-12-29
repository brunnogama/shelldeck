#!/usr/bin/env bash
# Instalador universal do ShellDeck (GNOME Shell 50/51 — Fedora Wayland)
# Uso:
#   bash instalar.sh [--atualizar] [--sim] [--sem-pacotes] [--com-gdm] [--estilo-gdm depth-seamless|hyperos-float|glass-card|whitesur]
set -eu

UUID="meny@brunogama"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
SRC_DIR=$(dirname "$(readlink -f "$0")")

AUTO_YES=0
SKIP_PKGS=0
INSTALL_GDM=0
UPDATE_ONLY=0
GDM_STYLE="depth-seamless"

while [ $# -gt 0 ]; do
  case "$1" in
    --atualizar|--update) UPDATE_ONLY=1; shift ;;
    --sim|-y) AUTO_YES=1; shift ;;
    --sem-pacotes) SKIP_PKGS=1; shift ;;
    --com-gdm) INSTALL_GDM=1; shift ;;
    --estilo-gdm)
      [ $# -ge 2 ] || { echo "Faltou o valor de --estilo-gdm"; exit 1; }
      GDM_STYLE="$2"; INSTALL_GDM=1; shift 2 ;;
    -h|--help)
      echo "Uso: bash $0 [--atualizar] [--sim] [--sem-pacotes] [--com-gdm] [--estilo-gdm depth-seamless|hyperos-float|glass-card|whitesur]"
      exit 0 ;;
    *) echo "Opção desconhecida: $1"; exit 1 ;;
  esac
done

if [ "$EUID" -eq 0 ]; then
  echo "Não rode este script como root. Rode como seu usuário normal: bash $0"
  echo "(O script pedirá sudo apenas para pacotes dnf e para o tema GDM, se escolhido.)"
  exit 1
fi

case "$GDM_STYLE" in
  depth-seamless|hyperos-float|glass-card|whitesur) ;;
  *) echo "Estilo GDM inválido: $GDM_STYLE"; exit 1 ;;
esac

ask_yes() {
  local prompt="$1"
  if [ "$AUTO_YES" -eq 1 ]; then
    return 0
  fi
  printf "%s [s/N] " "$prompt"
  read -r ans || return 1
  case "$ans" in
    s|S|y|Y|sim|SIM) return 0 ;;
    *) return 1 ;;
  esac
}

echo "==> Instalando ShellDeck ($UUID)"

# 1) Copia a extensão para ~/.local/share/gnome-shell/extensions/meny@brunogama (se rodando de outro diretório)
mkdir -p "$(dirname "$EXT_DIR")"
REAL_SRC=$(realpath -m -- "$SRC_DIR")
REAL_DST=$(realpath -m -- "$EXT_DIR")
if [ "$REAL_SRC" != "$REAL_DST" ]; then
  echo "==> Copiando arquivos para $EXT_DIR..."
  mkdir -p "$EXT_DIR"
  if command -v rsync >/dev/null; then
    rsync -a --delete --exclude='.git' --exclude='__pycache__' --exclude='*.pyc' "$SRC_DIR/" "$EXT_DIR/"
  else
    cp -a "$SRC_DIR"/. "$EXT_DIR"/
    rm -rf "$EXT_DIR/.git" "$EXT_DIR/lib/__pycache__"
  fi
else
  echo "==> Já está no diretório oficial ($EXT_DIR)."
fi

# 2) Compila os schemas GSettings
if command -v glib-compile-schemas >/dev/null; then
  echo "==> Compilando schemas GSettings..."
  glib-compile-schemas --strict "$EXT_DIR/schemas"
else
  echo "Aviso: glib-compile-schemas não encontrado (usando gschemas.compiled pré-compilado)."
fi

# 3) Dependências de sistema recomendadas no Fedora (Captura Inteligente, OCR, Câmera PipeWire, Quick Look, GDM, DDC, DevPorts)
if [ "$SKIP_PKGS" -eq 0 ] && command -v dnf >/dev/null; then
  CORE_PKGS=(
    glib2-devel
    ImageMagick
    python3-pillow
    gstreamer1-plugins-base
    gstreamer1-plugins-good
    gstreamer1-plugins-bad-free
    gstreamer1-plugin-libav
    gstreamer1-plugin-gtk4
    pipewire-gstreamer
    libadwaita
    python3-gobject
    tesseract
    tesseract-langpack-por
    poppler-utils
    pulseaudio-utils
    ddcutil
    iproute
    psmisc
    NetworkManager
    avahi-tools
    nautilus-python
    flatpak
  )
  GALAXY_PKGS=(
    android-tools
    syncthing
  )
  DNF_OK=1
  if [ "$UPDATE_ONLY" -eq 1 ]; then
    MISSING_PKGS=()
    for pkg in "${CORE_PKGS[@]}"; do
      if ! rpm -q "$pkg" >/dev/null 2>&1; then
        MISSING_PKGS+=("$pkg")
      fi
    done
    if [ "${#MISSING_PKGS[@]}" -gt 0 ]; then
      echo "==> Pacotes faltando nesta máquina: ${MISSING_PKGS[*]}"
      if ! sudo dnf install -y --skip-unavailable "${MISSING_PKGS[@]}"; then
        echo "Aviso: instalação de pacotes não foi concluída."
        DNF_OK=0
      fi
    else
      echo "==> Todos os pacotes recomendados já estão instalados."
    fi
  else
    if ask_yes "Instalar pacotes recomendados via dnf (OCR, câmera PipeWire, Quick Look, GDM, DDC, ferramentas de sistema)?"; then
      sudo dnf install -y --skip-unavailable "${CORE_PKGS[@]}" || { echo "Aviso: alguns pacotes opcionais não puderam ser instalados."; DNF_OK=0; }
    fi
    if ask_yes "Instalar pacotes extras do Ecossistema Galaxy (adb, syncthing)?"; then
      sudo dnf install -y --skip-unavailable "${GALAXY_PKGS[@]}" || echo "Aviso: alguns pacotes do ecossistema Galaxy não foram instalados."
    fi
  fi
fi

# 4) Desativa extensões avulsas que já estão incorporadas nativamente no ShellDeck
if command -v gnome-extensions >/dev/null; then
  CONFLICTS=(
    "super-launcher@ronicarvalho"
    "gnome-ui-tune@itstime.tech"
    "bettertrayicons@dev.br"
    "copyous@boerdereinar.dev"
    "app-hider@lynith.dev"
    "AlphabeticalAppGrid@stuarthayhurst"
    "editdesktopfiles@dannflower"
    "add-to-desktop@tommimon.github.com"
    "gnome-fuzzy-app-search@gnome-shell-extensions.Czarlie.gitlab.com"
    "shell-easy-uninstaller@lsantiagoba"
    "no-window-is-ready@diskettefox.github.com"
    "true-usb-progress@ktauchathuranga.github.io"
  )
  for ext in "${CONFLICTS[@]}"; do
    if gnome-extensions info "$ext" >/dev/null 2>&1; then
      gnome-extensions disable "$ext" 2>/dev/null || true
      echo "==> Extensão substituída desativada: $ext"
    fi
  done

  echo "==> Ativando extensão $UUID..."
  gnome-extensions enable "$UUID" 2>/dev/null || echo "Aviso: ative '$UUID' no app Extensões após reiniciar a sessão."
fi

# 5) Reinicia serviços auxiliares de usuário (se estiverem ativos) para carregar o código atualizado
if command -v systemctl >/dev/null; then
  if systemctl --user is-active --quiet shelldeck-drop.service 2>/dev/null; then
    echo "==> Reiniciando shelldeck-drop.service com o código atualizado..."
    systemctl --user restart shelldeck-drop.service 2>/dev/null || true
  fi
fi

# 6) Marca esta máquina como sincronizada com a versão atual do setup-manifest.json (apenas se dnf não falhou)
if [ "${DNF_OK:-1}" -eq 1 ] && [ -f "$EXT_DIR/setup-manifest.json" ] && command -v python3 >/dev/null && command -v gsettings >/dev/null; then
  SETUP_VER=$(python3 -c 'import json,sys; print(int(json.load(open(sys.argv[1])).get("setupVersion", 0)))' "$EXT_DIR/setup-manifest.json" 2>/dev/null || echo 0)
  if [ "$SETUP_VER" -gt 0 ]; then
    gsettings --schemadir "$EXT_DIR/schemas" set org.gnome.shell.extensions.meny last-setup-version "$SETUP_VER" 2>/dev/null || true
    echo "==> Máquina sincronizada com setup-manifest v$SETUP_VER."
  fi
fi

# 7) Tema de login GDM (Seamless Desktop com Relógio de Profundidade + Avatar/Senha lado a lado)
if [ "$INSTALL_GDM" -eq 1 ] || { [ "$UPDATE_ONLY" -eq 0 ] && ask_yes "Aplicar tema na tela de login (GDM) no estilo '$GDM_STYLE'?"; }; then
  echo "==> Aplicando tema GDM ($GDM_STYLE)..."
  sudo bash "$EXT_DIR/tema/instalar-tema-gdm.sh" --estilo "$GDM_STYLE"
fi

echo ""
echo "ShellDeck instalado com sucesso!"
echo "- Reinicie a sessão (sair e entrar novamente) para carregar a extensão."
echo "- Abra as configurações em: Logo (canto superior esquerdo) → Configurações do ShellDeck."
echo "- Para restaurar o GDM original a qualquer momento: sudo bash $EXT_DIR/tema/desinstalar-tema-gdm.sh"
