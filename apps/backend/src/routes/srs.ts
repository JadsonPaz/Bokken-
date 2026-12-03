import { Router } from 'express';
import { authMiddleware } from '../middlewares/auth.js';
import { SrsController } from '../controllers/srsController.js';

export function createSrsRouter(controller = new SrsController()): Router {
  const router = Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
  router.use(authMiddleware);
  router.get('/summary', controller.summary);
  router.get('/cards', controller.cards);
  router.post('/reviews', controller.submitReview);
  router.get('/questions/:questionId/progress', controller.progress);
  router.get('/questions/:questionId/history', controller.history);
  router.post('/correction-packages', controller.correctionPackages);
  return router;
}

export const srsRouter = createSrsRouter();
