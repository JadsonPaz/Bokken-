import { z } from 'zod';
import { QuestionType, DiscursiveAssessment, QuizMode } from '../types/index.js';

// ==========================================
// SCHEMAS DE AUTENTICAÇÃO
// ==========================================

export const registerUserSchema = z.object({
  name: z.string().min(2, 'O nome deve ter no mínimo 2 caracteres').max(100),
  email: z.string().email('Email inválido'),
  password: z.string().min(6, 'A senha deve ter no mínimo 6 caracteres'),
  timezone: z.string().default('America/Sao_Paulo').refine(value => {
    try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; } catch { return false; }
  }, 'Fuso horário IANA inválido')
});

export const loginUserSchema = z.object({
  email: z.string().email('Email inválido'),
  password: z.string().min(1, 'A senha é obrigatória')
});

// ==========================================
// SCHEMAS DE CONTEÚDO
// ==========================================

export const createFocusSchema = z.object({
  name: z.string().min(1, 'O nome do foco é obrigatório').max(100),
  description: z.string().max(500).optional().nullable(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Cor hexadecimal inválida').optional().nullable()
});

export const updateFocusSchema = createFocusSchema.partial();

export const createSubjectSchema = z.object({
  focusId: z.string().uuid('ID de foco inválido'),
  name: z.string().min(1, 'O nome da matéria é obrigatório').max(100),
  description: z.string().max(500).optional().nullable()
});

export const updateSubjectSchema = createSubjectSchema.omit({ focusId: true }).partial();

export const questionOptionSchema = z.object({
  id: z.string().uuid().optional(),
  text: z.string().trim().min(1, 'O texto da alternativa é obrigatório'),
  isCorrect: z.boolean(),
  orderIndex: z.number().int().nonnegative().optional()
});

export const questionOptionSnapshotSchema = z.object({
  id: z.string().uuid(),
  text: z.string().trim().min(1),
  isCorrect: z.boolean(),
  orderIndex: z.number().int().nonnegative()
});

const questionSnapshotShape = {
  type: z.nativeEnum(QuestionType),
  statement: z.string().trim().min(3),
  explanation: z.string().nullable().optional(),
  expectedAnswer: z.string().nullable().optional(),
};

function validateQuestionSnapshot(snapshot: {
  type: QuestionType;
  expectedAnswer?: string | null;
  options: { id: string; orderIndex: number; isCorrect: boolean }[];
}, ctx: z.RefinementCtx): void {
  if (snapshot.type === QuestionType.MULTIPLE_CHOICE) {
    if (snapshot.options.length < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Snapshots de múltipla escolha exigem pelo menos duas alternativas.', path: ['options'] });
    }
    if (snapshot.options.filter(option => option.isCorrect).length !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Snapshots de múltipla escolha exigem exatamente uma alternativa correta.', path: ['options'] });
    }
    if (snapshot.expectedAnswer !== undefined && snapshot.expectedAnswer !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Snapshots de múltipla escolha não podem conter resposta esperada discursiva.', path: ['expectedAnswer'] });
    }
  }

  if (snapshot.type === QuestionType.DISCURSIVE) {
    if (!snapshot.expectedAnswer || snapshot.expectedAnswer.trim().length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Snapshots discursivos exigem resposta esperada.', path: ['expectedAnswer'] });
    }
    if (snapshot.options.length !== 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Snapshots discursivos não podem conter alternativas.', path: ['options'] });
    }
  }

  const positions = snapshot.options.map(option => option.orderIndex);
  if (new Set(positions).size !== positions.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'As posições das alternativas devem ser únicas.', path: ['options'] });
  }
  const optionIds = snapshot.options.map(option => option.id);
  if (new Set(optionIds).size !== optionIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Os IDs das alternativas devem ser únicos.', path: ['options'] });
  }
}

// Historical persisted snapshots are parsed without an array cap so old attempts
// remain readable. External payloads use the bounded schema below.
export const questionSnapshotSchema = z.object({
  ...questionSnapshotShape,
  options: z.array(questionOptionSnapshotSchema)
}).superRefine(validateQuestionSnapshot);

/** Sensitive session-scoped data, fetched separately from the general content sync feed. */
export const offlineQuizCorrectionPackageSchema = z.object({
  sessionId: z.string().uuid(),
  questions: z.array(z.object({
    sessionQuestionId: z.string().uuid(),
    questionId: z.string().uuid(),
    snapshotVersion: z.number().int().positive(),
    snapshot: questionSnapshotSchema
  }).strict())
}).strict();
export type OfflineQuizCorrectionPackage = z.infer<typeof offlineQuizCorrectionPackageSchema>;

