import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PageHeader } from '../components/ui/PageHeader.js';
import { Play, LayoutDashboard } from 'lucide-react';
import { liveQuery } from 'dexie';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { calculateQuizSummary, DiscursiveAssessment, FocusWithCount, QuestionType, QuizMode, QuizQuestionStatus, QuizSessionDetail, SubjectWithCount } from '@bokken/shared';
import { useAuth } from '../context/AuthContext.js';
import { ApiError } from '../services/api.js';
import { completeOfflineSession, getLocalQuizSessionForActiveAccount, listLocalQuizSessionsForActiveAccount, persistOfflineCorrectionPackageForActiveAccount, persistServerQuizSessionForActiveAccount, recordOfflineAnswer, recordOfflineSkip } from '../db/quizSessions.js';
import type { LocalQuizSession } from '../db/types.js';
import { AnsweredQuestionFeedback } from '../components/quiz/AnsweredQuestionFeedback.js';
import { QuizResultReview } from '../components/quiz/QuizResultReview.js';
import { listFoci, listSubjects } from '../services/contentApi.js';
import { answerQuiz, completeQuiz, createQuiz, getOfflineCorrectionPackage, getQuiz, revealQuizAnswer, skipQuiz } from '../services/quizApi.js';

function QuizLayout({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <PageHeader title={title} width="max-w-3xl" />
      <main className="mx-auto max-w-3xl space-y-5 px-4 py-6 sm:px-6">{children}</main>
    </>
  );
}

