# Modelo Relacional do PostgreSQL (Prisma ORM)

> Estado implementado: `QuizSessionQuestion` veio da migração `20261107000000_quiz_sessions_online`; o feed incremental usa `content_sync_states`/`content_sync_changes` desde `20261110000000_add_content_sync_feed`; `quiz_operation_receipts` foi adicionado por `20261119000000_add_quiz_operation_receipts` para registrar idempotência de answer/skip/complete. Tabelas usam snake_case e colunas camelCase. `apps/backend/prisma/schema.prisma` é a fonte atual do modelo.

Este documento especifica a modelagem do banco de dados relacional PostgreSQL do **Bokken Estudos**, as regras de integridade e os índices estratégicos para suportar consultas analíticas, sincronização resiliente e preservação absoluta do histórico.

---

## 1. Diagrama Entidade-Relacionamento (ERD)

```mermaid
erDiagram
    User ||--o{ Focus : "possui"
    User ||--o{ QuizSession : "executa"
    User ||--o{ QuestionAttempt : "realiza (histórico)"
    User ||--o{ QuizOperationReceipt : "idempotência"
    User ||--o{ QuestionSRSProgress : "acumula"
    User ||--o{ DailyStudyLog : "registra"
    User ||--o| ContentSyncState : "mantém sequência"
    User ||--o{ ContentSyncChange : "alimenta feed"

    Focus ||--o{ Subject : "contém"
    Subject ||--o{ Question : "contém"
    Question ||--o{ QuestionOption : "possui (se múltipla escolha)"
    Question ||--o{ QuizSessionQuestion : "incluída no manifesto"
    Question ||--o{ QuestionAttempt : "alvo de (onDelete: Restrict)"
    Question ||--o{ QuestionSRSProgress : "estado SRS"
    QuizSession ||--o{ QuestionAttempt : "agrupa (opcional)"
    QuizSession ||--|{ QuizSessionQuestion : "congela conjunto e ordem"
    QuizSession ||--o{ QuizOperationReceipt : "confirma operações"

    ContentSyncState {
        uuid userId PK, FK
        bigint lastSequence
        datetime updatedAt
    }

    ContentSyncChange {
        uuid userId PK, FK
        bigint sequence PK
        enum entityType
        enum operation
        uuid entityId
        uuid parentId
        json payload
        datetime createdAt
    }

    User {
        uuid id PK
        string email UK
        string passwordHash
        string name
        string timezone "Ex: America/Sao_Paulo"
        datetime createdAt
        datetime updatedAt
    }

    Focus {
        uuid id PK
        uuid userId FK
        string name
        string description
        string color
        datetime createdAt
        datetime updatedAt
        datetime deletedAt "Soft delete"
    }

    Subject {
        uuid id PK
        uuid focusId FK
        string name
        string description
        datetime createdAt
        datetime updatedAt
        datetime deletedAt "Soft delete"
    }

    Question {
        uuid id PK
        uuid subjectId FK
        enum type "MULTIPLE_CHOICE | DISCURSIVE"
        text statement
        text explanation
        text expectedAnswer
        datetime createdAt
        datetime updatedAt
        datetime deletedAt "Soft delete"
    }

    QuestionOption {
        uuid id PK
        uuid questionId FK
        text text
        boolean isCorrect
        int orderIndex
        datetime retiredAt "Versão arquivada; alternativas históricas permanecem referenciáveis"
        datetime createdAt
        datetime updatedAt
    }

    Question ||--o{ QuestionRevision : "versões"
    QuestionRevision ||--o{ QuestionSRSProgress : "agenda"
    QuestionRevision ||--o{ SrsReviewEvent : "histórico"
    User ||--o{ SrsReviewEvent : "avalia"
    QuestionRevision {
        uuid id PK
        uuid questionId FK
        int revision
        string contentHash
        jsonb presentation
        jsonb correction
    }
    SrsReviewEvent {
        uuid id PK
        uuid userId FK
        uuid questionId FK
        uuid revisionId FK
        string rating
        datetime reviewedAt
        datetime receivedAt
        int sequence
        jsonb result
    }
    QuestionSRSProgress {
        uuid revisionId FK
        uuid id PK
        uuid userId FK
        uuid questionId FK
        int repetitions
        int consecutiveCorrect
        int totalAttempts
        int totalCorrect
        int totalIncorrect
        float priorityScore
        datetime lastAttemptAt
        datetime nextReviewAt
        datetime updatedAt
    }

    QuizSession {
        uuid id PK "UUID gerado no servidor"
        uuid userId FK
        enum mode "SUBJECT | FOCUS | GENERAL_ALL | GENERAL_CUSTOM"
        int totalQuestions
        int totalCorrect
        int totalIncorrect
        int durationSeconds
        datetime startedAt
        datetime finishedAt
        datetime createdAt
        datetime updatedAt
    }

    QuizSessionQuestion {
        uuid id PK
        uuid sessionId FK
        uuid questionId FK "onDelete: Restrict"
        json snapshot "Snapshot completo criado pelo servidor"
        int snapshotVersion "Versão do formato do snapshot"
        int position "Posição imutável"
        enum status "PENDING | ANSWERED | SKIPPED"
        datetime answeredAt
        datetime skippedAt
        UK sessionId_questionId
        UK sessionId_position
    }

    QuestionAttempt {
        uuid id PK "UUID gerado no servidor"
        uuid userId FK
        uuid questionId FK "onDelete: Restrict"
        uuid quizSessionId FK "onDelete: SetNull"
        uuid idempotencyKey "Única por usuário; anulável para legado"
        boolean isCorrect
        uuid selectedOptionId FK "onDelete: SetNull"
        enum discursiveAssessment "CORRECT | INCORRECT"
        int timeSpentSeconds
        string clientStudyDate "YYYY-MM-DD no fuso do aluno"
        json questionSnapshot "Copiado do snapshot da entrada do manifesto"
        datetime clientCreatedAt "Timestamp gravado pelo servidor"
        datetime syncedAt "Timestamp de gravação no servidor"
    }

    DailyStudyLog {
        uuid id PK
        uuid userId FK
        date studyDate UK "YYYY-MM-DD por usuário"
        int questionsAnswered
        int correctCount
        int incorrectCount
        datetime updatedAt
    }
```

