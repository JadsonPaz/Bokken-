import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { srsReviewSubmissionSchema } from '@bokken/shared';
import { SrsService } from '../services/srsService.js';
import { AppError } from '../utils/errors.js';

const uuid = z.string().uuid();
const page = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().min(1).max(1_000_000)).default(1);
const limit = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().min(1).max(100)).default(20);
const filterShape = { focusId: uuid.optional(), subjectId: uuid.optional() };
const filters = z.object(filterShape).strict();
const correctionSchema = z.object({ items: z.array(z.object({ questionId: uuid, revisionId: uuid }).strict()).min(1).max(100) }).strict().superRefine(({ items }, ctx) => {
  const keys = items.map(item => `${item.questionId}:${item.revisionId}`);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'O lote contém versões duplicadas.' });
});

export class SrsController {
  constructor(private readonly service = new SrsService()) {}
  private userId(req: Request): string { if (!req.user?.id) throw new AppError('Não autenticado.', 401); return req.user.id; }

  summary = async (req: Request, res: Response, next: NextFunction) => { try {
    const parsed = filters.parse(req.query);
    res.json({ summary: await this.service.getSummary(this.userId(req), parsed) });
  } catch (error) { next(error); } };

  cards = async (req: Request, res: Response, next: NextFunction) => { try {
    const parsed = z.object({ status: z.enum(['NEW', 'PENDING', 'OVERDUE', 'ALL']).default('PENDING'), ...filterShape, page, limit }).strict().parse(req.query);
    const { status, ...options } = parsed;
    res.json(await this.service.listCards(this.userId(req), status, options));
  } catch (error) { next(error); } };

  submitReview = async (req: Request, res: Response, next: NextFunction) => { try {
    const input = srsReviewSubmissionSchema.parse(req.body);
    res.status(201).json(await this.service.submitReview(this.userId(req), input));
  } catch (error) { next(error); } };

  progress = async (req: Request, res: Response, next: NextFunction) => { try {
    const questionId = uuid.parse(req.params.questionId);
    const query = z.object({ revisionId: uuid.optional() }).strict().parse(req.query);
    res.json(await this.service.getProgress(this.userId(req), questionId, query.revisionId));
  } catch (error) { next(error); } };

  history = async (req: Request, res: Response, next: NextFunction) => { try {
    const questionId = uuid.parse(req.params.questionId);
    const query = z.object({ page, limit }).strict().parse(req.query);
    res.json(await this.service.getHistory(this.userId(req), questionId, query.page, query.limit));
  } catch (error) { next(error); } };

  correctionPackages = async (req: Request, res: Response, next: NextFunction) => { try {
    const body = correctionSchema.parse(req.body);
    res.json(await this.service.getCorrectionPackages(this.userId(req), body.items));
  } catch (error) { next(error); } };
}
