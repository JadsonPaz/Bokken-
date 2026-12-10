import { createClient } from '../db/createClient.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { PrismaClient } from '../generated/prisma/client.js';
import { ContentSyncService } from '../services/contentSyncService.js';
import { contentSyncPageSchema } from '@bokken/shared';

const databaseUrl = process.env.QUIZ_TEST_DATABASE_URL;

describe('Content sync — backfill de migração com dados legados', () => {
  let db: PrismaClient;
  let temporaryPrismaDir = '';
  let isolatedDatabaseUrl = '';

  const userAId = crypto.randomUUID();
  const userBId = crypto.randomUUID();
  const focusAActiveId = crypto.randomUUID();
  const focusADeletedId = crypto.randomUUID();
  const subjectAActiveId = crypto.randomUUID();
  const subjectADeletedId = crypto.randomUUID();
  const subjectAInDeletedFocusId = crypto.randomUUID();
  const questionMCActiveId = crypto.randomUUID();
  const questionDiscursiveActiveId = crypto.randomUUID();
  const questionADeletedId = crypto.randomUUID();

  before(async () => {
    assert.ok(databaseUrl);
    const url = new URL(databaseUrl);
    const databaseName = url.pathname.replace(/^\//, '');
    assert.match(databaseName, /(?:test|disposable|backfill)/i, 'A integração deve usar banco descartável de teste.');
    assert.notEqual(databaseName.toLowerCase(), 'bokken_db', 'A integração recusa o banco de desenvolvimento.');
    assert.equal(databaseName.toLowerCase(), 'bokken_quiz_test',
      'O teste de migração usa somente bokken_quiz_test, com schema isolado por execução.');
    assert.notEqual(databaseName.toLowerCase(), 'bokken_backfill_stage_20261119');
    assert.notEqual(databaseName.toLowerCase(), 'bokken_backfill_test');
    assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === '5433', 'O backfill usa somente o PostgreSQL Docker local na porta 5433.');

    const adminDb = createClient(databaseUrl);
    await adminDb.$connect();
    const [target] = await adminDb.$queryRaw<Array<{ database: string; port: number; user: string }>>`SELECT current_database() AS database, inet_server_port() AS port, current_user AS user`;
    assert.equal(target.database, databaseName);
    assert.equal(Number(target.port), 5432);
    assert.ok(target.user.length > 0);
    const schemaName = `backfill_${crypto.randomUUID().replaceAll('-', '')}`;
    await adminDb.$executeRawUnsafe(`CREATE SCHEMA "${schemaName}"`);
    await adminDb.$disconnect();
    const schemaUrl = new URL(databaseUrl);
    schemaUrl.searchParams.set('schema', schemaName);
    isolatedDatabaseUrl = schemaUrl.toString();
    db = createClient(isolatedDatabaseUrl);
    await db.$connect();
    const [isolatedTarget] = await db.$queryRaw<Array<{ database: string; port: number; schema: string }>>`SELECT current_database() AS database, inet_server_port() AS port, current_schema() AS schema`;
    assert.equal(isolatedTarget.database, databaseName);
    assert.equal(Number(isolatedTarget.port), 5432);
    assert.equal(isolatedTarget.schema, schemaName);
    const preexisting = await db.$queryRaw<Array<{ table_name: string }>>`SELECT table_name FROM information_schema.tables WHERE table_schema = ${schemaName}`;
    assert.equal(preexisting.length, 0, 'O schema isolado da execução deve estar vazio; dados de outras execuções são preservados.');

    // Cópia temporária das migrações 1–4; os arquivos oficiais não são alterados.
    const prismaDir = resolve(process.cwd(), 'prisma');
    const originalMigrations = join(prismaDir, 'migrations');
    temporaryPrismaDir = mkdtempSync(join(tmpdir(), 'bokken-backfill-prisma-'));
    const tempMigrations = join(temporaryPrismaDir, 'migrations');
    const migrationNames = readdirSync(originalMigrations, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name < '20261110000000_add_content_sync_feed')
      .map(entry => entry.name);
    cpSync(join(prismaDir, 'schema.prisma'), join(temporaryPrismaDir, 'schema.prisma'));
    for (const name of migrationNames) cpSync(join(originalMigrations, name), join(tempMigrations, name), { recursive: true });
    const prismaCli = resolve(process.cwd(), '../../node_modules/prisma/build/index.js');
    const configPath = join(temporaryPrismaDir, 'prisma.config.mjs');
    writeFileSync(configPath, "export default { schema: './schema.prisma', migrations: {path:'./migrations'}, datasource: {url: process.env.DATABASE_URL} };");
    const migrationEnv = { ...process.env, DATABASE_URL: isolatedDatabaseUrl };
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy', '--config', configPath], {
      cwd: process.cwd(), env: migrationEnv, stdio: 'pipe', encoding: 'utf8'
    });

    // Valida que tabelas de sync NÃO existem ainda
    const syncTablesBefore = await db.$queryRaw<Array<{ table_name: string }>>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name IN ('content_sync_states', 'content_sync_changes')
    `;
    assert.equal(syncTablesBefore.length, 0, 'As tabelas de sincronização não devem existir antes da migração 5.3');

    // 3. Insere dados legados representativos usando o schema da Etapa 4
    const now = new Date();
    const deletedTime = new Date('2026-01-15T10:00:00Z');

    // Usuário A
    await db.user.create({
      data: {
        id: userAId,
        email: `legacy-a-${userAId}@example.invalid`,
        name: 'Legacy User A',
        passwordHash: 'legacy-hash',
        timezone: 'America/Sao_Paulo'
      }
    });

    // Usuário B (para validar isolamento de backfill)
    await db.user.create({
      data: {
        id: userBId,
        email: `legacy-b-${userBId}@example.invalid`,
        name: 'Legacy User B',
        passwordHash: 'legacy-hash',
        timezone: 'UTC'
      }
    });

    // Focos do Usuário A: 1 ativo, 1 excluído
    await db.focus.create({
      data: {
        id: focusAActiveId,
        userId: userAId,
        name: 'Foco Legado Ativo',
        description: 'Descrição legado',
        color: '#1e3a8a',
        createdAt: now,
        updatedAt: now
      }
    });
    await db.focus.create({
      data: {
        id: focusADeletedId,
        userId: userAId,
        name: 'Foco Legado Excluído',
        description: 'Excluído antigamente',
        color: '#b91c1c',
        createdAt: now,
        updatedAt: deletedTime,
        deletedAt: deletedTime
      }
    });

    // Matérias do Usuário A: 1 ativa no foco ativo, 1 excluída no foco ativo, 1 excluída no foco excluído
    await db.subject.create({
      data: {
        id: subjectAActiveId,
        focusId: focusAActiveId,
        name: 'Matéria Legada Ativa',
        description: 'Matéria ativa',
        createdAt: now,
        updatedAt: now
      }
    });
    await db.subject.create({
      data: {
        id: subjectADeletedId,
        focusId: focusAActiveId,
        name: 'Matéria Legada Excluída',
        createdAt: now,
        updatedAt: deletedTime,
        deletedAt: deletedTime
      }
    });
    await db.subject.create({
      data: {
        id: subjectAInDeletedFocusId,
        focusId: focusADeletedId,
        name: 'Matéria em Foco Excluído',
        createdAt: now,
        updatedAt: deletedTime,
        deletedAt: deletedTime
      }
    });

    // Perguntas do Usuário A:
    // 1. Múltipla escolha ativa com alternativas e segredos
    await db.question.create({
      data: {
        id: questionMCActiveId,
        subjectId: subjectAActiveId,
        type: 'MULTIPLE_CHOICE',
        statement: 'Pergunta Legada MC Ativa?',
        explanation: 'Explicação secreta que não deve ir para o feed',
        expectedAnswer: 'Gabarito secreto MC',
        createdAt: now,
        updatedAt: now,
        options: {
          create: [
            { id: crypto.randomUUID(), text: 'Opção Correta Secreta', isCorrect: true, orderIndex: 0 },
            { id: crypto.randomUUID(), text: 'Opção Incorreta', isCorrect: false, orderIndex: 1 }
          ]
        }
      }
    });

    // 2. Discursiva ativa
    await db.question.create({
      data: {
        id: questionDiscursiveActiveId,
        subjectId: subjectAActiveId,
        type: 'DISCURSIVE',
        statement: 'Pergunta Legada Discursiva Ativa?',
        expectedAnswer: 'Resposta esperada discursiva secreta',
        explanation: 'Explicação discursiva secreta',
        createdAt: now,
        updatedAt: now
      }
    });

    // 3. Pergunta excluída logicamente
    await db.question.create({
      data: {
        id: questionADeletedId,
        subjectId: subjectAActiveId,
        type: 'MULTIPLE_CHOICE',
        statement: 'Pergunta Legada Excluída?',
        createdAt: now,
        updatedAt: deletedTime,
        deletedAt: deletedTime
      }
    });

    // Legacy aggregate that must survive the revision-scoped SRS migration.
    // Raw SQL is intentional: this schema is still at the pre-revision state.
    const legacyProgressId = crypto.randomUUID();
    const legacyLastAttemptAt = new Date('2026-01-10T12:00:00.000Z');
    const legacyNextReviewAt = new Date('2026-01-17T12:00:00.000Z');
    await db.$executeRaw`INSERT INTO "question_srs_progress"
      ("id", "userId", "questionId", "repetitions", "consecutiveCorrect", "totalAttempts", "totalCorrect", "totalIncorrect", "priorityScore", "lastAttemptAt", "nextReviewAt", "updatedAt")
      VALUES (${legacyProgressId}::uuid, ${userAId}::uuid, ${questionMCActiveId}::uuid, 4, 3, 8, 6, 2, 2.75, ${legacyLastAttemptAt}, ${legacyNextReviewAt}, ${now})`;

    // Conteúdo simples do Usuário B
    const focusBId = crypto.randomUUID();
    const subjectBId = crypto.randomUUID();
    await db.focus.create({ data: { id: focusBId, userId: userBId, name: 'Foco de B' } });
    await db.subject.create({ data: { id: subjectBId, focusId: focusBId, name: 'Matéria de B' } });

    // Complete the temporary migration copy after inserting legacy rows. In a
    // non-public test schema, pgcrypto's preinstalled public.digest needs explicit qualification.
    for (const name of readdirSync(originalMigrations, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name >= '20261110000000_add_content_sync_feed')
      .map(entry => entry.name)) {
      cpSync(join(originalMigrations, name), join(tempMigrations, name), { recursive: true });
    }
    // The isolated schema needs access to pgcrypto installed in public. Prisma
    // Migrate restricts its search_path; expose only the required overload here.
    await db.$executeRawUnsafe("CREATE FUNCTION digest(text, text) RETURNS bytea LANGUAGE sql IMMUTABLE STRICT AS 'SELECT public.digest($1, $2)'");
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy', '--config', configPath], {
      cwd: process.cwd(), env: migrationEnv, stdio: 'pipe', encoding: 'utf8'
    });

    const revisions = await db.questionRevision.findMany({ orderBy: [{ questionId: 'asc' }, { revision: 'asc' }] });
    assert.equal(revisions.length, 3, 'Deve criar exatamente uma versão inicial para cada pergunta legada ativa ou excluída.');
    assert.ok(revisions.every(revision => revision.revision === 1));
    assert.equal(new Set(revisions.map(revision => revision.questionId)).size, 3);
    const activeMcRevision = revisions.find(revision => revision.questionId === questionMCActiveId);
    assert.ok(activeMcRevision);
    assert.equal((activeMcRevision.presentation as any).statement, 'Pergunta Legada MC Ativa?');
    assert.equal(JSON.stringify(activeMcRevision.presentation).includes('isCorrect'), false);
    assert.equal(JSON.stringify(activeMcRevision.correction).includes('Opção Correta Secreta'), false);
    assert.equal((activeMcRevision.correction as any).expectedAnswer, 'Gabarito secreto MC');
    assert.equal(new Set(revisions.map(revision => revision.contentHash)).size, 3);
    const deletedRevision = revisions.find(revision => revision.questionId === questionADeletedId);
    assert.ok(deletedRevision, 'A revisão da pergunta soft-deleted também deve ser preservada.');
    assert.equal((deletedRevision.presentation as any).statement, 'Pergunta Legada Excluída?');

    const preservedProgress = await db.questionSRSProgress.findUniqueOrThrow({ where: { id: legacyProgressId } });
    assert.equal(preservedProgress.revisionId, activeMcRevision.id);
    assert.equal(preservedProgress.repetitions, 4);
    assert.equal(preservedProgress.consecutiveCorrect, 3);
    assert.equal(preservedProgress.totalAttempts, 8);
    assert.equal(preservedProgress.totalCorrect, 6);
    assert.equal(preservedProgress.totalIncorrect, 2);
    assert.equal(preservedProgress.priorityScore, 2.75);
    assert.equal(preservedProgress.lastAttemptAt?.toISOString(), legacyLastAttemptAt.toISOString());
    assert.equal(preservedProgress.nextReviewAt?.toISOString(), legacyNextReviewAt.toISOString());
  });

  after(async () => {
    if (db) {
      await db.$disconnect();
    }
    if (temporaryPrismaDir) rmSync(temporaryPrismaDir, { recursive: true, force: true });
  });

  it('1. A migração cria as tabelas de feed e estados de sincronização para todos os usuários legados', async () => {
    const states = await db.contentSyncState.findMany({
      orderBy: { userId: 'asc' }
    });

    assert.equal(states.length, 2, 'Deve haver registros de estado para os dois usuários legados');
    const stateA = states.find(s => s.userId === userAId);
    const stateB = states.find(s => s.userId === userBId);

    assert.ok(stateA, 'Estado do usuário A deve existir');
    assert.ok(stateB, 'Estado do usuário B deve existir');
    assert.ok(Number(stateA.lastSequence) > 0, 'lastSequence do usuário A deve ser maior que 0');
    assert.equal(Number(stateB.lastSequence), 2, 'Usuário B tem 2 registros (foco e matéria)');
  });

  it('2. O backfill gera sequências contíguas a partir de 1 sem gaps nem duplicatas', async () => {
    const changesA = await db.contentSyncChange.findMany({
      where: { userId: userAId },
      orderBy: { sequence: 'asc' }
    });

    const sequences = changesA.map(c => Number(c.sequence));
    assert.equal(new Set(sequences).size, sequences.length, 'Não deve haver sequências duplicadas no backfill');

    for (let i = 0; i < sequences.length; i++) {
      assert.equal(sequences[i], i + 1, `Sequência na posição ${i} deve ser ${i + 1}`);
    }

    const stateA = await db.contentSyncState.findUniqueOrThrow({ where: { userId: userAId } });
    assert.equal(Number(stateA.lastSequence), sequences.length);
  });

  it('3. Registros ativos são representados por UPSERT e excluídos por TOMBSTONE', async () => {
    const changesA = await db.contentSyncChange.findMany({
      where: { userId: userAId },
      orderBy: { sequence: 'asc' }
    });

    // Foco ativo
    const focusActiveChange = changesA.find(c => c.entityId === focusAActiveId);
    assert.ok(focusActiveChange);
    assert.equal(focusActiveChange.operation, 'UPSERT');
    assert.equal(focusActiveChange.entityType, 'FOCUS');

    // Foco excluído
    const focusDeletedChange = changesA.find(c => c.entityId === focusADeletedId);
    assert.ok(focusDeletedChange);
    assert.equal(focusDeletedChange.operation, 'TOMBSTONE');
    assert.equal(focusDeletedChange.entityType, 'FOCUS');

    // Matéria ativa
    const subjectActiveChange = changesA.find(c => c.entityId === subjectAActiveId);
    assert.ok(subjectActiveChange);
    assert.equal(subjectActiveChange.operation, 'UPSERT');
    assert.equal(subjectActiveChange.parentId, focusAActiveId);

    // Matéria excluída
    const subjectDeletedChange = changesA.find(c => c.entityId === subjectADeletedId);
    assert.ok(subjectDeletedChange);
    assert.equal(subjectDeletedChange.operation, 'TOMBSTONE');

    // Pergunta ativa
    const questionActiveChange = changesA.find(c => c.entityId === questionMCActiveId);
    assert.ok(questionActiveChange);
    assert.equal(questionActiveChange.operation, 'UPSERT');
    assert.equal(questionActiveChange.parentId, subjectAActiveId);

    // Pergunta excluída
    const questionDeletedChange = changesA.find(c => c.entityId === questionADeletedId);
    assert.ok(questionDeletedChange);
    assert.equal(questionDeletedChange.operation, 'TOMBSTONE');
    assert.equal(questionDeletedChange.parentId, subjectAActiveId);
  });

  it('4. O backfill nunca inclui dados sensíveis (isCorrect, explanation, expectedAnswer) nos payloads de pergunta', async () => {
    const changesA = await db.contentSyncChange.findMany({
      where: { userId: userAId }
    });

    const questionUpserts = changesA.filter(c => c.entityType === 'QUESTION' && c.operation === 'UPSERT');
    assert.equal(questionUpserts.length, 2);

    for (const qChange of questionUpserts) {
      const payloadStr = JSON.stringify(qChange.payload);

      assert.equal(payloadStr.includes('isCorrect'), false, 'isCorrect nunca deve existir no payload do feed');
      assert.equal(payloadStr.includes('Explicação secreta'), false, 'Explicação de MC não deve existir no payload');
      assert.equal(payloadStr.includes('Gabarito secreto MC'), false, 'Gabarito de MC não deve existir no payload');
      assert.equal(payloadStr.includes('Resposta esperada discursiva secreta'), false, 'expectedAnswer não deve existir no payload');
      assert.equal(payloadStr.includes('Explicação discursiva secreta'), false, 'Explicação discursiva não deve existir no payload');

      // Mas as opções de apresentação existem
      if (qChange.entityId === questionMCActiveId) {
        assert.ok(payloadStr.includes('Opção Correta Secreta'), 'O texto da opção deve ser preservado para apresentação');
        assert.ok(payloadStr.includes('Opção Incorreta'), 'O texto da opção incorreta deve ser preservado');
      }
    }
  });

  it('5. O fluxo real de pull consome o conjunto legado com paginação, watermark fixo e conformidade Zod', async () => {
    const syncService = new ContentSyncService(db);

    // Página 1 (limit: 3)
    const page1 = await syncService.pull(userAId, undefined, 3);
    assert.equal(page1.changes.length, 3);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);

    // Valida com Zod schema
    const parsedPage1 = contentSyncPageSchema.parse(page1);
    assert.equal(parsedPage1.changes.length, 3);

    // Página 2 (limit: 3)
    const page2 = await syncService.pull(userAId, page1.nextCursor, 3);
    assert.equal(page2.changes.length, 3);
    assert.equal(page2.hasMore, true);

    // Página 3 (limit: 3)
    const page3 = await syncService.pull(userAId, page2.nextCursor, 3);
    assert.ok(page3.changes.length >= 1);
    assert.equal(page3.hasMore, false, 'Última página deve ter hasMore: false');

    // Valida que todos os eventos do usuário A foram recuperados sem duplicatas
    const allChanges = [...page1.changes, ...page2.changes, ...page3.changes];
    const allSequences = allChanges.map(c => Number(c.sequence));
    assert.equal(new Set(allSequences).size, allSequences.length, 'Não deve haver eventos duplicados entre páginas');

    // Nenhuma alteração de User B deve ter aparecido para User A
    assert.ok(
      allChanges.every(c => {
        if ('focus' in c) return c.focus.name !== 'Foco de B';
        if ('subject' in c) return c.subject.name !== 'Matéria de B';
        return true;
      }),
      'Nenhum registro de User B deve vazar para User A'
    );
  });
});
