# Arquitetura do Bokken Estudos

Este documento descreve a arquitetura implementada e identifica as partes ainda planejadas. Sessões e manifestos são criados pelo servidor enquanto online; pacotes de correção separados permitem responder, pular, revisar questões discursivas e concluir sessões preparadas offline. Respostas locais são provisórias e sincronizadas pela outbox idempotente; PostgreSQL continua autoridade para correção e histórico. Dexie v6 preserva a sessão usada pelo `AuthContext` e separa conteúdo, manifestos, pacotes de correção e operações por usuário.

---

## 1. Visão Geral da Arquitetura

O Bokken Estudos é um monorepo React/Express. Na Etapa 4, o PostgreSQL é a autoridade para sessões, manifestos e tentativas; o cliente envia somente a resposta e uma chave de idempotência. O app shell pode ser recarregado offline depois de instalado; conteúdo e sessões previamente preparadas podem ser acessados offline; o primeiro login e a preparação inicial de uma sessão requerem rede. O JWT guardado localmente em IndexedDB não é criptografado e continua acessível ao JavaScript da origem; não deve ser tratado como mecanismo seguro contra XSS.

```mermaid
flowchart LR
    UI["React UI"] --> Client["API client / JSON"]
    Client <-->|"HTTP + JWT"| API["Express REST API"]
    API --> Auth["Auth middleware"] --> Controller["Controllers + Zod"] --> Service["Quiz, conteúdo e SRS"] --> Prisma["Prisma"] --> DB[("PostgreSQL")]
    Client --> Local["Dexie / IndexedDB\nsessão, conteúdo sincronizado, cursor e outbox"]
    Shell["PWA / app shell estático\nService Worker"] --> Client
    API --> Feed["Feed incremental por usuário\nsequência + tombstones"]
    Feed --> Local
    Push["Push idempotente de operações\nFase C"] --> Local
    Study["Quizzes e flashcards preparados offline"] --> Local
```

### Princípios Norteadores:
1. **Autoridade no servidor:** sessão, manifesto e snapshot são criados pelo backend; a identidade vem do JWT.
2. **Idempotência de resposta:** cada tentativa tem chave UUID de idempotência por usuário, garantida por índice único.
3. **Preservação histórica:** snapshots carregam enunciado, justificativa, resposta esperada e todas as alternativas apresentadas.
4. **Isolamento multitenant:** consultas de quiz são limitadas ao usuário autenticado e a seus conteúdos ativos.

---

## 2. Estrutura do Repositório (Monorepo)

O projeto é organizado no formato monorepo utilizando workspaces do `npm` ou `pnpm`, permitindo o compartilhamento seguro de contratos e tipos entre cliente e servidor sem duplicação de código.

O frontend implementado organiza a navegação em `App.tsx`. As páginas em `src/pages` incluem autenticação, painel, focos, matérias, quizzes e `FlashcardsPage.tsx`. A página de flashcards apresenta a seleção de cartões, a revelação e a autoavaliação.

- `context/AuthContext.tsx` restaura a sessão local. `context/SyncContext.tsx` coordena o pull e as duas filas de envio.
- `services/srsApi.ts` valida os contratos de rede. `services/srsOffline.ts` prepara pacotes, persiste avaliações e reconcilia o agregado por versão.
- `db/index.ts` declara o Dexie v6. `db/srsTypes.ts` descreve cartões, pacotes, sessões, eventos e progresso locais.
- `packages/shared/src/srs.ts` fornece o agendamento usado nos dois lados. A API Express e o schema PostgreSQL ficam em `apps/backend`.

### App shell PWA (subetapa 5.2)

