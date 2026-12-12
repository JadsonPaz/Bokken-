import { authMiddleware } from './middlewares/auth.js';
import { createStatisticsRouter } from './routes/statistics.js';
import express from 'express';
import cors from 'cors';
import { env } from './config/env.js';
import { healthRouter } from './routes/health.js';
import { authRouter } from './routes/auth.js';
import { focusRouter } from './routes/foci.js';
import { subjectRouter } from './routes/subjects.js';
import { questionRouter } from './routes/questions.js';
import { quizRouter } from './routes/quizzes.js';
import { syncRouter } from './routes/sync.js';
import { srsRouter } from './routes/srs.js';
import { errorHandler } from './middlewares/errorHandler.js';
import { APP_NAME } from '@bokken/shared';

export const API_JSON_BODY_LIMIT = '100kb';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use('/api', (_req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  app.use(cors({
    origin: env.CORS_ORIGIN
  }));

  // A full quiz manifest can contain hundreds of option identifiers.
  app.use('/api/sync/changes', authMiddleware, express.json({ limit: '4mb' }));
  app.use(express.json({ limit: API_JSON_BODY_LIMIT }));

  // Rotas da API
  app.use('/api', healthRouter);
  app.use('/api/auth', authRouter);

  // Rotas de Gestão de Conteúdos (Etapa 3)
  app.use('/api/foci', focusRouter);
  app.use('/api/subjects', subjectRouter);
  app.use('/api/questions', questionRouter);
  app.use('/api/quizzes', quizRouter);
  app.use('/api/sync', syncRouter);
  app.use('/api/srs', srsRouter);
  app.use('/api/statistics', createStatisticsRouter());

  // Middleware de Tratamento Centralizado de Erros
  app.use(errorHandler);

  return app;
}

export const app = createApp();

export const server = app.listen(env.PORT, () => {
  console.log(`🚀 [${APP_NAME}] Backend rodando em http://localhost:${env.PORT}`);
  const dbTarget = new URL(env.DATABASE_URL);
  console.log('Ambiente %s | PostgreSQL %s:%s%s', env.NODE_ENV, dbTarget.hostname, dbTarget.port || '5432', dbTarget.pathname);
});

export default app;