---

## 2. Código do Esquema Prisma (`prisma/schema.prisma`)

```prisma
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

generator client {
  provider = "prisma-client-js"
}

enum QuestionType {
  MULTIPLE_CHOICE
  DISCURSIVE
}

enum DiscursiveAssessment {
  CORRECT
  INCORRECT
}

enum QuizMode {
  SUBJECT
  FOCUS
  GENERAL_ALL
  GENERAL_CUSTOM
}

enum QuizQuestionStatus {
  PENDING
  ANSWERED
  SKIPPED
}

enum ContentSyncEntityType {
  FOCUS
  SUBJECT
  QUESTION
}

enum ContentSyncOperation {
  UPSERT
  TOMBSTONE
}

model User {
  id           String   @id @default(uuid()) @db.Uuid
  email        String   @unique
  passwordHash String
  name         String
  timezone     String   @default("America/Sao_Paulo")
  createdAt    DateTime @default(now())
  updatedAt    DateTime @default(now()) @updatedAt

  foci                  Focus[]
  quizSessions          QuizSession[]
  questionAttempts      QuestionAttempt[]
  srsProgresses         QuestionSRSProgress[]
  srsReviewEvents       SrsReviewEvent[]
  dailyStudyLogs        DailyStudyLog[]
  contentSyncState      ContentSyncState?
  contentSyncChanges    ContentSyncChange[]
  quizOperationReceipts QuizOperationReceipt[]

  @@map("users")
}

model Focus {
  id          String    @id @default(uuid()) @db.Uuid
  userId      String    @db.Uuid
  name        String
  description String?
  color       String?   @default("#1e3a8a")
  createdAt   DateTime  @default(now())
  updatedAt   DateTime  @updatedAt
  deletedAt   DateTime?

  user     User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  subjects Subject[]

  @@index([userId, deletedAt])
  @@index([userId, updatedAt])
  @@map("foci")
}

model Subject {
  id          String    @id @default(uuid()) @db.Uuid
  focusId     String    @db.Uuid
  name        String
  description String?
  createdAt   DateTime  @default(now())
  updatedAt   DateTime  @updatedAt
  deletedAt   DateTime?

  focus     Focus      @relation(fields: [focusId], references: [id], onDelete: Restrict)
  questions Question[]

  @@index([focusId, deletedAt])
  @@index([focusId, updatedAt])
  @@map("subjects")
}

model Question {
  id             String       @id @default(uuid()) @db.Uuid
  subjectId      String       @db.Uuid
  type           QuestionType
  statement      String       @db.Text
  explanation    String?      @db.Text
  expectedAnswer String?      @db.Text
  createdAt      DateTime     @default(now())
  updatedAt      DateTime     @updatedAt
  deletedAt      DateTime?

  subject          Subject               @relation(fields: [subjectId], references: [id], onDelete: Restrict)
  options          QuestionOption[]
  attempts         QuestionAttempt[]
  sessionQuestions QuizSessionQuestion[]
  srsProgresses    QuestionSRSProgress[]
  srsReviewEvents  SrsReviewEvent[]
  revisions        QuestionRevision[]

  @@index([subjectId, deletedAt])
  @@index([subjectId, updatedAt])
  @@map("questions")
}

model QuestionOption {
  id         String    @id @default(uuid()) @db.Uuid
  questionId String    @db.Uuid
  text       String    @db.Text
  isCorrect  Boolean   @default(false)
  orderIndex Int       @default(0)
  createdAt  DateTime  @default(now())
  updatedAt  DateTime  @updatedAt
  retiredAt  DateTime?

  question Question          @relation(fields: [questionId], references: [id], onDelete: Cascade)
  attempts QuestionAttempt[]

  @@index([questionId])
  @@map("question_options")
}

model QuestionRevision {
  id           String                @id @default(uuid()) @db.Uuid
  questionId   String                @db.Uuid
  revision     Int
  contentHash  String                @db.Char(64)
  presentation Json                  @db.JsonB
  correction   Json                  @db.JsonB
  createdAt    DateTime              @default(now())
  question     Question              @relation(fields: [questionId], references: [id], onDelete: Restrict)
  progresses   QuestionSRSProgress[]
  reviewEvents SrsReviewEvent[]

  @@unique([questionId, revision])
  @@unique([id, questionId])
  @@index([questionId, createdAt])
  @@map("question_revisions")
}

model QuestionSRSProgress {
  id                 String    @id @default(uuid()) @db.Uuid
  userId             String    @db.Uuid
  questionId         String    @db.Uuid
  revisionId         String    @db.Uuid
  repetitions        Int       @default(0)
  consecutiveCorrect Int       @default(0)
  totalAttempts      Int       @default(0)
  totalCorrect       Int       @default(0)
  totalIncorrect     Int       @default(0)
  priorityScore      Float     @default(1.0)
  lastAttemptAt      DateTime?
  nextReviewAt       DateTime?
  updatedAt          DateTime  @updatedAt

  user     User             @relation(fields: [userId], references: [id], onDelete: Cascade)
  question Question         @relation(fields: [questionId], references: [id], onDelete: Restrict)
  revision QuestionRevision @relation(fields: [revisionId, questionId], references: [id, questionId], onDelete: Restrict)

  @@unique([userId, revisionId])
  @@index([userId, questionId])
  @@index([userId, nextReviewAt])
  @@index([userId, priorityScore])
  @@map("question_srs_progress")
}

model SrsReviewEvent {
  id             String   @id @db.Uuid
  userId         String   @db.Uuid
  questionId     String   @db.Uuid
  revisionId     String   @db.Uuid
  rating         String   @db.VarChar(8)
  reviewedAt     DateTime
  receivedAt     DateTime @default(now())
  idempotencyKey String   @db.Uuid
  payloadHash    String   @db.Char(64)
  sequence       Int
  result         Json     @db.JsonB

  user     User             @relation(fields: [userId], references: [id], onDelete: Restrict)
  question Question         @relation(fields: [questionId], references: [id], onDelete: Restrict)
  revision QuestionRevision @relation(fields: [revisionId, questionId], references: [id, questionId], onDelete: Restrict)

  @@unique([userId, idempotencyKey])
  @@unique([userId, revisionId, sequence])
  @@index([userId, revisionId, receivedAt])
  @@index([userId, questionId, receivedAt])
  @@map("srs_review_events")
}

model QuizSession {
  id              String    @id @default(uuid()) @db.Uuid
  userId          String    @db.Uuid
  mode            QuizMode
  totalQuestions  Int       @default(0)
  totalCorrect    Int       @default(0)
  totalIncorrect  Int       @default(0)
  durationSeconds Int       @default(0)
  startedAt       DateTime  @default(now())
  finishedAt      DateTime?
  createdAt       DateTime  @default(now())
  updatedAt       DateTime  @updatedAt

  user              User                   @relation(fields: [userId], references: [id], onDelete: Cascade)
  attempts          QuestionAttempt[]
  questions         QuizSessionQuestion[]
  operationReceipts QuizOperationReceipt[]

  @@index([userId, startedAt])
  @@map("quiz_sessions")
}

model QuestionAttempt {
  id                         String                @id @default(uuid()) @db.Uuid
  userId                     String                @db.Uuid
  questionId                 String                @db.Uuid
  quizSessionId              String?               @db.Uuid
  idempotencyKey             String?               @db.Uuid
  isCorrect                  Boolean
  selectedOptionId           String?               @db.Uuid
  discursiveAssessment       DiscursiveAssessment?
  timeSpentSeconds           Int                   @default(0)
  clientStudyDate            String                @db.VarChar(10)
  clientTimezone             String?               @db.VarChar(50)
  statementSnapshot          String?               @db.Text
  selectedOptionTextSnapshot String?               @db.Text
  expectedAnswerSnapshot     String?               @db.Text
  questionSnapshot           Json?                 @db.JsonB
  clientCreatedAt            DateTime
  syncedAt                   DateTime              @default(now())

  user           User            @relation(fields: [userId], references: [id], onDelete: Cascade)
  question       Question        @relation(fields: [questionId], references: [id], onDelete: Restrict)
  quizSession    QuizSession?    @relation(fields: [quizSessionId], references: [id], onDelete: SetNull)
  selectedOption QuestionOption? @relation(fields: [selectedOptionId], references: [id], onDelete: SetNull)

  @@unique([userId, idempotencyKey])
  @@index([userId, clientCreatedAt])
  @@index([userId, clientStudyDate])
  @@index([questionId])
  @@index([quizSessionId])
  @@map("question_attempts")
}

model QuizSessionQuestion {
  id              String             @id @default(uuid()) @db.Uuid
  sessionId       String             @db.Uuid
  questionId      String             @db.Uuid
  snapshot        Json               @db.JsonB
  snapshotVersion Int                @default(1)
  position        Int
  status          QuizQuestionStatus @default(PENDING)
  answeredAt      DateTime?
  skippedAt       DateTime?
  createdAt       DateTime           @default(now())
  updatedAt       DateTime           @updatedAt

  session  QuizSession @relation(fields: [sessionId], references: [id], onDelete: Cascade)
  question Question    @relation(fields: [questionId], references: [id], onDelete: Restrict)

  @@unique([sessionId, position])
  @@unique([sessionId, questionId])
  @@index([sessionId, status, position])
  @@map("quiz_session_questions")
}

model QuizOperationReceipt {
  id             String   @id @default(uuid()) @db.Uuid
  userId         String   @db.Uuid
  sessionId      String   @db.Uuid
  idempotencyKey String   @db.Uuid
  operation      String   @db.VarChar(32)
  payloadHash    String   @db.Char(64)
  result         Json     @db.JsonB
  createdAt      DateTime @default(now())

  user    User        @relation(fields: [userId], references: [id], onDelete: Cascade)
  session QuizSession @relation(fields: [sessionId], references: [id], onDelete: Cascade)

  @@unique([userId, idempotencyKey])
  @@index([sessionId, createdAt])
  @@map("quiz_operation_receipts")
}

model DailyStudyLog {
  id                String   @id @default(uuid()) @db.Uuid
  userId            String   @db.Uuid
  studyDate         DateTime @db.Date
  questionsAnswered Int      @default(0)
  correctCount      Int      @default(0)
  incorrectCount    Int      @default(0)
  updatedAt         DateTime @updatedAt

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([userId, studyDate])
  @@index([userId, studyDate])
  @@map("daily_study_logs")
}

model ContentSyncState {
  userId       String   @id @db.Uuid
  lastSequence BigInt   @default(0)
  updatedAt    DateTime @updatedAt

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@map("content_sync_states")
}

model ContentSyncChange {
  userId     String                @db.Uuid
  sequence   BigInt
  entityType ContentSyncEntityType
  operation  ContentSyncOperation
  entityId   String                @db.Uuid
  parentId   String?               @db.Uuid
  payload    Json?                 @db.JsonB
  createdAt  DateTime              @default(now())

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@id([userId, sequence])
  @@index([userId, entityType, entityId])
  @@map("content_sync_changes")
}
```