- `apps/frontend/public/manifest.webmanifest` e os ícones locais definem a instalação da aplicação.
- O Service Worker gerado pelo Vite precacheia somente HTML, bundles estáticos, manifest, favicon e ícones. A navegação tenta a rede e usa `/index.html` em caso de falha para suportar rotas da SPA.
- A estratégia não grava respostas de runtime: ignora caminhos `/api/`, requisições com `Authorization` e recursos que não fazem parte da lista explícita do precache. Não há cache de JWT, credenciais ou dados privados.
- Uma nova versão recebe um nome de cache derivado do conteúdo. O cache antigo só é removido na ativação; a UI oferece atualização explícita e recarrega após a troca do controller.
- O registro ocorre somente em build de produção. O modo de desenvolvimento não registra Service Worker.
- A primeira visita requer rede. Estar offline permite abrir a interface e acessar conteúdo e sessões previamente sincronizados; primeira autenticação e preparação de sessões requerem rede.

---

## 3. Segurança e Propriedade dos Dados (Multitenancy Seguro)

Para prevenir vulnerabilidades do tipo **BOLA/IDOR (Broken Object Level Authorization)**, o backend implementa quatro camadas de isolamento rigoroso:

### 3.1. Autenticação e Extração Segura de Identidade
- Toda requisição privada exige o header `Authorization: Bearer <JWT>`.
- O `authMiddleware` valida criptograficamente a assinatura e injeta `req.user = { id: string, email: string }`.
- O `userId` proveniente do payload HTTP (JSON do body ou query params) é **completamente ignorado** para fins de segurança; apenas o identificador autenticado `req.user.id` é utilizado na persistência.

### 3.2. Scoping Obrigatório em Consultas do Prisma
Nenhuma consulta de busca, atualização ou exclusão de entidades do usuário pode ser realizada unicamente por `id`. O escopo de posse deve ser explicitamente aplicado:

```typescript
// Exemplo Seguro no FocusService:
const focus = await prisma.focus.findFirst({
  where: {
    id: focusId,
    userId: req.user.id, // Escopo de posse direto
    deletedAt: null
  }
});

// Exemplo Seguro no QuestionService:
const question = await prisma.question.findFirst({
  where: {
    id: questionId,
    subject: {
      focus: {
        userId: req.user.id // Escopo de posse pela hierarquia
      }
    },
    deletedAt: null
  }
});
```

### 3.3. Validação Hierárquica na Criação de Conteúdos
Ao criar um elemento filho (ex: Pergunta vinculada a uma Matéria), o backend valida antes da inserção se a entidade pai realmente pertence ao usuário autenticado:
1. `POST /api/subjects`: valida se `focusId` pertence a `req.user.id`.
2. `POST /api/questions`: valida se `subjectId` pertence a um Foco de `req.user.id`.
Se a validação falhar, a API retorna `404 Not Found` (em vez de `403 Forbidden`) para não confirmar a existência de identificadores alheios a atacantes.

### 3.4. Contrato de quiz online atual
- `POST /api/quizzes/sessions` seleciona perguntas ativas de conteúdo pertencente ao usuário autenticado e grava snapshot completo + posição no manifesto.
- `GET` e as rotas de resposta consultam a sessão dentro do escopo do proprietário. O cliente não fornece `userId`.
- Para responder, a API carrega o snapshot armazenado, valida o tipo e verifica que a alternativa enviada faz parte dele. `isCorrect` é calculado no servidor.
- A resposta discursiva recebe uma autoavaliação enumerada; o servidor deriva `isCorrect` dela. Chaves UUID idempotentes têm unicidade por usuário.
- `clientStudyDate` e `clientTimezone` são derivados pelo servidor do relógio de gravação e do fuso cadastrado no usuário; não vêm no payload.
- Snapshots pendentes não revelam alternativa correta, justificativa ou resposta esperada; esse conteúdo aparece depois do registro da resposta.

