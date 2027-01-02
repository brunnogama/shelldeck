%global uuid meny@brunogama
%global extdir %{_datadir}/gnome-shell/extensions/%{uuid}
%global udevrulesdir /usr/lib/udev/rules.d

Name:           gnome-shell-extension-shelldeck
Version:        2.46.2
Release:        1%{?dist}
Summary:        ShellDeck — Painel modular, Dock, Painel Lateral, Casa, Galaxy e Tema GDM para GNOME Shell

License:        GPL-3.0-or-later
URL:            https://github.com/brunnogama/shelldeck
Source0:        shelldeck-%{version}.tar.gz
BuildArch:      noarch

BuildRequires:  glib2

Requires:       gnome-shell >= 51
Recommends:     ImageMagick
Recommends:     python3-pillow
Recommends:     gstreamer1-plugins-base
Recommends:     gstreamer1-plugins-good
Recommends:     gstreamer1-plugins-bad-free
Recommends:     gstreamer1-plugin-libav
Recommends:     gstreamer1-plugin-gtk4
Recommends:     pipewire-gstreamer
Recommends:     libadwaita
Recommends:     webkitgtk6.0
Recommends:     python3-gobject
Recommends:     tesseract
Recommends:     tesseract-langpack-por
Recommends:     poppler-utils
Recommends:     pulseaudio-utils
Recommends:     ddcutil
Recommends:     iproute
Recommends:     psmisc
Recommends:     NetworkManager
Recommends:     avahi-tools
Recommends:     nautilus-python
Recommends:     flatpak

%description
ShellDeck transforma o GNOME Shell (Fedora Wayland) numa área de trabalho
modular com barra superior em applets reorganizáveis e dinâmicos, Dock
flutuante, Painel Lateral, Widgets de Desktop, Ecossistema Samsung Galaxy,
Home Assistant (Casa), IPTV integrado, Notificações Inteligentes e tema GDM
Seamless Desktop com relógio de profundidade.

%prep
%autosetup -n shelldeck-%{version}

%build
glib-compile-schemas --strict schemas

%install
install -d %{buildroot}%{extdir}
cp -a \
    assets \
    icons \
    lib \
    schemas \
    styles \
    tema \
    vendor \
    extension.js \
    prefs.js \
    stylesheet.css \
    metadata.json \
    changelog.json \
    setup-manifest.json \
    instalar.sh \
    INSTALAR.md \
    README.md \
    %{buildroot}%{extdir}/

# Garante permissão de execução nos scripts auxiliares
chmod 0755 %{buildroot}%{extdir}/instalar.sh
find %{buildroot}%{extdir} -type f \( -name '*.sh' -o -name '*.py' \) -exec chmod 0755 {} +
find %{buildroot}%{extdir} -type d -name '__pycache__' -exec rm -rf {} +

# Regra udev para acesso Logitech HID++ (Easy-Switch) em máquinas Fedora limpas
install -D -m 0644 packaging/70-shelldeck-logitech.rules %{buildroot}%{udevrulesdir}/70-shelldeck-logitech.rules

%files
%{extdir}
%{udevrulesdir}/70-shelldeck-logitech.rules

%changelog
* Sat Jan 02 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.46.2-1
- **Correções de auditoria na troca de workspace da Dock (`lib/dock.js`):**
  - Substitui `this._box.remove_all_transitions()` por `this._box.remove_transition('translation-x')` em `_onWorkspaceSwitched()`, evitando cancelar o fade-in de `_setHidden(false)` quando a dock estava oculta pelo intellihide.
  - Chama `this._collapseUtilStack(true)` ao trocar de workspace (em vez de apenas zerar `_utilAnchorX`), mantendo `_utilExpanded` e o estado visual coerentes, e usa `_scheduleSyncPosition()` ao recolher a pilha.

* Sat Jan 02 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.46.1-1
- **Centralização da Dock ao trocar de área de trabalho (`lib/dock.js`):**
  - `_syncPosition()` passa a ler `get_preferred_width(-1)[1]` e `get_preferred_height(-1)[1]` como fonte primária em vez de `this._box.width` (que ainda refletia a largura da área de trabalho anterior logo após `_rebuildApps()`).
  - Handlers `notify::allocation` da dock e das ilhas agora agendam `_syncPosition()` via `_scheduleSyncPosition()` (`GLib.idle_add` deduplicado e limpo em `destroy()`), evitando chamar `set_position()` durante o allocation pass do Clutter.
  - Só chama `this._box.set_position(x, shownY)` quando a coordenada mudou e limpa `this._utilAnchorX` ao trocar de área de trabalho.

* Sat Jan 02 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.46.0-1
- **Painel compacto da pílula de música (`vendor/music-pill/src/uiCompactPlayer.js`, `controller.js`, `prefs.js`, `stylesheet.css`):**
  - Novo painel compacto ao clicar com o botão esquerdo na pílula (mantendo o menu completo no botão direito), com abas Letra, Tocando e Recentes, navegação por abas/setas/rolagem lateral, controles completos de reprodução e barra de progresso clicável.
  - Adicionada a opção "Painel compacto" na configuração de clique esquerdo nas preferências da pílula.
- **Largura fixa no popup do WhatsApp (`lib/whatsappApplet.js`, `stylesheet.css`):**
  - Adicionada a classe `.sd-wa-menu` (`width: 372px; max-width: 372px;`) em `this.menu.box` e ajustado `.sd-wa-scroll` para `min-width: 0`, impedindo que prévias de mensagens longas estiquem o popup horizontalmente.
  - Normalizada a prévia de mensagens em linha única com reticências (`single_line_mode`, `Pango.EllipsizeMode.END`) e quebra por caractere no texto vazio (`WORD_CHAR`).

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.45.5-1
- **Cópia de conflito mesmo com lado vencedor vazio (`lib/windowPillApplet.js`):**
  - Exige conteúdo apenas no lado descartado (`discardedRaw && localRes.text !== syncRes.text`) para criar `.conflito-*`, protegendo contra perda de dados caso o arquivo mais novo esteja vazio/truncado.
  - Exibe aviso discreto na Live Pill se a leitura, cópia de conflito ou gravação local/sync falhar.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.45.4-1
- **Robustez de E/S e conflitos no Workspace Hub (`lib/windowPillApplet.js`):**
  - Diferencia erro de leitura de arquivo inexistente (`readTextFileResult`), abortando mutações em caso de erro de E/S para nunca sobrescrever tarefas/notas com conteúdo vazio.
  - Preserva cópia `.conflito-*` do lado descartado sempre que o arquivo local e o sincronizado divergirem (inclusive com Syncthing/Nextcloud preservando `mtime` antigo), mantendo a extensão original (`.txt`/`.md`) e abortando a gravação se a cópia falhar.
  - Inclui `/run/media/` (montagens removíveis no Fedora) no filtro de `recently-used.xbel`.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.45.3-1
- **Correções finais de sincronização e rascunhos (`lib/windowPillApplet.js`, `lib/windowDeck.js`):**
  - `_readProfileFile` / `_writeProfileFile` agora comparam `time::modified` entre o arquivo local e o sincronizado, sempre partindo do mais recente e salvando cópia `.conflito-*` do local quando o sincronizado é mais novo com conteúdo diferente.
  - Corrige mistura de rascunhos ao trocar de aba, separa rascunhos por `${profileId}:${tab}` e só limpa o rascunho se a gravação tiver sucesso.
  - Ignora também `/media/` em `recently-used.xbel` e fecha o WindowDeck automaticamente se uma janela entrar em tela cheia (`in-fullscreen-changed`).

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.45.2-1
- **Correções finais de auditoria no Workspace Hub e WindowDeck (`lib/windowPillApplet.js`, `lib/windowDeck.js`, `styles/claro.css`):**
  - Lê e grava no arquivo local (`getTasksLocalPath`/`getNotesLocalPath`) espelhando para a pasta de sincronização quando configurada, evitando perda de itens locais ou criação de arquivos `.conflito-*`.
  - Preserva rascunhos digitados (`_drafts`) durante reconstruções do menu (sem bloquear atualização visual dos botões DND/Café/Cinema/Tela).
  - Decodifica `&amp;` por último em `recently-used.xbel`, filtra apenas montagens remotas reais (`^file:///run/user/\d+/gvfs|mnt|net`), checa existência de arquivos locais e aplica `trim()` na temperatura do Clima.
  - Bloqueia `WindowDeck.open()` quando o monitor primário está em tela cheia (`mon.inFullscreen`) antes de `Main.pushModal`, e corrige cor cinza de tarefas concluídas no tema claro.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.45.1-1
- **Correções de auditoria no Workspace Hub (`lib/windowPillApplet.js`, `styles/claro.css`):**
  - Preserva linhas em branco ao excluir notas (compatível com Obsidian), relê arquivos do disco antes de gravar e sincroniza com os applets `tarefas` e `notas` (`_load()`).
  - Corrige leitura de Pomodoro (`_barLabel`, `_toggleRun`), Clima (`_label`), nome de processo em portas dev (`procName`), estado ativo na 4ª+ área de trabalho (`f.wsIdx === activeWsIdx`) e preservação/refoco de `St.Entry` durante digitação.
  - Torna a leitura de `recently-used.xbel` assíncrona (`load_contents_async`), decodifica entidades XML (`&amp;` etc.) e pula montagens remotas (`gvfs`/`mnt`/`net`).
  - Adiciona suporte ao tema claro para `.sd-whub-*` em `styles/claro.css`.
- **Correções de auditoria no WindowDeck (`lib/windowDeck.js`):**
  - Ancora o painel no topo (`topMargin + 16`) para a barra de pílulas nunca sair de baixo do cursor ao trocar de aba.
  - Adiciona `Main.pushModal`/`popModal` para atalhos de teclado (`Esc`, `←`/`→`, `1`–`9`) funcionarem no Wayland, suporte a scroll `SMOOTH` (touchpad) na barra segmentada e atribuição imediata de `_backdrop`/`_blur`.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.45.0-1
- **Workspace Hub na pílula de contexto da barra superior (`lib/windowPillApplet.js`, `stylesheet.css`):**
  - Substitui o antigo Mini Mission Control (redundante com o WindowDeck) por um Workspace Hub unificado com seletor rápido de áreas (Pessoal, Estudo, Trabalho), barra fixa de Escudo/Foco (`DND`, `Café`, `Cinema`, `Tela`) e 3 abas limpas: **Agora** (próximo evento/reunião, Pomodoro/Clima, tarefas do perfil com checkbox/adição rápida e portas dev), **Recentes** (arquivos recentes via `recently-used.xbel`, clipboard e reabrir apps fechados) e **Notas** (scratchpad instantâneo separado por área).
- **Correção de sobreposição de applets dinâmicos na barra superior (`lib/appletManager.js`):**
  - `_layoutDynDock` agora calcula os limites reais dos filhos visíveis de `_leftBox`, `_centerBox` e `_rightBox` e move automaticamente o dock dinâmico (ex.: WhatsApp) para o vão esquerdo quando o vão direito encolhe (ex.: Music Pill tocando), evitando sobreposição.
- **Correção da UI da Prateleira / Drop Shelf (`lib/dropShelf.js`, `stylesheet.css`):**
  - Quebra os botões de ações rápidas em grade de no máximo 2–3 colunas por linha com `ellipsize` seguro, eliminando botões espremidos exibindo apenas `..`.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.44.0-1
- **WindowDeck unificado em painel único com 3 pílulas segmentadas e miniaturas compactas (`lib/windowDeck.js`, `stylesheet.css`):**
  - Substitui os 3 blocos empilhados por um único painel em vidro fosco (`RoundedBlur` único) com barra segmentada no topo (Pessoal, Estudo e Trabalho) para alternar áreas sem fechar o deck (ou clicar novamente / botão do meio / `Ir para <Área> →` para trocar de área de trabalho), além de scroll na barra de pílulas e atalhos `1`–`9` e `←`/`→`.
  - Reduz a altura das miniaturas (`250×86`) e move a barra de ações (fixar, guardar na borda, snap esq/dir e mover entre áreas) e o botão fechar para revelação suave apenas no hover sobreposta à base da miniatura, permitindo exibir muito mais janelas sem precisar rolar.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.43.2-1
- **Refinos da Dock por área de trabalho e pastas (`lib/dock.js`, `lib/appFoldersStore.js`):**
  - Preserva a escolha explícita do usuário em `dock-per-workspace` durante `syncLegacyFoldersAndWsFavs` (novas instalações herdam o default `true` do schema).
  - Ajusta o menu de contexto e o aviso da Live Pill para usar "Adicionar à pasta" quando `dock-per-workspace` está desligado (evitando dizer "Mover" sem desafixar).
  - Filtra apps desinstalados na contagem exibida no tooltip das pastas.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.43.1-1
- **Correções da Dock por área de trabalho e tooltip das pastas (`lib/dock.js`, `lib/appFoldersStore.js`):**
  - Corrige o tooltip das pastas de área de trabalho para exibir contagem ao vivo de janelas abertas e diferenciar "Pasta vazia" de "N apps · Sem janelas" (evitando exibir "Vazia" em pastas cheias de apps).
  - Garante que a migração `syncLegacyFoldersAndWsFavs` ative `dock-per-workspace` ao atualizar de versões anteriores que tinham a chave gravada como `false`.
  - Quando `dock-per-workspace` estiver desativado manualmente, exibe todas as 3 pastas em vez de ocultar a do workspace atual (impedindo que os apps dela sumam da Dock).
  - Remove referências órfãs a `removedFromFolder` em `_pinAppAtPos`.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.43.0-1
- **Dock inteligente por área de trabalho (`lib/dock.js`, `lib/appFoldersStore.js`, `lib/appFoldersUi.js`, `schemas/`):**
  - Favoritos da dock unificados 1-para-1 por área de trabalho (Pessoal, Estudo e Trabalho) com `dock-per-workspace` ativado por padrão e migração única (`dock-workspace-folders-migrated`) preservando todos os apps legados.
  - Exibe dinamicamente apenas as 2 pastas correspondentes às áreas de trabalho inativas, com pontos coloridos de janelas abertas atualizados ao vivo, atalho rápido para trocar de área e transição direcional escalonada com cor do perfil ativo.
  - Lançamento silencioso de apps em outra área de trabalho pela pasta (mantendo o usuário na área atual) com interceptação Wayland (`window-created`, `notify::wm-class`, `notify::gtk-application-id`), ícone voando até a pasta destino, halo pulsante e confirmação na Live Pill.
- **WindowDeck lateral em 3 pílulas (`lib/windowDeck.js`, `stylesheet.css`):**
  - Refeito para exibir 3 pílulas em vidro fosco empilhadas na borda esquerda (Pessoal, Estudo e Trabalho, além de áreas extras ocupadas/ativas), cada uma com `RoundedBlur` próprio, miniaturas ao vivo, troca direta de área e botões rápidos para mover janelas entre áreas de trabalho.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.42.1-1