export const questionSnapshotInputSchema = z.object({
  ...questionSnapshotShape,
  options: z.array(questionOptionSnapshotSchema).max(10, 'Uma pergunta pode ter no máximo 10 alternativas.')
}).superRefine(validateQuestionSnapshot);

export const baseQuestionSchema = z.object({
  subjectId: z.string().uuid('ID de matéria inválido'),
  type: z.nativeEnum(QuestionType),
  statement: z.string().trim().min(3, 'O enunciado deve ter no mínimo 3 caracteres'),
  explanation: z.string().max(2000).optional().nullable(),
  expectedAnswer: z.string().max(2000).optional().nullable(),
  options: z.array(questionOptionSchema).max(10, 'Uma pergunta pode ter no máximo 10 alternativas.').optional()
});

export const createQuestionSchema = baseQuestionSchema.superRefine((data, ctx) => {
  if (data.type === QuestionType.MULTIPLE_CHOICE) {
    if (!data.options || data.options.length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Perguntas de múltipla escolha devem ter no mínimo duas alternativas.',
        path: ['options']
      });
      return;
    }
    const correctCount = data.options.filter(o => o.isCorrect).length;
    if (correctCount !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Perguntas de múltipla escolha devem ter exatamente uma alternativa correta.',
        path: ['options']
      });
    }
  }

  if (data.type === QuestionType.DISCURSIVE) {
    if (!data.expectedAnswer || data.expectedAnswer.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Perguntas discursivas exigem uma resposta esperada obrigatória.',
        path: ['expectedAnswer']
      });
    }
    if (data.options && data.options.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Perguntas discursivas não devem possuir alternativas de múltipla escolha.',
        path: ['options']
      });
    }
  }

  if (data.options) {
    validateUniqueOptionPositions(data.options, ctx);
  }
});

export const updateQuestionSchema = z.object({
  type: z.nativeEnum(QuestionType).optional(),
  statement: z.string().trim().min(3, 'O enunciado deve ter no mínimo 3 caracteres').optional(),
  explanation: z.string().max(2000).optional().nullable(),
  expectedAnswer: z.string().max(2000).optional().nullable(),
  options: z.array(questionOptionSchema).max(10, 'Uma pergunta pode ter no máximo 10 alternativas.').optional()
}).superRefine((data, ctx) => {
  if (data.type === QuestionType.MULTIPLE_CHOICE && data.options !== undefined) {
    if (data.options.length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Perguntas de múltipla escolha devem ter no mínimo duas alternativas.',
        path: ['options']
      });
    }
    const correctCount = data.options.filter(o => o.isCorrect).length;
    if (correctCount !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Perguntas de múltipla escolha devem ter exatamente uma alternativa correta.',
        path: ['options']
      });
    }
  }

  if (data.type === QuestionType.DISCURSIVE) {
    if (data.expectedAnswer !== undefined && (!data.expectedAnswer || data.expectedAnswer.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Perguntas discursivas exigem uma resposta esperada obrigatória.',
        path: ['expectedAnswer']
      });
    }
    if (data.options && data.options.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Perguntas discursivas não devem possuir alternativas de múltipla escolha.',
        path: ['options']
      });
    }
  }

  if (data.options) {
    validateUniqueOptionPositions(data.options, ctx);
  }
});

function validateUniqueOptionPositions(options: { orderIndex?: number }[], ctx: z.RefinementCtx): void {
  const positions = options.map((option, index) => option.orderIndex ?? index);
  if (new Set(positions).size !== positions.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'As posições das alternativas devem ser únicas.',
      path: ['options']
    });
  }
}

// ==========================================
// SCHEMAS DE SESSÃO E TENTATIVAS
// ==========================================

export const quizSessionSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid().optional(),
  mode: z.nativeEnum(QuizMode),
  totalQuestions: z.number().int().nonnegative(),
  totalCorrect: z.number().int().nonnegative(),
  totalIncorrect: z.number().int().nonnegative(),
  durationSeconds: z.number().int().nonnegative(),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional().nullable()
});