---

## 3. Decisões Arquiteturais e Justificativas de Modelagem

### 3.0. Manifesto imutável do quiz online (Etapa 4)
- `quiz_session_questions` contém uma linha por pergunta escolhida pelo servidor, com posição, snapshot completo e status (`PENDING`, `ANSWERED`, `SKIPPED`). Perguntas não respondidas continuam no manifesto e são marcadas como puladas quando a sessão é encerrada.
- A constraint única `(sessionId, questionId)` impede repetição na mesma sessão; `(sessionId, position)` mantém posições únicas.
- A referência à pergunta usa `ON DELETE RESTRICT`; a exclusão de conteúdo é lógica. O snapshot é suficiente para interpretar o contexto mesmo após edição, e a FK mantém o vínculo de auditoria.
- `question_attempts.idempotencyKey` (coluna física camelCase, como nas migrações anteriores) é anulável para compatibilidade com histórico anterior e tem unicidade por `userId`. Respostas antigas não recebem chaves artificiais.
- Esta migração é aditiva: nova tabela, enum, coluna anulável e índice. Não altera linhas históricas existentes. Ainda precisa de validação em PostgreSQL descartável; nenhuma migração deve ser executada contra o banco de desenvolvimento nesta tarefa.

### 3.1. Preservação Absoluta do Histórico (`onDelete: Restrict`)
- **O Problema do Cascade:** Em sistemas de estudo, um erro clássico é definir `onDelete: Cascade` entre a Pergunta e a Tentativa. Se uma matéria ou foco for excluído, ou se uma pergunta for purgada acidentalmente, todo o histórico de resolução do estudante (tentativas, tempos e métricas) seria apagado.
- **A Solução:**
  - `QuestionAttempt.question` possui **`onDelete: Restrict`**. O motor relacional do PostgreSQL rejeitará categoricamente qualquer tentativa de exclusão física de perguntas que já possuam tentativas vinculadas.
  - O mesmo se aplica a `Question.subject` e `Subject.focus`, que utilizam `onDelete: Restrict`.
  - A exclusão de conteúdos é **100% lógica (Soft Delete via `deletedAt`)**. Ao excluir um Foco, Matéria ou Pergunta, apenas o campo `deletedAt` é preenchido.
  - As perguntas excluídas logicamente são excluídas das consultas de novos quizzes (`WHERE deletedAt IS NULL`), mas permanecem no banco para alimentar relatórios históricos, gráficos de aproveitamento acumulado e auditoria.
  - Cada tentativa nova carrega `questionSnapshot`, contendo tipo, enunciado, justificativa, resposta esperada e **todas** as alternativas apresentadas (texto, ordem e indicação da correta). No quiz online, o snapshot é criado pelo servidor quando abre a sessão e copiado para a tentativa. O cliente não recebe o gabarito da questão pendente. A política aprovada permite correção imediata offline por pacote de correção separado e associado ao snapshot/versionamento da sessão; o resultado permanece provisório até o recálculo pelo servidor.
  - Ao editar alternativas, as linhas antigas recebem `retiredAt`; seus IDs e relações com tentativas permanecem intactos. A migração `20261106010000_preserve_question_attempt_context` apenas adiciona colunas anuláveis. Tentativas antigas não recebem snapshots fabricados porque não há como reconstruir com segurança versões anteriores do conteúdo.
  - Eventos SRS usam FKs restritivas para preservar o histórico.

