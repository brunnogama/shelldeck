# Padrão Obrigatório de UI/UX para Popups de Applets do ShellDeck

Todo popup de applet (existente ou novo) do ShellDeck DEVE seguir o Design System unificado definido em `lib/card.js`, `lib/expander.js` e `stylesheet.css` (seção `Design System Unificado de Applets`):

## 1. Cabeçalho Slim (`MenuCard` — 1 linha, sem caixa/borda própria)
- Usar sempre `new MenuCard({iconName, title, detail, withSwitch, withRefresh})`.
- **Nunca aplicar a classe `.meny-card` manualmente** em cards de conteúdo (ex.: player de mídia usa `.meny-media-top`); `.meny-card` é exclusiva do componente `MenuCard`.
- O cabeçalho é **plano** (sem fundo de card nem borda própria), separado do conteúdo por um divisor hairline (`border-bottom`), com altura compacta (~32–36px) e ícone simbólico de 16px (sem badge circular de 40px).
- **Zero subtítulos genéricos/decorativos** (nunca repetir a descrição do applet; `detail` só deve mostrar dado vivo útil como contagem, status ou métrica curta).
- **Hover-hint obrigatório:** todo botão de ação no cabeçalho (`card.addAction(icon, label, cb)`) exibe automaticamente seu rótulo curto na área de status/detail ao passar o mouse.
- Quando houver um filtro binário curto (ex.: `7d | Hoje`), preferir embuti-lo no cabeçalho com `card.setInlineSegmented(...)` para economizar uma linha inteira.

## 2. Botões: Ícone primeiro, Texto só quando indispensável
- Ações universais (Adicionar, Atualizar, Configurações, Abrir app, Limpar, Fixar, Copiar, Excluir, Mudo, Modo Foco, Ejetar, Reconectar) DEVEM ser **botões-ícone compactos (`26×26px` / `sd-card-ico-btn` ou `sd-ico-btn`)** com `accessible_name` descritivo e hint no hover.
- Evitar botões de texto de largura total para toggles simples (ex.: Modo Foco, DND).
- Usar texto explícito apenas em ações primárias ambíguas ou destrutivas/confirmação (ex.: `Aceitar` / `Recusar`).

## 3. Controles Segmentados (`makeSegmentedBar`)
- Filtros e abas DEVEM usar `makeSegmentedBar(items, {activeId, onChange, compact, activeLabelOnly})` de `lib/card.js`.
- Renderiza um trilho único compacto (`sd-seg-bar`) sem bordas pesadas por botão.
- Em 4+ abas (ex.: Ecossistema, Clipboard), usar `activeLabelOnly: true` ou só ícones com hint para nunca truncar rótulos com `...`.

## 4. Superfícies Contínuas (Sem "caixas dentro de caixas")
- Evitar empilhar múltiplos cards com borda individual para listas e expanders.
- Usar **grupos contínuos** (`sd-group` + `sd-group-item` / `makeExpander`) com fundo translúcido leve e divisores internos sutis (`1px rgba(255,255,255,0.06)`).
- Itens destacados (ex.: próximo evento, rede conectada) usam fundo sutil + barra lateral colorida ou badge discreto, sem bordas grossas saturadas.

## 5. Rodapé Unificado (`makeActionFooter`)
- Quando o applet tiver status de backends/conexões ou ações secundárias, usar o rodapé padrão de `28px` (`makeActionFooter` em `lib/card.js`, seguindo o padrão da toolbar das Notificações): dots de status discretos à esquerda, área central de hint no hover, e botões-ícone secundários à direita.

## 6. Compatibilidade com os 6 Temas
- Usar sempre as classes semânticas do Design System (`.meny-card`, `.sd-seg-bar`, `.sd-group`, `.sd-footer`, `.sd-ico-btn`, `.sd-card-ico-btn`) e garantir contraste no tema claro (`styles/claro.css`) e compacto (`styles/compacto.css`).