export const questionAttemptSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid().optional(),
  questionId: z.string().uuid(),
  quizSessionId: z.string().uuid().optional().nullable(),
  isCorrect: z.boolean(),
  selectedOptionId: z.string().uuid().optional().nullable(),
  discursiveAssessment: z.nativeEnum(DiscursiveAssessment).optional().nullable(),
  timeSpentSeconds: z.number().int().nonnegative(),
  clientStudyDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato de data civil inválido (esperado YYYY-MM-DD)'),
  clientTimezone: z.string().optional().nullable(),
  statementSnapshot: z.string().optional().nullable(),
  selectedOptionTextSnapshot: z.string().optional().nullable(),
  expectedAnswerSnapshot: z.string().optional().nullable(),
  questionSnapshot: questionSnapshotInputSchema,
  clientCreatedAt: z.string().datetime()
});

export const createQuizSessionSchema = z.object({
  mode: z.nativeEnum(QuizMode),
  focusId: z.string().uuid().optional(),
  subjectId: z.string().uuid().optional(),
  focusIds: z.array(z.string().uuid()).min(2).max(50).optional(),
  types: z.array(z.nativeEnum(QuestionType)).min(1).max(2).default([QuestionType.MULTIPLE_CHOICE, QuestionType.DISCURSIVE]),
  limit: z.number().int().min(1).max(200).nullable().default(20)
}).strict().superRefine((data, ctx) => {
  const valid = (data.mode === QuizMode.SUBJECT && !!data.subjectId && !data.focusId && !data.focusIds) ||
    (data.mode === QuizMode.FOCUS && !!data.focusId && !data.subjectId && !data.focusIds) ||
    (data.mode === QuizMode.GENERAL_ALL && !data.focusId && !data.subjectId && !data.focusIds) ||
    (data.mode === QuizMode.GENERAL_CUSTOM && !!data.focusIds && !data.focusId && !data.subjectId);
  if (!valid) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Escopo incompatível com o modo do quiz.' });
  if (new Set(data.types).size !== data.types.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Tipos de pergunta duplicados.' });
  if (data.focusIds && new Set(data.focusIds).size !== data.focusIds.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Focos duplicados.' });
});

export const submitQuizAnswerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal(QuestionType.MULTIPLE_CHOICE), selectedOptionId: z.string().uuid(), idempotencyKey: z.string().uuid(), timeSpentSeconds: z.number().int().min(0).max(86400).default(0) }).strict(),
  z.object({ type: z.literal(QuestionType.DISCURSIVE), assessment: z.nativeEnum(DiscursiveAssessment), idempotencyKey: z.string().uuid(), timeSpentSeconds: z.number().int().min(0).max(86400).default(0) }).strict()
]);

export const idempotencyKeySchema = z.string().uuid();
export const quizSkipRequestSchema = z.object({ idempotencyKey: idempotencyKeySchema }).strict();
export const quizCompleteRequestSchema = z.object({ idempotencyKey: idempotencyKeySchema }).strict();

const offlineAnswerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal(QuestionType.MULTIPLE_CHOICE), selectedOptionId: z.string().uuid(), timeSpentSeconds: z.number().int().min(0).max(86400).default(0) }).strict(),
  z.object({ type: z.literal(QuestionType.DISCURSIVE), assessment: z.nativeEnum(DiscursiveAssessment), timeSpentSeconds: z.number().int().min(0).max(86400).default(0) }).strict()
]);

export const outboxPushPayloadSchema = z.object({
  operations: z.array(z.discriminatedUnion('operation', [
    z.object({ operation: z.literal('ANSWER_QUESTION'), studiedAt: z.string().datetime().optional(), idempotencyKey: idempotencyKeySchema, sessionId: z.string().uuid(), sessionQuestionId: z.string().uuid(), answer: offlineAnswerSchema }).strict(),
    z.object({ operation: z.literal('SKIP_QUESTION'), studiedAt: z.string().datetime().optional(), idempotencyKey: idempotencyKeySchema, sessionId: z.string().uuid(), sessionQuestionId: z.string().uuid() }).strict(),
    z.object({ operation: z.literal('COMPLETE_SESSION'), studiedAt: z.string().datetime().optional(), idempotencyKey: idempotencyKeySchema, sessionId: z.string().uuid() }).strict()
  ])).min(1).max(100)
}).strict();
export type OutboxPushPayload = z.infer<typeof outboxPushPayloadSchema>;
export type OutboxPushOperation = OutboxPushPayload['operations'][number];