### 3.2. Fuso Horário e Integridade de Ofensiva (`clientStudyDate` e `User.timezone`)
- **O Problema:** Respostas dadas às 23:40 no horário de Brasília (`America/Sao_Paulo`, UTC-3) correspondem a 02:40 do dia seguinte em UTC. Se o servidor calcular o calendário diário usando a data UTC, a ofensiva do dia será quebrada e o mapa de contribuição marcará o dia incorreto.
- **A Solução:**
  - O perfil do usuário armazena `timezone` (ex: `"America/Sao_Paulo"`), detectado no frontend via `Intl.DateTimeFormat().resolvedOptions().timeZone`.
  - A tentativa registra `clientCreatedAt` (timestamp UTC preciso) e **`clientStudyDate`** (string no formato `YYYY-MM-DD` representando o dia civil local do aluno quando a resposta foi submetida).
  - O `DailyStudyLog` utiliza `@db.Date`, consolidando o dia civil real de estudo sem distorções de fuso.

### 3.3. Identificadores de Sessões (`QuizSession`)
- **Fluxo online atual:** sessões, entradas do manifesto e tentativas recebem UUID no servidor. Uma chave de idempotência fornecida para a submissão impede duplicação por usuário.
- **Relacionamento histórico:** `QuestionAttempt.quizSessionId` usa `onDelete: SetNull`, preservando tentativas caso uma sessão seja removida. A retenção do manifesto e snapshots da sessão é independente das alterações posteriores de conteúdo.

