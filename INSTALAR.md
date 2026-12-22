# Instalar o ShellDeck

O **ShellDeck** é autocontido: tudo de que ele precisa está nesta pasta (applets modulares da barra superior, bandeja nativa de ícones, área de transferência nativa, Blur my Shell, Music Pill, tema WhiteSur e tema de login GDM).

## Em outra máquina (ou após reinstalar)
1. Copie esta pasta para `~/.local/share/gnome-shell/extensions/meny@brunogama`.
2. Saia e entre na sessão do GNOME e ative **ShellDeck** no aplicativo Extensões.
3. Configurações: menu do logo → **Configurações do ShellDeck**.

## Desative as extensões originais (o ShellDeck já as inclui)
* **BetterTrayIcons** (incorporada nativamente em `lib/trayEngine/`).
* **Copyous** (substituída pelo applet nativo *Área de transferência* com KDE Connect / GSConnect).
* **Blur my Shell** e **Dynamic Music Pill** (se a original estiver ligada, o ShellDeck respeita a original).

## Extras opcionais
* **Casa (Home Assistant):** Configurações do ShellDeck → Casa (endereço e token ficam em `~/.config/meny/casa.json`, permissão `600`).
* **Celular e tablet:** instale `scrcpy` (USB/Wi-Fi), `rustdesk` (espelhamento sem cabo via Tailscale) e `tailscale` (Taildrop + conexão remota).
* **Monitores externos (DDC/CI):** `sudo dnf install ddcutil` + usuário no grupo `i2c`.
* **Tela de login (GDM):** Configurações do ShellDeck → Tela de login, ou `sudo bash tema/instalar-tema-gdm.sh`.
