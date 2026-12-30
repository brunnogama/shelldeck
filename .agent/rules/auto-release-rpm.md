---
trigger: always_on
description: Ao commitar correções, novidades ou alterações no ShellDeck, incrementar a versão do RPM e publicar a tag vX.Y.Z automaticamente.
---

# Publicação Automática de Nova Versão RPM

Sempre que correções, novidades ou alterações de código forem finalizadas e aprovadas para commit/push no ShellDeck (`meny@brunogama`):

1. Incrementar a `Version:` em `packaging/gnome-shell-extension-shelldeck.spec` (patch `X.Y.(Z+1)` para correções/ajustes ou minor `X.(Y+1).0` para novos recursos) e adicionar entrada correspondente no `%changelog`.
2. Incluir o `.spec` atualizado no commit.
3. Fazer `git push`, criar a tag anotada/leve `vX.Y.Z` correspondente e executar `git push origin vX.Y.Z` para disparar automaticamente o workflow `.github/workflows/rpm-repo.yml` e disponibilizar a atualização no outro computador.