### 3.4. Feed incremental de conteúdo (Etapa 5.3)

- `ContentSyncState` mantém a última sequência por usuário. `ContentSyncChange` é um log append-only com chave primária `(userId, sequence)`, tipo de entidade/operação, IDs de entidade/pai e payload JSON opcional. Ambas as tabelas têm FK para `users` com `ON DELETE CASCADE`; excluir a conta remove o feed dessa conta.
- A alteração de conteúdo, o incremento da sequência e a inclusão do evento pertencem à mesma transação PostgreSQL. Atualizações concorrentes da linha de estado serializam a atribuição de sequência por usuário. O endpoint usa um watermark fixo durante as páginas de uma rodada; eventos posteriores ficam para a rodada seguinte.
- A migração faz backfill dos focos, matérias e perguntas já existentes, incluindo tombstones para conteúdos com `deletedAt`. O backfill escreve apenas nas novas tabelas; não modifica linhas de conteúdo, sessões ou tentativas. Os payloads de pergunta são DTOs de apresentação: incluem todas as alternativas ativas necessárias para renderizar a pergunta, sem indicador de correção, justificativa ou resposta esperada.
- `ContentSyncChange.payload` é um retrato imutável do evento e não uma relação FK para a entidade editável; isso permite reproduzir alterações e tombstones. O endpoint filtra pelo usuário do JWT. O cursor opaco é autenticado/cifrado e ligado ao `userId`.
- Não há retenção/compactação do feed; crescimento e rebootstrap exigem política futura. O push de quiz é implementado separadamente pela migração aditiva de recibos descrita abaixo.

