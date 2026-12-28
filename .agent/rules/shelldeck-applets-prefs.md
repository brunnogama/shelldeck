# Convenção de Applets do ShellDeck

Sempre que um novo applet for criado ou incorporado à extensão ShellDeck (`meny@brunogama`):

1. **Registro na seção Applets das Preferências (`prefs.js`):**
   - Todo applet **DEVE** ter sua própria entrada no submenu **Applets** dentro de `_buildAllAppletsSubmenu(shell, settings, emb)` em `prefs.js`, com título, ícone simbólico, descrição e suas configurações específicas (além do grupo padrão `_appletPresenceGroup` para ligar/desligar na barra e modo dinâmico).
   - A lista de applets no submenu **Applets** deve permanecer **sempre em ordem alfabética (`pt-BR`)** (garantida pelo `.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'))`).
2. **Registro na Galeria de Applets (`lib/appletManager.js`):**
   - Todo applet também deve constar em `APPLET_CATALOG` (com `id`, `title`, `cat`, `desc`, `icon`, `color`) para aparecer na janela **Galeria de Applets** ao clicar com o botão direito na barra superior.
3. **Registro na lista `APPLETS` (`prefs.js`) e em `LAZY` (`extension.js`):**
   - Manter sincronizado em `APPLETS` (`prefs.js`), `LAZY` (`extension.js`) e `order` (`lib/appletManager.js`).
4. **Padrão visual dos menus de Applets (`MenuCard`):**
   - Ações principais do applet (atualizar/sincronizar, abrir pasta/app, abrir na web, configurações, desconectar/limpar, etc.) **DEVEM** ser botões circulares **apenas com ícone** no lado direito do bloco de título (`this._card.addAction(iconName, accessibleName, callback)` com classe `sd-card-ico-btn`, `sd-card-ico-btn-on` ou `sd-card-ico-btn-danger`).
   - **NÃO** criar blocos separados de botões largos com texto abaixo do cabeçalho `MenuCard` para essas ações.
