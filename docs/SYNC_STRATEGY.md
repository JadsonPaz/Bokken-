# Estratégia de sincronização — Etapa 5

> Estado após a Fase D: conteúdo e sessões preparadas pelo servidor ficam disponíveis no IndexedDB; pacotes de correção separados habilitam feedback imediato offline. Respostas e pontuações offline são provisórias; a outbox autenticada envia apenas ações e o servidor recalcula o resultado oficial.

## Contrato online existente

- `POST /api/quizzes/sessions` escolhe perguntas no servidor e persiste `QuizSessionQuestion` com posição e snapshot completo.
- `GET /api/quizzes/sessions/:id` devolve a sessão; itens pendentes têm gabarito, justificativa e resposta esperada ocultos.
- A resposta é enviada a `POST /api/quizzes/sessions/:id/questions/:questionId/answer`. O cliente envia discriminador, seleção ou autoavaliação discursiva, UUID `idempotencyKey` e duração. O backend deriva o usuário do JWT, verifica o item do manifesto e calcula `isCorrect` usando o snapshot persistido.
- A chave de resposta é única por usuário em `QuestionAttempt`; repetir a mesma operação é reconhecido e reutilização incompatível conflita.
- `POST /api/quizzes/sessions/:id/questions/:questionId/skip` exige UUID de idempotência e grava resultado, operação e hash do payload em `quiz_operation_receipts` na mesma transação da mudança de estado.
- `POST /api/quizzes/sessions/:id/complete` também exige chave, exige manifesto sem pendências e grava recibo durável. Reenvio com mesma chave/operação reproduz o resultado original; payload diferente conflita.
- Respostas continuam com unicidade por usuário em `QuestionAttempt` e também geram recibo transacional para coordenar colisões de chave com skip/complete. O servidor calcula a correção a partir do snapshot.
- O payload de `POST /api/sync/push` usa schemas estritos por operação e rejeita `userId`, snapshots, resultados e campos extras. Os tipos antigos genéricos `SyncPushPayload`/`SyncQueueItem` permanecem legados e não são usados pela rota.

## Auditoria do cliente

- `apps/frontend/src/db/index.ts` define `BokkenLocalDB` v4, preserva `session` v1, atualiza a outbox v2 com `queueOrder` e separa `quizCorrectionPackages` do manifesto/apresentação. A migração v3→v4 move snapshots revelados legados para o store de correção sem perder sessões.
- `apps/frontend/src/db/outbox.ts` injeta o proprietário pela sessão ativa, reclama somente operações dessa conta e deixa a primeira operação não resolvida de cada sessão bloquear as seguintes. Logout/troca de conta não remove operações. `services/outboxSync.ts` envia lotes ordenados, valida a resposta, marca `SYNCED` só após confirmação e mantém falhas reintentáveis ou conflitos diagnosticáveis.
- `AuthContext` restaura a sessão local mesmo sem rede. A validação com `/auth/me` ocorre quando `navigator.onLine` informa online; esse sinal não garante que a API esteja acessível nem que o JWT continue válido. `SyncProvider` aguarda o término da restauração e fixa o `userId` durante cada rodada paginada.
- Logout remove apenas `active_session`. Conteúdo e outbox ficam segregados por `userId`; o push usa o token obtido na mesma transação da reclamação e transições locais só alteram a conta ainda ativa.
- `DashboardPage`, `FocusPage` e `SubjectPage` tentam os endpoints online e recorrem às consultas Dexie filtradas por `userId` em caso de falha. O fallback de catálogo é somente leitura e exclui gabaritos, explicações e respostas esperadas. Sessões preparadas online podem ser retomadas offline; o manifesto e o progresso são persistidos no Dexie, e o pacote separado de correção é validado antes do uso.
- O manifest e os ícones estão em `apps/frontend/public`; o build de produção gera e registra `sw.js`. O precache lista somente HTML, JS, CSS e assets estáticos necessários; navegações usam o `/index.html` da versão instalada, com rede como alternativa se a entrada faltar. `index.html` não depende de Google Fonts. O registro é desativado em desenvolvimento.

