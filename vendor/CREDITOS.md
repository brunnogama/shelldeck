# Código de terceiros embutido no Meny

Este diretório contém cópias das extensões abaixo, carregadas pelo Meny
(`lib/embedded.js`). O código foi mantido igual ao original, exceto pelas
correções listadas.

## Blur my Shell (`blur-my-shell/`)
- Autor: Aurélien Hamy (aunetx) e colaboradores — https://github.com/aunetx/blur-my-shell
- Licença: GPL-3.0 (arquivo `blur-my-shell/LICENSE`)
- Alterações: nenhuma no código; foram omitidas as telas de preferências e as traduções. O Meny só liga o
  desfoque de popups quando o estilo "GNOME com blur" está escolhido. Se a extensão original estiver ligada,
  o Meny usa a original.

## Better Tray Icons (`better-tray-icons/`)
- Autor: nexaknight — https://github.com/nexaknight/BetterTrayIcons
- Licença: consulte o repositório original antes de redistribuir.
- Alterações: nenhuma no código; só foram omitidas as telas de preferências e as
  traduções (o Meny tem as suas). Se a extensão original estiver ligada, o Meny
  usa a original e não carrega a embutida.

## Dynamic Music Pill (`music-pill/`)
- Autor: Andbal23 — https://github.com/Andbal23/dynamic-music-pill
- Licença: GPL-3.0 (arquivo `music-pill/LICENSE`)
- Alterações: traduções passam por `i18n.js` (catálogo próprio da pasta).

## Copyous (`copyous/`)
- Autor: boerdereinar — https://github.com/boerdereinar/copyous
- Licença: o pacote distribuído não inclui arquivo de licença; consulte o
  repositório original antes de redistribuir.
- Inclui `highlight.min.js` (highlight.js 11.11.1, licença BSD-3-Clause).
- Alterações:
  - `lib/ui/items/textItem.js`: `connectObject` sem objeto dono (gerava
    "No object to track signals" a cada item de texto do histórico).
  - `extension.js`: não tenta importar o `highlight.min.js` quando o arquivo
    não existe (gerava "ImportError" no log em todo login); o arquivo agora
    acompanha a extensão.
  - `lib/database/entryTracker.js`, `lib/misc/link.js`: falta de Gda e falha
    ao buscar metadados de links viram aviso, não erro.
  - Traduções passam por `i18n.js`.

## Reescritos / adaptados a partir de outras extensões
- **Caffeine** (eonpatapon): `lib/caffeine.js` reimplementa só o essencial — inibe a
  ociosidade da sessão enquanto o Meny está ativo.
- **Logo Menu** (Aryan20, MIT): atalhos do menu em `lib/logoApplet.js`; a janela de
  "forçar encerramento" é `lib/forceQuit.js` (arquivo original do Logo Menu, MIT,
  cabeçalho de licença preservado); o logo em `assets/fedora-logo-symbolic.svg`.
- **Fedora Linux Update Indicator** (purejava): ideia de verificar com o dnf;
  `lib/updates.js` e `lib/updateDialog.js` são novos (dnf5 + dnf5daemon).
- **Panel Color Matcher** (otsaloma) e **Transparent Top Bar Tweaks** (hectorandac):
  `lib/panelStyle.js` reimplementa as duas ideias (cor a partir do que está sob a barra;
  fundo transparente que fica sólido quando uma janela encosta).
