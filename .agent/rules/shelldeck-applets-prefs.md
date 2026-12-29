# Convenção Completa de Recursos do ShellDeck

Sempre que um novo recurso, applet, widget ou módulo for criado ou incorporado à extensão ShellDeck (`meny@brunogama`) — **mesmo que o usuário peça apenas "um applet", "um widget" ou "um stack"** — ele **DEVE ser entregue completo em TODAS as superfícies do ShellDeck**:

1. **Applet na Barra Superior (`lib/*Applet.js`, `extension.js`, `lib/appletManager.js`, `prefs.js`):**
   - Registrar em `LAZY` (`extension.js`), `order` e `APPLET_CATALOG` (`lib/appletManager.js` — Galeria de Applets) e `APPLETS` + `APPLET_ICONS` (`prefs.js`).
   - Ter sua própria entrada no submenu **Applets** dentro de `_buildAllAppletsSubmenu(shell, settings, emb)` em `prefs.js`, em **ordem alfabética (`pt-BR`)**, com configurações específicas e presença na barra.
   - **Padrão visual `MenuCard`:** ações principais do cabeçalho **DEVEM** ser botões circulares apenas com ícone à direita (`this._card.addAction(iconName, accessibleName, callback)` com `sd-card-ico-btn`, `sd-card-ico-btn-on` ou `sd-card-ico-btn-danger`). **NÃO** criar blocos separados de botões largos com texto abaixo do `MenuCard` para essas ações.

2. **Stack / Utilitário na Dock (`lib/dock.js`, `lib/stackIcons.js`, `schemas/`, `prefs.js`):**
   - Expor como Stack/Drop Zone na ilha de Stacks da Dock (com chave `dock-show-<id>` no GSettings e interruptor em Preferências → Dock), incluindo clique esquerdo (popover/menu), clique direito (atalhos rápidos), badge ao vivo e drag-and-drop quando envolver arquivos/conteúdo.

3. **Widget no Painel Lateral (`lib/sidePanel.js`):**
   - Registrar em `SIDE_CARDS` e `_getRenderers()` com um cartão interativo (`_card<Nome>`) mostrando estado ao vivo e ações rápidas.

4. **Widget no Desktop (`lib/desktopWidgets.js`):**
   - Registrar em `PICKER_WIDGETS` (categoria, título, descrição, ícone e cor) para aparecer ao clicar com o botão direito na área de trabalho → **+ Widgets** (reaproveitando o renderizador do `sidePanel.js`).

5. **Paleta de Comandos (`lib/commandPalette.js`) e Instalador (`instalar.sh`, `packaging/*.spec`):**
   - Incluir ações rápidas pesquisáveis na Paleta de Comandos (`Super+Space`).
   - **Sempre que houver qualquer pacote, dependência, serviço auxiliar ou extensão a instalar/desativar (mesmo sendo pacote RPM via `dnf`):**
     1. Adicionar obrigatoriamente no script de instalação `instalar.sh` (e no `packaging/*.spec`, quando aplicável).
     2. Atualizar `setup-manifest.json` (adicionando o pacote/conflito/serviço e incrementando `setupVersion`) para que outros computadores que fizerem `git pull` recebam o alerta automático do `SetupChecker`.
     3. Enviar o comando exato pronto para copiar e rodar no final da resposta ao usuário.

6. **Definição de "Área Dinâmica da Topbar":**
   - A **área dinâmica da topbar** é o espaço horizontal **dentro da própria barra superior (`Main.panel`)**, centralizado no vão entre o bloco central (`Main.panel._centerBox` — Relógio/Clima) e o bloco direito (`Main.panel._rightBox` — applets da direita), onde ficam o `_dynDock` (`sd-dynamic-dock`) e a Ilha Dinâmica (`LivePill`).
   - **NUNCA** posicionar pílulas/notificações dinâmicas da topbar flutuando abaixo da barra quando houver espaço nesse vão; elas devem ficar alinhadas verticalmente dentro da própria topbar, com altura confortável e boa largura em monitores widescreen/ultrawide.