## Arquitetura do MVP implementada

### Identidade e proteção dos dados locais

O primeiro login/bootstrap exige internet. O servidor continua derivando `userId` do JWT em todas as rotas. Cada registro Dexie (conteúdo, sessão, item, cursor e operação) carrega `userId`; leituras e gravações sempre filtram pela identidade local ativa. Cache/outbox não é apagado ao trocar de conta, mas fica inacessível na UI da outra conta e não é sincronizado até a conta proprietária autenticar novamente.

O JWT continua armazenado em IndexedDB sem criptografia e acessível ao JavaScript da origem. Isso não equivale a armazenamento seguro contra XSS. Há duas opções: (a) manter JWT persistido para conveniência, aceitando a exposição em repouso e reduzindo duração/escopo; (b) manter JWT de acesso somente em memória e, após autenticação online inicial, desbloquear cache local por credencial de dispositivo derivada com KDF e criptografia Web Crypto. A opção (b) é recomendada; exige fluxo explícito de desbloqueio offline e recuperação de conta, e não protege contra XSS enquanto o app está desbloqueado. Reautenticação online da mesma conta emite novo JWT apenas em memória para sincronizar. `401` mantém a outbox intacta; nunca reatribuir operações nem usar desbloqueio offline como autorização para API. Esta entrega não altera o fluxo de autenticação existente.

### App shell e PWA

**Implementado na subetapa 5.2:** Vite gera manifest, ícones e Service Worker. O precache inclui o HTML, bundles JS/CSS, manifest, favicon e ícones; navegações usam o HTML da versão instalada. A lista de arquivos é explícita e calculada para cada build. O worker não atende chamadas `/api/`, requisições com `Authorization` nem armazena respostas dinâmicas. Atualizações aguardam ação explícita do usuário; após ativar a nova versão, o controller muda e a página recarrega. O primeiro acesso requer rede. O service worker disponibiliza somente o app shell; conteúdo e sessões offline ficam no IndexedDB.

### Conteúdo e cursor incremental — implementado na subetapa 5.3

Integração com a interface (Fase B): `SyncProvider` executa as páginas até `hasMore=false`, com trava contra rodadas simultâneas, gatilhos de sessão pronta, reconexão e retorno à aba, além de ação manual. Cada página e cursor são gravados na mesma transação Dexie. Falhas preservam conteúdo e cursor; cursor inválido reinicia o cache da conta somente após validar a sessão ativa dentro da transação. A rodada fixa a conta inicial e aborta após logout/troca de conta. O indicador mostra sincronizando, sincronizado, offline ou falha.

### Push da outbox — implementado na Fase C

`POST /api/sync/push` exige JWT, recebe até 100 operações estritas e deriva o proprietário do token. A API processa operações isoladamente e devolve `SYNCED`, `CONFLICT` ou `RETRY` por chave. Answer é verificado pelo manifesto e avaliado no servidor; skip e complete possuem recibos com hash do payload e resultado JSON. Mesmo usuário+chave não pode ser reutilizado com outra operação ou conteúdo. A gravação do efeito e do recibo é transacional; restrições únicas resolvem reenvios concorrentes.

O frontend usa `queueOrder` monotônico, introduzido na outbox Dexie v3 e preservado na v4; só reclama a primeira operação não terminal de cada sessão. Operações posteriores ficam bloqueadas por conflito ou processamento anterior. A resposta do servidor é validada antes de alterar o estado; timeout devolve `PROCESSING` para `PENDING_SYNC`, conflitos permanecem registrados e operações interrompidas são recuperadas após expiração do lease. O gatilho de sincronização comum executa push e pull separadamente; falha em um fluxo não elimina dados locais nem impede tentativa do outro.

