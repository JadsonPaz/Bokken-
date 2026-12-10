import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../utils/errors.js';

export function errorHandler(
  error: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  const parserError = error as Error & { status?: number; type?: string };
  if (parserError.status === 400 && parserError.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'JSON malformado na requisição.' });
    return;
  }

  if (parserError.status === 413 && parserError.type === 'entity.too.large') {
    res.status(413).json({ error: 'O corpo da requisição excede o limite permitido.' });
    return;
  }

  if (error instanceof ZodError) {
    const formattedErrors = error.issues.map(err => ({
      field: err.path.join('.'),
      message: err.message
    }));

    res.status(400).json({
      error: 'Dados de entrada inválidos',
      details: formattedErrors
    });
    return;
  }

  if (error instanceof AppError) {
    res.status(error.statusCode).json({ error: error.message, ...(error.details === undefined ? {} : { details: error.details }) });
    return;
  }

  console.error('Erro interno na API', { method: _req.method, route: _req.route?.path ?? 'desconhecida' });

  res.status(500).json({
    error: 'Ocorreu um erro interno no servidor. Tente novamente mais tarde.'
  });
}