export const outboxPushResponseSchema = z.object({
  results: z.array(z.object({
    idempotencyKey: idempotencyKeySchema,
    status: z.enum(['SYNCED', 'CONFLICT', 'RETRY']),
    result: z.unknown(),
    error: z.string().max(500).nullable()
  }).strict()).max(100)
}).strict().superRefine((value, ctx) => {
  const keys = value.results.map(result => result.idempotencyKey);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Chaves de resultado duplicadas.' });
});
export type OutboxPushResult = z.infer<typeof outboxPushResponseSchema>['results'][number];

export const syncPushPayloadSchema = z.object({
  sessions: z.array(quizSessionSchema).max(100, 'Um lote pode conter no máximo 100 sessões.'),
  attempts: z.array(questionAttemptSchema).max(100, 'Um lote pode conter no máximo 100 tentativas.')
});

// ==========================================
// SCHEMAS E CONTRATOS DE FLASHCARDS SRS
// ==========================================

export const srsRatingSchema = z.enum(['AGAIN', 'HARD', 'GOOD', 'EASY']);
export const srsReviewSubmissionSchema = z.object({
  eventId: z.string().uuid(),
  questionId: z.string().uuid(),
  revisionId: z.string().uuid(),
  rating: srsRatingSchema,
  reviewedAt: z.string().datetime({ offset: true })
}).strict();
export type SrsReviewSubmission = z.infer<typeof srsReviewSubmissionSchema>;

export const srsProgressDtoSchema = z.object({
  id: z.string().uuid(),
  questionId: z.string().uuid(),
  revisionId: z.string().uuid(),
  repetitions: z.number().int().nonnegative(),
  consecutiveCorrect: z.number().int().nonnegative(),
  totalAttempts: z.number().int().nonnegative(),
  totalCorrect: z.number().int().nonnegative(),
  totalIncorrect: z.number().int().nonnegative(),
  priorityScore: z.number().finite(),
  lastAttemptAt: z.string().datetime().nullable(),
  nextReviewAt: z.string().datetime().nullable(),
  updatedAt: z.string().datetime(),
  mastered: z.boolean()
}).strict();
export type SrsProgressDto = z.infer<typeof srsProgressDtoSchema>;

export const srsReviewEventDtoSchema = z.object({
  id: z.string().uuid(),
  questionId: z.string().uuid(),
  revisionId: z.string().uuid(),
  rating: srsRatingSchema,
  reviewedAt: z.string().datetime(),
  receivedAt: z.string().datetime(),
  sequence: z.number().int().positive()
}).strict();
export type SrsReviewEventDto = z.infer<typeof srsReviewEventDtoSchema>;

export const srsCorrectionPackageDtoSchema = z.object({
  userId: z.string().uuid(),
  questionId: z.string().uuid(),
  revisionId: z.string().uuid(),
  revision: z.number().int().positive(),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  questionType: z.nativeEnum(QuestionType),
  presentation: z.object({
    type: z.nativeEnum(QuestionType),
    statement: z.string(),
    options: z.array(z.object({ id: z.string().uuid().optional(), text: z.string(), orderIndex: z.number().int().nonnegative() }).strict())
  }).strict(),
  correction: z.object({
    explanation: z.string().nullable(),
    expectedAnswer: z.string().nullable(),
    options: z.array(z.object({ id: z.string().uuid().optional(), isCorrect: z.boolean(), orderIndex: z.number().int().nonnegative() }).strict())
  }).strict()
}).strict();
export type SrsCorrectionPackageDto = z.infer<typeof srsCorrectionPackageDtoSchema>;

export const srsCardSchema = z.object({
  questionId: z.string().uuid(), revisionId: z.string().uuid(), revision: z.number().int().positive(),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/), type: z.nativeEnum(QuestionType), statement: z.string(),
  options: z.array(z.object({ text: z.string(), orderIndex: z.number().int().nonnegative() })),
  subjectId: z.string().uuid(), subjectName: z.string(), focusId: z.string().uuid(), focusName: z.string(),
  status: z.enum(['NEW', 'PENDING', 'OVERDUE', 'SCHEDULED']), progress: srsProgressDtoSchema.nullable()
});
export type SrsCard = z.infer<typeof srsCardSchema>;
export const srsCardsPageSchema = z.object({
  items: z.array(srsCardSchema), page: z.number().int().positive(), totalPages: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(), limit: z.number().int().positive()
});