- **Live Pill sem pílula de música (`lib/livePill.js`, `prefs.js`):**
  - Remove o modo de mídia, o equalizador, os controles de faixa e o poll MPRIS a cada 2 s da Live Pill (mantendo a pílula de música dedicada da barra e o card de música da tela de bloqueio).
  - Atualiza a descrição da Live Pill nas Configurações (`prefs.js`).

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.42.0-1
- **Integração nativa ShellDeck ↔ Fotos (`org.brunogama.Fotos`):**
  - Novo `lib/fotosBridge.js` (ponte assíncrona Session D-Bus sem fallback de filesystem para respeitar fotos Ocultas/PIN e `safeCssFileUrl` com escape seguro de URI).
  - Novo applet **Fotos** (`lib/fotosApplet.js`, registrado em `extension.js`, `lib/appletManager.js` e `prefs.js`) com grade compacta 3×3 (Recentes e Neste dia), clique para abrir, botão direito para wallpaper e botão de sync do celular.
  - Novo widget de área de trabalho **Fotos / Memórias** (`lib/desktopWidgets.js`, `lib/sidePanel.js`) com porta-retratos rotacionando a cada 25 s.
  - Progresso de backup/sync do Fotos na **Live Pill** (`lib/livePill.js`) via `Gio.FileMonitor` em `~/.cache/org.brunogama.Fotos/sync_status.json`, com expiração automática de 300 s verificada no poll.
  - Quick Actions **Sem EXIF** e **Fotos** no **Drop Shelf** (`lib/dropQuickActions.js`) mantendo `Gemini` visível (`slice(0, 5)`).
  - Busca na **Command Palette** (`lib/commandPalette.js`) com prefixos `foto `, `fotos ` e `pessoa `, debounce de 180 ms e limpeza completa ao fechar.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.41.7-1
- **Ícone simbólico do Fedora no Logo / Menu e menu de contexto em toda a topbar (`lib/appletManager.js`, `lib/applet.js`, `lib/prefs/shell.js`, `prefs.js`):**
  - Substitui `start-here-symbolic` (que exibia o logo da Apple em temas como o WhiteSur) pelo SVG empacotado `assets/fedora-logo-symbolic.svg` nas Configurações (sidebar de Applets e lista em Geral) e na Galeria de Applets, adicionando suporte a `page._sdGicon` na barra lateral das Configurações.
  - Troca `button-press-event` por `captured-event` em `Main.panel` para permitir abrir o menu "Barra Superior · ShellDeck" (com "Adicionar / Gerenciar applets…") com o botão direito em qualquer espaço livre ou elemento nativo da topbar, preservando os menus próprios dos applets do ShellDeck, ícones de bandeja e extensões de terceiros.
  - Zera as flags `_panelCtxPressed`/`_ctxPressed` no início de cada `BUTTON_PRESS` do botão 3 e fecha o menu da barra em `setLocked(true)`.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.41.6-1
- **Menu de Energia/Periféricos compacto, ícones de alertas térmicos e cartão do Ecossistema no App Grid (`lib/applets.js`, `lib/monitorApplet.js`, `lib/healthSentinel.js`, `lib/appGridEnhancer.js`):**
  - Encurta os textos do cabeçalho do applet de Energia/Periféricos (`Periféricos · N dispositivos` / `Energia · Sem periféricos`) para evitar menu excessivamente largo.
  - Substitui `Main.notify()` genérico (ícone de engrenagem "Sistema") no alerta de temperatura alta do `MonitorApplet` e no fallback do `HealthSentinelController` por fontes `MessageTray.Source` próprias com ícone de termômetro (`temperature-symbolic` com fallback) / ícone específico da categoria e `isTransient: true`.
  - Corrige o cartão do Ecossistema no App Grid (`appGridEnhancer.js`) para exibir também o relógio conectado via Home Assistant (`watch.haConnected` / `battery`) e os fones (usando `batteryL`/`batteryR` e os ícones próprios `_resolveDeviceIcon` de Watch e Pixel/Galaxy Buds).

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.41.5-1
- **Cabeçalho uniforme em applets dinâmicos e estabilidade de largura no hover (`lib/appletManager.js`, `lib/card.js`, `lib/applets.js`):**
  - Remove a ocultação automática do cabeçalho (`setCompactHeader(true)`) em `_syncDynamicApplets()`, mantendo ícone, título e divisor padrão também nos applets dinâmicos (como Discos).
  - Adiciona `FlexDetailLabel` (`vfunc_get_preferred_width` retornando `[0, 0]`) para o detalhe/hover-hint do `MenuCard` e do rodapé, impedindo que textos de dica alarguem e façam o popup pular ao passar o mouse nos botões de ação.
  - Encurta a dica do botão de velocidade no applet Wi-Fi/Rede para `Velocidade na barra`.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.41.4-1
- **Correções da auditoria das notificações do Ecossistema (`lib/galaxyHub.js`, `lib/galaxyBridge.js`, `lib/notificationCenter.js`, `extension.js`, `lib/dropShelf.js`):**
  - Marca fontes próprias do ShellDeck com `_shelldeckOwn` / `_shelldeckKind` e ignora essas fontes em `GalaxyBridge._classifySource()` para não reler avisos locais como se viessem do celular via GSConnect.
  - Define `isTransient: true` nas notificações criadas por `notifyDevice()` para evitar acúmulo de avisos passageiros na bandeja.
  - Remove o caminho completo do `FileIcon` da string `hay` em `classifyNotification()` (evitando falso positivo de `/dev/` ou `~/dev/` como categoria `ai`), classificando fontes próprias antes das regras genéricas e usando apenas o basename no fallback `isEcosystem`.
  - Evita aplicar ícone de Pixel Buds a fones genéricos de outras marcas apenas pelo celular ser Pixel, e migra os dois avisos restantes de envio ao celular (`extension.js` e `lib/dropShelf.js`) para `notifyDevice('s26', ...)`.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.41.3-1
- **Ícones próprios nas notificações do Ecossistema Pixel/Galaxy (`lib/galaxyHub.js`, `lib/galaxyBridge.js`, `lib/galaxyContinuity.js`, `lib/notificationCenter.js`):**
  - Substitui `Main.notify()` por fontes `MessageTray.Source` dedicadas por aparelho (celular `phone-symbolic`, relógio `icons/watch-symbolic.svg`, fones `icons/pixel-buds-symbolic.svg` / `galaxy-buds4-pro-symbolic.svg`) com nome real do dispositivo no cabeçalho.
  - Corrige `isMediaThumbnailGicon()` no Notification Center para não tratar `Gio.FileIcon` de `-symbolic.svg` como miniatura de foto e amplia o reconhecimento do ecossistema em `classifyNotification()`.
- **Animação de carregamento em verde (`lib/chargingMist.js`):**
  - Troca o halo e o preenchimento da bateria de carregamento para o verde Apple Charging (`#30D158`), mantendo o azul royal nos cartões de conexão Bluetooth e adicionando reconhecimento de relógios Pixel/Galaxy Watch em `OWN_ICONS`.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.41.2-1
- **Correções finais de DND e Localizar Buds (`lib/galaxyHub.js`, `lib/galaxyApplet.js`):**
  - Preserva o estado de reconciliação DND (`keepDnd`) em `_clearWatchHa()` quando o celular fornece o sensor DND sem relógio disponível no HA, e registra `_recordLocalDndPush` em `setEcosystemFocus()` também quando o envio é feito só ao celular/ADB.
  - Corrige regressão em `findBuds()` limpando `state.buds.finding` e emitindo atualização se os fones desconectarem durante um `await`.
  - Normaliza `:` para `_` ao casar o MAC do sink Bluetooth em `_resolveBudsAudioSink()`.
  - Atualiza texto do guia de primeira conexão dos Buds, remove imports sem uso (`Cairo`, `BUDS_ANC_MODES`) e alinha o ícone da aba Buds com o cartão.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.41.1-1
- **Auditoria DND Sync & Localizar (`lib/galaxyHub.js`, `lib/galaxyWidgets.js`, `lib/galaxyApplet.js`, `lib/livePill.js`):**
  - Rastreia `_lastDndSourceId` e reinicia `_lastWatchDnd` ao trocar a entidade fonte de DND (Watch ↔ Celular), evitando alterações espúrias no Não Perturbe do PC; mantém reconciliação via celular mesmo sem relógio no HA e mantém `watch.dndSensorAvailable` restrito ao sensor do relógio.
  - Evita envio duplicado de `command_dnd` quando `setEcosystemFocus` (Pomodoro) altera `show-banners` logo em seguida.
  - Corrige corrida e timers órfãos em `findBuds()` usando contador de geração (`_findGen`), interrompe bipes imediatamente se os fones desconectarem e direciona o som de localização diretamente para o sink Bluetooth (`paplay --device=...`) em vez do alto-falante padrão.
  - Restaura botões "Tocar Esq" / "Tocar Dir" para Samsung Galaxy Buds e oculta o Equalizador nos Pixel Buds (não suportado via CLI).
  - Limpa `_showBudsPopup` órfão, `_lastBudsConn`, fallback de marca na aba Buds (`galaxyApplet.js`) e restringe ícone `galaxy-buds4-pro` ao modelo Buds 4 Pro.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.41.0-1
- **Notificações unificadas ao conectar Pixel Buds (`lib/livePill.js`, `lib/hudOsd.js`, `lib/bluetoothMist.js`, `lib/galaxyHub.js`, `prefs.js`):**
  - Remove o flash duplicado da Live Pill no topo esquerdo e o pop-up flutuante do canto inferior direito ao conectar os Buds, mantendo apenas o cartão central inferior (Névoa Royal).
  - Suprime brevemente (3,5 s) o OSD automático de volume ao conectar aparelho Bluetooth para evitar sobreposição com a notificação de conexão.
- **Pílula de velocidade de rede opcional no applet (`lib/applets.js`, `prefs.js`):**
  - Adiciona botão de toggle rápido direto no cabeçalho do menu de Wi-Fi/Rede para ocultar/exibir a pílula de velocidade (`↓/↑`) na barra superior, deixando apenas o ícone de conexão.
- **Nova UI do Pixel Buds & Ícone unificado (`lib/galaxyWidgets.js`, `lib/galaxyApplet.js`, `lib/card.js`, `stylesheet.css`):**
  - Aplica o mesmo ícone dos Pixel Buds (`icons/pixel-buds-symbolic.svg`) da notificação na aba Buds e no cartão Hero.
  - Reorganiza a aba Buds com Hero horizontal (nome completo sem truncar + anel de bateria integrado), ações principais compactas e Equalizador em seção recolhível (capitalização corrigida).
- **Localizar em todos os ecossistemas (`lib/galaxyHub.js`, `lib/galaxyWidgets.js`):**
  - Adiciona botão "Localizar" nas abas Celular (`ringS26`), Watch (`findWatch` via HA high-priority alarm + vibração) e Buds (`findBuds` com fallback de pulsos sonoros para Pixel Buds).
- **DND Sync bidirecional aprimorado (`lib/galaxyHub.js`, `lib/galaxyWidgets.js`):**
  - Envia `command_dnd` com `ttl: 0` e `priority: high` para Watch e Celular (além de fallback ADB) ao alternar Não Perturbe no PC.
  - Amplia detecção de sensores DND (`sensor`/`binary_sensor` do Watch com fallback para o Celular) e exibe aviso orientando ativar o sensor "Não Perturbe" no app HA do relógio quando ausente.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.40.6-1
- **DND 2 vias & Resiliência HA (`lib/galaxyHub.js`):**
  - Esvazia `_pendingDndPushes` após 2 leituras seguidas estáveis no valor do último envio depois de 60 s, evitando ignorar uma mudança real no relógio após alternância dupla rápida no PC.
  - Em falha transitória de consulta ao HA, `_clearWatchHa({keepNotify: true})` limpa os dados exibidos mas preserva `haNotify`/`haPrefix` para manter o envio de DND funcionando quando o HA oscila.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.40.5-1
- **DND 2 vias e Reset HA do Watch (`lib/galaxyHub.js`):**
  - Substitui a janela baseada em clock por fila de envios pendentes de confirmação (`_pendingDndPushes`, TTL de 3 min) em `_reconcileWatchDnd()`, eliminando falhas por ecos atrasados, alternâncias rápidas e diferença de relógio entre PC e HA.
  - `_clearWatchHa()` agora limpa também `watch.dnd`, `watch.haNotify`, `_lastWatchDnd` e `_pendingDndPushes`, e é acionado ao desligar `galaxy-ha-auto` ou quando a consulta ao HA falha.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.40.4-1
- **Ecossistema Pixel / Watch & Home Assistant (`lib/galaxyHub.js`, `lib/casa/ha.js`, `prefs.js`):**
  - Reseta `watch.haConnected` e métricas HA-only quando o relógio não possui entidades disponíveis no prefixo configurado (evitando falso "conectado").
  - Restringe a busca de passos/BPM/sono/energia exclusivamente ao prefixo do relógio (`sensor.<watchPrefix>_*`), evitando ler sensores de outros usuários/aparelhos no HA.
  - Expõe `lastChanged` em `parseEntity()` (`lib/casa/ha.js`) para o DND em 2 vias descartar estados atrasados anteriores à última ação local e nunca perder mudanças reais do relógio durante a janela de eco.
  - Atualiza a descrição de `galaxy-watch-sync-dnd` em Preferências para refletir a sincronização bidirecional.
- **Pílula de velocidade de rede (`lib/applets.js`, `stylesheet.css`):**
  - Usa largura relativa em `em` (`9.2em`) para acompanhar escalas de fonte (1.25×/1.5×) sem reticências e evita arredondamento `100.0M` em `shortNetRate`.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.40.3-1
- **Pílula de velocidade de rede (`lib/applets.js`, `stylesheet.css`):**
  - Fixa a largura de `.sd-net-pill` (`114px`) com `homogeneous = true`, `font-feature-settings: "tnum"` e formatação compacta acima de 100 MB/s para a pílula não variar de tamanho na barra superior.
- **Ecossistema Pixel / Watch via Home Assistant (`lib/galaxyHub.js`, `lib/galaxyWidgets.js`):**
  - Rastreia `watch.haConnected` quando o relógio já responde pelo HA Companion, evitando as mensagens falsas "Passos: aguardando HA" e "Conecte via HA Companion ou Bluetooth".
  - Amplia a descoberta de sensores de passos e batimentos para nomes em português (`passo`, `batimento`, `frequencia_cardiaca`, `sono`, `energia`) e integrações Fitbit / Google Fit.
  - Sincronização de Não Perturbe (DND) em 2 vias (`GNOME show-banners ↔ Watch` via HA Companion `command_dnd` + `do_not_disturb_sensor`) com proteção anti-loop e janela de debounce de 15 s.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.40.2-1
- **Névoa Royal (`lib/chargingMist.js`):**
  - Evita recolocar na fila um cartão Bluetooth que já está em fade-out (`!this._hiding`) quando o carregador é conectado durante a saída.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.40.1-1
- **Névoa Royal — Carregamento e Bluetooth (`lib/bluetoothMist.js`, `lib/chargingMist.js`):**
  - Adiciona contador de geração (`_gen`) por aparelho no `BluetoothMistController` para descartar respostas D-Bus/UPower atrasadas se o dispositivo desconectar durante o `await`.
  - Evita que desconectar o carregador apague um cartão Bluetooth em exibição (`this._card === null`).
  - Limpa `this._queue` em `monitors-changed` para não travar cartões antigos na fila.
  - Devolve o cartão Bluetooth atual ao início da fila quando o carregador é conectado durante a exibição.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.40.0-1
