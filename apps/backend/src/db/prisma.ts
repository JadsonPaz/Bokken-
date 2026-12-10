import { env } from '../config/env.js';
import { createClient } from './createClient.js';

export const prisma = createClient(env.DATABASE_URL);
export default prisma;