### 3.5. Pull incremental de conteúdo (Etapa 5.3)
- `GET /api/sync/content?cursor&limit` exige autenticação e deriva a conta exclusivamente do JWT.
- Cada mudança de foco, matéria ou pergunta e seu evento no feed são gravados na mesma transação. Uma linha de estado serializa sequências por usuário; tombstones de exclusões em cascata são emitidos em ordem de dependência.
- O cursor opaco usa AES-256-GCM, é ligado ao `userId` e conserva um watermark durante as páginas. Alterações confirmadas depois do watermark são entregues na rodada seguinte.
- DTOs de sync são separados dos DTOs do CRUD; alternativas contêm ID, texto e ordem, sem `isCorrect`; justificativas e respostas esperadas não são enviadas.
- O frontend aplica cada página e cursor atomicamente no Dexie, com chaves por usuário, validação de sessão ativa e rejeição de página que parta de cursor obsoleto. A outbox não é lida nem alterada.
- O `SyncProvider` inicia o pull após autenticação, reconexão e retorno ao aplicativo, além de disponibilizar ação manual. `DashboardPage`, `FocusPage` e `SubjectPage` mantêm leitura online e recorrem a consultas Dexie segregadas por usuário quando a API falha. O fallback de catálogo é somente leitura e não carrega gabaritos; sessões offline preparadas usam pacote de correção separado, descrito na seção 3.7.

### 3.6. Push da outbox (Fase C)
- `POST /api/sync/push` é autenticado e deriva o proprietário exclusivamente do JWT. O contrato Zod estrito aceita somente answer, skip e complete; não aceita `userId`, snapshots, gabaritos ou resultados do cliente.
- `QuestionAttempt` preserva sua unicidade por usuário/chave para respostas. `QuizOperationReceipt` persiste hash e resposta original para answer/skip/complete, com chave única por usuário. A mudança do manifesto/tentativa e o recibo compartilham a transação.
- O cliente reclama a primeira operação não resolvida de cada sessão, na ordem `queueOrder` monotônica da outbox Dexie v4. Respostas do servidor são validadas antes da transição a `SYNCED`; timeout volta a `PENDING_SYNC`, conflito fica registrado, e lease interrompido pode ser recuperado.
- O provider executa push e pull em sequência no mesmo gatilho, mantendo erros independentes. Nenhuma sessão ou resposta é criada sem manifesto do servidor nesta fase.

### 3.7. Sessões offline preparadas pelo servidor (Fase D)
- O usuário cria uma sessão online e o servidor persiste o manifesto/snapshot imutável. A interface solicita `GET /api/quizzes/sessions/:id/offline-correction-package` enquanto há conexão; a rota é autenticada, valida a propriedade e entrega os snapshots de correção daquela sessão, não do feed geral.
- Dexie v4 mantém `quizCorrectionPackages` separado dos registros de apresentação, com chaves compostas por `userId + sessionQuestionId` e vínculo explícito a `questionId` e `snapshotVersion`. A validação exige que o pacote cubra exatamente o manifesto e que texto, tipo, alternativas e versão correspondam. A migração v3→v4 move snapshots de revisão legados para o store separado sem apagar sessões.
- A tela de quiz lista sessões preparadas localmente, restaura progresso após reload e permite responder, pular e concluir sem rede. Alternativas e resposta esperada/justificativa discursiva vêm do pacote compatível; discursivas usam autoavaliação, sem correção automática inventada.
- Resposta, estado local e operação de outbox são gravados na mesma transação Dexie. O feedback e a pontuação local são provisórios. O payload de push contém somente seleção/autoavaliação, duração, sessão e chave idempotente; nunca envia `isCorrect`, snapshots ou dados de identidade. Após confirmação, o frontend busca o estado da sessão e substitui o resultado provisório pelo resultado oficial recalculado pelo servidor.
- Edições e tombstones do catálogo não reescrevem o manifesto histórico. O servidor avalia operações sincronizadas pelo snapshot da sessão original, mesmo que a pergunta tenha sido editada ou excluída logicamente depois da preparação. Se o pacote local estiver ausente ou incompatível, a questão não pode ser respondida offline.
- Pacotes e sessões permanecem isolados por usuário em logout/troca de conta. O JWT local continua sujeito às limitações de segurança já documentadas; os pacotes são deliberadamente acessíveis ao proprietário do dispositivo.