`GET /api/sync/content?cursor=<opaco>&limit=<n>` é autenticado. O usuário vem exclusivamente do JWT. Sem cursor, o servidor inicia o pull na primeira sequência registrada; com cursor, retorna mudanças posteriores ao marcador até o watermark fixado na primeira página. Cada evento tem sequência monotônica por usuário, atribuída atualizando `ContentSyncState` dentro da mesma transação que altera o conteúdo e grava `ContentSyncChange`. O lock da linha de estado serializa as sequências do mesmo usuário; commits ocorridos depois da captura do watermark entram na rodada seguinte.

O cursor é autenticado e cifrado com AES-256-GCM, contém `userId`, sequência posterior e watermark e é vinculado ao dono. Alteração, formato inválido ou uso por outra conta resulta em 400. Limite aceito: 1–200 (padrão 100). Cada página ordena por sequência; o cursor só avança ao final da página. Uma sincronização interrompida repete a página ainda não confirmada; páginas concluídas continuam a partir do watermark e capturam eventos novos.

Como a chave de cursor é derivada do `JWT_SECRET`, rotacionar esse segredo invalida cursores existentes; após receber 400 por cursor inválido, o cliente deve limpar apenas o cursor de conteúdo daquela conta e iniciar um bootstrap novo. O feed não é compactado nesta fase.

A migração aditiva `20261110000000_add_content_sync_feed` cria `content_sync_states` e `content_sync_changes` e faz backfill do estado atual dos focos, matérias e perguntas existentes, incluindo tombstones de registros já excluídos. Os serviços CRUD gravam UPSERTs e tombstones na transação de escrita. Exclusões em cascata são registradas pergunta→matéria→foco. Não há retenção/compactação do feed nesta subetapa; qualquer limpeza exigirá política de expiração de cursor e ressincronização integral.

Os DTOs de sincronização são próprios e estritos. Para múltipla escolha enviam texto/ordem/ID das alternativas necessárias à apresentação, sem `isCorrect`; não enviam `explanation` ou `expectedAnswer`. Para discursivas também não enviam resposta esperada. O cliente grava em transação Dexie somente stores de conteúdo e cursor da conta ativa. Valida novamente a sessão ativa e o cursor usado pela requisição antes de aplicar a página; tombstones apagam apenas a chave composta `[userId, id]`. Sessões, tentativas e outbox não são alteradas.

### Sessões, snapshots e estudo offline

Sessões continuam sendo criadas pelo servidor em `POST /api/quizzes/sessions`. Enquanto online, o frontend salva o manifesto e solicita separadamente `GET /api/quizzes/sessions/:id/offline-correction-package`. A resposta é autenticada, escopada ao proprietário e construída a partir dos snapshots imutáveis persistidos na sessão. Ela inclui a versão do snapshot e todas as alternativas, correção, justificativa e resposta esperada discursiva. Não é parte de `GET /api/sync/content` e nunca é colocada nos stores gerais de conteúdo.

Dexie v4 persiste os pacotes em `quizCorrectionPackages`, usando chave composta `[userId, sessionQuestionId]` e campos `questionId`/`snapshotVersion`. Antes de salvar, valida cobertura exata de todos os itens e consistência de IDs, tipo, texto e alternativas em relação ao manifesto. Uma sessão só permite ação offline para itens com pacote correspondente; ausência ou divergência bloqueia a ação.

O usuário prepara uma sessão online e depois pode iniciá-la/retomá-la na lista local mesmo sem rede. Resposta, pulo, atualização de status e inserção na outbox são transacionais no IndexedDB. Múltipla escolha recebe feedback local imediato; questão discursiva mostra resposta esperada/justificativa e solicita autoavaliação, sem correção automática inventada. Os resultados locais são provisórios e podem ser manipulados pelo proprietário do dispositivo.