export const QuizPage: React.FC = () => {
  const { id } = useParams();
  const { token, user, isOnline } = useAuth();
  const navigate = useNavigate();
  const [foci, setFoci] = useState<FocusWithCount[]>([]);
  const [subjects, setSubjects] = useState<SubjectWithCount[]>([]);
  const [mode, setMode] = useState<QuizMode>(QuizMode.GENERAL_ALL);
  const [focusId, setFocusId] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [focusIds, setFocusIds] = useState<string[]>([]);
  const [types, setTypes] = useState<QuestionType[]>([QuestionType.MULTIPLE_CHOICE, QuestionType.DISCURSIVE]);
  const [limit, setLimit] = useState('20');
  const [session, setSession] = useState<(QuizSessionDetail & { isProvisional?: boolean }) | null>(null);
  const [selectedOption, setSelectedOption] = useState('');
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{ expectedAnswer: string; explanation: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [offlinePreparationWarning, setOfflinePreparationWarning] = useState('');
  const [isOfflineSession, setIsOfflineSession] = useState(false);
  const [preparedSessions, setPreparedSessions] = useState<LocalQuizSession[]>([]);
  const sessionLoadSequence = useRef(0);
  const answerKeys = useRef<Record<string, string>>({});
  const answerKeyFor = (questionId: string) => answerKeys.current[questionId] ?? (answerKeys.current[questionId] = crypto.randomUUID());
  const operationKeys = useRef<Record<string, string>>({});
  const operationKeyFor = (operation: string) => operationKeys.current[operation] ?? (operationKeys.current[operation] = crypto.randomUUID());

  const cacheSessionForOffline = async (userId: string, detail: QuizSessionDetail, authToken: string) => {
    await persistServerQuizSessionForActiveAccount(userId, detail);
    try {
      const correctionPackage = await getOfflineCorrectionPackage(detail.id, authToken);
      await persistOfflineCorrectionPackageForActiveAccount(userId, correctionPackage);
      setOfflinePreparationWarning('');
    } catch {
      setOfflinePreparationWarning('Esta sessão foi salva, mas o pacote de correção ainda não foi preparado para uso offline.');
    }
  };

  useEffect(() => {
    if (!user || id) return;
    const subscription = liveQuery(() => listLocalQuizSessionsForActiveAccount(user.id)).subscribe({
      next: sessions => setPreparedSessions(sessions.filter(item => item.state === 'ACTIVE')),
      error: () => setPreparedSessions([])
    });
    return () => subscription.unsubscribe();
  }, [user?.id, id]);

  useEffect(() => {
    const handleAuthoritativeUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ userId: string; sessionId: string }>).detail;
      if (!id || !user || detail?.userId !== user.id || detail.sessionId !== id) return;
      getLocalQuizSessionForActiveAccount(user.id, id).then(updated => {
        if (updated) setSession(updated);
      }).catch(() => undefined);
    };
    window.addEventListener('bokken:quiz-session-updated', handleAuthoritativeUpdate);
    return () => window.removeEventListener('bokken:quiz-session-updated', handleAuthoritativeUpdate);
  }, [user?.id, id]);

  useEffect(() => {
    if (!token || id) return;
    listFoci(token).then(async fociResult => {
      setFoci(fociResult);
      const subjectsByFocus = await Promise.all(fociResult.map(focus => listSubjects(focus.id, token)));
      setSubjects(subjectsByFocus.flat());
    }).catch(err => setError(err.message || 'Não foi possível carregar os conteúdos.'));
  }, [token, id]);

  useEffect(() => {
    const sequence = ++sessionLoadSequence.current;
    if (!id || !user) return;
    let cancelled = false;
    const isCurrent = () => !cancelled && sequence === sessionLoadSequence.current;
    const loadLocal = async () => {
      const local = await getLocalQuizSessionForActiveAccount(user.id, id);
      if (!isCurrent()) return;
      if (!local) throw new Error('Esta sessão ainda não foi salva neste dispositivo. Abra-a online antes de desconectar.');
      setSession(local);
      setIsOfflineSession(true);
    };

    setSession(null);
    setIsOfflineSession(false);
    setError('');
    if (isOnline && token) {
      getQuiz(id, token).then(async result => {
        await cacheSessionForOffline(user.id, result, token);
        if (!isCurrent()) return;
        setSession(await getLocalQuizSessionForActiveAccount(user.id, id) ?? result);
        setIsOfflineSession(false);
      }).catch(async err => {
        if (!isCurrent()) return;
        if (err instanceof ApiError && err.status === 0) {
          try { await loadLocal(); }
          catch (localError: any) { if (isCurrent()) setError(localError.message || 'Não foi possível recuperar a sessão local.'); }
        } else {
          setError(err.message || 'Não foi possível carregar o quiz.');
        }
      });
    } else {
      loadLocal().catch((localError: any) => {
        if (isCurrent()) setError(localError.message || 'Não foi possível recuperar a sessão local.');
      });
    }
    return () => { cancelled = true; };
  }, [token, user?.id, id, isOnline]);

  const current = useMemo(() => {
    if (!session) return undefined;
    return (reviewingId ? session.questions.find(question => question.id === reviewingId) : undefined)
      ?? session.questions.find(question => question.status === QuizQuestionStatus.PENDING);
  }, [session, reviewingId]);

  useEffect(() => {
    setSelectedOption('');
    setRevealed(null);
  }, [current?.id]);

  const createSession = async () => {
    if (!token || !user || !isOnline) return;
    setBusy(true); setError('');
    try {
      const created = await createQuiz({
        mode,
        ...(mode === QuizMode.FOCUS ? { focusId } : {}),
        ...(mode === QuizMode.SUBJECT ? { subjectId } : {}),
        ...(mode === QuizMode.GENERAL_CUSTOM ? { focusIds } : {}),
        types, limit: limit === '' ? null : Number(limit)
      }, token);
      await cacheSessionForOffline(user.id, created, token);
      navigate(`/quiz/sessions/${created.id}`);
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  };

  const refreshSession = async () => {
    if (!token || !id || !user || !isOnline) return null;
    const updated = await getQuiz(id, token);
    await cacheSessionForOffline(user.id, updated, token);
    setSession(await getLocalQuizSessionForActiveAccount(user.id, id) ?? updated);
    setIsOfflineSession(false);
    return updated;
  };

  const submitAnswer = async (payload: unknown) => {
    if (!id || !current) return;
    if (!isOnline || isOfflineSession) {
      if (!user) return;
      setBusy(true); setError('');
      try {
        const answer = payload as { type: QuestionType; selectedOptionId?: string; assessment?: DiscursiveAssessment; timeSpentSeconds: number };
        await recordOfflineAnswer(user.id, id, current.id, answer);
        setSession(await getLocalQuizSessionForActiveAccount(user.id, id));
        setReviewingId(current.id);
      } catch (err: any) { setError(err.message || 'Não foi possível salvar a resposta offline.'); }
      finally { setBusy(false); }
      return;
    }
    if (!token) return;
    setBusy(true); setError('');
    try {
      await answerQuiz(id, current.id, payload, token);
      const updated = await refreshSession();
      if (updated) setReviewingId(current.id);
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  };

  const skipQuestion = async () => {
    if (!id || !current) return;
    if (!isOnline || isOfflineSession) {
      if (!user) return;
      setBusy(true); setError('');
      try {
        await recordOfflineSkip(user.id, id, current.id);
        setReviewingId(null);
        setSession(await getLocalQuizSessionForActiveAccount(user.id, id));
      } catch (err: any) { setError(err.message || 'Não foi possível pular a pergunta offline.'); }
      finally { setBusy(false); }
      return;
    }
    if (!token) return;
    setBusy(true); setError('');
    try {
      const operation = `skip:${id}:${current.id}`;
      await skipQuiz(id, current.id, operationKeyFor(operation), token);
      delete operationKeys.current[operation];
      setReviewingId(null);
      await refreshSession();
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  };

  const revealExpectedAnswer = async () => {
    if (!id || !current) return;
    if (!isOnline || isOfflineSession) {
      if (current.snapshot.type !== QuestionType.DISCURSIVE || !current.snapshot.expectedAnswer) {
        setError('Pacote de correção discursiva ausente ou incompatível. Conecte-se para prepará-lo.');
        return;
      }
      setRevealed({ expectedAnswer: current.snapshot.expectedAnswer, explanation: current.snapshot.explanation ?? null });
      return;
    }
    if (!token) return;
    setBusy(true); setError('');
    try { setRevealed(await revealQuizAnswer(id, current.id, token)); }
    catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  };

  const advanceOrComplete = async () => {
    if (!id || !session) return;
    const hasPending = session.questions.some(question => question.status === QuizQuestionStatus.PENDING);
    if (hasPending) { setReviewingId(null); return; }
    if (!isOnline || isOfflineSession) {
      if (!user) return;
      setBusy(true); setError('');
      try { await completeOfflineSession(user.id, id); setSession(await getLocalQuizSessionForActiveAccount(user.id, id)); setReviewingId(null); }
      catch (err: any) { setError(err.message); }
      finally { setBusy(false); }
      return;
    }
    if (!token) return;
    setBusy(true); setError('');
    const operation = `complete:${id}`;
    try {
      const completed = await completeQuiz(id, operationKeyFor(operation), token);
      await persistServerQuizSessionForActiveAccount(completed.userId, completed);
      setSession(completed);
      delete operationKeys.current[operation];
      setReviewingId(null);
    }
    catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  };

  if (!id) return (
    <QuizLayout title="Configurar quiz">
      {offlinePreparationWarning && <p role="status" className="text-amber-800">{offlinePreparationWarning}</p>}
      {preparedSessions.length > 0 && <section aria-label="Sessões preparadas para estudar offline" className="rounded border p-4 space-y-2"><h2 className="font-semibold">Sessões preparadas neste dispositivo</h2>{preparedSessions.map(item => <p key={item.id}><Link className="text-blue-800 underline" to={`/quiz/sessions/${item.id}`}>Iniciar/retomar sessão · {item.totalQuestions} questões · {new Date(item.cachedAt).toLocaleString()}</Link></p>)}</section>}
      {error && <p role="alert" className="text-red-700">{error}</p>}
      <label className="block">Modo<select className="block w-full border rounded p-2" value={mode} onChange={event => setMode(event.target.value as QuizMode)}>
        <option value={QuizMode.SUBJECT}>Por matéria</option><option value={QuizMode.FOCUS}>Por foco</option>
        <option value={QuizMode.GENERAL_ALL}>Geral — todos os focos</option><option value={QuizMode.GENERAL_CUSTOM}>Geral — focos selecionados</option>
      </select></label>
      {mode === QuizMode.FOCUS && <label className="block">Foco<select className="block w-full border rounded p-2" value={focusId} onChange={event => setFocusId(event.target.value)}><option value="">Selecione</option>{foci.map(focus => <option key={focus.id} value={focus.id}>{focus.name}</option>)}</select></label>}
      {mode === QuizMode.SUBJECT && <label className="block">Matéria<select className="block w-full border rounded p-2" value={subjectId} onChange={event => setSubjectId(event.target.value)}><option value="">Selecione</option>{subjects.map(subject => <option key={subject.id} value={subject.id}>{subject.name}</option>)}</select></label>}
      {mode === QuizMode.GENERAL_CUSTOM && <fieldset><legend>Focos (selecione ao menos dois)</legend>{foci.map(focus => <label key={focus.id} className="block"><input type="checkbox" checked={focusIds.includes(focus.id)} onChange={event => setFocusIds(old => event.target.checked ? [...old, focus.id] : old.filter(value => value !== focus.id))} /> {focus.name}</label>)}</fieldset>}
      <fieldset><legend>Tipos de pergunta</legend>{[[QuestionType.MULTIPLE_CHOICE, 'Múltipla escolha'], [QuestionType.DISCURSIVE, 'Discursiva']].map(([type, label]) => <label key={type} className="mr-4"><input type="checkbox" checked={types.includes(type as QuestionType)} onChange={event => setTypes(old => event.target.checked ? [...old, type as QuestionType] : old.filter(value => value !== type))} /> {label}</label>)}</fieldset>
      <label className="block">Quantidade (vazio = todas disponíveis)<input className="block border rounded p-2" type="number" min="1" max="200" value={limit} onChange={event => setLimit(event.target.value)} /></label>
      <button disabled={busy || types.length === 0} onClick={createSession} className="px-4 py-2 rounded bg-slate-900 text-white disabled:opacity-50">{busy ? 'Criando…' : 'Iniciar quiz'}</button>
    </QuizLayout>
  );

  if (!session) return <QuizLayout title="Quiz">{error || 'Carregando sessão…'}</QuizLayout>;
  const summary = calculateQuizSummary(session);
  if (session.finishedAt) return (
    <QuizLayout title="Resultado do quiz">
      {(isOfflineSession || !isOnline || session.isProvisional) && <p role="status" className="rounded bg-amber-50 p-3">Resultado provisório, salvo neste dispositivo. O servidor recalculará a pontuação quando sincronizar.</p>}
      <QuizResultReview session={session} />
      <div className="grid max-w-md grid-cols-2 gap-2.5 sm:gap-3">
        <Link to="/quiz" className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-bokken-pine text-sm font-semibold text-white shadow-sm transition hover:bg-bokken-pine-light sm:gap-2">
          <Play aria-hidden="true" className="h-4 w-4 fill-current" />
          Novo quiz
        </Link>
        <Link to="/" className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-bokken-navy shadow-sm transition hover:bg-slate-50 sm:gap-2">
          <LayoutDashboard size={17} aria-hidden="true" />
          Voltar ao painel
        </Link>
      </div>
    </QuizLayout>
  );

  if (!current) return <QuizLayout title="Quiz"><p>Todas as perguntas foram respondidas ou puladas.</p>{(isOfflineSession || !isOnline) && <p role="status" className="text-amber-800">A conclusão ficará pendente até sincronizar. As respostas locais são provisórias.</p>}{error && <p role="alert" className="text-red-700">{error}</p>}<button disabled={busy} onClick={advanceOrComplete} className="px-4 py-2 rounded bg-slate-900 text-white">Concluir quiz</button></QuizLayout>;
  const question = current.snapshot;
  const reviewing = current.status === QuizQuestionStatus.ANSWERED;
  return <QuizLayout title="Quiz">
    {(isOfflineSession || !isOnline || session.isProvisional) && <p role="status" className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">Sessão armazenada neste dispositivo. Pacotes de correção compatíveis permitem feedback offline; resultados locais são provisórios e o servidor os recalcula ao sincronizar.</p>}
    {offlinePreparationWarning && <p role="status" className="text-amber-800">{offlinePreparationWarning}</p>}
    <p>Pergunta {current.position + 1} de {session.totalQuestions} · Respondidas {summary.totalAnswered} · Puladas {summary.totalSkipped}</p>
    <article className="bg-white p-6 rounded-xl border space-y-4">
      <h2 className="text-xl font-semibold whitespace-pre-wrap">{question.statement}</h2>
      {reviewing ? <AnsweredQuestionFeedback question={current} isLast={!session.questions.some(item => item.status === QuizQuestionStatus.PENDING)} onAdvance={advanceOrComplete} busy={busy} /> : <>
        {question.type === QuestionType.MULTIPLE_CHOICE ? <div className="space-y-2">{question.options.map(option => <label key={option.id} className="block border rounded-lg p-3"><input type="radio" name="answer" value={option.id} checked={selectedOption === option.id} disabled={busy} onChange={() => setSelectedOption(option.id)} /> {option.text}</label>)}<button disabled={!selectedOption || busy} className="px-4 py-2 bg-slate-900 text-white rounded disabled:opacity-50" onClick={() => submitAnswer({ type: question.type, selectedOptionId: selectedOption, idempotencyKey: answerKeyFor(current.id), timeSpentSeconds: 0 })}>Responder</button></div>
          : <div className="space-y-3">{!revealed ? <button disabled={busy} onClick={revealExpectedAnswer} className="px-4 py-2 border rounded disabled:opacity-50">Mostrar resposta esperada</button> : <><p className="text-slate-600">Resposta esperada: {revealed.expectedAnswer}</p>{revealed.explanation && <p className="text-slate-600">{revealed.explanation}</p>}<button disabled={busy} onClick={() => submitAnswer({ type: question.type, assessment: DiscursiveAssessment.CORRECT, idempotencyKey: answerKeyFor(current.id), timeSpentSeconds: 0 })} className="mr-2 px-4 py-2 bg-emerald-700 text-white rounded">Acertei</button><button disabled={busy} onClick={() => submitAnswer({ type: question.type, assessment: DiscursiveAssessment.INCORRECT, idempotencyKey: answerKeyFor(current.id), timeSpentSeconds: 0 })} className="px-4 py-2 bg-red-700 text-white rounded">Errei</button></>}</div>}
        {error && <p role="alert" className="text-red-700">{error}</p>}
        <button disabled={busy} onClick={skipQuestion} className="border rounded px-4 py-2 disabled:opacity-50">Pular</button>
      </>}
    </article>
  </QuizLayout>;
};
