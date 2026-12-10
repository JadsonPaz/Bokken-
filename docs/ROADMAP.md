# Roteiro de Implementação — Bokken Estudos

Este roadmap registra o estado confirmado no código. A execução segue por incrementos; funcionalidades planejadas para etapas futuras não devem ser tratadas como já entregues.

## Estado geral

| Etapa | Escopo | Estado |
|---|---|---|
| 1 | Fundação do monorepo | Concluída |
| 2 | Autenticação e isolamento por usuário | Concluída |
| 3 | Gestão de focos, matérias e perguntas | Implementada; revisão/auditoria realizada |
| 3.1 | Correções finais de contratos, snapshots e configuração | Implementadas; migrações validadas no PostgreSQL local |
| 4 | Quiz online e registro de tentativas | Concluída; testes automatizados, integração PostgreSQL e fluxos manuais validados pelo proprietário |
| 5 | Modo offline, PWA e sincronização | Implementada e validada com catálogo, sessões de quiz e outbox |
| 6 | SRS e flashcards | Concluída e validada em PostgreSQL, IndexedDB e PWA instalada |
| 7 | Estatísticas e calendário de atividade | Concluída e validada em PostgreSQL, IndexedDB e PWA instalada |
| 8 | Refinamento, acessibilidade e auditoria | Planejada |

## Etapa 4 — Quiz online e registro de tentativas

### Escopo
- Configurar sessões por matéria, foco, todos os focos ou focos selecionados.
- Filtrar por tipo de pergunta e selecionar quantidade fixa ou todas as perguntas elegíveis.
- Fixar no servidor a lista ordenada de perguntas, snapshots e estados `PENDING`, `ANSWERED` e `SKIPPED`.
- Evitar repetição dentro da sessão e preservar questões puladas/não respondidas.
- Validar respostas contra o snapshot imutável. O servidor deriva `isCorrect`; respostas discursivas usam `DiscursiveAssessment`.
- Aplicar autenticação, propriedade da sessão e idempotência às respostas.
- Criar interface para configurar, responder, pular e ver resultados.

### Critérios de aceite
- Tentativas não aceitam `userId`, snapshot ou `isCorrect` controlados pelo cliente.
- Alternativas selecionadas pertencem ao snapshot da sessão.
- Edições/exclusões posteriores do conteúdo não alteram a pergunta apresentada na sessão.
- Reenvios idempotentes não criam tentativas duplicadas.
- Sessão final mantém a lista completa e identifica perguntas respondidas e puladas.
- Typecheck, build, testes automatizados, integração PostgreSQL e comparação entre schema Prisma e banco passam no ambiente local validado.
- Foram aprovados 66 testes de backend e 2 de frontend; os 9 testes de integração PostgreSQL foram executados (nenhum ignorado).
- O proprietário validou manualmente cadastro, autenticação, CRUD de focos e questões, quizzes, respostas corretas/incorretas, questões discursivas e puladas, conclusão e revisão de sessões.

## Etapa 5 — Modo offline, PWA e sincronização

Objetivo: permitir estudar offline conteúdo e sessões sincronizados previamente, mantendo PostgreSQL como autoridade para identidade, snapshots e avaliação. O primeiro acesso e a preparação de sessões exigem conexão. App shell, pull, push idempotente e sessões offline preparadas estão implementados; resultados locais são provisórios até o servidor recalcular.

### Plano técnico incremental

