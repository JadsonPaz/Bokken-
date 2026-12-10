// Run after the production build, with DATABASE_URL pointing explicitly at the authorized test database.
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { preview } from 'vite';
import { createClient } from '../../backend/dist/db/createClient.js';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('quiz e histórico de revisões em Chromium instalado com PostgreSQL, service worker e reabertura offline', async t => {
  let browser, profile, installed = false;
  const manifestId = 'http://localhost:4173/';
  t.after(async () => {
    if (installed && browser?.pages()[0]) {
      const cdp = await browser.newCDPSession(browser.pages()[0]);
      await cdp.send('PWA.uninstall', { manifestId });
    }
    await browser?.close();
    if (profile) await rm(profile, {recursive:true, force:true, maxRetries:8, retryDelay:250});
  });
  const url = new URL(process.env.DATABASE_URL);
  assert.deepEqual([url.hostname,url.port,url.pathname], ['127.0.0.1','5433','/bokken_quiz_test']);
  const db = createClient(url.href);
  t.after(() => db.$disconnect());
  const [destination] = await db.$queryRaw`SELECT current_database() AS db, host(inet_server_addr()) AS host, inet_server_port() AS port`;
  assert.equal(destination.db, 'bokken_quiz_test');
  assert.ok(destination.host);
  assert.equal(destination.port, 5432);
  Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex'), PORT: '0', CORS_ORIGIN: 'http://localhost:4173' });
  const { server } = await import('../../backend/dist/server.js');
  if (!server.listening) await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const apiOrigin = 'http://localhost:' + server.address().port;
  let publishUpdate = false;
  const worker = await readFile(new URL('../dist/sw.js', import.meta.url), 'utf8');
  const updateFixture = {
    name: 'test-worker-upgrade',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!publishUpdate || req.url !== '/sw.js') return next();
        res.setHeader('Content-Type', 'application/javascript');
        res.end(worker.replace(/(const CACHE_NAME = '[^']+)/, '$1-upgrade'));
      });
    }
  };
  const site = await preview({ plugins: [updateFixture], preview: { port: 4173, strictPort: true, host: 'localhost', proxy: { '/api': apiOrigin } } });
  t.after(() => new Promise(resolve => site.httpServer.close(resolve)));

  let token;
  const api = async (path, body) => {
    const res = await fetch(apiOrigin + '/api' + path, { method: body ? 'POST' : 'GET',
      headers: { 'Content-Type':'application/json', ...(token && { Authorization: 'Bearer ' + token }) }, body: JSON.stringify(body) });
    assert.ok(res.ok, path + ' HTTP ' + res.status);
    assert.match(res.headers.get('Cache-Control'), /no-store/);
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(res.headers.get('X-Powered-By'), null);
    return res.json();
  };
  const email = randomUUID() + '@example.invalid', password = randomBytes(18).toString('hex') + 'Aa!';
  const auth = await api('/auth/register', { name: 'Teste Flashcards', email, password });
  token = auth.token;
  const { focus } = await api('/foci', { name:'Biologia' });
  const { subject } = await api('/subjects', { name:'Botânica', focusId:focus.id });
  await api('/questions', { subjectId:subject.id, type:'MULTIPLE_CHOICE', statement:'Qual alternativa descreve a planta?',
    options:[{text:'Alternativa correta',isCorrect:true,orderIndex:0},{text:'Alternativa incorreta',isCorrect:false,orderIndex:1}],
    explanation:'Justificativa da resposta.' });
  for (let i=1; i<4; i++) await api('/questions', { subjectId: subject.id, type:'DISCURSIVE', statement:'Pergunta de botânica ' + i, expectedAnswer:'Resposta de estudo', explanation:'Justificativa da resposta.' });
  const { items } = await api('/srs/cards?status=ALL');
  for (const [i, due] of [new Date(), new Date(Date.now()-86400000)].entries()) {
    await db.questionSRSProgress.create({ data: { questionId:items[i].questionId, revisionId:items[i].revisionId, userId:auth.user.id, nextReviewAt:due } });
  }
  const { summary } = await api('/srs/summary');
  assert.deepEqual([summary.newQuestions, summary.pendingQuestions, summary.overdueQuestions, summary.availableQuestions], [2,1,1,4]);
  for (const [filter,count] of [['NEW',2],['PENDING',1],['OVERDUE',1]]) assert.equal((await api('/srs/cards?status=' + filter)).total,count);
  const second = await api('/foci', { name:'História' });
  const other = await api('/subjects', { name:'História antiga', focusId:second.focus.id });
  await api('/questions', { subjectId:other.subject.id, type:'DISCURSIVE', statement:'Pergunta histórica?', expectedAnswer:'Resposta histórica' });
  const extra = await api('/subjects', {name:'Zoologia',focusId:focus.id});
  await api('/questions', { subjectId:extra.subject.id, type:'DISCURSIVE', statement:'Pergunta de zoologia?', expectedAnswer:'Resposta zoológica' });
  // Historical reviews must remain visible after retiring the Flashcards screen.
  for (const [i, rating] of ['AGAIN','HARD','GOOD','EASY'].entries()) {
    const { questionId, revisionId } = items[i];
    await api('/srs/reviews', {eventId:randomUUID(), questionId, revisionId, rating, reviewedAt:new Date().toISOString()});
  }
  profile = await mkdtemp(join(tmpdir(),'bokken-srs-chrome-'));
  const launch = () => chromium.launchPersistentContext(profile, { channel: process.env.BOKKEN_BROWSER_CHANNEL || 'chrome', headless:true });
  browser = await launch();
  let page = await browser.newPage();
  await page.goto('http://localhost:4173/login');
  const checkWidths = async () => {
    for (const [width, height] of [[360,800],[768,1024],[844,390],[1280,800]]) {
      await page.setViewportSize({width,height});
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), page.url() + ' largura ' + width);
    }
  };
  await page.goto(manifestId + 'register');
  await checkWidths();
  await page.goto(manifestId + 'login');
  await checkWidths();
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button',{name:'Entrar'}).click();
  const newFocus = page.getByRole('button',{name:'Novo Foco', exact:true});
  await newFocus.waitFor();
  assert.equal(await page.getByRole('link',{name:'Flashcards',exact:true}).count(),0);
  await page.getByRole('link',{name:'Iniciar quiz'}).click();
  await page.getByRole('heading',{name:'Configurar quiz'}).waitFor();
  await page.goto(manifestId);
  await newFocus.click();
  const dialog = page.getByRole('dialog',{name:'Novo Foco de Estudo'});
  await dialog.getByLabel('Nome').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.ok(await newFocus.evaluate(el => el === document.activeElement));
  for (const route of ['', 'foci/' + focus.id, 'subjects/' + subject.id, 'quiz', 'flashcards']) {
    await page.goto(manifestId + route);
    await page.locator('h1, h2').first().waitFor();
    if (route === 'flashcards') await page.waitForURL(manifestId + 'quiz');
    await checkWidths();
  }
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await (await browser.newCDPSession(page)).send('PWA.install', {manifestId});
  installed = true;
  await page.goto(manifestId + 'estatisticas');
  await page.getByRole('heading',{name:'Quizzes no período'}).waitFor();
  assert.equal(await page.getByRole('heading',{name:'Flashcards',exact:true}).count(),0);
  await browser.close();
  browser = await launch();
  await browser.setOffline(true);
  const cdp = await browser.newCDPSession(browser.pages()[0]);
  const { targetId } = await cdp.send('PWA.launch', { manifestId, url: manifestId + 'flashcards' });
  assert.ok(targetId);
  // A launch may create both a tab target and a page target in Chromium.
  const deadline = Date.now() + 10000;
  let appPage;
  while (!appPage && Date.now() < deadline) {
    appPage = browser.pages().find(candidate => candidate.url() === manifestId + 'quiz');
    if (!appPage) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(appPage, 'A janela instalada deve abrir a rota. Páginas: ' + browser.pages().map(p => p.url()).join(', '));
  page = appPage;
  await page.getByRole('heading',{name:'Configurar quiz'}).waitFor();
  await page.goto(manifestId+'estatisticas');
  await page.getByRole('heading',{name:'Quizzes no período'}).waitFor();
  await page.getByRole('button',{name:'Calendário',exact:true}).click();
  await page.getByRole('button',{name:'Ver ano'}).click();
  await page.getByRole('button',{name:'Anterior',exact:true}).click();
  await page.getByRole('button',{name:'Próximo',exact:true}).click();
  await page.reload();
  await page.getByRole('heading',{name:'Calendário de atividade'}).waitFor();
  await browser.setOffline(false);
  await page.goto(manifestId+'estatisticas');
  await page.getByRole('heading',{name:'Quizzes no período'}).waitFor();
  await page.getByRole('button',{name:'Áreas',exact:true}).click();
  await page.getByText('Biologia / Botânica',{exact:true}).waitFor();
  assert.match(await page.locator('tbody tr').first().innerText(),/Botânica/);
  await page.getByLabel('Ordenar por').selectOption('high');
  assert.match(await page.locator('tbody').innerText(),/n=0/);
  await page.getByLabel('Agrupar por').selectOption('focus');
  assert.equal(await page.locator('tbody tr').count(),2);
  await page.getByLabel('Foco',{exact:true}).selectOption(focus.id);
  assert.equal(await page.locator('tbody tr').count(),1);
  await page.getByRole('button',{name:'Evolução',exact:true}).click();
  await page.getByRole('heading',{name:'Distribuição das avaliações'}).waitFor();
  assert.equal(await page.locator('progress').count(),4);
  await page.getByLabel('Indicador').selectOption('accuracy');
  await page.getByText('Sem dados para este indicador no período.').waitFor();
  await page.getByRole('button',{name:'Histórico',exact:true}).click();
  await page.locator('ol li').first().waitFor();
  assert.equal(await page.locator('ol li').count(),4);
  await checkWidths();
  const cached = await page.evaluate(async () => {
    const entries = await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).map(req => new URL(req.url).pathname)));
    return entries.flat();
  });
  assert.ok(cached.includes('/index.html'));
  assert.ok(cached.every(path => !path.startsWith('/api/')));
  const persisted = await db.srsReviewEvent.findMany({where:{userId:auth.user.id}});
  assert.equal(persisted.length,4);
  assert.deepEqual(new Set(persisted.map(e=>e.rating)),new Set(['AGAIN','HARD','GOOD','EASY']));
  const aggregates = await db.questionSRSProgress.findMany({where:{userId:auth.user.id}});
  assert.equal(aggregates.length,4);
  assert.ok(aggregates.every(p=>p.totalAttempts===1));
  publishUpdate = true;
  await page.evaluate(async () => (await navigator.serviceWorker.ready).update());
  await Promise.all([
    page.waitForEvent('framenavigated', frame => frame === page.mainFrame()),
    page.getByRole('button', {name:'Atualizar agora'}).click()
  ]);
  await browser.setOffline(true);
  await page.goto(manifestId + 'estatisticas');
  await page.getByRole('heading',{name:'Quizzes no período'}).waitFor();
  const shellCaches = await page.evaluate(async () => (await caches.keys()).filter(key => key.startsWith('bokken-app-shell-')));
  assert.equal(shellCaches.length, 1);
  assert.match(shellCaches[0], /-upgrade$/);
  await browser.setOffline(false);
  await page.goto(manifestId + 'quiz');
  const start = async () => {
    await page.getByRole('spinbutton').fill('1');
    await page.getByRole('button',{name:'Iniciar quiz'}).click();
    await page.getByRole('button',{name:'Pular'}).waitFor();
    return new URL(page.url()).pathname;
  };
  const pending = await start();
  await page.goto(manifestId + 'quiz');
  const finished = await start();
  await page.getByRole('button',{name:'Pular'}).click();
  await page.getByRole('button',{name:'Concluir quiz'}).click();
  await page.getByRole('link',{name:'Novo quiz'}).click();
  const prepared = page.getByRole('region',{name:'Sessões preparadas para estudar offline'});
  await prepared.getByRole('link',{name:/Iniciar\/retomar/}).waitFor();
  assert.deepEqual(await prepared.getByRole('link').evaluateAll(links => links.map(link => link.pathname)), [pending]);
  assert.notEqual(pending, finished);
  t.diagnostic('Atualização ativada no Chrome e histórico preservado offline.');
});
