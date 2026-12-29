---
trigger: always_on
description: No final de cada pedido implementado, incluir um prompt pronto para enviar ao Claude conferir as atualizações.
---

# Prompt de Revisão para o Claude

Ao finalizar a implementação de qualquer pedido do usuário (novos recursos, correções, refatorações ou alterações de código/configuração), **sempre incluir ao final da resposta um prompt pronto para copiar e enviar ao Claude** solicitando que ele confira e revise as atualizações feitas.

O prompt para o Claude deve conter de forma clara e objetiva:
1. O resumo do que foi pedido e implementado.
2. A lista dos arquivos criados/alterados.
3. Pontos específicos para o Claude verificar (regressões, consistência com o restante do projeto, sintaxe, edge cases, integração entre módulos, etc.).