1. **Contratos e segurança local — implementada:** esquema Dexie v4 preserva a tabela `session` v1 e os dados da outbox v2; adiciona stores tipadas por usuário e ordem monotônica de operações. Helpers mantêm fila após logout/troca de conta e reclamam operações na ordem de dependência. Testes incluem migração v1/v2, isolamento de contas, reload e transições.
2. **App shell PWA — concluída:** manifest e ícones locais; Service Worker só em produção; precache versionado de HTML, bundles e recursos estáticos; fallback para navegação SPA; atualização explícita com limpeza de cache antigo. Google Fonts removido como dependência de renderização. Sem cache de API, autorização ou resposta privada. Validado por teste de build e por navegação offline para uma rota interna em preview de produção.
2.1. **Remediação de dependências e segurança — concluída:** `bcrypt` 6.0.0 removeu a cadeia vulnerável `node-pre-gyp`/`tar`; Zod 4.6.7 e React Router 7.18.5 foram aplicados; limites de payload e destinos de login foram endurecidos. Testes confirmaram hashes bcrypt anteriores e instalação em Windows/Linux. `npm audit` ainda aponta a cadeia Prisma 6/deepmerge-ts, documentada para migração major futura.
3. **Pull incremental de conteúdo — implementado e validado:** `GET /api/sync/content` autenticado, change log por usuário com sequência atribuída na mesma transação do CRUD, cursor cifrado e vinculado ao usuário, watermark fixo entre páginas, DTOs sem gabarito e aplicação atômica no Dexie. A migração aditiva faz backfill do conteúdo existente e cria tombstones para registros já excluídos. Integração PostgreSQL validada no banco descartável `bokken_quiz_test`; testes cobrem paginação, eventos criados entre páginas, propriedade, cursor adulterado/de outra conta, tombstones, exclusão em cascata, privacidade e retomada local.
4. **Sessões preparadas online — concluída:** o servidor cria e persiste manifesto/snapshot; o cliente mantém sessão e posição localmente e baixa pacote específico de correção.
5. **Fila local durável — concluída:** respostas, pulos e conclusão são atômicos com a outbox; UUIDs e recibos idempotentes já são usados no servidor.
6. **Push de operações:** endpoint JWT-protegido, identidade derivada do token, processamento isolado por operação e resposta por item (aceita, replay ou conflito). Servidor recalcula múltipla escolha pelo snapshot; cliente nunca envia `isCorrect` ou snapshot. Testes: replays, payload divergente, token expirado, alternativa fora do snapshot e concorrência.
7. **Reconciliação de sessões — concluída na Fase D:** após push confirmado, o cliente carrega a sessão do servidor e substitui resultados provisórios. Operações pendentes e conflitos permanecem preservados.
8. **Integração do pull e fallback de conteúdo — Fase B implementada:** provider sincroniza após sessão pronta, reconexão, retorno ao app e ação manual; paginação, recuperação de cursor, indicador e leitura local de focos/matérias/perguntas. Testes cobrem bootstrap, retomada, tombstones, logout e troca de conta. Escritas de conteúdo continuam online-only.
9. **Push da outbox — Fase C implementada:** `POST /api/sync/push`, identidade JWT, schemas estritos, recibos persistentes e idempotentes para answer/skip/complete, processamento ordenado por sessão e integração automática com os gatilhos de sincronização. Validado com testes de IndexedDB e PostgreSQL.
10. **Sessões offline — Fase D implementada:** sessão criada online, pacote de correção por sessão separado e versionado, resposta/pulo/conclusão persistidos atomicamente com a outbox, retomada após reload e reconciliação da pontuação oficial pelo servidor. A política de correção imediata offline foi aprovada; os dados locais são manipuláveis pelo proprietário do dispositivo.

### Decisões e riscos do planejamento

- Recomendação inicial: criar sessões somente online e usar o manifesto já persistido no servidor; isso evita confiar em snapshots ou resultados montados pelo dispositivo.
- Usar change log/cursor por usuário transacionalmente ordenado, em vez de apenas `updatedAt`, para não perder alterações concorrentes nem tombstones.
- Answer mantém unicidade histórica em `QuestionAttempt`; recibos duráveis na nova tabela coordenam answer, skip e complete por usuário e detectam chave repetida com payload divergente.
- Token expirado impede push; a outbox deve permanecer intacta até reautenticação da mesma conta. Dados locais devem permanecer segregados por conta e nunca ser reenviados sob outra identidade.
- O feed por conta, o cursor e os recibos de operações de quiz possuem migrações próprias.
- A autenticação não foi alterada. Pacotes de correção estão em store separado por usuário/sessão/versão e são acessíveis ao proprietário do dispositivo; o push não aceita resultado calculado pelo cliente.
- O app shell fica no Service Worker. Conteúdo, pacotes e filas da conta ficam no IndexedDB.
- O pull da 5.3 está ligado às telas; fallback offline não permite editar/excluir e não traz gabarito. Push/outbox e geração de operações durante sessões offline estão implementados; o cliente reconcilia sessão após confirmação do servidor.
- A migração `20261119000000_add_quiz_operation_receipts` foi aplicada e testada somente em `bokken_quiz_test` nesta fase, além de validação da sequência completa em banco novo descartável. `bokken_db` não foi acessado ou alterado.

## Etapa 6 — SRS e flashcards