- **Névoa Royal para Conexão Bluetooth (`lib/bluetoothMist.js`, `lib/chargingMist.js`):**
  - Exibe cartão em vidro fosco com halo azul royal no centro inferior quando qualquer aparelho Bluetooth pareado conecta (ícone, nome e porcentagem de bateria via `org.bluez.Battery1` ou fallback `UPower`).
  - Fila sequencial quando vários aparelhos conectam ao mesmo tempo, ocultamento automático na desconexão e na tela bloqueada, além de suporte completo a movimento reduzido na drenagem da fila e limpeza de `_card`.
  - Novos ícones simbólicos dedicados para **Pixel Buds Pro 2** (`icons/pixel-buds-symbolic.svg`) e **Galaxy Buds 4 Pro** (`icons/galaxy-buds4-pro-symbolic.svg`).
  - Novo interruptor independente em Preferências (`bluetooth-mist-enabled`).

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.39.1-1
- **Animação de Carregamento — Névoa Royal (`lib/chargingMist.js`):**
  - Corrige `Gjs-CRITICAL` de ator já destruído ao desconectar o cabo durante o fade-out automático (`_hiding` evita duplo `_hide(true)`).
  - Aplica `Shell.util_set_hidden_from_pick` em `_mist` e `_pill` para não interceptar drag-and-drop (`PickMode.ALL`) sobre a Dock/pastas enquanto a névoa está visível.
  - Filtra `UPower.Device.Type === 2` (Battery) para evitar disparos falsos com nobreak/UPS em desktops.
  - Passa a respeitar `St.Settings.reduced_motion` além de `enable_animations` na entrada, loop e saída.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.39.0-1
- **Animação de Carregamento — Névoa Royal (`lib/chargingMist.js`):**
  - Nova animação centralizada na parte inferior ao conectar o carregador: bateria em vidro fosco (`RoundedBlur` no estilo `gnome-blur`), preenchimento animado até a porcentagem atual e halo azul royal pulsante em Cairo.
  - Desaparece automaticamente após o tempo configurado (2 a 15 s, padrão 4 s) ou imediatamente ao desconectar o cabo; oculta na tela bloqueada e 0% CPU quando inativa.
  - Adicionados controles em Preferências (`charging-mist-enabled`, `charging-mist-seconds`) e ação "Prévia da animação de carregamento" na Paleta de Comandos (`Super+Space`), com fallback de 78% no modo prévia para máquinas sem bateria.

* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.18-1
- **Gemini Applet & Gemini Web (`lib/geminiApplet.js`, `lib/shelldeck_gemini_web.py`):**
  - Oculta `this._content` no `GeminiApplet` da barra superior, impedindo que o `PopupMenu` vazio abra como uma cápsula solta de 361×38 px por cima da janela do Gemini
  - Remove o fundo cinza opaco de `input-area-v2` e aplica pílula em vidro azul translúcido no campo de prompt (`rgba(52, 92, 200, 0.20)` com borda azul suave)
  - Centraliza verticalmente o texto de 1 linha em `.text-input-field-main-area` na mesma altura dos botões `+` e microfone
  - Oculta o campo provisório SSR (`.initial-input-area`) durante o carregamento inicial com reexibição automática de segurança após 6 s (`sd-late-reveal`)
* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.17-1
- **WhatsApp Applet (`lib/whatsappApplet.js`, `stylesheet.css`):**
  - Remove os 4 chips de frases prontas (`QUICK_REPLIES` e `.sd-wa-chips` / `.sd-wa-chip`)
  - Corrige o parse de notificações do WhatsApp vindas do celular via GSConnect (`"WhatsApp"` + `"Contato: mensagem"`), associando o `replyId` à conversa real do contato sem duplicar a mensagem já exibida pelo app de desktop (janela de espelhamento `MIRROR_WINDOW_MS = 60s`)
* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.16-1
- **Gemini Web — desfoque real de vidro pelo GNOME Shell + fonte da dica do prompt corrigida:**
  - Aplica `RoundedBlur` (`24 px`) no compositor atrás da janela do Gemini Web (`lib/geminiOverlay.js`), acompanhando posição, tamanho, empilhamento (`restacked`) e animações de abertura/fechamento, com desacoplamento limpo no `unmanaging`/`destroy`/`_stopWebHelper`
  - Reduz a opacidade do fundo de `.sd-gem-web-shell` para `70%` (`rgba(16, 18, 26, 0.70)`) para revelar o vidro fosco desfocado (`lib/shelldeck_gemini_web.py`)
  - Corrige o tamanho da fonte do placeholder ("Digite @ para ver…") de `20 px` para `13.5 px` (`line-height: 20px`) em `.ql-editor.ql-blank::before` e `textarea::placeholder`
* Fri Jan 01 2027 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.15-1
- **Gemini Web — desbloqueia altura mínima de `input-area-v2` (`lib/shelldeck_gemini_web.py`):**
  - Adiciona `input-area-v2 { min-height: 0 !important; }` e ajusta `.single-line-format` (`min-height: 32px`, padding vertical `1px`) e `.input-area` (`min-height: 36px`, padding `2px 8px`), eliminando o estiramento de 64 px e centralizando os botões `+` e microfone
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.14-1
- **Gemini Web — prompt fino real (~40 px), sequência no avatar e cliques sintéticos (`lib/shelldeck_gemini_web.py`):**
  - Sobrescreve `.single-line-format` (`padding-top/bottom: 2px`, `min-height: 36px`), removendo os 24 px extras verticais e deixando a barra de prompt em ~40 px em 1 linha
  - Adiciona contador de sequência (`_avatar_seq`) no download do avatar para impedir que uma requisição lenta aplique foto antiga após logout
  - Ignora cliques sintéticos (`!ev.isTrusted`) no listener de fechamento de `#gb` ao abrir a Conta Google
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.13-1
- **Correções da auditoria da v2.38.12 (`lib/shelldeck_gemini_web.py`):**
  - Substitui `Gtk.Picture` por `Gtk.Image` com `set_pixel_size(20)` para o avatar no cabeçalho, mantendo tamanho fixo de `20×20` independente da resolução real da foto (32/64/96 px)
  - Bloqueia redirecionamentos inseguros no download do avatar (`HTTPRedirectHandler` + validação de `resp.geturl()`), limpa o avatar ao sair da conta e permite retry em caso de falha transitória
  - Reexibe temporariamente `#gb` (`data-sd-show-gb="1"`) ao abrir a Conta Google e recolhe automaticamente ao clicar fora ou apertar `Esc`
  - Enxuga `row-gap` e wrappers internos do campo de prompt (`.text-input-field`, `rich-textarea`, `.leading/trailing-actions-wrapper`) para altura mais fina em 1 linha
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.12-1
- **Gemini Web — prompt ultra-fino translúcido, avatar no cabeçalho à esquerda e "Sempre no topo" desmarcado por padrão:**
  - Campo de prompt ainda mais fino (`min-height: 38px`, botões internos compactos de `32px`, `max-width: 80%`) e mais translúcido (`rgba(255,255,255,0.055)`, borda fina `0.16`, foco `0.115`/`0.38`) em `lib/shelldeck_gemini_web.py`
  - Oculta o avatar flutuante solto no canto superior direito (`#gb` / OneBar) e exibe a foto circular do perfil Google diretamente no cabeçalho do ShellDeck, à esquerda, antes do nome **Gemini** (clicável para abrir a Conta Google)
  - Define **"Sempre no topo"** como desmarcado por padrão (`_webPinned = false` em `lib/geminiOverlay.js` e `_pinned = False` em `lib/shelldeck_gemini_web.py`)
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.11-1
- **Correções da auditoria da v2.38.10 (`lib/shelldeck_gemini_web.py`):**
  - Corrige "Trocar modelo do Gemini" para buscar `bard-mode-switcher button` no documento inteiro (fora de `top-bar-actions`), sem reexibir a barra nem usar o seletor genérico `button[aria-haspopup="menu"]`
  - Inclui `bard-mode-switcher`, `side-nav-menu-button` e `.side-nav-menu-button` no recolhimento `html[data-sd-hide-bar="1"]` para esconder toda a faixa superior do Gemini de forma limpa
  - Usa `querySelectorAll` e `a[href*="accounts.google.com/ServiceLogin"]` / `aria-label` na detecção de login (cobrindo ícones no texto e múltiplos contêineres)
  - Unifica os cliques do menu `⋯` em `_click_page_selectors` com aviso em toast caso o botão não esteja presente na tela atual
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.10-1
- **Gemini Web — campo de prompt no estilo GDM + barra do Gemini recolhida no menu `⋯`:**
  - Estiliza o campo de prompt no mesmo padrão do campo de senha do tema GDM do ShellDeck: pílula translúcida minimalista (`rgba(255,255,255,0.12)`, borda `rgba(255,255,255,0.20)`, sem sombra pesada, altura enxuta `44px`, foco em `0.19`/`0.46` e texto branco nítido)
  - Recolhe a barra superior nativa do Google (`☰ / Modelo / Chat temporário / Avatar`) por padrão quando logado (mantendo visível automaticamente se precisar fazer login) e move seus controles para o menu `⋯`: **Histórico de conversas**, **Trocar modelo do Gemini**, **Chat temporário**, **Conta Google** e toggle **Mostrar barra do Gemini**
  - Inclui os 2 ajustes defensivos da auditoria da v2.38.9 em `lib/geminiOverlay.js` (filtro `Meta.WindowType.NORMAL` em `_isWebWindow` e proteção contra actor em destruição ao reabrir)
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.9-1
- **Gemini Web — animação sincronizada no `map`, fechamento fluido via `X`/`Esc` e largura resiliente:**
  - Dispara a animação de abertura do Gemini Web no sinal `map` (`Meta.LaterType.BEFORE_REDRAW`) em `lib/geminiOverlay.js`, substituindo sempre a animação padrão do GNOME Shell 51 sem disputa de timers (e reanima imediatamente se a janela ainda estiver mapeada em cliques rápidos)
  - Roteia o botão `X`, a tecla `Esc` e `close-request` em `lib/shelldeck_gemini_web.py` via evento `request_close` (com fallback seguro de 280 ms cancelado em `hide`/`show`) para fechar com a mesma animação fluida do botão da Dock
  - Adiciona fallback não cumulativo `input-container:not(:has(.input-area-container))` para manter `max-width: 86%` no campo de prompt mesmo se o Google alterar o contêiner externo
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.8-1
- **Correções da auditoria da v2.38.7 (`lib/windowMotion.js`, `lib/geminiOverlay.js`, `lib/shelldeck_gemini_web.py`, `lib/windowPillApplet.js`):**
  - Exclui `br.brunogama.shelldeck.GeminiWeb` do `WindowMotionController` (`lib/windowMotion.js`), eliminando disputa de transições na abertura da janela
  - Remove restauração prematura de `opacity: 255` no `onComplete` de `close(true)` em `lib/geminiOverlay.js` (evitando piscar antes do `hide` via pipe), não reanima quando já está aberta (`wasOpen`), restringe resolução de monitor por âncora ao modo `floating`, aplica limite inferior em `y` e corrige direção multi-monitor (`_isWebAnchorTop`)
  - Oculta `br.brunogama.shelldeck.GeminiWeb` também na pílula de janelas (`lib/windowPillApplet.js`)
  - Refina `build_page_js()` (`aria-checked="false"` e `siblings.length === 2`) e `build_page_css()` (aplica `max-width: 86%` só em `.input-area-container` e remove wildcard `[class*="background"]`)
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.7-1
- **Gemini Web — polimento visual, ancoragem sobre o botão, animação fluida e ocultação na Dock:**
  - Oculta o seletor `Chat` / `Tarefas` mantendo `Chat` ativo por padrão via `WebKit.UserScript` seguro (`lib/shelldeck_gemini_web.py`)
  - Redesenha o campo de prompt: menos largo (`max-width: 86%` centralizado), pílula glass moderna de camada única (`border-radius: 26px`) e remoção da borda dupla interna
  - Oculta o processo auxiliar `br.brunogama.shelldeck.GeminiWeb` da Dock (`lib/dock.js`), da barra de tarefas (`lib/taskbarApplet.js`) e do Window Deck (`lib/windowDeck.js`)
  - Ancora o formato flutuante diretamente acima do botão do Gemini (na Dock ou barra superior) em vez do centro da tela (`lib/geminiOverlay.js`)
  - Adiciona animação fluida de abertura e fechamento (`Clutter.AnimationMode.EASE_OUT_BACK` / `EASE_IN_QUAD`) emergindo do botão do Gemini
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.6-1
- **Gemini Web — página de erro offline própria e limpeza no SIGTERM (`lib/shelldeck_gemini_web.py`):**
  - Substitui a página de erro padrão do WebKit por página glass própria via `load_alternate_html(...)` (retornando `True` em `_on_load_failed`), garantindo contraste e legibilidade no cenário sem rede mesmo com o WebView transparente
  - Ignora erros de carga cancelada (`WebKit.NetworkError.CANCELLED` e `FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE`) sem falso aviso
  - Garante limpeza de imagem temporária pendente também nos handlers de `SIGTERM`/`SIGINT`
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.5-1
- **Correções da auditoria do Gemini Web (`lib/shelldeck_gemini_web.py`, `lib/geminiOverlay.js`):**
  - Aplica fundo transparente no WebView apenas em `gemini.google.com` (`COMMITTED`/`FINISHED`) e usa fundo opaco em páginas externas/SSO e em `load-failed` (evitando texto preto sobre fundo escuro sem conexão)
  - Restringe seletores do `build_page_css` (remove `header` e `fieldset` genéricos, `.disclaimer-container` e seletor por substring `[class*="hallucination-disclaimer"]`)
  - Fecha o popover `⋯` ao ocultar a janela, limpa prompt/imagem pendentes ao alternar para o Overlay nativo, encerra o processo WebKit ao mudar para `'native'`, remove código morto (`_cycle_layout`, `LAYOUT_LABELS`) e ajusta alfa do shell para `0.95`
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.4-1
- **Gemini (Overlay nativo como padrão + redesenho glass do Gemini Web + limpeza de prefs):**
  - Restaura o **Overlay nativo em vidro do ShellDeck** como interface padrão (`gemini-ui-mode = 'native'`), mantendo o Gemini Web como opção alternável a qualquer momento
  - Remove o toggle duplicado "Mostrar Gemini na barra superior" nas Preferências do Gemini (`prefs.js`)
  - Redesenha a janela do Gemini Web (`lib/shelldeck_gemini_web.py`) no padrão glass do ShellDeck: cantos arredondados (`24px`), superfície translúcida com brilho aurora do accent, barra minimalista com drag-pill central e menu `⋯` em popover (com Histórico, Formato Lateral/Flutuante/Expandido, Sempre no topo, Recarregar e atalho para voltar ao Overlay nativo)
  - Aprofunda o CSS injetado no `gemini.google.com` para fundo transparente integrado ao container glass, campo de prompt e bolhas no estilo ShellDeck e remoção de avisos/rodapé duplicados
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.3-1
- **Gemini Web (`lib/shelldeck_gemini_web.py`):**
  - Corrige assinatura de `_on_done(wv, res, *_)` no callback de `evaluate_javascript` (evitando `TypeError` de 3 argumentos com `user_data` que impedia retries e fallback do prompt)
  - Propaga `preserve_clipboard` entre retries de `_deliver_payload` para não sobrescrever uma imagem copiada com texto caso o editor ainda não esteja pronto
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.2-1
- **Correções finais da auditoria do Gemini Web (`lib/wallpaperAccent.js`, `extension.js`, `prefs.js`, `lib/shelldeck_gemini_web.py`, `lib/geminiOverlay.js`):**
  - Corrige `_rgbToHex()` para multiplicar canais `0..1` por `255` e zera `_currentHex` ao desligar `liquid-glass-accent-sync`
  - Corrige callback ao vivo do tema em `extension.js` (`this._geminiOverlay?.refreshWebTheme?.()`)
  - Corrige padrão do `pkill` em "Limpar sessão" (`python3 .*/lib/[s]helldeck_gemini_web\.py`) para não encerrar o próprio `sh -c` antes do `rm -rf`
  - Restringe abertura externa em `decide-policy` (`NAVIGATION_ACTION`) a `LINK_CLICKED`, preservando iframes de terceiros e redirecionamentos OAuth/SSO
  - Limita prompts enviados ao helper a 16.000 caracteres (evitando bloqueio do pipe de 64 KB), envia `SIGTERM` gentil no encerramento, evita sobrescrever imagem no clipboard e limpa PNG pendente em novo `show`
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.1-1
- **Correções da auditoria do Gemini Web (`lib/shelldeck_gemini_web.py`, `lib/geminiOverlay.js`, `lib/wallpaperAccent.js`, `extension.js`, `prefs.js`):**
  - Corrige cópia de imagem para o clipboard em GTK4 (`cb.set(tex)` em vez de `set_texture`), apagando o PNG temporário somente após sucesso e limpando pendentes no encerramento
  - Restringe navegação interna e injeção de prompt/imagem estritamente aos hosts permitidos (`gemini.google.com` para injeção; `http`/`https` externos abrem no navegador padrão; remove `www.google.com` e desativa `javascript_can_access_clipboard`)
  - Expõe `wallpaperAccent.currentHex` em `WallpaperAccentSync` + `global._shelldeck` e sincroniza o tema do Gemini Web ao vivo via `refreshWebTheme()`
  - Detecta falha antes do evento `ready` (ex.: `webkitgtk6.0` ausente) para cair automaticamente no overlay nativo preservando prompt/imagem
  - Usa escrita assíncrona em fila (`write_bytes_async`) com limite de 128 KB, envio automático opcional em `askDirect`, retries ao localizar o editor/janela Wayland, match estrito por `gtk_application_id`/`wm_class`, `unmaximize()` sem argumento no Mutter 51 e confirmação + encerramento do helper antes de limpar sessão nas Preferências
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.38.0-1
- **Gemini Web Embutido (`lib/shelldeck_gemini_web.py`, `lib/geminiOverlay.js`, `prefs.js`, `schemas/`):**
  - Novo helper leve em GTK4 + Libadwaita + WebKit 6.0 que embute `gemini.google.com` com CSS injetado (`UserStyleSheet`) adaptado ao tema escuro e à cor de destaque do ShellDeck, sessão persistente em `~/.local/share/shelldeck/gemini-web/` e abertura instantânea em background
  - Abre sempre em uma nova conversa vazia mantendo todo o histórico acessível pelo botão de Histórico na barra superior (configurável em `gemini-web-fresh-chat`)
  - Três formatos testáveis e configuráveis nas Preferências e ao vivo na barra superior do Gemini (`sidebar` lateral direito, `floating` compacto acima da Dock e `wide` expandido), com opção de voltar ao overlay nativo (`gemini-ui-mode`) e botão para limpar sessão Web
  - Posicionamento automático da janela Wayland via GNOME Shell (`window-created` + `move_resize_frame` + `make_above`), mantendo as animações de abertura e a integração com SmartPrint/Clipboard/Drop Shelf
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.19-1
- **Refinos da auditoria (`lib/applets.js`, `changelog.json`):**
  - Junta linhas de continuação recuadas na saída do `resolvectl dns` (`replace(/\r?\n[ \t]+/g, ' ')`) antes de filtrar interfaces vazias, preservando o nome da interface em listas longas de DNS/DoT
  - Completa o histórico em `changelog.json` (2.37.13 a 2.37.19) sem lacunas para o diálogo "O que há de novo"
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.18-1
- **Refinos da auditoria (`lib/applets.js`, `changelog.json`, remoção de `lib/vpnDnsApplet.js`):**
  - Filtra interfaces sem servidores DNS (linhas terminadas em `:`, ex.: `Link N (docker0):`) na saída de `resolvectl dns` antes do `.slice(0, 6)` em `WifiApplet._readResolvedDns()`
  - Remove o módulo órfão `lib/vpnDnsApplet.js` (unificado em `WifiApplet`)
  - Atualiza `changelog.json` para `2.37.18` para exibir as novidades recentes em "O que há de novo"
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.17-1
- **Dock — Lixeira e Tooltips (`lib/dock.js`):**
  - Notificação ao esvaziar a Lixeira agora usa fonte própria (`MessageTray.Source` "Lixeira") com ícone `user-trash-symbolic` (e `dialog-warning-symbolic` em erro), eliminando o ícone genérico de engrenagem ("Sistema")
  - Evita duplicação na tooltip das pastas de workspaces (ex.: `Estudo · Estudo` → `Estudo`) quando o nome da pasta coincide com o rótulo do perfil associado
