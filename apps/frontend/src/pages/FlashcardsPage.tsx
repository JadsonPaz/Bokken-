import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { liveQuery } from 'dexie';
import { SRS_CONFIG, srsCardStatus, type SrsCorrectionPackageDto, type SrsRating } from '@bokken/shared';
import { useAuth } from '../context/AuthContext.js';
import { useSync } from '../context/SyncContext.js';
import { db } from '../db/index.js';
import { activeSession, prepareCards, rateCard, revealCard, startSession } from '../services/srsOffline.js';

const labels = { AGAIN: 'Não lembrei', HARD: 'Difícil', GOOD: 'Lembrei', EASY: 'Muito fácil' };
const ratings = Object.keys(labels) as SrsRating[];
const statuses = { ALL: 'Disponíveis', NEW: 'Novos', PENDING: 'Pendentes', OVERDUE: 'Atrasados' };
const button = 'rounded-xl border border-bokken-pine px-4 py-2 font-semibold text-bokken-pine disabled:opacity-50';
const primary = 'rounded-xl bg-bokken-pine px-5 py-3 font-semibold text-white disabled:opacity-50';

async function readBoard(userId: string) {
  return db.transaction('r', [db.session, db.srsCards, db.srsSessions, db.srsEvents, db.srsProgress], async () => {
    if ((await db.session.get('active_session'))?.userId !== userId) return null;
    const cards = await db.srsCards.where('userId').equals(userId).toArray();
    const session = await db.srsSessions.get(userId);
    const progress = new Map((await db.srsProgress.where('userId').equals(userId).toArray()).map(p => [p.revisionId, p.state]));
    const events = await db.srsEvents.where('userId').equals(userId).toArray();
    return { cards, session, progress, pending: events.filter(e => e.status !== 'SYNCED').length,
      conflicts: events.filter(e => e.status === 'CONFLICT').length };
  });
}

