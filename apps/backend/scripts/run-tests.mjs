import { createClient } from '../src/db/createClient.ts';
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const testDirectory = fileURLToPath(new URL('../src/tests/', import.meta.url));
const testFiles = readdirSync(testDirectory)
  .filter(file => file.endsWith('.test.ts'))
  .map(file => `src/tests/${file}`);

const url = URL.parse(process.env.QUIZ_TEST_DATABASE_URL ?? '');
if (!url) throw new Error('Configure QUIZ_TEST_DATABASE_URL.');
if (url.hostname !== '127.0.0.1' || url.port !== '5433' || url.pathname !== '/bokken_quiz_test' || !['postgres:', 'postgresql:'].includes(url.protocol)) {
  throw new Error('Configure QUIZ_TEST_DATABASE_URL para o banco autorizado em 127.0.0.1:5433.');
}
const db = createClient(url.href);
try {
  const [target] = await db.$queryRaw`SELECT current_database() AS db, host(inet_server_addr()) AS host, inet_server_port() AS port`;
  if (target.db !== 'bokken_quiz_test' || !target.host || target.port !== 5432) throw new Error();
} catch {
  throw new Error('Identidade do banco de testes não confirmada.');
} finally {
  await db.$disconnect();
}

const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...testFiles], {
  cwd,
  env: {
    ...process.env,
    DATABASE_URL: url.href,
    PORT: '0',
    NODE_ENV: 'test',
    JWT_SECRET: randomBytes(32).toString('hex')
  },
  stdio: 'inherit'
});

process.exitCode = result.status ?? 1;
