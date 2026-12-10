import { Router, Request, Response } from 'express';
import { APP_NAME, APP_VERSION } from '@bokken/shared';
import { prisma } from '../db/prisma.js';

export const healthRouter = Router();

healthRouter.get('/ready', async (_req: Request, res: Response) => {
  try {
    await prisma.user.findFirst({ select: { id: true } });
    res.json({ status: 'ready' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});

healthRouter.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    name: APP_NAME,
    version: APP_VERSION,
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime())
  });
});