function Board({ userId }: {userId: string}) {
  const { isOnline } = useAuth();
  const { syncNow, syncError, isSyncing } = useSync();
  const [board, setBoard] = useState<Awaited<ReturnType<typeof readBoard>>>();
  const [focus, setFocus] = useState('');
  const [subject, setSubject] = useState('');
  const [status, setStatus] = useState<keyof typeof statuses>('ALL');
  const [revealed, setRevealed] = useState<SrsCorrectionPackageDto>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [prepared, setPrepared] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const sub = liveQuery(() => readBoard(userId)).subscribe({
      next: value => { setBoard(value); if (!value) setRevealed(undefined); },
      error: e => { setBoard(undefined); setRevealed(undefined); setError(String(e)); }
    });
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => { sub.unsubscribe(); window.clearInterval(timer); };
  }, [userId]);

  async function act(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : 'Falha ao abrir os flashcards.'); }
    finally { setBusy(false); }
  }
  const session = board?.session;
  const index = session?.ratings.length ?? 0;
  const card = session?.cards[index];
  const answer = revealed?.revisionId === card?.revisionId ? revealed : undefined;
  const activeFocus = (board?.cards ?? []).filter(c => !focus || c.focusId === focus);
  const scoped = activeFocus.filter(c => !subject || c.subjectId === subject);
  const available = scoped.map(c => ({ card: c, progress: board?.progress.get(c.revisionId) }))
    .map(c => ({ ...c, status: srsCardStatus(c.progress ?? null, now) })).filter(c => c.status !== 'SCHEDULED')
    .sort((a,b) => (b.progress?.priorityScore ?? SRS_CONFIG.NEW_QUESTION_PRIORITY) - (a.progress?.priorityScore ?? SRS_CONFIG.NEW_QUESTION_PRIORITY) || a.card.questionId.localeCompare(b.card.questionId));
  const selected = available.filter(c => status === 'ALL' || status === c.status);
  const correct = new Set(answer?.correction.options.filter(o => o.isCorrect).map(o => o.orderIndex));
  const close = () => act(async () => {
    await db.transaction('rw', db.session, db.srsSessions, async () => { await activeSession(userId); await db.srsSessions.delete(userId); });
    setRevealed(undefined);
  });
  return <main className="max-w-3xl mx-auto p-6 space-y-5">
    <Link to="/" className="text-bokken-pine underline">Voltar aos focos</Link>
    <h1 className="text-3xl font-bold">Flashcards</h1>
    <div className="flex flex-wrap gap-3 items-center" aria-live="polite">
      <span>{!isOnline ? 'Offline' : isSyncing ? 'Sincronizando…' : 'Online'}</span>
      {board && <span>{board.pending ? board.pending + ' revisão(ões) sem confirmação' : 'Todas as revisões locais confirmadas'}</span>}
      {!!board?.conflicts && <span>{board.conflicts} em conflito</span>}
      <button className={button} disabled={!isOnline || isSyncing} onClick={() => void syncNow()}>Sincronizar</button>
    </div>
    {(error || syncError) && <p role="alert" className="text-red-800">{error || syncError}</p>}
    {!board ? <p>{board === null ? 'Entre novamente para acessar os cartões desta conta.' : 'Carregando cartões…'}</p> : <>
      <button className={button} disabled={busy || !isOnline} onClick={() => void act(async () => { await prepareCards(userId); setPrepared(true); })}>
        {busy ? 'Aguarde…' : 'Preparar cartões para uso offline'}
      </button>
      {prepared && <p role="status">Cartões atualizados neste dispositivo.</p>}
      {!session ? <section className="bg-white rounded-2xl border p-6 space-y-5">
        <h2 className="text-xl font-semibold">Selecionar revisão</h2>
        <div className="flex gap-4 flex-wrap">
          <label>Foco <select aria-label="Foco" value={focus} onChange={e => {setFocus(e.target.value); setSubject('');}}>
            <option value="">Todos os focos</option>{[...new Map(board.cards.map(c => [c.focusId,c.focusName]))].map(([id,name]) => <option key={id} value={id}>{name}</option>)}</select></label>
          <label>Matéria <select aria-label="Matéria" value={subject} onChange={e => setSubject(e.target.value)}>
            <option value="">Todas as matérias</option>{[...new Map(activeFocus.map(c => [c.subjectId,c.subjectName]))].map(([id,name]) => <option key={id} value={id}>{name}</option>)}</select></label>
        </div>
        <div aria-label="Situação dos cartões" className="flex flex-wrap gap-2">{(Object.keys(statuses) as (keyof typeof statuses)[]).map(key =>
          <button className={key === status ? primary : button} aria-pressed={key === status} key={key} onClick={() => setStatus(key)}>
            {statuses[key]} ({key === 'ALL' ? available.length : available.filter(c => c.status === key).length})</button>)}</div>
        {!selected.length && <p>{board.cards.length ? 'Nenhum cartão disponível nesta seleção.' : 'Nenhum cartão preparado. Prepare seus cartões com conexão à internet.'}</p>}
        <button className={primary} disabled={busy || !selected.length} onClick={() => void act(() => startSession(userId, selected.map(c => c.card)))}>Iniciar revisão</button>
      </section> : card ? <section className="bg-white rounded-2xl border p-6 space-y-4">
        <p>{card.focusName} / {card.subjectName} · Cartão {index + 1} de {session.cards.length}</p>
        <h2 className="text-2xl font-semibold">{card.statement}</h2>
        {!!card.options.length && <ol className="list-decimal pl-6">{card.options.map(o => <li key={o.orderIndex}>{o.text}</li>)}</ol>}
        {!answer ? <button className={primary} disabled={busy} onClick={() => void act(async () => setRevealed(await revealCard(card)))}>Revelar resposta</button> :
          <><h3 className="font-semibold">Resposta esperada</h3><p>{answer.questionType === 'DISCURSIVE' ? answer.correction.expectedAnswer :
            answer.presentation.options.filter(o => correct.has(o.orderIndex)).map(o => o.text).join(', ')}</p>
            {answer.correction.explanation && <p>{answer.correction.explanation}</p>}
            <div className="flex flex-wrap gap-2">{ratings.map(r => <button key={r} className={button} disabled={busy} onClick={() => void act(async () => {
              await rateCard(card, r); setRevealed(undefined); window.dispatchEvent(new Event('bokken-srs-review'));
            })}>{labels[r]}</button>)}</div></>}
        <button className="block underline" disabled={busy} onClick={close}>Encerrar sessão</button>
      </section> : <section className="rounded-2xl border bg-white p-6 space-y-3"><h2 className="text-xl font-semibold">Revisão concluída</h2>
        <p>{index} de {session.cards.length} cartões avaliados.</p>
        <ul>{ratings.map(r => <li key={r}>{labels[r]} · {session.ratings.filter(x => x === r).length}</li>)}</ul>
        <button className={primary} onClick={close}>Voltar à seleção</button></section>}
      <p className="text-sm text-slate-600">O agendamento offline é provisório. O servidor calcula os intervalos a partir do recebimento de cada revisão e guarda o horário de estudo no histórico.</p>
    </>}
  </main>;
}
export function FlashcardsPage() {
  const { user } = useAuth();
  return user ? <Board key={user.id} userId={user.id} /> : null;
}