### 3.5. Recibos idempotentes de quiz (Fase C)

- `quiz_operation_receipts` guarda uma linha por `(userId, idempotencyKey)` com tipo de operação, hash SHA-256 do payload, resultado original e sessão relacionada. FKs para usuário/sessão usam `ON DELETE CASCADE`; o índice por sessão/data serve para consulta e futura política de retenção.
- A migração `20261119000000_add_quiz_operation_receipts` é aditiva: não reescreve nem remove tentativas, sessões ou conteúdo. A idempotência de answer mantém também a constraint histórica em `question_attempts`; o recibo transacional coordena chaves entre answer, skip e complete.
- Repetição da mesma chave e payload devolve o resultado persistido. Reutilização com operação/payload diferente resulta em conflito. O efeito e o recibo são gravados na mesma transação PostgreSQL.
- Esta tabela não cria sessão nem manifesto offline e não altera os snapshots de sessão.

## Progresso e eventos SRS (Etapa 6 / Parte 2B)

- A migração aditiva `20261121000000_add_srs_review_backend` acrescenta `revisionId` a `question_srs_progress`. Progressos existentes são ligados à revisão inicial mais antiga da mesma pergunta; todos os contadores, `priorityScore`, `lastAttemptAt` e `nextReviewAt` são preservados. A unicidade passa de `(userId, questionId)` para `(userId, revisionId)`, permitindo que conteúdo editado inicie progresso independente.
- `srs_review_events` é um ledger por evento com UUID estável, usuário, pergunta, revisão, avaliação, `reviewedAt`, `receivedAt`, chave idempotente, SHA-256 do payload, sequência por `(userId, revisionId)` e resultado calculado. Índices atendem histórico por usuário/pergunta e usuário/versão/período. Constraints únicas reforçam chave por usuário e sequência por versão.
- FKs para pergunta e revisão usam `ON DELETE RESTRICT`; o histórico não é apagado por exclusão física de conteúdo. Um trigger no PostgreSQL rejeita UPDATE e DELETE do evento. A exclusão da pergunta no produto continua lógica, tirando-a das filas novas sem remover progresso ou histórico.
- Correções permanecem em `question_revisions.correction`, separadas da apresentação e do change log geral. `POST /api/srs/correction-packages` retorna lotes autenticados vinculados ao usuário, pergunta e revisão, sem depender de sessão de quiz.