Quando há conexão, `POST /api/sync/push` recebe somente a escolha ou autoavaliação e a chave idempotente; rejeita `isCorrect`, snapshot, gabarito, `userId` e contadores. O servidor verifica sessão e item do manifesto, valida a alternativa contra o snapshot guardado e recalcula `isCorrect`. Depois da confirmação, o cliente busca a sessão autoritativa e substitui os dados provisórios; falha de rede mantém a outbox pendente.

Editar ou excluir logicamente a questão original depois da preparação não muda a sessão histórica: o pacote e a validação usam o snapshot/versionamento imutável do manifesto. Tombstones retiram o item apenas do catálogo local; sessões e operações antigas não são apagadas. Mudança de conta não reatribui pacotes nem operações; ficam preservados sob o usuário original e só podem ser usados quando essa conta estiver ativa.

**Decisão aprovada:** correção imediata offline em pacote específico da sessão. Criptografia local não é tratada como proteção contra o proprietário do dispositivo; PostgreSQL permanece fonte de verdade do resultado oficial.

Na preparação de flashcards (Parte 2A), a fonte de conteúdo é `QuestionRevision`, independente de quiz. Cada versão mantém apresentação e correção em colunas JSONB separadas; o feed de conteúdo continua sem gabaritos. A migração inicial cria revisão 1 para todas as perguntas existentes. As revisões SRS apontam ao ID imutável da versão apresentada.
### Outbox, idempotência e push

**Implementado na Fase C:** `POST /api/sync/push`, `QuizOperationReceipt`, schemas estritos compartilhados e processamento sequencial da outbox no cliente. Resposta, pulo e conclusão offline são registrados atomicamente com progresso local e outbox na Fase D.

O endpoint aceita operações answer/skip/complete e não aceita identidade ou resultado do cliente. Uma operação com falha de validação/ownership torna-se conflito; uma conclusão antes de todas as respostas é reintentável. Cada chave e resultado ficam persistidos junto do efeito de quiz.

Push mantém ordem por sessão: resposta/pulo antes de conclusão. O servidor não aceita `userId`, snapshot, correção ou contadores enviados pelo cliente. O JWT expirado resulta em `401`; o cliente mantém a fila e solicita reautenticação da mesma conta sem trocar seu dono.

### Conflitos e conteúdo alterado/excluído

Respostas vinculam `sessionId` e `sessionQuestionId` do manifesto persistido; alternativa deve existir no snapshot original. Alterações posteriores afetam apenas novos quizzes. O snapshot completo já guardado pela sessão preserva interpretação histórica; sincronização não deve reconsultar a pergunta corrente para avaliar tentativas. Conteúdo removido do catálogo gera tombstone no delta e deixa de aparecer em novos estudos, mas itens de sessão/outbox permanecem até resolução. Se a sessão foi revogada/encerrada ou a operação conflitar com resposta/pulo já confirmado, marcar conflito para revisão e não sobrescrever o servidor silenciosamente.

## Endpoints e estado

| Endpoint | Responsabilidade |
|---|---|
| `GET /api/sync/content?cursor&limit` | **Implementado:** pull incremental de conteúdo e tombstones do usuário autenticado |
| `POST /api/sync/push` | **Implementado:** recebe operações idempotentes answer/skip/complete da outbox do usuário autenticado |
| `GET /api/quizzes/sessions/:id/offline-correction-package` | **Implementado na Fase D:** pacote de correção sensível, separado e versionado para sessão própria |
| `GET /api/quizzes/sessions/:id` | **Implementado:** carrega manifesto e estado da sessão própria |
Não criar ainda operação offline de CRUD de conteúdo, sessão criada sem servidor, Sync API para usuário não autenticado, nem qualquer endpoint que aceite `userId` ou resultado calculado pelo cliente.

## Subetapas e testes de aceitação

