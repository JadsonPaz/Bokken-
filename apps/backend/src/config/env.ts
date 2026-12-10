import { fileURLToPath } from 'node:url';
import jwt, { type SignOptions } from 'jsonwebtoken';
import dotenv from 'dotenv';
import { z } from 'zod';

if (process.env.NODE_ENV === 'development') {
  dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)), override: false });
}

const PREDICTABLE_SECRET_PARTS = ['password', 'secret', 'example', 'change_me', 'changeme', 'bokken', 'qwerty', 'test_only'];

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']),
  PORT: z.string().regex(/^\d+$/).default('3001').transform(Number).pipe(z.number().int().min(0).max(65535)),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().refine(value => {
    try {
      const url = new URL(value);
      return ['postgresql:', 'postgres:'].includes(url.protocol) && !!url.hostname && /^\/[A-Za-z0-9_.-]+$/.test(url.pathname);
    } catch { return false; }
  }, 'DATABASE_URL deve identificar um banco PostgreSQL.'),
  JWT_SECRET: z.string().optional(),
  JWT_EXPIRES_IN: z.string().default('7d')
});

export function parseEnvironment(input: NodeJS.ProcessEnv) {
  const parsed = envSchema.parse(input);
  const jwtSecret = parsed.JWT_SECRET;
  if (!jwtSecret?.trim()) throw new Error('JWT_SECRET é obrigatório.');
  const origin = new URL(parsed.CORS_ORIGIN);
  if (origin.origin !== parsed.CORS_ORIGIN || !['http:', 'https:'].includes(origin.protocol)) throw new Error('CORS_ORIGIN inválida.');
  if (parsed.NODE_ENV !== 'test' && parsed.PORT === 0) throw new Error('PORT inválida.');
  if (parsed.NODE_ENV === 'production' && (!input.CORS_ORIGIN || origin.protocol !== 'https:')) throw new Error('CORS_ORIGIN deve ser uma origem HTTPS explícita.');
  try {
    const probe = jwt.sign({}, jwtSecret, { expiresIn: parsed.JWT_EXPIRES_IN as SignOptions['expiresIn'] });
    jwt.verify(probe, jwtSecret);
  } catch { throw new Error('JWT_EXPIRES_IN inválido.'); }

  if (parsed.NODE_ENV === 'production') {
    const normalizedSecret = jwtSecret.toLowerCase();
    const entropy = calculateShannonEntropy(jwtSecret);
    const predictable = PREDICTABLE_SECRET_PARTS.some(part => normalizedSecret.includes(part)) ||
      /abcdefghijklmnopqrstuvwxyz|0123456789|qwerty/i.test(jwtSecret);

    if (jwtSecret.trim() !== jwtSecret || jwtSecret.length < 32 || new Set(jwtSecret).size < 12 || entropy < 4 || predictable) {
      throw new Error('JWT_SECRET de produção precisa ser aleatório, ter pelo menos 32 caracteres e não conter padrões previsíveis.');
    }
  }

  return { ...parsed, JWT_SECRET: jwtSecret };
}

function calculateShannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  return [...counts.values()].reduce((entropy, count) => {
    const probability = count / value.length;
    return entropy - probability * Math.log2(probability);
  }, 0);
}

const _env = (() => {
  try {
    return { success: true as const, data: parseEnvironment(process.env) };
  } catch (error) {
    return { success: false as const, error };
  }
})();

if (!_env.success) {
  console.error('❌ Configuração de ambiente inválida. Defina NODE_ENV e revise as variáveis obrigatórias.');
  process.exit(1);
}

export const env = _env.data;