- **Barra do Print (`lib/smartPrint.js`):**
  - Adiciona ícones que faltavam nos botões `OCR` (`scanner-symbolic`), `Gemini` (`icons/gemini-symbolic.svg`), na barra de gravação (`Parar (MP4)`, `GIF` e `Teclas`) e desenha ícones vetoriais Cairo nítidos para todas as ferramentas de anotação (`select`, `arrow`, `line`, `rect`, `ellipse`, `highlight`, `text`, `step` e espessura do traço)
- **Wi-Fi, Rede, VPN e DNS (`lib/applets.js`, `extension.js`, `lib/appletManager.js`, `prefs.js`):**
  - Unifica o applet de VPN e DNS dentro do applet `Wi-Fi, Rede, VPN e DNS` (com detalhes de interface/IP/gateway das VPNs, servidores DNS por conexão, domínios de busca e saída do `resolvectl dns`), migrando automaticamente usuários com `vpndns` ativo para `wifi`
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.16-1
- **Card de Clima (`lib/sidePanel.js`, remoção de `lib/weatherAmbient.js`):**
  - Remove a faixa atmosférica ("Desktop Vivo" / `createWeatherAmbientStrip`) do card de Clima (Painel Lateral e Widget do Desktop, modos normal e compacto) para manter o visual limpo sem a barra escura no meio do card
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.15-1
- **Refinos da auditoria do blur (`lib/blur.js`, `lib/hwProfile.js`):**
  - Arredonda `x, y, w, h` na entrada de `RoundedBlur.layout()` evitando costuras subpixel em escalas fracionárias
  - Mantém `blurMaxBands: 0` (1 único `Shell.BlurEffect`) no perfil `low` para preservar economia de shaders/VRAM em iGPUs fracas/4K (sem tint escuro em `.meny-blur-backing`), mantendo `balanced: 2` (5 faixas) e `high: 3` (7 faixas), e atualiza comentários de `blur.js`
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.14-1
- **Fundo de blur dos Widgets de Desktop e superfícies Glass (`lib/blur.js`, `lib/hwProfile.js`, `stylesheet.css`, `lib/desktopWidgets.js`, `lib/notificationCenter.js`):**
  - Corrige a geometria de faixas do `RoundedBlur.layout()` para que os cantos cubram `[1..r]` e a faixa central `[r..h-r]` ocupe 100% da largura interna (`inset = 1px`), eliminando a moldura lateral de 5 px sem blur e o degrau retangular nos cantos dos widgets (Clima e todos os demais)
  - Define `.meny-blur-backing { background-color: transparent; }` removendo o tint retangular escuro que acentuava o recorte atrás das bordas arredondadas CSS
  - Ajusta `blurMaxBands` no perfil de hardware (`low: 1`, `balanced: 2`, `high: 3`) para garantir cantos suaves e faixa central de largura total em todos os perfis
  - Corrige `_hasLiveWidgets()` em `desktopWidgets.js` (`entry.data?.id` em vez de `entry.id`) restaurando a atualização em tempo real dos widgets Monitor e Internet ao vivo no desktop, e repassa `radiusActor: actor` na Central de Notificações
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.13-1
- **Menu de contexto do desktop (`lib/wallpaperEngine.js`):**
  - Remove o ícone do item "Alterar plano de fundo…" (`PopupMenuItem`) para manter o padrão visual nativo do GNOME
  - Mantém o primeiro item nativo de plano de fundo oculto via `notify::visible` e `open-state-changed` (inclusive após lock/unlock), restaurando `Main.sessionMode.allowSettings` e desconectando sinais/menus destruídos no `disable()`
- **Overview & Workspaces (`lib/appGridEnhancer.js`, `stylesheet.css`):**
  - Oculta o overlay das pílulas de workspaces durante `window-drag-*` e `item-drag-*` e torna as pílulas `St.Bin` não-reativas, desbloqueando o arraste de janelas e apps para as miniaturas de workspaces no Overview
- **Blur e estabilidade (`lib/blur.js`, `lib/notificationCenter.js`, `lib/desktopWidgets.js`, `lib/shortcutCheatSheet.js`, `lib/updateDialog.js`, `lib/appletManager.js`, `lib/embedded.js`):**
  - Reescreve a geometria de faixas/cantos do `RoundedBlur` acompanhando o `border-radius` CSS (HiDPI) e respeitando o perfil de hardware em `maxBands`
  - Reaproveita blur dos cards na Central de Notificações, sincroniza o diálogo de atualização e mantém o brilho dos widgets de desktop acima do fundo após arraste
  - Protege parsing de `layout` não-objeto em `appletManager` e desfaz `enable()` parcial / restaura bandeja e Music Pill após desbloqueio em `embedded`
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.12-1
- **LAN Drop (`lib/shelldeck_drop.py`):**
  - Corrige regressão da v2.37.10 registrando `daemon.active[tid]` sob `daemon.lock` também no caminho de auto-aceite / par confiável (restaurando progresso e velocidade no applet)
  - Envia respostas HTTP `409`/`429` fora do `daemon.lock` e garante limpeza de `daemon.pending[tid]` com `try/finally` em volta de `ev.wait()`
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.11-1
- **Troca de janelas no Mini Mission Control (`lib/appFoldersUi.js`, `lib/windowPillApplet.js`):**
  - Usa `global.display.get_current_time_roundtrip()` em `activateWindowReliably()` nos retries de `idle_add`/`timeout_add` (em vez de `global.get_current_time()` que retornava `0` e era ignorado pelo focus-stealing prevention do Mutter em apps Electron/Chromium)
  - Adia `activateWindowReliably(w)` para o `idle_add` imediatamente após `this.menu.close(false)` em `WindowPillApplet`, evitando que o `popModal` do `PopupMenu` devolva o foco à janela anterior (com cancelamento limpo no `destroy()`)
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.10-1
- **Refinos da auditoria (`lib/shelldeck_drop.py`, `lib/dock.js`, `lib/notificationCenter.js`, `lib/motion.js`, `lib/wallpaperCore.js`, `changelog.json`):**
  - Corrige condição de corrida em `/api/offer` do LAN Drop reservando `transfer_id` (em `pending`/`tokens`) e aplicando limite global (5) + por IP (2) dentro da mesma seção crítica `daemon.lock`
  - Atualiza foco dos botões de pasta (`_foldersBox`) em `_refreshFocusAndDots()` e conecta `tracked-windows-changed` no `Shell.WindowTracker` da Dock
  - Usa `\b` nas regexes de `inferNativeActionIcon` e restringe destaque primário a ações positivas mapeadas (evitando destacar "Recusar"/"Cancelar")
  - Só marca `_triggered = true` no `FpsGuard` quando houver efeitos realmente reduzidos e valida host `https://(w|th).wallhaven.cc/` no Wallhaven
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.9-1
- **UI de Notificações (`lib/applets.js`, `lib/galaxyContinuity.js`, `lib/notificationCenter.js`, `stylesheet.css`):**
  - Corrige largura do painel de Histórico de Notificações e Agrupadas (`width: 24em; max-width: 24em` em `.sd-notif-panel` + quebra/ellipsize do corpo), impedindo que o popup se estique pela tela inteira
  - Cria `MessageTray.Source` dedicado (`Galeria` com `folder-pictures-symbolic`) para notificações de sincronização de fotos do celular, com miniatura da foto mais recente e ações rápidas com ícones (`Abrir Galeria` e `Abrir pasta`)
  - Infere ícones simbólicos e estilo primário para ações nativas em `NotificationCenter`, reseta gradiente/sombra em `.sd-nc-btn` e restringe a heurística de caminhos de texto a pastas (sem abrir arquivos arbitrários de notificações externas)
- **Auditoria de Estabilidade, Performance e Segurança (`lib/dock.js`, `lib/edgeGlow.js`, `extension.js`, `prefs.js`, `lib/prefs/wallpapersPage.js`, `lib/shelldeck_drop.py`, `lib/motion.js`, `lib/updateDialog.js`, `lib/updates.js`, `lib/wallpaperCore.js`, `lib/hudOsd.js`, `lib/desktopClock.js`, `lib/lockScreenClock.js`, `changelog.json`):**
  - Dock reage a `window-created` / `destroy`, atualiza foco e indicadores de janelas em memória (`_refreshFocusAndDots`) sem reconstruir todos os ícones no Alt+Tab, consulta janelas ao vivo nos cliques e pausa polling de `git status` quando oculta
  - `EdgeGlow` redesenhado para 4 faixas estreitas nas bordas em vez de canvas 4K de tela cheia
  - Protege `this._lockScreen?.onLocked()`, preserva `_desktopClock` em rebuilds e evita vazamento de `_readyId` em `extension.js`
  - Restringe `pkexec` no instalador GDM a scripts instalados em `/usr/share/`
  - LAN Drop ignora symlinks ao enviar pastas, valida espaço livre em disco, impede sobrescrita de `transfer_id` e limita ofertas pendentes simultâneas
  - Corrige `_triggered` no `FpsGuard`, `onStopped` no `UpdateDialog`, regex de `friendlyError` no DNF, validação de URL do Bing/Wallhaven, guarda de `ancMode` no `hudOsd`, alinhamento de minuto nos relógios, remove módulo morto `lib/calendarExtras.js` e atualiza `changelog.json` para `2.37.9`
* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.8-1
- **UpdateDialog minimizado + cancelamento do Polkit (`lib/updateDialog.js`):**
  - Registra `_sawAuthModal` mesmo quando a janela de atualização já está minimizada no ícone do Fedora, fechando silenciosamente se o usuário cancelar a senha no Polkit

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.7-1
- **Cancelamento limpo do Polkit no UpdateDialog (`lib/updateDialog.js`):**
  - Fecha silenciosamente sem flash nem tela/notificação de erro ao cancelar a senha do Polkit (`Sem autorização` / `_sawAuthModal` + debounce de 180 ms no reveal após fechar o modal)
  - Acompanha também `notify::visible` dos modais no `modalDialogGroup` e remove resquícios da fase `autorizando`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.6-1
- **Atualizações sem senha duplicada (`lib/updates.js`, `lib/updateDialog.js`):**
  - Remove a autorização manual antecipada (`org.freedesktop.policykit.exec`) em `UpdateTransaction`, seguindo o padrão nativo do Fedora/GNOME Software: pacotes assinados atualizam sem senha para usuários do grupo `wheel`, e pacotes não assinados/terceiros pedem a senha do Polkit apenas 1 vez sob demanda em `do_transaction`
  - Sincroniza `UpdateDialog` com `Main.layoutManager.modalDialogGroup` para recolher suavemente apenas quando o Polkit realmente abrir e retornar assim que fechar
