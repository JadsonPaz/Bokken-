import jwt, { SignOptions } from 'jsonwebtoken';
import { env } from '../config/env.js';

export interface TokenPayload {
  userId: string;
  email: string;
}

export function generateToken(payload: TokenPayload): string {
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as any
  };
  return jwt.sign(payload, env.JWT_SECRET, options);
}

export function verifyToken(token: string): TokenPayload | null {
  try {
    const claims = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof claims === 'string' || typeof claims.userId !== 'string' || !claims.userId || typeof claims.email !== 'string' || typeof claims.exp !== 'number') return null;
    return { ...claims, userId: claims.userId, email: claims.email };
  } catch {
    return null;
  }
}