### 3.8. Versões de revisão de perguntas (Parte 2A)
`QuestionRevision` mantém histórico imutável e independente de sessões de quiz. A migração cria versão inicial de todas as perguntas retidas. Repositórios de pergunta registram nova versão somente quando tipo, enunciado, conteúdo/ordem/correção das alternativas, resposta esperada ou justificativa mudam; o registro e o evento do feed são transacionais. `presentation` e `correction` são JSONB separados; correção nunca integra DTO geral de pull. FK `RESTRICT` impede purga física acidental da pergunta enquanto há versões.

### 3.9. Backend SRS por versão (Etapa 6 / Parte 2B)

- `QuestionSRSProgress` representa o agregado por `(userId, revisionId)`. A migração aditiva associa agregados legados à primeira revisão da pergunta e mantém contadores e datas; uma revisão nova começa sem progresso herdado.
- `SrsReviewEvent` é o ledger de avaliações aceitas: evento UUID, usuário, pergunta, revisão imutável, rating, horário declarado, recebimento, sequência por usuário/versão, hash do payload e resultado do agendamento. A unicidade PostgreSQL `(userId, idempotencyKey)` e advisory locks transacionais garantem replay sem duplicar contadores; o evento e o agregado são atualizados na mesma transação. Trigger impede UPDATE/DELETE do histórico.
- Eventos recebidos são processados na ordem serializada do servidor por usuário/revisão. `reviewedAt` é preservado para auditoria, enquanto o agendamento usa o horário efetivo do servidor; timestamps até cinco minutos no futuro são tolerados, acima disso são rejeitados. Eventos antigos continuam aceitos. Para conteúdo soft-deleted, sincroniza-se apenas uma revisão estudada até o timestamp da exclusão; consultas normais omitem o item.
- `GET /api/srs/summary`, `GET /api/srs/cards`, `GET /api/srs/questions/:questionId/progress`, `GET /api/srs/questions/:questionId/history` e `POST /api/srs/reviews` são autenticados e escopados pelo JWT. `POST /api/srs/correction-packages` retorna pacotes em lote de revisões próprias; correções não integram o feed geral. Tipos e schemas SRS compartilhados definem o contrato de rede.
- O servidor chama `scheduleSrsReview` do pacote compartilhado e ignora resultados calculados pelo cliente. Os pacotes de flashcard podem conter correção de múltipla escolha, resposta esperada e justificativa discursiva, sempre vinculados ao usuário, pergunta e `revisionId`. Questões discursivas permanecem para autoavaliação.

## Estatísticas, calendário e histórico

A rota protegida `/estatisticas` oferece visão geral, evolução diária, calendário, áreas e histórico. Filtros e seção ficam na URL. A API autenticada em `/api/statistics` usa o usuário do JWT e respostas privadas com `no-store`. Os GETs `summary`, `evolution`, `calendar`, `streaks`, `foci`, `subjects` e `history` aceitam `from` e `to` civis inclusivos e filtros opcionais `focusId` e `subjectId`. O intervalo máximo é de 366 dias de diferença. O histórico usa `page` e `limit` (25 por padrão, até 100) e ordenação por instante, tipo e ID. O POST `snapshot` entrega os grupos diários e o catálogo em uma leitura repetível, com confirmação das chaves locais consultadas.

### Leitura dos indicadores

