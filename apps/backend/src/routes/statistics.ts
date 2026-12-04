import { Router } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../middlewares/auth.js';
import { StatisticsService } from '../services/statistics.js';

const range = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    focusId: z.string().uuid().optional(),
    subjectId: z.string().uuid().optional()
  })
  .strict();
const validRange = (f: { from: string; to: string }) =>
  f.from >= '0001-01-01' &&
  f.to <= new Date(Date.now() + 86400000).toISOString().slice(0, 10) &&
  f.from <= f.to &&
  Date.parse(f.to) - Date.parse(f.from) <= 366 * 86400000;
export function createStatisticsRouter(service = new StatisticsService()) {
  const router = Router();
  router.use(authMiddleware);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.post('/snapshot', async (req, res, next) => {
    try {
      const { keys } = z
        .object({ keys: z.array(z.string().uuid()).max(2000).default([]) })
        .strict()
        .parse(req.body);
      res.json(await service.snapshot(req.user!.id, keys));
    } catch (e) {
      next(e);
    }
  });
  router.get('/history', async (req, res, next) => {
    try {
      const { page, limit, ...filter } = range
        .extend({
          page: z.coerce.number().int().min(1).max(1000000).default(1),
          limit: z.coerce.number().int().min(1).max(100).default(25)
        })
        .refine(validRange, 'Período inválido ou superior a um ano.')
        .parse(req.query);
      res.json(await service.history(req.user!.id, filter, page, limit));
    } catch (e) {
      next(e);
    }
  });
  for (const kind of ['summary', 'evolution', 'calendar', 'streaks', 'foci', 'subjects']) {
    router.get('/' + kind, async (req, res, next) => {
      try {
        const filter = range.refine(validRange, 'Período inválido ou superior a um ano.').parse(req.query);
        res.json(await service.report(req.user!.id, kind, filter));
      } catch (e) {
        next(e);
      }
    });
  }
  return router;
}
