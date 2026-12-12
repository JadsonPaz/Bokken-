import 'fake-indexeddb/auto';
import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import Dexie from 'dexie';
import { createHash } from 'node:crypto';
import { serializeRevision, QuestionType, scheduleSrsReview, type SrsCard, type SrsCorrectionPackageDto } from '@bokken/shared';
import { db, type LocalSession } from '../db/index.js';
import { srsApi } from '../services/srsApi.js';
import { prepareCards, startSession, rateCard, revealCard, pushSrs } from '../services/srsOffline.js';

const uuid = () => crypto.randomUUID();
function account(userId = uuid()): LocalSession {
  return {key:'active_session', userId, token:uuid(), savedAt:Date.now(), user:{id:userId, name:'Teste', email:'local@example.invalid', timezone:'UTC', createdAt:new Date().toISOString()}};
}
const original = {...srsApi};
afterEach(async () => { Object.assign(srsApi, original); await db.delete(); await db.open(); });

async function setup() {
  const a = account();
  await db.session.put(a);
  const card: SrsCard = {questionId:uuid(), revisionId:uuid(), revision:1, contentHash:'a'.repeat(64), type:QuestionType.DISCURSIVE,
    statement:'Uma pergunta?', options:[], subjectId:uuid(), subjectName:'Matéria', focusId:uuid(), focusName:'Foco', status:'NEW', progress:null};
  const packet: SrsCorrectionPackageDto = {userId:a.userId, questionId:card.questionId, revisionId:card.revisionId, revision:1, contentHash:card.contentHash,
    questionType:card.type, presentation:{type:card.type,statement:card.statement,options:[]}, correction:{explanation:'Justificativa', expectedAnswer:'Resposta', options:[]}};
  card.contentHash = packet.contentHash = createHash('sha256').update(serializeRevision({presentation:packet.presentation, correction:packet.correction})).digest('hex');
  srsApi.cards = async () => ({items:[card],page:1,totalPages:1,total:1,limit:100});
  srsApi.packages = async (token, items) => { assert.equal(token,a.token); assert.deepEqual(items,[{questionId:card.questionId, revisionId:card.revisionId}]); return [packet]; };
  await prepareCards(a.userId);
  const local = (await db.srsCards.toArray())[0]!;
  return {a,card,packet,local};
}

it('migra v4 para v5 mantendo sessão, catálogo, quiz e operação existentes', async () => {
  await db.delete();
  const legacy = new Dexie(db.name);
  legacy.version(4).stores({session:'key, userId', questions:'&[userId+id], userId', outbox:'&[userId+id], userId',
    quizCorrectionPackages:'&[userId+sessionQuestionId], userId', quizSessions:'&[userId+id], userId'});
  const a=account(), row={id:uuid(), userId:a.userId, sessionQuestionId:uuid()};
  await legacy.table('session').put(a);
  for(const name of ['questions','outbox','quizCorrectionPackages','quizSessions']) await legacy.table(name).add(row);
  legacy.close();
  await db.open();
  assert.equal(db.verno, 7);
  assert.deepEqual(await db.session.get('active_session'),a);
  for(const name of ['questions','outbox','quizCorrectionPackages','quizSessions']) assert.deepEqual(await db.table(name).toArray(),[row]);
});

it('valida o lote e preserva pacote e sessão da versão anterior após edição', async () => {
  const {a,card,local,packet} = await setup();
  await startSession(a.userId,[local]);
  card.revisionId=uuid(); card.revision++; card.statement='Enunciado editado';
  await assert.rejects(prepareCards(a.userId));
  assert.deepEqual(await db.srsCards.toArray(),[local]);
  Object.assign(packet,{revisionId:card.revisionId,revision:2,contentHash:'b'.repeat(64)});
  packet.presentation.statement=card.statement;
  card.contentHash=packet.contentHash=createHash('sha256').update(serializeRevision(packet.presentation,true)+'\n'+serializeRevision(packet.correction,true)).digest('hex');
  await prepareCards(a.userId);
  assert.equal(await db.srsPackages.count(),2);
  assert.equal((await db.srsCards.toArray())[0]?.revision,2);
  assert.equal((await revealCard(local)).presentation.statement,local.statement);
  assert.equal((await db.srsSessions.get(a.userId))?.cards[0]?.revision,1);
});

it('bloqueia a revelação e a avaliação após corrupção ou ausência do pacote',async()=>{
  const {a,local} = await setup();
  await startSession(a.userId,[local]);
  const key:[string,string]=[a.userId,local.revisionId];
  const saved=(await db.srsPackages.get(key))!;
  saved.data.correction.expectedAnswer='Resposta adulterada';
  await db.srsPackages.put(saved);
  await assert.rejects(revealCard(local),/Prepare/);
  await assert.rejects(rateCard(local,'EASY'),/Prepare/);
  await db.srsPackages.delete(key);
  await assert.rejects(revealCard(local),/Prepare/);
  assert.equal(await db.srsEvents.count(),0);
  assert.deepEqual((await db.srsSessions.get(a.userId))?.ratings,[]);
});