## Armazenamento local de correção offline (Etapa 5.4)

O schema PostgreSQL não mudou nesta fase. No IndexedDB, `BokkenLocalDB` v4 adiciona `quizCorrectionPackages`, com chave composta `userId + sessionQuestionId` e vínculo a `sessionId`, `questionId` e `snapshotVersion`. A migração local v3→v4 move snapshots de revisão já revelados para essa store, preservando manifestos e operações existentes. Pacotes completos são baixados por endpoint autenticado específico da sessão, nunca pelo feed geral de conteúdo. Respostas enviadas não contêm gabarito nem `isCorrect`; o servidor recalcula pelo snapshot persistido.

## Versões imutáveis de pergunta (Parte 2A SRS)

`question_revisions` guarda versões append-only vinculadas à pergunta com FK `RESTRICT`. `presentation` contém tipo, enunciado e alternativas em texto/ordem; `correction` mantém explicação, resposta esperada e indicadores de correção, fora do feed geral. `contentHash` é SHA-256 do conteúdo canônico no recorder; a migração cria a revisão 1 de cada pergunta legada, incluindo excluídas logicamente. Criação e edição gravam revisão e feed na mesma transação. O CRUD atual pode recriar IDs de alternativas ao reenviá-las; a identidade de versão para flashcards considera texto/ordem/correção, não esses IDs relacionais.