A rota /flashcards permite preparar pacotes, filtrar por foco ou matéria e avaliar cartões offline. O Dexie v5 preserva a sessão e os eventos. O PostgreSQL confirma o progresso com o algoritmo compartilhado e mantém o histórico por versão.

## Etapa 7 — Estatísticas e calendário

O painel em /estatisticas reúne visão geral, evolução diária, calendário mensal e anual, regularidade, desempenho por área e histórico paginado. As sessões mistas contam uma vez no total. O calendário usa o dia civil do estudo. O Dexie v6 preserva o último resumo e as páginas de histórico consultadas.

## Etapa 8 — Refinamento e auditoria

A auditoria corrigiu a validação tardia de sessão, o vínculo da confirmação da outbox à conta de origem, a consulta de pacotes SRS em lote e a configuração explícita da API. O frontend carrega as rotas de estudo sob demanda e o worker preserva o HTML do build instalado.

**Liberação bloqueada.** O arquivo `packages.zip` rastreado contém entradas de ambiente privadas na cópia local e no objeto Git de `origin/main` inspecionado. O responsável deve avaliar a exposição, substituir credenciais válidas, invalidar tokens afetados e coordenar remoção do arquivo e tratamento do histórico e das cópias distribuídas. A regra de ignore protege inclusões futuras após o arquivo deixar de ser rastreado.

O Terser foi atualizado para 5.51.4. Antes da Etapa 8.2, o npm apontava quatro entradas altas na cadeia Prisma 6.19.3, inclusive com `--omit=dev`. As duas causas são recursão no deepmerge-ts e processamento de expressão regular no Effect, dependências de configuração do Prisma CLI. A API usa o client gerado. A atualização está registrada abaixo. Restringir o CLI a configurações confiáveis. [Deepmerge](https://github.com/advisories/GHSA-ggr8-5vv4-36mx) · [Effect](https://github.com/advisories/GHSA-7589-6fvf-x4pw) · [Terser](https://github.com/advisories/GHSA-6jpm-p5cq-9q44)

### Resultado da validação em 4 de dezembro de 2026

Passaram 112 testes de backend, 52 de frontend, 6 do pacote compartilhado e 1 fluxo instalado em Chrome, sem testes ignorados. O Chrome confirmou a reabertura de flashcards e estatísticas offline, o envio de quatro avaliações na reconexão e a preservação do histórico ao ativar uma atualização do worker. O verificador confirmou 15 recursos de precache, com quatro ícones e exclusão da API. Typecheck, build, Prisma validate, migrate status e verificação do diff passaram. O JavaScript inicial caiu de 541,49 para 477,55 kB minificados, ou de 160,45 para 146,16 kB com gzip.

### Capacidade e verificações externas

O histórico de estudos usa paginação no SQL. A listagem de cartões SRS aplica o filtro e a ordenação em memória ao catálogo da conta, e o snapshot de estatísticas agrega o histórico completo dessa conta no PostgreSQL. Acompanhar a latência e o consumo de memória com volumes representativos antes de ampliar a implantação. O feed incremental também cresce com as alterações da conta.

A validação responsiva cobre Chrome automatizado em viewport de celular, tablet, paisagem e desktop. O aceite de acessibilidade com leitor de tela e os aparelhos físicos ficam com a implantação. [Guia de configuração](SETUP.md)

### Etapa 8.2 — Prisma, migrações e recuperação

- **8.2A concluída com ressalvas.** CLI, Client e adapter-pg em 7.10.1. O Effect ainda gera um aviso alto na cadeia do CLI.
- **8.2B concluída.** As nove migrações originais passaram em instalação limpa e em atualização incremental com registros legados. Três diferenças históricas de defaults estão descritas no [schema](DATABASE_SCHEMA.md).
- **8.2C concluída.** Backup custom restaurado e comparado com o snapshot da origem. A aplicação consultou os dados restaurados. O [guia operacional](SETUP.md) descreve o ensaio. A liberação de produção depende da Etapa 8.1 e da infraestrutura.

## Fora do escopo da Etapa 4

Sincronização, operação offline e PWA passaram ao escopo iniciado da Etapa 5; a Etapa 6 inclui flashcards offline. Estatísticas e calendário pertencem à Etapa 7. As quatro migrações da Etapa 4 foram aplicadas ao banco local `bokken_db` e ao banco isolado `bokken_quiz_test`; o schema Prisma foi comparado ao banco local sem diferenças. Ambientes compartilhados ainda precisam receber as migrações versionadas no processo de implantação.