1. **Contrato/modelo local — implementado:** versionar Dexie; preservar tabela de sessão v1; definir stores de conteúdo, manifesto, outbox, cursor e pacote de correção. Testes com IndexedDB fake para migração, atomicidade, restart e separação entre duas contas.
2. **PWA shell — implementada e validada:** manifest, ícones, Service Worker e políticas de cache. O build de produção verificou os arquivos do precache; o teste de navegador confirmou registro e carregamento de `/register` com o servidor indisponível após a instalação. Testes de contrato conferem o bypass de API/autorização, fallback, exclusão do cache anterior e atualização sob ação do usuário. Conteúdo privado não é incluído.
3. **Pull incremental de conteúdo — backend 5.3 e interface Fase B implementados:** feed com cursor seguro, tombstones, fallback offline, bootstrap/paginação e recuperação.
4. **Idempotência e push da outbox — Fase C implementada:** endpoint batch JWT, recibos persistidos para as operações e ordem monotônica local; integração PostgreSQL cobre repetição, divergência de payload e concorrência de skip/complete/answer.
5. **Sessões offline — Fase D implementada:** preparar manifesto e pacotes online, responder/pular/concluir offline com outbox transacional, recuperar após reload e reconciliar resultado oficial após push. Testes cobrem isolamento, pacote ausente/incompatível, corrupção local, discursivas, versionamento e edição/exclusão de conteúdo após preparação.

A subetapa 5.1 implementou contratos e armazenamento local versionado; a 5.2 disponibiliza o app shell PWA; a 5.3 implementou pull backend; as Fases B e C integraram fallback de leitura e push idempotente; a Fase D disponibiliza sessões offline preparadas e avaliação local provisória com reconciliação pelo servidor.

## Revisões SRS autenticadas (Etapa 6 / Parte 2B)

- O frontend envia `POST /api/srs/reviews` com `eventId` UUID, `questionId`, `revisionId`, `rating` e `reviewedAt`. O usuário vem somente do JWT; o cliente não envia contadores nem agendamento oficial.
- O servidor serializa eventos por usuário/versão e, em ordem de recebimento, chama o algoritmo compartilhado. `receivedAt` determina o agendamento oficial; `reviewedAt` fica preservado para auditoria offline. Até cinco minutos de avanço do relógio do dispositivo são tolerados; maior avanço retorna 400. Horários antigos são aceitos e não reordenam retroativamente eventos já processados.
- `(userId, idempotencyKey)` e o UUID único do evento são protegidos no PostgreSQL. Repetição idêntica devolve o resultado persistido; a mesma chave com payload divergente retorna conflito. Evento e progresso por versão são gravados atomicamente. Revisões diferentes da mesma pergunta mantêm agregados independentes.
- `GET /api/srs/summary` fornece contagens; `GET /api/srs/cards?status=NEW|PENDING|OVERDUE|ALL&page&limit` lista versões atuais, filtráveis por foco/matéria; `GET /api/srs/questions/:questionId/progress?revisionId` consulta o agregado; `GET /api/srs/questions/:questionId/history?page&limit` consulta o ledger paginado. Todas as rotas usam usuário autenticado.
- O frontend prepara lotes por `POST /api/srs/correction-packages` com `{items:[{questionId, revisionId}]}`. A resposta inclui versão, hash, apresentação e correção; só versões de perguntas ativas pertencentes à conta são disponibilizadas. Esses pacotes não entram no pull geral e não dependem de sessão de quiz. Discursivas expõem resposta esperada e justificativa para autoavaliação posterior, sem correção automática.
- Uma exclusão lógica remove a questão das filas e impede estudo novo. Uma revisão offline cujo `reviewedAt` seja anterior ou igual à exclusão ainda pode ser sincronizada; uma alegação posterior à exclusão é rejeitada. Perguntas e revisões têm FKs restritivas e o ledger impede UPDATE/DELETE.

## Estudo de flashcards no dispositivo

O botão de preparação baixa o catálogo atual e os pacotes em páginas de até 100. Uma transação substitui a seleção disponível somente após validar a cobertura e conferir versão, tipo, alternativas e SHA-256 de cada pacote. Pacotes históricos continuam disponíveis para sessões abertas. A preparação deve ser repetida para trazer novas versões do servidor.

