# Instalar o ShellDeck

O **ShellDeck** é autocontido: tudo de que ele precisa está nesta pasta — applets modulares Control Center Glass, Dock flutuante sem contorno com Stacks e Drop Shelf, Launcher Spotlight (`Super`) com painel de prévia ao vivo, Alt+Tab em vidro, Scratchpad Quake (`Super+\``), Captura Inteligente com desenho/OCR/gravação, Relógio dinâmico com profundidade no Desktop, Tela de Bloqueio e Tema GDM Seamless Desktop, Restauração de Sessão, Ecossistema Galaxy, Bandeja nativa de ícones, Blur my Shell, Music Pill e tema WhiteSur.

## Instalação rápida em outro computador (Fedora / GNOME 50–51)

```bash
git clone git@github.com:brunnogama/shelldeck.git
cd shelldeck
bash instalar.sh
```

Opções úteis do instalador:
- `bash instalar.sh --sim --com-gdm` — instala tudo automaticamente (dependências `dnf`, compilação de schemas, desativação de extensões conflitantes e tema GDM **Seamless Desktop**).
- `bash instalar.sh --sem-pacotes` — copia e ativa apenas a extensão sem chamar o `dnf`.
- `bash instalar.sh --estilo-gdm hyperos-float` — escolhe outro estilo para o GDM (`depth-seamless`, `hyperos-float`, `glass-card` ou `whitesur`).

Após concluir, saia e entre na sessão do GNOME. Todas as funções podem ser ligadas/configuradas em **Logo (canto esquerdo) → Configurações do ShellDeck** (com busca `Ctrl+F`).

## Extensões originais já incorporadas (desativadas automaticamente)
* **Super Launcher** (`super-launcher@ronicarvalho`) — unificado no Launcher Spotlight (`Super`) com painel de prévia ao vivo.
* **GNOME 4x/5x UI Improvements** (`gnome-ui-tune@itstime.tech`) — tamanho das miniaturas de áreas de trabalho incorporado.
* **BetterTrayIcons** — incorporada nativamente em `lib/trayEngine/`, com barra fixa no extremo direito.
* **Copyous** — substituída pelo applet nativo *Área de transferência* (integrado também à busca `,` / `Cópias` do Launcher e ao Universal Clipboard do Galaxy).
* **Blur my Shell** e **Dynamic Music Pill** — embutidas (se a original estiver ligada, o ShellDeck respeita a original).

## Extras opcionais
* **Tela de login (GDM Seamless Desktop):** Configurações do ShellDeck → Tela de Bloqueio / GDM → **Seamless Desktop** → Aplicar, ou `sudo bash tema/instalar-tema-gdm.sh --estilo depth-seamless`. Para desfazer: `sudo bash tema/desinstalar-tema-gdm.sh`.
* **Casa (Home Assistant):** Configurações do ShellDeck → Casa (endereço e token ficam em `~/.config/meny/casa.json`, permissão `600`).
* **Celular e Ecossistema Galaxy:** instale `scrcpy` (USB/Wi-Fi), `android-tools` (`adb`), `syncthing`, `rustdesk`, `tailscale` (Taildrop + conexão remota) e GSConnect.
* **Monitores externos (DDC/CI):** `sudo dnf install ddcutil` e adicione seu usuário ao grupo `i2c` (`sudo usermod -aG i2c "$USER"`).
* **Captura Inteligente (OCR e gravação):** `tesseract`, `tesseract-langpack-por`, `python3-pillow` e `ffmpeg` (do RPM Fusion ou `libopenh264`/`webm` nativo).
* **Espelho Rápido de Webcam / Reunião:** `gstreamer1-plugins-base`, `gstreamer1-plugins-good`, `pipewire-gstreamer` e `pulseaudio-utils` (`parec`).