it('retoma após reload, falha parcial, PROCESSING, logout e troca de conta sem duplicar',async()=>{
  const {a,local} = await setup();
  await startSession(a.userId,[local]);
  await rateCard(local,'HARD');
  await db.srsSessions.delete(a.userId);
  await startSession(a.userId,[local]);
  await rateCard(local,'GOOD');
  db.close(); await db.open();
  const key:[string,string]=[a.userId,local.revisionId];
  assert.equal((await db.srsProgress.get(key))?.state.totalAttempts,2);
  assert.equal((await db.srsProgress.get(key))?.confirmed,false);
  assert.deepEqual((await db.srsSessions.get(a.userId))?.ratings,['GOOD']);
  const rows = (await db.srsEvents.toArray()).sort((x,y)=>x.queueOrder-y.queueOrder);
  const ids:string[]=[];
  let fail=true;
  srsApi.review=async(token,input)=>{
    assert.equal(token,a.token); ids.push(input.eventId);
    if(input.eventId===rows[1]!.eventId && fail) throw Error('rede indisponível');
    const state=scheduleSrsReview(null,input.rating,new Date());
    return {...state,id:uuid(),revisionId:input.revisionId,questionId:input.questionId,updatedAt:new Date().toISOString(),mastered:false,totalAttempts:ids.length===1 ? 1:2};
  };
  await assert.rejects(pushSrs(a.userId),/rede/);
  assert.equal((await db.srsEvents.get([a.userId,rows[0]!.eventId]))?.status,'SYNCED');
  const eventKey:[string,string]=[a.userId,rows[1]!.eventId];
  assert.equal((await db.srsEvents.get(eventKey))?.status,'PENDING_SYNC');
  assert.equal((await db.srsProgress.get(key))?.state.totalAttempts,2);
  await db.srsEvents.update(eventKey,{status:'PROCESSING'});
  await db.session.delete('active_session');
  await assert.rejects(pushSrs(a.userId));
  const b=account(); await db.session.put(b);
  await assert.rejects(revealCard(local));
  await assert.rejects(pushSrs(a.userId));
  await pushSrs(b.userId);
  assert.equal(ids.length,2);
  await db.session.put(a); fail=false;
  await pushSrs(a.userId); await pushSrs(a.userId);
  assert.deepEqual(ids,[rows[0]!.eventId,rows[1]!.eventId,rows[1]!.eventId]);
  assert.equal((await db.srsProgress.get(key))?.confirmed,true);
  assert.equal((await db.srsProgress.get(key))?.state.totalAttempts,2);
  assert.equal((await db.srsEvents.get(eventKey))?.attempts,2);
});

it('prepara páginas de 100 e preserva a seleção se a conta mudar durante o download', async () => {
  const {a,card,packet} = await setup();
  const cards = Array.from({length:101}, () => ({...card, questionId:uuid(), revisionId:uuid()}));
  const sizes: number[] = [];
  srsApi.cards = async (_token, page) => ({
    items: cards.slice((page-1)*100,page*100), page, limit:100, total:101, totalPages:2
  });
  srsApi.packages = async (_token, items) => {
    sizes.push(items.length);
    return items.map(ids => ({...packet,...ids}));
  };
  await prepareCards(a.userId);
  assert.deepEqual(sizes,[100,1]);
  assert.equal(await db.srsCards.where('userId').equals(a.userId).count(),101);
  const b = account();
  srsApi.packages = async (_token, items) => {
    await db.session.put(b);
    return items.map(ids => ({...packet,...ids}));
  };
  await assert.rejects(prepareCards(a.userId),/conta ativa mudou/);
  assert.equal(await db.srsPackages.where('userId').equals(b.userId).count(),0);
  assert.equal(await db.srsCards.where('userId').equals(a.userId).count(),101);
});

it('retoma um recibo após troca de conta com o POST em andamento', async () => {
  const {a,local} = await setup();
  await startSession(a.userId,[local]);
  await rateCard(local,'GOOD');
  const b = account();
  const receipts = new Set<string>();
  let switched = false;
  srsApi.review = async (token, input) => {
    assert.equal(token,a.token);
    receipts.add(input.eventId);
    if (!switched) { await db.session.put(b); switched=true; }
    return {...scheduleSrsReview(null,input.rating,new Date()), id:uuid(), questionId:local.questionId,
      revisionId:local.revisionId, mastered:false, updatedAt:new Date().toISOString()};
  };
  await assert.rejects(pushSrs(a.userId),/conta ativa mudou/);
  assert.equal((await db.srsEvents.toArray())[0]?.status,'PROCESSING');
  await pushSrs(b.userId);
  assert.equal(await db.srsProgress.where('userId').equals(b.userId).count(),0);
  await db.session.put(a);
  await pushSrs(a.userId);
  assert.equal(receipts.size,1);
  assert.equal((await db.srsEvents.toArray())[0]?.status,'SYNCED');
  assert.equal((await db.srsProgress.toArray())[0]?.state.totalAttempts,1);
});