A migração `20261203000000_protect_srs_revisions` impede UPDATE e DELETE de versões e valida a FK composta de progresso e eventos para (revisionId, questionId). Restaurar conteúdo anterior cria uma nova versão numerada, que pode ter o mesmo hash de uma versão histórica.

## Cache de estatísticas na Etapa 7

O Dexie v6 mantém o resumo por conta na store `statistics` e as páginas em `studyHistory`, com chave composta por usuário e consulta. O PostgreSQL continua usando os modelos existentes. Cada tentativa de quiz conserva a data civil em `clientStudyDate`. O ledger SRS conserva separadamente o instante de estudo e o de recebimento. Consulte as fórmulas em [Arquitetura](ARCHITECTURE.md) e a política de reconciliação em [Sincronização](SYNC_STRATEGY.md).

## Verificação da Etapa 8

O Prisma reconheceu as nove migrações no banco de teste autorizado. Consultas agregadas conferiram a relação pergunta–revisão e o proprietário do foco em eventos e progresso SRS, o proprietário de recibos e sessões de quiz e a validação das constraints públicas. Todas retornaram zero inconsistências nos critérios consultados. O schema e as migrações versionadas permaneceram intactos. O procedimento de backup e ensaio de restauração está no [guia operacional](SETUP.md).

## Migrações e recuperação na Etapa 8.2

Os schemas b82_clean_e7f4b7168c32 e b82_legacy_8f8a3986fa76 começaram vazios e receberam as nove migrações com os checksums dos SQL originais. No PostgreSQL 16.15 de teste, pgcrypto já estava instalado em public. Cada schema isolado recebeu uma função digest(text,text) que delega à extensão, pois o Prisma Migrate restringe o search_path. Essa preparação também é usada pelo teste de backfill.

A atualização partiu das quatro primeiras migrações e recebeu um usuário, um foco, uma matéria, duas questões (uma discursiva excluída), duas alternativas, um progresso SRS, uma sessão, um snapshot e uma tentativa com chave idempotente. Foram aplicadas as migrações 5 a 8, inserido um evento SRS e aplicada a nona. Permaneceram as respostas e snapshots, contadores e datas do progresso, duas revisões e quatro entradas de feed incluindo o tombstone. As duas instalações produziram inventários equivalentes de colunas, índices, constraints, triggers e funções.

O diff de leitura do Prisma apontou três defaults históricos. O SQL inicial não atribui default a users.updatedAt, embora o modelo declare now(). No SQL, content_sync_states.updatedAt usa CURRENT_TIMESTAMP e question_revisions.id usa gen_random_uuid(). O modelo usa @updatedAt e geração do UUID pelo Client, respectivamente. Os modelos e as definições SQL anteriores à migração de ORM já apresentam essas diferenças. Nenhum DDL foi aplicado para conciliá-las.

A restauração abrangeu 395 tabelas em 27 schemas, 4.943 linhas, 1.209 índices, 1.009 constraints, 44 triggers, 86 funções e duas extensões. O inventário também comparou colunas, enums e histórico Prisma. Não havia sequências de usuário. Em 24 cópias da constraint de avaliação SRS, o PostgreSQL representou o cast do array como casts individuais dos mesmos quatro valores. A comparação confirmou os valores, a validação da constraint e a equivalência para entradas válidas, inválidas e NULL. Contagens e impressões digitais das tabelas coincidiram.
