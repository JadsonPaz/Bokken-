import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { defineConfig, env } from 'prisma/config';

if (process.env.NODE_ENV === 'development') {
  dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)), override: false });
}
export default defineConfig({
  schema: fileURLToPath(new URL('./prisma/schema.prisma', import.meta.url)),
  migrations: { path: fileURLToPath(new URL('./prisma/migrations', import.meta.url)) },
  datasource: { url: process.env.DIRECT_URL || env('DATABASE_URL') }
});