- **Diálogo de senha Polkit no padrão UI Glass do ShellDeck (`lib/polkitGlass.js`, `stylesheet.css`, `extension.js`):**
  - Adiciona `PolkitGlassController` aplicando `RoundedBlur` real, brilho especular e animação suave de entrada ao diálogo oficial de autenticação (`.prompt-dialog`), preservando 100% do fluxo nativo Polkit/PAM
  - Unifica tipografia, campo de senha, mensagens de erro e botões do `.prompt-dialog` no padrão Control Center Glass do ShellDeck

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.5-1
- **Transição Seamless GDM → Desktop (`extension.js`, `lib/desktopClock.js`):**
  - Antecipa a inicialização de `DesktopClockController` para o frame 0 em `_enterUserMode()` (antes do carregamento assíncrono de applets e Dock), eliminando o atraso do relógio do desktop após o login do GDM
  - Impede que o Relógio do Desktop pisque/oculte durante `_startingUp` quando `skip-overview-on-startup` está ativo
  - Anima a entrada suave da Dock (`_fluidEntrancePendingDock`) assim que ela termina de montar no `_start()`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.4-1
- **Aplicar no GDM direto do Estúdio de Wallpapers (`lib/prefs/wallpapersPage.js`, `prefs.js`):** adiciona botão "Aplicar no GDM" (via `pkexec` com `tema/instalar-tema-gdm.sh`) na seção de Sincronização da página Wallpapers, sem precisar ir à tela de Bloqueio & Login
- **Entrada fluida direto do GDM para o Desktop (`extension.js`):** aprimora `_installFluidStartup()` + `_runFluidDesktopEntrance()` para fechar a Visão Geral imediatamente caso já tenha começado a abrir no startup, repassar `callback?.()` em `runStartupAnimation` e animar suavemente a entrada da barra superior e da Dock direto na área de trabalho

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.3-1
- **Botão direito no desktop → Estúdio de Wallpapers (`lib/wallpaperEngine.js`, `lib/prefs/shell.js`, `prefs.js`, `lib/commandPalette.js`, `schemas/`):**
  - Substitui de forma reversível o item "Alterar plano de fundo…" do menu de botão direito da área de trabalho para abrir diretamente a seção **Wallpapers** das Configurações do ShellDeck (em vez do GNOME Control Center padrão)
  - Adiciona chave `prefs-open-page` e `shell.selectPageByKey()` para abrir/focar diretamente a página solicitada (mesmo se a janela de Configurações já estiver aberta) e adiciona o atalho "Wallpaper: Abrir Estúdio de Wallpapers" na Paleta (`Super+K`)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.2-1
