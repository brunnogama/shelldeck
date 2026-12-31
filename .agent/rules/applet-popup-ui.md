# Design System Global Obrigatório do ShellDeck (Applets, Painéis, Widgets, Dock, Stacks e Overlays)

Toda superfície de UI do ShellDeck (popups de applets, Painel Lateral, Widgets de Desktop, Galeria de Widgets/Applets, Mini Mission Control, App Grid, Glass Switcher, Window Deck, Dock Previews, Stacks, Pastas de Apps, Drop Shelf e Diálogos) DEVE seguir este Design System unificado definido em `lib/card.js`, `stylesheet.css` e `styles/claro.css`.

## 1. Cabeçalhos Slim (`MenuCard` e headers de painéis/popups)
- Nos applets, usar sempre `new MenuCard({iconName, title, detail, withSwitch, withRefresh})`.
- **Nunca aplicar a classe `.meny-card` manualmente** em cards de conteúdo (ex.: player de mídia usa `.meny-media-top`); `.meny-card` é exclusiva do componente `MenuCard`.
- Cabeçalhos são **planos de 1 linha** (sem caixa/borda própria), separados do conteúdo por hairline (`border-bottom: 1px solid rgba(255, 255, 255, 0.07)`), ícone 14–16px e **zero subtítulos genéricos/decorativos**.
- Todo botão-ícone do cabeçalho (`card.addAction(...)`) exibe hover-hint automático na área de detalhe (e limpa em `notify::mapped` ao fechar o popup).
- Filtros binários curtos (ex.: `7d | Hoje`) devem ir inline no cabeçalho via `card.setInlineSegmented(...)`.

## 2. Botões: Ícone primeiro, Texto só quando indispensável
- Ações universais (Adicionar, Atualizar, Configurações, Abrir app, Limpar, Fixar, Copiar, Excluir, Mudo, Modo Foco, Recolher, Fechar) DEVEM ser **botões-ícone circulares `26×26px`** (`sd-card-ico-btn` / `makeIconButton` / `sd-dl-act` / `sd-sp-iconbtn`) com `accessible_name` descritivo e `:focus` visível.
- Nunca fixar `width`/`height` no JS em botões já padronizados pelo CSS.
- Usar texto explícito apenas em ações primárias ou destrutivas/confirmação (ex.: `Salvar`, `Aceitar`, `Recusar`).

## 3. Controles Segmentados (`makeSegmentedBar`)
- Filtros, abas e seletores de perfil/categoria DEVEM usar `makeSegmentedBar(items, {activeId, onChange, compact, activeLabelOnly})` (ou o estilo visual `.sd-seg-bar` / `.sd-seg-btn`): trilho único compacto sem bordas por botão.
- `activeId = undefined` marca o 1º item; `activeId = null` não marca nenhum; `activeId = ''` marca o item de `id: ''`.
- Com `compact: true` dentro de largura fixa, se quiser botões dividindo toda a largura, setar `x_expand = true` nos botões filhos além do container.

## 4. Superfícies Contínuas e Regras de St CSS
- Evitar "caixas dentro de caixas": usar fundos translúcidos suaves (`rgba(255, 255, 255, 0.045)`) sem bordas duras; usar `makeGroupBox().addGroupItem(child)` (`.sd-group` + `.sd-group-sep`) para grupos de linhas/expanders — **nunca** depender do combinador `+` no St CSS.
- **Zero salto de layout:** quando um componente ganha borda em `:focus` ou drag/drop (ex.: `St.Entry`, tiles de drop), declarar `border: 1px solid transparent` (ou `1.5px`) no estado base.
- **Especificidade `:focus`:** sempre parear `:focus` com `:hover` nos estados ativos (`-on:hover, -on:focus`) para que o botão selecionado não perca o destaque após o clique.

## 5. Rodapé Unificado (`makeActionFooter`)
- Quando a superfície tiver status de backends/conexões ou ações secundárias, usar `makeActionFooter()` (dots de status à esquerda, hint no hover ao centro, ícones à direita).

## 6. Compatibilidade com o Tema Claro (`styles/claro.css`)
- Toda nova classe usada dentro de `.painel-menu` (popups de applets e menus da barra) DEVE ter regra correspondente em `styles/claro.css` com contraste adequado para texto, fundo, hover/focus e ícones.