Dexie v5 acrescenta `srsCards`, `srsPackages`, `srsProgress`, `srsEvents` e `srsSessions`. Cada avaliação grava o evento, o avanço da sessão e o agendamento provisório na mesma transação. A interface exige um pacote íntegro para revelar a resposta e avaliar.

O envio usa o token da sessão da conta e segue a ordem de inserção. Cada confirmação consulta o agregado atual, pois um recibo idempotente pode apresentar um resultado histórico. O cliente aplica ao agregado os eventos locais restantes. Falhas transitórias mantêm o UUID para reenvio. Um conflito preserva o evento e bloqueia os posteriores da mesma versão. A próxima rodada retoma eventos em PROCESSING. Logout conserva o histórico e a fila.

No catálogo, NEW indica versão sem progresso. PENDING indica vencimento já alcançado no dia UTC atual e OVERDUE indica vencimento em um dia UTC anterior. ALL na API inclui agendados para preparação antecipada. “Disponíveis” na interface reúne novos, pendentes e atrasados por prioridade.

Se duas revisões de segunda e terça chegarem na quinta, o servidor calcula ambos os intervalos na quinta. A interface identifica essa limitação. Reordenar o histórico exigiria um estado-base explícito para os agregados legados e uma política de migração dos recibos existentes.

O teste de ponta a ponta pode ser repetido após o build com `npm run test:srs:browser -w @bokken/frontend`. Ele requer Chrome instalado, portas 3001 e 4173 livres e DATABASE_URL definida explicitamente para o banco de teste em 127.0.0.1:5433. Antes de criar a conta de teste, o roteiro confere o destino no PostgreSQL. Um perfil temporário instala a PWA, prepara os cartões, reabre a sessão offline e confere o histórico persistido após a reconexão.

## Estatísticas offline

O SyncContext atualiza o resumo depois dos pushes e do pull existentes. Dexie v6 acrescenta statistics (por conta) e studyHistory (por conta e consulta). O snapshot reúne contagens agrupadas por dia, área e métrica, sem baixar o ledger individual. A primeira página do histórico recente é preparada na sincronização. As demais são armazenadas conforme a navegação. Uma consulta offline sem página exata usa apenas atividades já disponíveis e indica cobertura parcial.

A mesma leitura PostgreSQL que calcula os totais verifica os UUIDs pendentes informados pelo dispositivo. Uma chave já aceita não volta a entrar como provisória, mesmo se a resposta anterior se perdeu. Quiz e SRS usam espaços de identidade separados. O cliente registra as ordens máximas de ambas as filas ao instalar o snapshot. Só acrescenta atividades posteriores ou chaves conferidas como ausentes. Operações em conflito, operações que chegaram durante a leitura e chaves além do lote de 2.000 aguardam conferência quando sua inclusão é incerta. A atualização seguinte substitui os totais. Logout e troca de conta preservam os registros de seus respectivos proprietários.

O push de quiz envia studiedAt a partir de createdAt da operação persistida, inclusive para filas locais criadas antes da Etapa 7. O backend valida o horário contra a criação do item ou sessão e o relógio do servidor, com tolerância de cinco minutos. A primeira aplicação grava o instante e o dia civil. O reenvio usa o recibo original. Clientes antigos sem o campo mantêm a semântica anterior. Operações antigas já confirmadas podem ter apenas a data de processamento registrada e não permitem recuperar retroativamente o horário real. O histórico de flashcards sempre usa reviewedAt para atividade e conserva a política de agendamento da Etapa 6.

O push do quiz verifica a identidade da conta que originou o lote dentro da mesma transação Dexie que confirma, devolve à fila ou registra o conflito. Uma resposta que chega depois da troca de conta deixa o registro original em processamento até a recuperação do lease. O mesmo UUID em outra conta permanece independente.
