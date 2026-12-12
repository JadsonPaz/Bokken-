import { prisma } from '../db/prisma.js';
import { syncChange, corrections } from '../services/offline.js';
import { Router } from 'express';
import { authMiddleware } from '../middlewares/auth.js';
import { ContentSyncController } from '../controllers/contentSyncController.js';

export function createSyncRouter(controller: ContentSyncController = new ContentSyncController()): Router {
  const router = Router();
  router.use(authMiddleware);
  router.get('/practice', async (req, res, next) => {
    try {
      const attempts = await prisma.questionAttempt.findMany({
        where: { userId: req.user!.id },
        orderBy: [{ clientCreatedAt: 'asc' }, { id: 'asc' }],
        select: { id: true, idempotencyKey: true, questionId: true, clientCreatedAt: true, isCorrect: true }
      });
      res.json(attempts);
    } catch (error) { next(error); }
  });
  router.post('/changes', async (req, res, next) => {
    try { res.json(await syncChange(req.user!.id, req.body)); } catch (error) { next(error); }
  });
  router.post('/corrections', async (req, res, next) => {
    try { res.json(await corrections(req.user!.id, req.body)); } catch (error) { next(error); }
  });
  router.get('/content', controller.pull);
  router.post('/push', controller.push);
  return router;
}

export const syncRouter = createSyncRouter();