- `lib/shortcutCheatSheet.js`: torna `panel` filho direto de `backdrop` (com coordenadas relativas ao monitor e `ev.get_source() === backdrop` para fechar ao clicar fora), garantindo que `Main.pushModal(backdrop)` entregue eventos normalmente ao campo de filtro, rolagem e botões internos do Cheat Sheet

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.1-1
- Corrige todos os 8 achados da auditoria da Onda 5 (`lib/shortcutCheatSheet.js`, `lib/touchpadGestures.js`, `lib/prefs/shortcutsPage.js`, `lib/prefs/shell.js`, `prefs.js`, `schemas/`):
  - **Cheat Sheet & Painel Lateral:** corrige chaves reais (`palette-shortcut`, `spotlight-shortcut`, `smart-print-key` string) e métodos reais (`toggleSidePanel`, `toggleActiveWindowPin`, `toggleFocusedWindow`)
  - **Gestos de Touchpad:** consome o gesto desde o `BEGIN` quando há binding configurado para aquela contagem de dedos (evitando conflito/transição pela metade com o `SwipeTracker` nativo do GNOME) e bloqueia quando há modal aberto (`Main.modalCount > 0`)
  - **Modo segurar Super & modal:** suprime abertura do Overview ao soltar Super após o hold, limpa `_superDown` ao bloquear a tela, move o modal para `backdrop` para cliques fora fecharem o painel e altera o atalho padrão para `Super+F1` (compatível com ABNT2)
  - **Busca das Configurações:** aplica `_sdSkipWidgetIndex` apenas aos grupos dinâmicos de Conflitos e Lista, tornando as opções do Cheat Sheet indexáveis na busca global

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.37.0-1
- **Onda 5 (Final) — Gestos de Touchpad Configuráveis & Cheat Sheet de Atalhos (`lib/touchpadGestures.js`, `lib/shortcutCheatSheet.js`, `extension.js`, `prefs.js`, `lib/prefs/shortcutsPage.js`, `lib/commandPalette.js`, `schemas/`, `stylesheet.css`):**
  - **Gestos de Touchpad (Item 24):** intercepta `Clutter.EventType.TOUCHPAD_SWIPE` nativo no Wayland (opt-in) com ações configuráveis para 4 dedos (Cima/Baixo/Esquerda/Direita — sem conflito com GNOME) e 3 dedos opcionais (Menu Radial, Paleta, Painel Lateral, Sino, Cheat Sheet, Captura OCR, Focus Cinema e Workspaces), além de nova página dedicada **Gestos de Touchpad** nas Configurações
  - **Cheat Sheet de Atalhos (Item 26):** overlay translúcido Liquid Glass listando todos os atalhos ativos do ShellDeck por categoria, com filtro em tempo real, clique para executar na hora, atalho dedicado (`Super+Shift+?`) e modo opcional de segurar `Super` (~900ms, cancelado ao pressionar qualquer outra tecla)
  - **Polimentos da v2.36.1 (`lib/motion.js`, `lib/desktopWidgets.js`):** conta quadros apenas do primeiro `StageView` no `FpsGuardController`, reutiliza instância de `Gio.Settings` em `areAnimationsEnabled()`, chama `syncBlur()` quando `popupIn <= 0` e espelha o layout ativo do monitor em `desktop-widgets` para manter as Preferências sincronizadas

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.36.1-1
- Corrige todos os achados da auditoria da Onda 4 (`lib/motion.js`, `lib/applet.js`, `lib/desktopWidgets.js`, `lib/notificationCenter.js`, `prefs.js`, `assets/claude-symbolic.svg`):
  - **Guardião de FPS (Mutter 51):** usa `global.stage.connect('after-update', ...)` em vez de `Clutter.Threads`, guarda os estados originais e restaura automaticamente ao desligar o Guardião ou no `destroy()`
  - **Perfil de animações e feedback tátil ativos:** conecta `getMotionTokens` e `attachPressFeedback` na classe base `Applet` (`lib/applet.js`, valendo para todos os 34 applets) e em `DesktopWidgetsController` (`lib/desktopWidgets.js`)
  - **Widgets por monitor & redimensionamento:** sincroniza edições das Preferências e o botão "Limpar" com `desktop-widgets-monitor-layouts`, elimina rebuild duplicado em `_saveList`, e reajusta a posição X à tela ao redimensionar para G/Banner
  - **Polimento:** rótulo `Próx. 9h` em `lib/notificationCenter.js` e `assets/claude-symbolic.svg` convertido para `<path fill="#bebebe">` para recolorização simbólica nativa

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.36.0-1
- **Onda 4 — Widgets Redimensionáveis, Microinterações & Ícones Unificados (`lib/desktopWidgets.js`, `lib/motion.js`, `assets/claude-symbolic.svg`, `icons/gemini-symbolic.svg`, `extension.js`, `prefs.js`, `schemas/`, `stylesheet.css`):**
  - **Widgets do Desktop (Item 18 + Extra #3):** ciclo de 4 tamanhos reais (`P · M · G · Banner`), alinhamento magnético em grade de 24px (`desktop-widgets-grid-snap`), trava de layout (`desktop-widgets-locked`) e perfis de layout salvos por monitor (`desktop-widgets-per-monitor`)
  - **Microinterações & Guardião de FPS (Item 15):** novo módulo `lib/motion.js` com perfis de animação (`fast`, `smooth`, `cinema`), helper `attachPressFeedback` e `FpsGuardController` que reduz efeitos pesados automaticamente em quedas sustentadas abaixo de 24 fps
  - **Ícones SVG simbólicos unificados (Item 17):** padroniza `assets/claude-symbolic.svg` e `icons/gemini-symbolic.svg` para `16×16` + `#bebebe` no padrão simbólico GNOME (recolorização automática em tema claro e escuro)
  - **Ajustes da auditoria da Onda 3 (`lib/notificationSmart.js`, `lib/applets.js`):** regex `mensage(?:m|ns)` para singular/plural, remoção da conversa ao adiar na lista expandida, mesclagem do snapshot no Desfazer limpar (5s) e cálculo de "próximas 9h"

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.35.0-1
- **Onda 3 — Central de Notificações v2 (`lib/notificationSmart.js`, `lib/applets.js`, `lib/notificationCenter.js`, `prefs.js`, `stylesheet.css`):**
  - **Agrupamento hierárquico por App e Conversa/Remetente:** o Sino agora agrupa por app e subgrupos por conversa com resumo natural ("3 mensagens de Ana Clara" / "5 em 2 conversas"), expansão em sanfona (`▸`/`▾`) e soneca por app ou por conversa
  - **Categorização inteligente & Filtros rápidos:** classifica automaticamente em `Importantes`, `Mensagens` e `Sistema`, com barra de pills no topo de Agrupadas e Histórico
  - **Busca rápida no Histórico + "Desfazer limpar" (5s):** campo de busca em tempo real no Histórico e barra temporária de 5 segundos para desfazer limpeza acidental do Histórico ou dos grupos
  - **Soneca "Amanhã 9h":** adicionada na Central Flutuante e nos grupos do Sino (além de 5m/15m/1h)
  - **Simulador expandido nas Configurações:** botão "Conversa (3)" para testar agrupamento no popup e "Simular no Sino" via D-Bus real (`org.freedesktop.Notifications`)
  - **Polimento da Onda 2:** executa `onMidpoint` pendente se dois crossfades se sobrepuserem (`lib/wallpaperEngine.js`) e limita `SYNC_CACHE_DIR` a 24 arquivos (`lib/wallpaperCore.js`)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.34.1-1
- Corrige todos os achados da auditoria da Onda 2 (`lib/wallpaperCore.js`, `lib/wallpaperEngine.js`, `lib/prefs/wallpapersPage.js`, `lib/climaApplet.js`, `extension.js`, `schemas/`):
  - **Sync GDM:** corrige a chave gravada de `gdm-wallpaper-path` para `gdm-wallpaper`
  - **Crossfade GNOME Shell 51:** substitui `Clutter.Color` por `St.Widget` estilizado fazendo fade-in antes da troca e fade-out depois
  - **Ciclo do dia:** aplica apenas quando o período do dia muda (ou quando os slots são editados), sem sobrescrever escolhas manuais, online, procedurais ou Desfazer
  - **Cache protegido:** `pruneOnlineCache`, `clearOnlineCache` e `pruneDirByCount` preservam o papel atual, favoritos, histórico e slots do dia
  - **Ciclo solar real:** `lib/climaApplet.js` agora solicita e grava `sunrise`/`sunset` no `weather-last.json`
  - **Memória e segurança:** libera `cr.$dispose()` e `surface.finish()` no gerador procedural, bloqueia downgrade HTTP pós-redirect, valida magic bytes/MIME de imagem, e grava variantes do ImageMagick atomicamente com `mtime` na chave de cache
  - **Prévia ao vivo e slider:** preserva ambas as URIs claro/escuro (`captureBackgroundState`/`restoreBackgroundState`), pausa sync durante hover (`.preview-lock`), grava o papel anterior real no histórico ao clicar e inclui botão Restaurar no slider de teste
  - **Padrões e limpeza:** `wallpaper-sync-lock` e `wallpaper-online-ultrawide` agora vêm `false` (opt-in), listagem local balanceada por pasta e removida linha extra em `extension.js`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.34.0-1
- **Onda 2 — Estúdio de Wallpapers Unificado (`lib/wallpaperCore.js`, `lib/wallpaperEngine.js`, `lib/prefs/wallpapersPage.js`, `lib/desktopClock.js`, `lib/depthClockCore.js`, `lib/commandPalette.js`, `extension.js`, `prefs.js`, `schemas/`):**
  - **Galeria com Prévia ao Vivo, Favoritos e Histórico/Desfazer:** grade de miniaturas com hover-preview sem gravar (restaura ao sair), clique para aplicar, estrela ★ de favoritos e histórico dos últimos 20 papéis com ação "Desfazer anterior" nas Configurações e na Paleta (`Super+K`)
  - **Papel por Horário e Luz do Dia:** troca automática entre Amanhecer, Dia, Entardecer e Noite usando nascer/pôr do sol (com crossfade suave respeitando `enable-animations`) e slider interativo `00h–24h` para testar o ciclo
  - **Fontes Online:** Bing Foto do Dia (UHD), Wallhaven (com filtro Ultrawide 21:9), NASA APOD e Picsum, com cache limitado em `~/.cache/shelldeck/wallpapers/online` e atualização automática opcional
  - **Papéis Procedurais em Cairo:** geração local em 1080p/QHD/Ultrawide (Mesh Glass, Aurora Boreal, Topográfico, Grain Minimal e Derivado do Acento do Sistema)
  - **Sincronização Desktop + Bloqueio + GDM:** aplica o mesmo papel na Tela de Bloqueio (com desfoque e escurecimento opcionais em cache via ImageMagick) e mantém o caminho do GDM sincronizado
  - **Depth Effect Expandido:** seletor do elemento atrás do sujeito (Relógio + Data, Saudação, Próximo Prazo ou Clima), ajuste fino vertical (Y%) e escala, além de pré-visualização da máscara recortada nas Configurações
  - **Polimento da Onda 1 (`lib/prefs/shell.js`):** sincroniza seleção na sidebar mesmo com `keepSearch=true`, retorna à lista de Applets ao limpar a busca se um applet estiver aberto e devolve foco à busca com seta `↑` na primeira linha

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.33.1-1
- Corrige achados da auditoria da Onda 1 (`lib/prefs/shell.js`, `lib/prefs/helpers.js`, `lib/prefs/shortcutsPage.js`, `prefs.js`):
  - Evita indexar linhas recriadas/duplicadas da página "Atalhos & Conflitos" (`_sdSkipWidgetIndex`) e adia o primeiro `refresh()` de `ShortcutRegistry` até `buildSearchIndex()`
  - Melhora `scrollAndHighlightWidget` para expandir `Adw.ExpanderRow` fechados e aguardar a alocação do GTK (com retry suave) antes de rolar
  - Adiciona `Adw.Breakpoint` (`max-width: 680sp`) para colapsar a sidebar em janelas estreitas
  - Corrige propriedade CSS GTK4 (`margin-right` em `.sd-conflict-badge`), mantém resultados da busca abertos ao clicar (com navegação por seta `↓` na busca) e atualiza textos/keywords da seção Wallpapers e Relógio

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.33.0-1
- **Onda 1 — Redesenho completo das Configurações (`prefs.js`, `lib/prefs/shell.js`, `lib/prefs/helpers.js`, `lib/prefs/shortcutsPage.js`):**
  - Corrige os botões da janela de Configurações removendo o botão manual de maximizar e sincronizando `decoration-layout` dinamicamente com `org.gnome.desktop.wm.preferences -> button-layout` (respeitando exatamente Minimizar e Fechar como no resto do sistema)
  - Modulariza a base de Preferências em `lib/prefs/` e reorganiza a sidebar em seções mais granulares (separando Wallpapers, Relógio & Profundidade, Pastas & Stacks da Dock, Alternador & Janelas, Foco & Privacidade, Resumo do Dia e Automações/Rules)
  - Busca global turbinada (`Ctrl+F` + `Enter`) com ranking por relevância, sinônimos/keywords, breadcrumbs completos, scroll automático e destaque visual (`.sd-search-hit`) no item encontrado, além de filtro rápido no submenu de Applets
  - Botão **Restaurar padrão** por página com confirmação (`Adw.AlertDialog`) e indicador discreto de páginas com opções personalizadas
  - Nova página **Atalhos & Conflitos** + detector automático em tempo real que sinaliza atalhos duplicados entre recursos do ShellDeck com navegação em 1 clique

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.32.5-1
- Aumenta o respiro vertical nos cartões da lista de Wi-Fi (`.sd-wifi-list .sd-cc-row` com `padding: 10px 11px` e `.sd-wifi-list .sd-cc-sub` com `padding-top: 2px`) para a legenda ("Conectada", "Protegida", "Aberta") não ficar imprensada na borda

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.32.4-1
- `lib/sidePanel.js`: alinha `loadNotes()` ao arquivo `local` (mesma fonte canônica de `mutateNotes` e `notasApplet`) e ressincroniza a UI via `loadNotes()` em caso de abort ou erro na fila de escrita

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.32.3-1
- `lib/sidePanel.js`: `mutateNotes` agora relê o arquivo `local` (fonte canônica do applet Notas), aborta a escrita se `readFileStrictAsync(local)` retornar `!ok` e só re-renderiza se `loaded && prof === curProfile`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.32.2-1
- Fecha os 2 ajustes finais da auditoria da v2.32.1:
  - `lib/galaxyApplet.js`: restaura âncora imediatamente se `menu.open(true)` não abrir e protege `_restoreMenuAnchor()` no `destroy()` com `if (this._dockAnchor)`
  - `lib/sidePanel.js`: relê o arquivo mais recente antes de gravar mutações em `_cardNotes()` (`mutateNotes`), evitando sobrescrever edições feitas pelo applet Notas

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.32.1-1
- Corrige achados da auditoria da v2.32.0:
  - **Ecossistema / Celular na Dock (`lib/galaxyApplet.js`):** usa `this.menu._boxPointer.updateArrowSide(side)` (atualizando `_userArrowSide` no GNOME Shell 51), restaura `sourceActor`/`_arrowSide` também em `destroy()` via `_restoreMenuAnchor()` e fecha o popup se o `anchor` da Dock for destruído
  - **RoundedBlur (`lib/blur.js`):** ajusta o inset para `r - (i * bandH + 1)` (evitando vazamento de blur fora do raio de 16px) e garante `Math.max(1, w - 2 * inset)` também nas faixas inferiores
  - **Notas Rápidas (`lib/sidePanel.js`):** preserva linhas originais (`rawLines`), evita recarregar `notasApplet` quando `_dirty` estiver ativo, adiciona `.catch()` em `writeQueue`, limpa a lista ao trocar perfil e exibe contador `+N mais` acima de 12 notas
  - **Wi-Fi conectado (`stylesheet.css`, `styles/claro.css`):** usa `box-shadow: inset 3px 0 0` em vez de `border-left: 3px` para zero deslocamento de alinhamento

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.32.0-1
- Polimento geral de UI e correções visuais reportadas:
  - **Wi-Fi, Rede e VPN (`lib/applets.js`, `lib/wifiList.js`, `stylesheet.css`, `styles/claro.css`):** largura estável no card de velocidade (2 colunas homogêneas + `min-width: 296px`) para o menu não pular de largura; `padding-right: 10px` na lista de Wi-Fi para a barra de rolagem não sobrepor os cadeados; remoção do tick `✓` e destaque em tom verde (`.sd-wifi-connected`) na rede ativa para alinhamento perfeito
  - **Menu Fedora (`lib/logoApplet.js`):** move "Sistema em dia · verificado às HH:MM" do Hero Card do topo para o subtítulo do card Atualizações, evitando redimensionamento e texto duplicado
  - **Celular nas Stacks da Dock (`lib/galaxyApplet.js`):** implementa `toggleAt(anchor, St.Side.BOTTOM)` com restauração em `onClose()` para abrir o popup do Ecossistema acima do ícone da Dock (em vez do topo da tela) e substitui o ícone da aba Watch por `icons/watch-symbolic.svg` (smartwatch)
  - **Widgets de Desktop (`lib/blur.js`, `lib/desktopWidgets.js`):** corrige o cálculo de faixas de `RoundedBlur` (`(i + 0.5) * bandH`) e alinha o raio para `16px` (`maxBands: 4`), eliminando os 4 quadrados nos cantos dos widgets
  - **Badges de Applets (`stylesheet.css`, `styles/claro.css`):** uniformiza `.meny-card-badge` no tom azul/ciano suave para todos os applets
  - **Notas Rápidas (`lib/sidePanel.js`):** converte o card de caixa gigante para lista compacta no padrão de Tarefas (entrada de 1 linha `"Nova nota..."` + `+` e itens individuais com remoção rápida)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.31.1-1
- Corrige achados da auditoria do applet unificado **Wi-Fi, Rede e VPN** (`lib/applets.js`):
  - Reseta `_prevNet` e histórico do gráfico quando `net-show-speed` está desligado e o menu fechado (e ignora deltas `> 10s`), evitando leitura falsa na primeira amostra ao abrir o menu
  - Protege `_fetchPublicIp` contra cliques repetidos (`_fetchingIp` + `reactive = false`) e limpa o IP público do botão ao fechar o menu (`onClose`)
  - Inclui o nome da conexão em `_vpnKey` (`uuid:id`) para refletir VPNs renomeadas no NetworkManager

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.31.0-1
- Unifica os applets "Rede e VPN" (`rede`) e "Wi-Fi e Rede" (`wifi`) em um único applet **Wi-Fi, Rede e VPN** (`lib/applets.js`, `extension.js`, `lib/appletManager.js`, `prefs.js`):
  - Integra velocidade de download/upload ao vivo na barra (opcional via `net-show-speed`), gráfico Cairo em tempo real, IP local, consulta sob demanda de IP público e switches liga/desliga de VPN/WireGuard (NetworkManager) diretamente no popup de `WifiApplet`
  - Migra automaticamente `'rede'` → `'wifi'` na lista salva de applets (`extension.js`), preserva o widget "Internet ao vivo" (`side-panel-widgets`/`desktopWidgets.js`) e remove `lib/redeApplet.js`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.30.3-1
- Reorganiza o menu do Logo (`lib/logoApplet.js`): remove o switch "Verificar atualizações auto" do card de Atualizações (mantido nas Configurações com padrão ativo `update-auto: true`) e move "Sempre ativo (não suspender)" para um bloco próprio separado do card de Atualizações

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.30.2-1
- Adiciona regras de `.sd-card-ico-btn-warn` (base, `:hover`, `:focus`) e `.sd-card-ico-btn-danger` (`:hover`, `:focus`) no tema claro (`styles/claro.css`), preservando avisos âmbar e ações destrutivas vermelhas dentro de `.painel-menu`
- Adiciona `.sd-card-ico-btn-warn:hover, :focus` em `stylesheet.css` para que botões em estado de aviso não percam o destaque âmbar ao manter foco após clique

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.30.1-1
- Remove resíduo CSS sem uso (`.sd-sp-size-bar` e `.sd-sp-resize-btn`) e alinha os 5 botões de cabeçalho do Painel Lateral e Widgets de Desktop (`lib/sidePanel.js`) ao padrão `sd-card-ico-btn` (usando `sd-card-ico-btn-danger` no botão remover e mantendo `sd-dw-hdr-btn` com `:focus`)
- Adiciona `:focus` em `.sd-card-ico-btn-on` e `.sd-card-ico-btn-danger` (`stylesheet.css`) e em `.sd-card-ico-btn` / `.sd-card-ico-btn-on` (`styles/claro.css`) para evitar perda de destaque ao focar por clique ou teclado

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.30.0-1
- Fecha os achados da auditoria da Onda 3 (`lib/sidePanel.js`, `lib/appletManager.js`, `stylesheet.css`): adiciona `:focus` em todos os estados `-on` (`.sd-seg-btn-on`, `.sd-sp-tile-on`, `.sd-dw-cat-btn-on`, `.sd-dw-picker-tile-on`), restaura indicador ciano de fixado em `.sd-sp-iconbtn.casa-pill-on`, padroniza `pinBtn`/`closeBtn` em `26×26px` (removendo dimensões fixas no JS), alinha o botão fechar da Galeria de Applets em `lib/appletManager.js` (`sd-card-ico-btn`) e remove contorno branco no hover de `.sd-app-folder-tile`
- Onda 4 (final) do alinhamento global de UI (`stylesheet.css`, `styles/claro.css`, `.agent/rules/applet-popup-ui.md`): alinha Drop Shelf (`.sd-shelf*`, `.sd-galaxy-pill*` incluindo tema claro) e Diálogo de Atualização (`.sd-update-*`), e consolida o Design System Global permanente em `.agent/rules/applet-popup-ui.md`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.29.0-1
- Fecha os 3 micro-ajustes da auditoria da Onda 2 (`lib/appFoldersUi.js`, `lib/galaxyWidgets.js`, `stylesheet.css`): `x_expand: true` nos botões internos do trilho de perfil, `border: 1.5px solid transparent` no tile base da pasta para eliminar salto no drop e `y_align: CENTER` no botão de silenciar chamada
- Onda 3 do alinhamento global de UI ao novo Design System (`lib/sidePanel.js`, `lib/desktopWidgets.js`, `stylesheet.css`):
  - Painel Lateral e Widgets de Desktop: botão-ícone direto (1 clique) para alternar tamanho Compacto/Normal dos cards (removendo `sizeBar` de texto), cabeçalhos com hairline, botões `26×26px` com `:focus` e superfícies translúcidas contínuas sem bordas duras
  - Galeria de Widgets (`sd-dw-picker`): cabeçalho slim com botão fechar `sd-card-ico-btn`, busca com foco ciano sem salto, barra de categorias em trilho segmentado limpo e tiles suaves

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.28.1-1
- Corrige achados da auditoria da Onda 2 (`lib/appFoldersUi.js`, `lib/galaxyWidgets.js`, `stylesheet.css`, `styles/claro.css`):
  - Restaura destaque ciano do drag-and-drop em `.sd-app-folder-tile.sd-app-folder-tile-drop` (acima de `.sd-app-folder-tile` e `.sd-app-folder-tile-focused`)
  - Adiciona regras de tema claro para `.sd-dl-act` (`styles/claro.css`), foco de teclado `.sd-dl-act:focus` e converte botão `Silenciar` da chamada em botão-ícone (`lib/galaxyWidgets.js`)
  - Usa modo `compact: true` no trilho de perfis do editor de pastas (`lib/appFoldersUi.js`) e melhora contraste de `.sd-app-folder-entry`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.28.0-1
- Onda 2 do alinhamento global de UI ao novo Design System (`lib/appFoldersUi.js`, `stylesheet.css`):
  - Pastas de Apps na Dock: cabeçalho com hairline inferior, botão editar circular `26×26px` (`sd-card-ico-btn`), seletor de perfil convertido para trilho segmentado unificado (`makeSegmentedBar`) e editor/tiles sem bordas duras
  - Dock Window Previews & Stacks: cabeçalhos com hairline inferior, cards de preview e tiles de Stacks translúcidos contínuos alinhados ao Mini Mission Control e botões `.sd-dl-act` padronizados em `26×26px` circular (preservando hover vermelho em `.sd-dl-del` e `.sd-pin-close-btn`)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.27.1-1
- Corrige achados da auditoria da Onda 1 (`lib/windowPillApplet.js`, `stylesheet.css`, `styles/claro.css`):
  - Expande a barra do cabeçalho (`headerWrap` com `x_expand: true`) para que o hairline inferior cubra toda a largura do Mini Mission Control
  - Evita encolhimento duplo de `em` em `.sd-wpill-ws-name` e `.sd-wpill-ws-count`, adiciona `:hover` na aba selecionada e `box-shadow: none`
  - Corrige contraste de `.sd-wpill-mc-title` (`#1c1c1e`), `.sd-wpill-mc-empty` (`#55555a`) e cards no tema claro (`styles/claro.css`)
  - Restaura foco visível em `.sd-switcher-entry:focus` e espaçamento compacto em `.sd-ag-cat-bar-compact`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.27.0-1
- Onda 1 do alinhamento global de UI ao novo Design System (`lib/windowPillApplet.js`, `stylesheet.css`, `styles/claro.css`):
  - Mini Mission Control (`WindowPillApplet`): abas de áreas de trabalho unificadas em trilho segmentado único (`sd-seg-bar`) com separador hairline, botão `+` circular `26×26px` e cards de miniatura sem bordas duras (com suporte ao tema claro)
  - App Grid (`sd-ag-*`), Alt+Tab Glass Switcher (`sd-switcher-*`) e Window Deck (`sd-wdeck-*`): barras de categorias/workspaces/filtros alinhadas ao estilo segmentado limpo, cabeçalho com hairline e cards translúcidos contínuos sem bordas pesadas

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.26.7-1
- Restringe reaproveitamento do último workspace vazio em `switchToProfileWorkspace` (`lib/appFoldersUi.js`) ao modo `Meta.prefs_get_dynamic_workspaces()` e ignora janelas `is_on_all_workspaces()` ao checar se o workspace está vazio

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.26.6-1
- Reaproveita o último workspace vazio em `switchToProfileWorkspace` (`lib/appFoldersUi.js`) antes de chamar `append_new_workspace`, evitando deslocamento de índices pelo Mutter com workspaces dinâmicos

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.26.5-1
- Cria automaticamente um novo workspace vinculado ao perfil em `switchToProfileWorkspace` (`lib/appFoldersUi.js`) quando nenhum workspace existente possui o perfil da pasta (ex.: workspaces dinâmicos com menos de 3 áreas), sem sobrescrever perfis existentes
- Lê `wm.get_active_workspace_index()` no momento do clique na aba do Mini Mission Control (`lib/windowPillApplet.js`)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.26.4-1
- Impede que abrir pastas ou apps na Dock sobrescreva o perfil de todos os workspaces (`lib/appFoldersUi.js`): `switchToProfileWorkspace` ativa o workspace correspondente ao perfil em vez de renomear a área atual para o perfil da pasta
- Sincroniza imediatamente a troca de workspace no Mini Mission Control (`lib/windowPillApplet.js`): clicar em uma aba já ativa o workspace e gestos/trocas externas (`active-workspace-changed`) atualizam a pílula e o popup aberto em tempo real

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.26.3-1
- Corrige cliques nos botões do cabeçalho da captura fixada (Fechar, Recolher, Copiar, Salvar, Drop Shelf, OCR e Gemini) em `lib/smartPrint.js`: verifica `global.stage.get_event_actor(ev)` antes de reordenar o ator (`set_child_above_sibling`), evita reordenar quando já está no topo, exige deslocamento mínimo de 3 px para iniciar drag e atualiza a região de entrada do `layoutManager` ao finalizar animação e arraste

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.26.2-1
- Ajusta padrão `activeId = undefined` em `MenuCard.setInlineSegmented` e mantém alinhamento à direita de `rightBox` em `makeActionFooter` quando `hintLbl` está oculto (`lib/card.js`)
- Exibe `"Agora"` para evento em andamento e formato `HH:MM · +N` no cabeçalho da Agenda (`lib/agendaApplet.js`)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.26.1-1
- Isola o card do player em `lib/mediaApplet.js` (`.meny-media-top`) para não herdar o cabeçalho slim `.meny-card`
- Corrige hover-hint preso ao fechar popups (`notify::mapped` em `lib/card.js`) e ao alternar perfis em `lib/powerProfileRow.js` (evitando reconstrução desnecessária dos botões, guardando `_destroyed` em `read()`/`_choose()` e respeitando `activeId` nulo em `makeSegmentedBar`)
- Melhora detalhe da Agenda (`lib/agendaApplet.js`) para refletir o filtro ativo (`HH:MM · N` ou `N eventos`)
- Substitui combinador `+` por classe explícita `.sd-group-sep` via `makeGroupBox().addGroupItem()`, corrige fundo duplicado de expanders no tema claro (`styles/claro.css`), oculta hint/actions vazios no `makeActionFooter`, exibe `+N` nos dots do Ecossistema e remove código morto `_filterBtns` no Clipboard

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.26.0-1
- Reformulação e padronização total do Design System de popups de applets (`lib/card.js`, `stylesheet.css`, `styles/claro.css`): cabeçalho slim de 1 linha sem borda própria, hover-hint automático nos botões-ícone, trilho segmentado unificado (`makeSegmentedBar`), grupos contínuos (`makeGroupBox`) e rodapé padrão com status dots (`makeActionFooter`)
- Refatora Agenda (filtro `7d | Hoje` inline no cabeçalho), Ecossistema Mobile (Modo Foco como botão-ícone no cabeçalho, abas com texto só na ativa, anéis sem truncamento e dots de conexão no rodapé), Energia (seletor segmentado direto de 1 clique em `lib/powerProfileRow.js` + grupo contínuo para Saúde e Tela/teclado) e Clipboard (filtros segmentados com ícones + botão-ícone de envio para celular)
- Padroniza títulos curtos e detalhes limpos nos demais applets (Notificações, Clima, Containers, Portas, Discos, Monitores, Pomodoro e Ultrawide) e registra a regra permanente em `.agent/rules/applet-popup-ui.md`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.11-1
- Corrige causa raiz que bloqueava 100% do drag-and-drop na Dock e Pastas de Apps/Workspaces no GNOME Shell 51 (`lib/blur.js`): oculta `_sheen` e `_root` do `Clutter.PickMode.ALL` via `Shell.util_set_hidden_from_pick`
- Adiciona botão "Sair da sessão" no diálogo de atualização (`lib/updateDialog.js`) ao atualizar `gnome-shell-extension-shelldeck`, salvando a sessão antes do logout no Wayland
- Corrige erro contínuo de `vfunc_event` no `SoundApplet` (`lib/applets.js`), reforça ativação de janela após fechar menu do topo (`lib/appFoldersUi.js`) e remove código morto `_pinDragCapId` (`lib/smartPrint.js`)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.10-1
- Corrige reordenação manual de favoritos e arraste para Pastas de Apps / Workspaces na Dock (`lib/dock.js`): aplica `Shell.util_set_hidden_from_pick` nos overlays de drop, substitui watchdog de 220ms por `DND.addDragMonitor` com zona magnética segura (`_pinDropCatcher`), histerese de slot e afastamento suave dos ícones
- Compacta a barra do SmartPrint (`lib/smartPrint.js`, `stylesheet.css`) para 2 níveis com gaveta retrátil de anotações e destaca o botão Fixar com cartão flutuante aprimorado na tela

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.9-1
- Remove reset prematuro de `_dockInternalDrag` em `_closePopover()` (`lib/dock.js`), rastreando `folderDragging` em `lib/appFoldersUi.js` para liberar a flag apenas no fim/cancelamento do drag ou na destruição do popover durante um drag da pasta
- Mantém destaque `.sd-app-folder-tile-drop` aceso enquanto o ponteiro permanecer parado dentro do `gridBox`, limpando somente ao sair da área (`lib/appFoldersUi.js`)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.8-1
- Adia `onReopen`/`onClose` em `gridBox._delegate.acceptDrop` com `GLib.idle_add` (rastreado e cancelado no `destroy`) e zera `_dockInternalDrag` em `_closePopover()` para evitar travamento do autohide da dock (`lib/appFoldersUi.js`, `lib/dock.js`)
- Adiciona watchdog de 180 ms para limpar `.sd-app-folder-tile-drop` quando o ponteiro sai da pasta durante o drag (`lib/appFoldersUi.js`)
- Move ativação por clique esquerdo do cartão do Mini Mission Control para `button-release-event` (`lib/windowPillApplet.js`)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.7-1
- Notificação de captura de tela (`lib/smartPrint.js`) usa `MessageTray.Source` dedicado (`camera-photo-symbolic`), miniatura da captura (`Gio.BytesIcon`/`Gio.FileIcon`) e ações rápidas (Salvar, Copiar, Fixar / Abrir imagem, Abrir pasta, Copiar)
- Permite arrastar e reordenar ícones para qualquer posição na dock de favoritos (excluindo o próprio ícone arrastado do cálculo de slot e gravando `favorite-apps` atomicamente), além de arrastar apps de pastas da área de trabalho para a dock/outra pasta e reorganizar ícones dentro das pastas (`lib/dock.js`, `lib/appFoldersUi.js`, `lib/appFoldersStore.js`, `stylesheet.css`)
- Mantém indicador de pasta de contexto como ponto (`sd-dock-dot`) quando não há apps abertos nela, reservando o traço largo (`sd-dock-dot-active`) apenas para pastas com app em foco (`lib/dock.js`)
- Melhora a ativação de janelas Wayland/Electron (como Antigravity) com `activateWindowReliably`, filtro de janelas `Meta.WindowType.NORMAL` e clique no cartão inteiro da Pílula de Contexto (`lib/appFoldersUi.js`, `lib/dock.js`, `lib/windowPillApplet.js`)

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.6-1
- Restringe envio de SIGTERM ao destruir applet/fechar Preferências apenas a `setup`/`reconnect`, usando `close-request` em `prefs.js` (`lib/gdriveApplet.js`, `prefs.js`)
- Aguarda término completo do processo `rclone` em `_run_oauth_cmd` (`lib/shelldeck_gdrive.py`) para liberar a porta 53682 imediatamente

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.5-1
- Torna a reconexão OAuth do Google Drive não destrutiva (`rclone config update`), com lock exclusivo, restauração do serviço em falhas e propagação de SIGTERM (`lib/shelldeck_gdrive.py`, `lib/gdriveApplet.js` e `prefs.js`)
- Prioriza detecção de offline antes de sessão expirada, lê cauda do ciclo no `sync.log` e atualiza `changelog.json`
- Remove código morto e centraliza `St.ScrollView` em `lib/windowPillApplet.js`

* Thu Dec 31 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.4-1
- Centraliza abas e grade de miniaturas no popup da Pílula de Contexto (`lib/windowPillApplet.js` e `stylesheet.css`), removendo espaço vazio à direita
- Adiciona fluxo de reconexão OAuth (`reconnect`) e detecção de sessão expirada no Google Drive (`lib/shelldeck_gdrive.py`, `lib/gdriveApplet.js` e `prefs.js`)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.3-1
- Usa `Clutter.FlowLayout` nos chips de filtro e desconta padding+borda (26 px) no `max-height` de `lib/windowDeck.js`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.2-1
- Converte o Deck de Janelas (`lib/windowDeck.js`) para faixa vertical na borda esquerda estilo macOS Stage Manager com rolagem vertical nativa e animação lateral

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.1-1
- Ordena scroll da pílula por `get_stable_sequence()` para ciclar todas as janelas sem vai-e-volta em `lib/windowPillApplet.js`
- Oculta miniaturas `Clutter.Clone` (mostrando ícones) durante compartilhamento de tela, escuta `workspace-added`/`workspace-removed`, adia rebuilds via `_scheduleMenuRebuild` (`GLib.idle_add` rastreado) e libera clones ao fechar o menu

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.25.0-1
- Reformula o menu do applet `windowpill` (`lib/windowPillApplet.js`) em um Mini Mission Control limpo: abas de áreas de trabalho com nome/cor/contador/`+` no topo e grade 2xN de miniaturas ao vivo (`Clutter.Clone`) das janelas da área selecionada (clique foca, clique do meio/`×` fecha, scroll na pílula cicla janelas)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.24.7-1
- Verifica se o motor Cantos e Bordas embutido está ativo antes de delegar o canto inferior esquerdo em `lib/windowDeck.js`, aplica vínculo apenas em mudanças de opção (sem sobrescrever escolha manual no Overview/fullscreen) e faz cache de `Gio.Settings`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.24.6-1
- Registra ação nativa `shelldeck-window-deck` no motor Cantos e Bordas (`lib/hotCornersEngine/`) e sincroniza o canto inferior esquerdo em `lib/windowDeck.js` para não abrir a Visão Geral padrão do GNOME

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.24.5-1
- Remove a pílula duplicada de perfil à direita no cabeçalho do popover das Pastas de Apps (`lib/appFoldersUi.js`)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.24.4-1
- Simplifica o popover das Pastas de Apps em `lib/appFoldersUi.js` removendo a faixa Ativar/Isolar/Abrir todos (mantidas no clique direito da pasta na Dock)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.24.3-1
- Define largura mínima fixa (`.sd-logo-menu { min-width: 356px; }`) no Menu do Logo (`lib/logoApplet.js`) para não encolher durante a verificação de atualizações
- Deixa o squircle das Pastas de Apps em vidro neutro (`lib/appFoldersUi.js`) mantendo a cor apenas no ponto indicador embaixo da pasta (`lib/dock.js`)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.24.2-1
- Passa getter `() => this._livePill` para `ClockNowController` em `extension.js` e `lib/clockNow.js` (corrige perda do primeiro aviso no boot)
- Adiciona `_foldersIsland` à lista de `sd-dock-liquid` e limpa `_foldersSep` órfão em `destroy()` de `lib/dock.js`
- Reduz sensor do Deck de Janelas para 4x4 px, alinha `blur.layout` ao tamanho real do painel e pula animação de entrada ao alternar filtros em `lib/windowDeck.js`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.24.1-1
- Move os avisos contextuais de `lib/clockNow.js` para a área dinâmica da Topbar (`LivePill.setContextual` em `lib/livePill.js`) mantendo o relógio centralizado
- Não duplica aviso de bateria baixa quando o applet `power` já está ativo na Topbar

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.24.0-1
- Separa as Pastas de Apps / Pastas de Contexto numa ilha própria (`_foldersIsland` + `_blurFolders`) entre os favoritos e a ilha de Stacks/Utilitários em `lib/dock.js`
- Novo Deck de Janelas no canto inferior esquerdo (`lib/windowDeck.js` + `window-deck-hot-corner`): carrossel em vidro fosco estilo App Switcher iOS/Android com prévias ao vivo, scroll horizontal, filtro por pasta, clique do meio para fechar, micro-ações e "Mostrar Desktop"

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.23.4-1
- Mantém pastas secundárias de mesmo perfil visíveis em `extraFolders`, exibe todas em linhas de 3 (sem corte em 4) e encurta cabeçalhos em `lib/windowPillApplet.js`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.23.3-1
- Unifica Perfis e Pastas de Contexto numa única linha no menu de `lib/windowPillApplet.js` (sem duplicar Pessoal/Estudo/Trabalho, acionando a pasta vinculada + feedback na Live Pill) e torna os rótulos das ações da janela ativa mais claros

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.23.2-1
- Corrige `No property vertical on StBoxLayout` no GNOME Shell 51 em `lib/appFoldersUi.js`, `lib/dockInteractive.js`, `lib/windowPillApplet.js` e `lib/dock.js` (usa `orientation: Clutter.Orientation.VERTICAL`)
- Ação "Simplificar para 1 área de trabalho" em `prefs.js` agora também desativa o applet `taskbar` no topo e ativa `windowpill`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.23.1-1
- Corrige laço assíncrono no fallback UPower de `lib/clockNow.js` (throttle de 25 s, `_upowerPending` e `_refresh()` apenas em mudança real)
- Restaura opacidade de todas as janelas modificadas em `destroy()` de `lib/windowPillApplet.js`, indica `(XX%)` na pílula e escuta `notify::visible` de `_remoteAccess`/`_screenRecording`
- Intercepta botão 2 em `vfunc_event` do `SoundApplet` (`lib/applets.js`) para mutar microfone sem abrir o menu de Som e remove `bar-scroll-workspaces` de `KEYS` em `lib/panelStyle.js`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.23.0-1
- Novo applet `windowpill` (`lib/windowPillApplet.js`): Pílula de Contexto (Pessoal/Estudo/Trabalho + Pastas de Contexto) + Smart Window Pill no topo esquerdo com opacidade no scroll e ações rápidas da janela ativa
- Gestos diretos na Topbar: scroll no espaço livre troca workspaces (`bar-scroll-workspaces` em `lib/panelStyle.js`) e clique do meio no Som muta/desmuta microfone (`lib/applets.js`)
- Micro-refinos em `lib/livePill.js` (`monitor de`/`.monitor`) e `lib/clockNow.js` (fallback de eventos vazio, `_refresh()` imediato no UPower e sinal `notify::visible` de compartilhamento de tela)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.22.1-1
- Corrige detecção de compartilhamento/gravação de tela na Live Pill 2.0 (`screenShareGuard` + `quickSettings._remoteAccess/_screenRecording`) e refina filtro de microfone (`application_id` + `lookup_device_from_stream`)
- Timer Rápido usa relógio real (`Date.now`), bloqueia `_sync` no Lock Screen com aviso pendente ao desbloquear, ganha presets na Paleta de Comandos (`lib/commandPalette.js`) e clique esquerdo em `privacy` abre Som sem mutar
- Relógio "Now" usa `dateMenu._calendar._eventSource` + fallback `getAgendaEvents`, oculta título de reunião durante compartilhamento de tela, adiciona fallback UPower D-Bus `DisplayDevice` e protege `_label` no `destroy`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.22.0-1
- Live Pill 2.0 (`lib/livePill.js`): Privacy Dots ao vivo (Mic via Gvc, Câmera e Tela) com modo de privacidade e mute rápido no clique/hover
- Timer Rápido integrado na Live Pill (clique direito para presets 5m / 15m / 25m, anel de progresso e controles +5m / Pausar / Cancelar)
- Novo Relógio "Now" Contextual (`lib/clockNow.js` + `clock-now-enabled`): micro-aviso ao lado do relógio para próxima reunião (≤ 15 min) ou bateria baixa (≤ 20%)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.21.2-1
- Valida X+Y do monitor primário e reagenda `_scheduleAutoHideCheck` enquanto `_panelHovered` no Auto-Hide Zen (`lib/panelStyle.js`)
- Cancela `_cancellable` ao desligar `liquid-glass-accent-sync` em `lib/wallpaperAccent.js`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.21.1-1
- Auto-Hide Zen libera o strut do `panelBox` (ganho real de espaço vertical), reagenda ocultação ao fechar menus ou sair do sensor e desativa o sensor de 2 px em tela cheia
- Wallpaper Accent Sync usa `Pixbuf.new_from_stream_at_scale_async` fora da thread principal (cap de 30 MB) e zera acento em falha de decodificação
- Modo Ilhas mantém altura constante no morph (`margin: 2px 0` nas pílulas) e evita `_windowNear()` no modo padrão sem Auto-Hide

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.21.0-1
- Novo modo "Ilhas Flutuantes" (`bar-mode: ilhas`) na Topbar em `lib/panelStyle.js`, com morph automático para barra contínua ao maximizar janelas
- Novo Auto-Hide Zen da Topbar (`bar-autohide`) com faixa sensora de 2 px no topo, respeito a menus abertos, Overview, Lock Screen e `reduced_motion`
- Novo Wallpaper Accent Sync (`lib/wallpaperAccent.js` + `lib/blur.js`): extração assíncrona da cor de acento dominante do papel de parede aplicada ao brilho especular Liquid Glass e às Ilhas da Topbar

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.20.1-1
- Corrige Spring-loaded hover na Dock (dispara em `target.type === 'app'`, rastreia por `appId` sem loop)
- Corrige `snapWindowHalf` para GNOME Shell 51 / Wayland (`is_maximized()` + `unmaximize()` + 65 ms de espera após desmaximizar)
- Refina `findStreamsForApp` (tier exato por `application_id`/`icon_name` sem substring genérica) e preserva boost > 100% no scroll de volume
- Adiciona throttle de 150 ms, cap de 64 entradas e `pruneNotRunning` no `UnityProgressTracker`; `AppExposeOverlay` escuta `unmanaged`, `monitors-changed` e `active-workspace-changed`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.20.0-1
- Nova Dock Interativa 2.0 (`lib/dockInteractive.js` + `lib/dock.js`): progresso ao vivo e badges via D-Bus (`com.canonical.Unity.LauncherEntry`) direto no ícone da Dock
- Controle de volume individual por app no scroll do ícone da Dock (Gvc/PipeWire) com HUD transitório em Cairo
- Previews Interativos 2.0 com micro-ações (Fixar no topo, Edge Stash, Snap Esq/Dir, Mutar app) e novo App Exposé em vidro fosco (`Alt+Clique` ou botão no preview)
- Spring-loaded hover ao arrastar arquivos sobre apps abertos na Dock (~520 ms)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.19.3-1
- Corrige soltura no fim da fila (`atEnd`) e soltura sobre o próprio ícone (`beforeAppId === appId`) em `_computePinSlot` / `_pinAppAtPos` no `lib/dock.js`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.19.2-1
- Mapeia posição de drop na Dock por `beforeAppId` em `_computePinSlot` / `_pinAppAtPos` e remove o app da pasta ao soltá-lo diretamente na barra solta
- Acumula janelas isoladas em `lib/appFoldersUi.js`, limpa referências em `destroy()` (`clearIsolatedWindows`), evita minimizar a área atual quando o grupo só existe em outra área, atualiza destaque em `active-workspace-changed` e limpa debounce no `destroy` do diálogo em `prefs.js`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.19.1-1
- Filtra apps pertencentes a Pastas de Apps da lista solta da Dock (`getAllFolderAppIds`) e adiciona diálogo de 1 clique "Simplificar para 1 área de trabalho" após importar favoritos
- Prioriza janelas da área ativa em `activateFolderContext`, restringe Isolar a `Meta.WindowType.NORMAL` com opção "Desfazer isolamento" e informa limite em `launch-all`
- Rastreia `GLib.idle_add` em `dock.js` e `appFoldersUi.js`, protege `remove_style_class_name` no DnD, evita rebuild desnecessário em `workspace-profiles`, faz debounce no nome da pasta em `prefs.js` e preserva visibilidade original de `activities` em `panelStyle.js`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.19.0-1
- Novas Pastas de Apps / Pastas de Contexto na Dock (`lib/appFoldersStore.js` + `lib/appFoldersUi.js`): squircle translúcido com mini-grade 2x2, badges somados, drag-and-drop de apps na pasta, popover em vidro fosco com edição inline e ações Ativar/Isolar/Abrir todos
- Vínculo de perfil (Pessoal/Estudo/Trabalho) por pasta + migração em 1 clique dos favoritos de `dock-workspace-favs` nas Preferências
- Nova opção `bar-hide-activities` em `lib/panelStyle.js` e Preferências para ocultar o botão de Áreas de Trabalho (Atividades) no topo esquerdo

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.18.0-1
- Prateleira de Arquivos (Drop Shelf) com aba indicadora retrátil na borda esquerda estilo macOS Stage Manager (auto-recolhe ao soltar/sair do hover, abre ao passar o mouse na aba, cooldown anti-loop e suporte multi-monitor)
- Corrige piscar ao abrir programas no WindowMotion aplicando a animação antes do primeiro frame via `Meta.LaterType.BEFORE_REDRAW` no GNOME Shell 51

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.17.1-1
- Corrige abertura do Drop Shelf ao arrastar arquivos para a borda esquerda sobre janelas maximizadas no Wayland (faixa sensora externa de 2 px com `trackFullscreen: true`, `setLocked` e suporte multi-monitor sem disparos entre monitores vizinhos)
- Ao abrir por arraste na borda esquerda, posiciona a prateleira direto na borda do monitor atual e pré-carrega os arquivos

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.17.0-1
- Nova Janela Automática "Novidades do ShellDeck" (`lib/whatsNew.js` + `changelog.json`): exibe automaticamente em vidro fosco tudo que foi adicionado ou corrigido desde a última versão vista em cada computador atualizado
- Comparação semver (`compareSemver`), adiamento automático no Overview/Lock Screen, Esc restrito ao hover/foco da janela e toggle `whats-new-enabled` em Sessão & Janelas

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.16.0-1
- Desktop Vivo (`lib/weatherAmbient.js`): micro-efeitos climáticos atmosféricos em Cairo no card de Clima (Painel Lateral e Widget do Desktop) para chuva, tempestade, neve, sol, noite estrelada e névoa
- Timer ligado sob demanda via `notify::mapped` (~10 fps, zero despertares com painel fechado, pausado no Overview e Lock Screen) e quadro estático em `reduced_motion`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.15.0-1
- SmartPrint 2.0 (`lib/smartPrint.js`): Pin interativo com zoom via `Ctrl+Scroll` (limitado ao monitor e com percentual real), botão Recolher/Expandir, envio direto para o Drop Shelf (`$XDG_RUNTIME_DIR`) e duplo-clique para resetar zoom/opacidade
- Novos atalhos rápidos de 1 tecla durante a captura (`B` desfocar, `A` seta, `R` retângulo, `H` marca-texto, `T` texto, `V` seleção, `P` fixar Pin), ignorando modificadores e gestos em andamento

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.14.0-1
- GlassSwitcher 2.0 (`lib/glassSwitcher.js`): profundidade espacial estilo VisionOS (`scale 1.045` + elevação no card ativo, `scale 0.96` nos demais, respeitando `enable_animations` e `reduced_motion`) e `padding: 10px 8px` no strip sem clipping
- Novos atalhos diretos no Alt+Tab: `E` guarda a janela no Edge Stash (com contrato seguro em `EdgeStashController.stashWindow`), `1`–`9` move a janela para o workspace correspondente e `S` alterna filtro só da área atual

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.13.0-1
- Liquid Glass Real em `RoundedBlur` (`lib/blur.js`): camada especular refrativa acima do vidro (borda luminosa vertical + reflexo radial seguindo o cursor em superfícies reativas com teste de limites, throttle de 16 ms e preenchimento limitado à caixa do raio)
- Chave `liquid-glass-sheen` (ativada por padrão) atualizando ao vivo todas as superfícies translúcidas do ShellDeck, respeitando `enable_animations` e `reduced_motion`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.12.0-1
- Nova Transição Cinemática Lock Screen → Desktop (`lib/unlockTransition.js` — "Depth Zoom Unlock"): coreografia escalonada (~420 ms) ao desbloquear a sessão com leve zoom-out no papel de parede (`_backgroundGroup`), entrada fluida da barra superior, Dock, relógio e widgets
- Ativada por padrão (`unlock-cinematic-enabled`), respeitando `enable_animations`, `reduced_motion` e Overview, com restauração limpa de pivô e transições (usando nomes Clutter com hífen) em `cancel()`/`destroy()`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.11.0-1
- Novo Quick Action Drop (`lib/dropQuickActions.js`): faixa contextual de ações inteligentes no Drop Shelf conforme o tipo dos arquivos na prateleira
- Imagens: conversão em lote para WebP via Pillow (`exif_transpose`, preservação de ICC, isolamento de falhas por arquivo e exclusão de `.webp`), OCR offline (`tesseract` com fallback automático para `eng`) e envio direto para o Gemini (redimensionamento automático para máx. 2048 px + conversão de modo)
- PDFs e arquivos gerais: resumir PDF no Gemini (páginas 1–12 via `pdftotext`), extrair texto e copiar caminhos; subprocessos com timeout de 60 s e `force_exit()` no `destroy()`

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.10.0-1
- Novo Holofote de Tela & Ponteiro Laser de Apresentação (`lib/screenSpotlight.js`): 0% CPU quando desligado e 100% pass-through de cliques e rolagem
- Holofote (`Super+Alt+H`) com recorte circular macio (`Cairo.Operator.DEST_OUT`), raio e escurecimento configuráveis e acompanhamento multi-monitor automático
- Ponteiro Laser (`Super+Shift+L`) com rastro luminoso contínuo de decaimento orgânico (5 cores configuráveis) e indicador clicável na Live Pill

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.9.0-1
- Novo Ambient Glow & Borda Reativa da Tela (`lib/edgeGlow.js`): iluminação periférica suave nas 4 bordas do monitor principal (0% CPU quando inativo)
- Estilos `rainbow` (Aurora multicolorida padrão) e `accent`, disparando em notificações (respeitando DND global, `policy.showBanners`, urgência `LOW` e suprimido em compartilhamento de tela), abertura do Gemini IA e automações do ShellDeck Rules
- `edge-glow-enabled`, `edge-glow-on-notify` e `edge-glow-on-ai` vêm ligados por padrão e configuráveis nas Preferências

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.8.0-1
- Novo ShellDeck Rules (`lib/rulesEngine.js`): motor de automações contextuais orientado a eventos (zero polling) com feedback na Live Pill
- Regras disponíveis: Modo Reunião automático (detecta chamadas ativas do Meet/Zoom/Teams/Jitsi via `notify::title`, pausa mídia MPRIS e ativa DND com transferência segura para o Pomodoro), Focus Cinema automático por app (opt-in com conjunto de donos em `WorkspaceEnvController.setFocusOverride`), Modo Ultrawide automático (opt-in) e Economia inteligente de bateria via UPower D-Bus (com suporte a `pending-charge` e fallback `net.hadess.PowerProfiles`)
- `rules-engine-enabled`, `rules-meeting-auto` e `rules-low-battery-enabled` vêm ligados por padrão e configuráveis nas Preferências

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.7.0-1
- Live Pill 2.0 (`lib/livePill.js`): entrada com Spring Pop elástico (`EASE_OUT_BACK`), morphing suave de geometria (`EASE_OUT_EXPO`) sincronizado com `RoundedBlur`, respeitando `enable_animations` e `reduced_motion`
- Anel de progresso circular animado (`_ringCanvas` Cairo) para Pomodoro, downloads e tarefas ao vivo, além de waveform de mídia em 5 barras arredondadas e brilho especular Liquid Glass
- Controles rápidos no hover também para Pomodoro (incluindo estado pausado com retomada em 1 clique) e Reunião (mudo rápido de microfone integrado ao Audio Deck)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.6.0-1
- Novo Clipboard & Paste Inteligente (`lib/clipboardActions.js`): botão expansível de ações rápidas sob demanda por item na Área de Transferência
- Transformações locais em tempo linear O(n): formatar/minificar JSON preservando inteiros 64-bit, `1.0` e ordem das chaves; converter HEX ↔ RGB/RGBA; limpar rastreadores de URL (`utm_*`, `fbclid`, `gclid`, `gbraid`, `wbraid`, `ttclid`, etc.); extrair links (incluindo Markdown) e e-mails; limpeza segura de texto
- Integração direta do histórico com `Drop Shelf` (via cópia privada em `$XDG_RUNTIME_DIR`) e `GeminiOverlay` (texto, links e imagens PNG) com feedback HUD ao copiar transformações (sem duplicar no histórico)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.5.0-1
- Novas Transições Cinemáticas de Janelas (`lib/windowMotion.js`): abertura de janela com 3 estilos modernos (`spring` padrão, `glide` e `zoom`) e duração configurável (120–500 ms), respeitando `enable_animations` e `reduced_motion`
- Minimização e restauração magnética sincronizadas com o botão exato do aplicativo na Dock do ShellDeck (`set_icon_geometry` + listeners em `_appsBox` e `notify::visible`)
- Ativado por padrão (`window-motion-enabled` e `window-motion-dock-target`) e configurável nas Preferências

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.4.0-1
- Novo Audio Deck (`lib/audioDeck.js`): medidor VU segmentado de estúdio em tempo real no menu de Som (16 barras Cairo com peak hold, ativo apenas com o menu aberto)
- Mixer por aplicativo turbinado: boost de volume até 150% por app, botão "Silenciar todos" e roteamento de dispositivo de saída por aplicativo via `pactl move-sink-input`
- Privacidade de microfone: seção "Microfone em uso" no menu de Som e pílula flutuante clicável "Mic ao vivo" em vidro fosco com filtro assíncrono de streams `.monitor` (sem falsos positivos em captura de desktop)
- Novos atalhos globais ativos por padrão: `Super+Shift+M` (silenciar/ativar microfone com feedback HUD) e `Super+Alt+A` (abrir Audio Deck); VU, boost e pílula vêm ligados por padrão e configuráveis nas Preferências

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.3.0-1
- Novo Focus Cinema: dessaturação suave configurável nas janelas inativas (padrão 35%) e fade-in nos véus de monitores secundários
- Nova Borda Luminosa Adaptativa na janela ativa (`lib/focusCinema.js`) com cor de destaque do GNOME, cor por aplicativo ou personalizada, suporte a janelas flutuantes/maximizada/tiled e preferências dedicadas

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.2.5-1
- Corrige blur real e bordas arredondadas na Central de Notificações via opt-in no Blur my Shell (`bms-popup-blur-target`)
- Corrige alinhamento, animação e binding de opacidade no fallback `RoundedBlur` e preserva os temas claro, vidro e gnome-blur

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.2.4-1
- Corrige fila de notificações travada por app silenciado com notificação transitória
- Corrige cards desatualizados ou sem botões em atualizações via replaces_id, inclusive em rajada

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.2.3-1
- Corrige publicação no GitHub Pages (upload-pages-artifact@v4 no job build para evitar artefato github-pages ausente no deploy)

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.2.2-1
- Corrige APIs GNOME 51 / GJS no ShellDeck Flow (receive_bytes_from, global.stage.context.get_backend().get_default_seat(), global.backend.get_cursor_tracker())
- Adiciona autenticação obrigatória HMAC-SHA256 com anti-replay, bloqueio na tela de bloqueio, filtro de senhas e limite UTF-8 no clipboard
- Adiciona regra udev para Logitech HID++ (70-shelldeck-logitech.rules), captura no ator modal, movimento relativo, multi-monitor e sincronização de porta UDP

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.2.1-1
- Corrige tooltips vazias/ilegíveis na barra superior (taskbar e bandeja) substituindo dash-label por sd-panel-tooltip

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.2.0-1
- Novo módulo ShellDeck Flow: compartilhamento contínuo de teclado e mouse entre PCs Fedora como segundo monitor (KVM nativo Wayland via UDP como padrão + modo Logitech MX Easy-Switch via HID++ 2.0)
- Detecção de dispositivos Logitech MX (MX Master 3, MX Keys, Brio 300) com bateria, slots e sincronização de área de transferência ao atravessar a borda

* Wed Dec 30 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.1.1-1
- Notificação de recebimento do LAN Drop agora exibe botões diretos Cancelar, Aceitar e Sempre aceitar

* Tue Dec 29 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.1.0-1
- Inclui setup-manifest.json, verificador de atualização RPM/COPR, LAN Drop endurecido e novos módulos nativos
- Alinha Requires com GNOME Shell 51

* Sun Dec 27 2026 Bruno Gama <brunogama@users.noreply.github.com> - 2.0.0-1
- Pacote RPM inicial do ShellDeck (GNOME Shell 50/51)