- Inícios e conclusões usam os instantes registrados em QuizSession. Uma sessão mista pertence às matérias do manifesto e conta uma única vez no total ou dentro de cada área selecionada. Somar linhas de matérias pode repetir uma sessão.
- Cada QuestionAttempt conta como uma resposta. A taxa é acertos divididos por acertos mais erros oficiais. A interface mostra a amostra e separa registros sem avaliação conhecida e respostas provisórias. Os pulos vêm dos itens do manifesto com skippedAt. A duração não faz parte do painel.
- Cada UUID aceito no ledger SRS conta como uma revisão, na categoria AGAIN, HARD, GOOD ou EASY. O catálogo considera a última versão das perguntas ativas. Uma versão com progresso é dominada a partir de três repetições e três acertos consecutivos. As demais versões com progresso ficam em aprendizagem. As categorias de vencimento seguem o corte UTC do agendador SRS.
- A curva de domínio acompanha versões observadas no ledger, incluindo históricas, pelo último estado oficial registrado entre as revisões de cada dia de estudo. Variações entram no saldo do dia e são carregadas para os dias seguintes. O catálogo atual também pode conter progresso legado sem eventos suficientes para reconstruir sua curva.
- Atividade é o número de respostas de quiz mais revisões SRS. Concluir um quiz, pular uma questão ou abrir o aplicativo não soma um segundo ponto ao calendário. As faixas são zero, 1–3, 4–9 e 10 ou mais. O detalhe do dia apresenta sessões concluídas à parte.
- Uma sequência é uma série de datas civis consecutivas com atividade. A sequência atual pode terminar hoje ou ontem. A maior sequência e o total de dias ativos usam todo o histórico da área. A semana começa na segunda-feira. Os indicadores de regularidade e o catálogo indicam explicitamente seus horizontes próprios.
- Tentativas usam clientStudyDate gravada. Revisões usam reviewedAt no fuso IANA do perfil. Sessões e pulos usam seus instantes no mesmo fuso. A data civil não depende do fuso do processo PostgreSQL ou Node. Os nomes de áreas refletem o catálogo disponível, os enunciados de quiz vêm dos snapshots e os de SRS da versão imutável.
- DailyStudyLog contém somente totais diários de quiz, sem identidade das atividades ou recortes por versão e matéria. Os relatórios derivam dos registros de origem em SQL. O modelo PostgreSQL permanece compatível com as nove migrações existentes.

## Sessão e perímetro HTTP

O cliente envia o JWT no cabeçalho Authorization. O IndexedDB mantém o token entre reaberturas e permite acesso aos dados previamente preparados sem rede. Scripts executados na mesma origem e o proprietário do perfil do navegador podem ler esse material. A separação por usuário previne mistura acidental nos fluxos da aplicação. A validação online de /auth/me só altera a sessão que iniciou o pedido, e mudanças na sessão persistida são observadas nas abas abertas.

O logout remove a sessão ativa local e preserva filas por conta. Um token copiado continua válido até expirar ou a chave de assinatura mudar. Reduzir a validade exige reautenticação online mais frequente para sincronizar. Para revogação por sessão, uma alternativa é manter refresh tokens rotativos no servidor e cookie HttpOnly/Secure, com proteção CSRF e regra explícita de desbloqueio offline. A escolha exige decisão de produto e testes de migração de sessões.

Express limita JSON a 100 kB, valida entradas via Zod e protege a API com no-store. A origem do frontend em produção deve ser HTTPS explícita. Focos, matérias, quiz, flashcards e estatísticas são rotas carregadas sob demanda.

## Acesso ao PostgreSQL com Prisma 7

O CLI lê apps/backend/prisma.config.ts, também exposto pela configuração da raiz. O schema gera TypeScript ESM em src/generated/prisma, compilado com o backend. A fábrica src/db/createClient.ts recebe uma URL explícita por instância e usa PrismaPg. Seleciona o mesmo schema nas queries geradas e no search_path das conexões de SQL bruto. O pool usa por padrão 10 conexões e 5 segundos para adquirir ou conectar. Os parâmetros connection_limit e connect_timeout (segundos) permitem ajuste. As opções TLS da URL são processadas pelo driver pg. O ensaio local não certifica a configuração TLS de produção.
