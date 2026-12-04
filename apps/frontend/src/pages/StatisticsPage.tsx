import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { liveQuery } from 'dexie';
import {
  accuracy,
  activity,
  answers,
  civilDay,
  emptyCounts,
  regularity,
  reviews,
  selectedAreas,
  shiftDay,
  summarize,
  type Counts,
  type HistoryItem,
  type StudyArea,
  type StudyFilter,
  type StudySnapshot
} from '@bokken/shared';
import { useAuth } from '../context/AuthContext.js';
import { useSync } from '../context/SyncContext.js';
import { SyncStatusIndicator } from '../components/content/SyncStatusIndicator.js';
import { db } from '../db/index.js';
import { fetchHistory, historyQuery, readStatistics } from '../services/statistics.js';

function useFilterParam(name: string, fallback: string, choices?: readonly string[]) {
  const [params, setParams] = useSearchParams();
  const value = params.get(name);
  const selected = value && (!choices || choices.includes(value)) ? value : fallback;
  const update = (next: string) =>
    setParams(
      (previous) => {
        const updated = new URLSearchParams(previous);
        if (next === fallback) updated.delete(name);
        else updated.set(name, next);
        if (name === 'foco') updated.delete('materia');
        return updated;
      },
      { replace: true }
    );
  return [selected, update] as const;
}

const surface = 'rounded-2xl border bg-white p-5 space-y-4';
const control = 'rounded-lg border px-3 py-2 bg-white';
const ratings = ['AGAIN', 'HARD', 'GOOD', 'EASY'] as const;
const ratingNames = { AGAIN: 'Não lembrei', HARD: 'Difícil', GOOD: 'Lembrei', EASY: 'Muito fácil' };
const percent = (n: number | null) =>
  n === null ? 'Sem avaliações' : n.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '%';
const totals = (areas: StudyArea[], key: 'mastered' | 'learning' | 'pending' | 'overdue' | 'fresh') =>
  areas.reduce((sum, a) => sum + a[key], 0);
const dayLabel = (iso: string) => iso.split('-').reverse().join('/');
const localDate = (date: Date) => date.toISOString().slice(0, 10);
function Indicators({ values }: { values: [string, string | number][] }) {
  return (
    <dl className="grid grid-cols-2 md:grid-cols-4 gap-3">
      {values.map(([label, value]) => (
        <div key={label} className="rounded-xl bg-slate-50 p-3">
          <dt className="text-sm text-slate-600">{label}</dt>
          <dd className="text-xl font-semibold">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
function Trend({
  daily,
  filter,
  baseline
}: {
  daily: Record<string, Counts>;
  filter: StudyFilter;
  baseline: Counts;
}) {
  const [metric, setMetric] = useState('activity');
  const choices: Record<string, [string, (c: Counts) => number | null]> = {
    activity: ['Respostas de quiz e revisões', activity],
    accuracy: ['Acerto em quizzes (%)', accuracy],
    srs: ['Revisões de flashcards', reviews],
    mastered: ['Versões com domínio registrado', (c) => c.masteredDay],
    learning: ['Versões em aprendizagem registrada', (c) => c.learningDay]
  };
  const points = [];
  let mastered = baseline.masteredDay,
    learning = baseline.learningDay;
  for (let day = filter.from; day <= filter.to; day = shiftDay(day, 1)) {
    const counts = daily[day] ?? emptyCounts();
    mastered += counts.masteredDay;
    learning += counts.learningDay;
    points.push({
      day,
      value: choices[metric]![1]({ ...counts, masteredDay: mastered, learningDay: learning })
    });
  }
  const max = metric === 'accuracy' ? 100 : Math.max(1, ...points.map((p) => p.value ?? 0));
  return (
    <section className={surface}>
      <h2 className="text-xl font-semibold">Evolução diária</h2>
      <label>
        Indicador{' '}
        <select aria-label="Indicador" className={control} value={metric} onChange={(e) => setMetric(e.target.value)}>
          {Object.entries(choices).map(([k, [v]]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      {points.some((p) => p.value !== null && (p.value > 0 || metric === 'accuracy')) ? (
        <>
          <div
            className="flex items-end h-32 border-b"
            style={{ gap: points.length > 90 ? 0 : 1 }}
            aria-hidden="true"
          >
            {points.map((p) => (
              <div
                key={p.day}
                title={dayLabel(p.day) + ' · ' + (p.value ?? 'Sem avaliações')}
                className="bg-bokken-pine flex-1"
                style={{
                  height: p.value === null ? 0 : Math.max(p.value > 0 ? 2 : 0, (100 * p.value) / max) + '%'
                }}
              />
            ))}
          </div>
          <div className="flex justify-between text-xs text-slate-600">
            <span>{dayLabel(filter.from)}</span>
            <span>
              Escala de 0 a {max}
              {metric === 'accuracy' ? '%' : ''}
            </span>
            <span>{dayLabel(filter.to)}</span>
          </div>
          <details>
            <summary>Consultar valores por dia</summary>
            <ul>
              {points.map((p) => (
                <li key={p.day}>
                  {dayLabel(p.day)} ·{' '}
                  {p.value === null
                    ? 'Sem avaliações'
                    : p.value.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}
                </li>
              ))}
            </ul>
          </details>
        </>
      ) : (
        <p>Sem dados para este indicador no período.</p>
      )}
    </section>
  );
}
function Calendar({ data, filter, today }: { data: StudySnapshot; filter: StudyFilter; today: string }) {
  const [mode, setMode] = useFilterParam('calendario', 'mes', ['mes', 'ano']);
  const yearly = mode === 'ano';
  const [requestedDay, setDay] = useFilterParam('dataCalendario', filter.to);
  const anchor =
    /^\d{4}-\d{2}-\d{2}$/.test(requestedDay) &&
    requestedDay <= today &&
    Number.isFinite(Date.parse(requestedDay))
      ? requestedDay
      : filter.to;
  const day = anchor;
  const [y, m] = anchor.split('-').map(Number) as [number, number];
  const start = localDate(new Date(Date.UTC(y, yearly ? 0 : m - 1, 1))),
    end = localDate(new Date(Date.UTC(y, yearly ? 12 : m, 0)));
  const { daily } = summarize(data, { ...filter, from: start, to: end });
  const selected = daily[day] ?? emptyCounts();
  function move(delta: number) {
    const next = localDate(new Date(Date.UTC(y + (yearly ? delta : 0), m - 1 + (yearly ? 0 : delta), 1)));
    setDay(next);
  }
  const months = yearly ? Array.from({ length: 12 }, (_, i) => i + 1) : [m];
  const scope = new Set(
    data.buckets
      .filter((r) => r.day === day && ['correct', 'incorrect', 'ungraded', ...ratings].includes(r.metric))
      .flatMap((r) => r.subjects)
  );
  return (
    <section className={surface}>
      <h2 className="text-xl font-semibold">Calendário de atividade</h2>
      <div className="flex gap-3 flex-wrap items-center">
        <button className={control} onClick={() => move(-1)}>
          Anterior
        </button>
        <strong>{yearly ? y : anchor.slice(0, 7)}</strong>
        <button className={control} disabled={end >= today} onClick={() => move(1)}>
          Próximo
        </button>
        <button className={control} onClick={() => setMode(yearly ? 'mes' : 'ano')}>
          {yearly ? 'Ver mês' : 'Ver ano'}
        </button>
      </div>
      <p className="text-sm">Intensidade por respostas e revisões: 0, 1–3, 4–9 ou 10 ou mais.</p>
      <div className={yearly ? 'grid sm:grid-cols-2 lg:grid-cols-3 gap-4' : 'max-w-md'}>
        {months.map((month) => {
          const first = new Date(Date.UTC(y, month - 1, 1)),
            len = new Date(Date.UTC(y, month, 0)).getUTCDate();
          return (
            <div key={month}>
              <h3>{first.toLocaleDateString('pt-BR', { month: 'long', timeZone: 'UTC' })}</h3>
              <div className="grid grid-cols-7 gap-1 text-center">
                {['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map((v, i) => (
                  <small key={i}>{v}</small>
                ))}
                {Array.from({ length: first.getUTCDay() }, (_, i) => (
                  <span key={'blank' + i} />
                ))}
                {Array.from({ length: len }, (_, i) => {
                  const id = localDate(new Date(Date.UTC(y, month - 1, i + 1))),
                    n = id > today ? 0 : activity(daily[id] ?? emptyCounts());
                  const color =
                    n >= 10
                      ? 'bg-emerald-900 text-white'
                      : n >= 4
                        ? 'bg-emerald-600 text-white'
                        : n
                          ? 'bg-emerald-200'
                          : 'bg-slate-100';
                  return (
                    <button
                      key={id}
                      disabled={id > today}
                      aria-pressed={day === id}
                      aria-label={dayLabel(id) + ' · ' + n + ' atividades'}
                      onClick={() => setDay(id)}
                      className={
                        color +
                        ' rounded p-1 disabled:opacity-30 ' +
                        (day === id ? 'ring-2 ring-slate-700' : '')
                      }
                    >
                      {i + 1}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      <h3 className="font-semibold">{dayLabel(day)}</h3>
      <Indicators
        values={[
          ['Quizzes concluídos', selected.completed],
          ['Respostas', answers(selected)],
          ['Acertos', selected.correct],
          ['Erros', selected.incorrect],
          ['Revisões', reviews(selected)],
          ...ratings.map((r) => [ratingNames[r], selected[r]] as [string, number])
        ]}
      />
      <p>
        {selectedAreas(data.areas, filter)
          .filter((a) => scope.has(a.id))
          .map((a) => a.focusName + ' / ' + a.name)
          .join(' · ') || 'Sem áreas estudadas neste dia.'}
      </p>
    </section>
  );
}
function Areas({ data, filter }: { data: StudySnapshot; filter: StudyFilter }) {
  const [group, setGroup] = useState('subject'),
    [order, setOrder] = useState('activity');
  const options = selectedAreas(data.areas, filter);
  const ids = new Map(
    options.map((a) =>
      group === 'subject' ? [a.id, a.focusName + ' / ' + a.name] : [a.focusId, a.focusName]
    )
  );
  const rows = [...ids]
    .map(([id, name]) => {
      const { total: c, areas } = summarize(data, {
        ...filter,
        ...(group === 'subject' ? { subjectId: id } : { focusId: id })
      });
      const rate = accuracy(c),
        pending = totals(areas, 'pending'),
        overdue = totals(areas, 'overdue'),
        mastered = totals(areas, 'mastered');
      const score =
        order === 'high'
          ? (rate ?? -Infinity)
          : order === 'low'
            ? rate === null
              ? -Infinity
              : -rate
            : order === 'pending'
              ? pending + overdue
              : order === 'mastered'
                ? mastered
                : activity(c);
      return { id, name, c, rate, pending, overdue, mastered, learning: totals(areas, 'learning'), score };
    })
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return (
    <section className={surface}>
      <h2 className="text-xl font-semibold">Desempenho por área</h2>
      <label>
        Agrupar por{' '}
        <select aria-label="Agrupar por" className={control} value={group} onChange={(e) => setGroup(e.target.value)}>
          <option value="subject">Matéria</option>
          <option value="focus">Foco</option>
        </select>
      </label>{' '}
      <label>
        Ordenar por{' '}
        <select aria-label="Ordenar por" className={control} value={order} onChange={(e) => setOrder(e.target.value)}>
          {Object.entries({
            activity: 'Mais estudadas',
            high: 'Maior taxa de acerto',
            low: 'Menor taxa de acerto',
            pending: 'Mais revisões vencidas',
            mastered: 'Mais dominadas'
          }).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      {!rows.length ? (
        <p>Nenhuma área disponível.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                {[
                  'Área',
                  'Quizzes concluídos',
                  'Respostas',
                  'Acertos',
                  'Erros',
                  'Acerto (amostra)',
                  'Revisões',
                  'Dominadas',
                  'Em aprendizagem',
                  'Pendentes',
                  'Atrasadas'
                ].map((v) => (
                  <th className="p-2" key={v}>
                    {v}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t">
                  {[
                    r.name,
                    r.c.completed,
                    answers(r.c),
                    r.c.correct,
                    r.c.incorrect,
                    percent(r.rate) + ' (n=' + (r.c.correct + r.c.incorrect) + ')',
                    reviews(r.c),
                    r.mastered,
                    r.learning,
                    r.pending,
                    r.overdue
                  ].map((v, i) => (
                    <td key={i} className="p-2">
                      {v}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-sm">
        Amostras pequenas podem produzir taxas extremas. Uma sessão com várias matérias aparece em cada área
        envolvida.
      </p>
    </section>
  );
}
function History({
  userId,
  filter,
  data,
  local
}: {
  userId: string;
  filter: StudyFilter;
  data: StudySnapshot;
  local: HistoryItem[];
}) {
  const [page, setPage] = useState(1),
    [items, setItems] = useState<HistoryItem[]>(),
    [more, setMore] = useState(false),
    [error, setError] = useState(''),
    [partial, setPartial] = useState(false);
  const { isOnline } = useAuth();
  const { lastSyncedAt } = useSync();
  const query = historyQuery(filter, page);
  useEffect(() => {
    let alive = true;
    setItems(undefined);
    setError('');
    const sub = liveQuery(async () => {
      const active = await db.session.get('active_session');
      if (active?.userId !== userId) return { items: [], hasMore: false, partial: true };
      const exact = await db.studyHistory.get([userId, query]);
      if (exact) return { ...exact.data, partial: false };
      const cache = await db.studyHistory.where('userId').equals(userId).toArray();
      const ids = new Set(selectedAreas(data.areas, filter).map((a) => a.id));
      const saved = new Map(
        cache
          .flatMap((p) => p.data.items)
          .filter(
            (i) =>
              i.day >= filter.from &&
              i.day <= filter.to &&
              ((!filter.subjectId && !filter.focusId) || i.subjects.some((id) => ids.has(id)))
          )
          .map((i) => [i.kind + i.id, i])
      );
      const sorted = [...saved.values()].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
      return {
        items: sorted.slice((page - 1) * 25, page * 25),
        hasMore: sorted.length > page * 25,
        partial: true
      };
    }).subscribe({
      next: (v) => {
        setItems(v.items);
        setMore(v.hasMore);
        setPartial(v.partial);
      },
      error: (e) => setError(String(e))
    });
    if (isOnline)
      void fetchHistory(userId, filter, page).catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
      sub.unsubscribe();
    };
  }, [userId, query, isOnline, lastSyncedAt, data.asOf]);
  const ids = new Set(selectedAreas(data.areas, filter).map((a) => a.id));
  const officialIds = new Set(items?.map((i) => i.kind + i.id));
  const pending = local.filter(
    (i) =>
      !officialIds.has(i.kind + i.id) &&
      i.day >= filter.from &&
      i.day <= filter.to &&
      ((!filter.subjectId && !filter.focusId) || i.subjects.some((id) => ids.has(id)))
  );
  function list(rows: HistoryItem[]) {
    return (
      <ol className="divide-y">
        {rows.map((i) => (
          <li key={i.kind + i.id} className="py-2">
            <strong>{i.title}</strong> · {dayLabel(i.day)} ·{' '}
            {i.kind === 'srs' ? 'Flashcard' : i.kind === 'quiz' ? 'Quiz concluído' : 'Resposta de quiz'} ·{' '}
            {i.quantity} questão(ões) ·{' '}
            {({ correct: 'Acerto', incorrect: 'Erro', ungraded: 'Sem avaliação' } as Record<string, string>)[
              i.result ?? ''
            ] ?? i.result}
            <div className="text-sm text-slate-600">
              {data.areas
                .filter((a) => i.subjects.includes(a.id))
                .map((a) => a.focusName + ' / ' + a.name)
                .join(' · ')}
            </div>
          </li>
        ))}
      </ol>
    );
  }
  return (
    <section className={surface}>
      <h2 className="text-xl font-semibold">Histórico</h2>
      {error && <p role="alert">{error}</p>}
      {partial && <p>Exibindo atividades disponíveis neste dispositivo.</p>}
      {!!pending.length && (
        <>
          <h3>Atividade local desde a atualização</h3>
          {list(pending.sort((a, b) => b.at.localeCompare(a.at)))}
        </>
      )}
      {!items ? (
        <p>Carregando histórico…</p>
      ) : items.length ? (
        list(items)
      ) : (
        <p>Sem atividades confirmadas disponíveis neste período.</p>
      )}
      <div className="flex items-center gap-3">
        <button className={control} disabled={page === 1} onClick={() => setPage(page - 1)}>
          Anterior
        </button>
        Página {page}
        <button className={control} disabled={!more} onClick={() => setPage(page + 1)}>
          Próxima
        </button>
      </div>
    </section>
  );
}
function Board({ userId, timezone }: { userId: string; timezone: string }) {
  const [view, setView] = useFilterParam('vista', 'Visão geral', [
      'Visão geral',
      'Evolução',
      'Calendário',
      'Áreas',
      'Histórico'
    ]),
    [days, setDays] = useFilterParam('dias', '30', ['1', '7', '30', '90', 'custom']),
    [focus, setFocus] = useFilterParam('foco', ''),
    [subject, setSubject] = useFilterParam('materia', '');
  const today = civilDay(new Date(), timezone);
  const [from, setFrom] = useFilterParam('de', shiftDay(today, -29)),
    [to, setTo] = useFilterParam('ate', today);
  const [state, setState] = useState<Awaited<ReturnType<typeof readStatistics>>>(),
    [error, setError] = useState('');
  const { syncError } = useSync();
  useEffect(() => {
    const sub = liveQuery(() => readStatistics(userId)).subscribe({
      next: setState,
      error: (e) => {
        setState(undefined);
        setError(String(e));
      }
    });
    return () => sub.unsubscribe();
  }, [userId]);
  const filter = {
    from: days === 'custom' ? from : shiftDay(today, 1 - Number(days)),
    to: days === 'custom' ? to : today,
    focusId: focus || undefined,
    subjectId: subject || undefined
  };
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(filter.from) &&
    /^\d{4}-\d{2}-\d{2}$/.test(filter.to) &&
    filter.from <= filter.to &&
    filter.to <= today &&
    Date.parse(filter.to) - Date.parse(filter.from) <= 366 * 86400000;
  const data = state?.snapshot;
  const result = data && summarize(data, filter);
  const c = result?.total ?? emptyCounts(),
    areas = result?.areas ?? [];
  const streak =
    data && regularity(summarize(data, { ...filter, from: '0001-01-01', to: today }).daily, today);
  return (
    <main className="mx-auto max-w-6xl space-y-5 px-4 py-6 text-slate-800">
      <Link className="underline" to="/">
        Voltar aos focos
      </Link>
      <header className="flex flex-wrap justify-between gap-3">
        <h1 className="text-3xl font-bold">Estatísticas de estudo</h1>
        <SyncStatusIndicator />
      </header>
      {(error || syncError) && <p role="alert">{error || syncError}</p>}
      {!state || !data ? (
        <p>Carregando estatísticas…</p>
      ) : (
        <>
          <p>
            {data.asOf
              ? 'Atualização oficial em ' +
                new Date(data.asOf).toLocaleString('pt-BR', { timeZone: timezone })
              : 'Sem resumo oficial neste dispositivo.'}{' '}
            · {timezone}
          </p>
          {!!state.local.length && (
            <p role="status">
              {state.local.length} operações locais desde a atualização. Avaliações de quiz aguardam o
              resultado oficial.
            </p>
          )}
          {!!(state.uncertain + state.conflicts) && (
            <p>
              {state.uncertain} operações aguardando conferência e {state.conflicts} em conflito, fora das
              contagens.
            </p>
          )}
          <section className={surface}>
            <div className="flex flex-wrap gap-3">
              {view !== 'Calendário' && (
                <>
                  <label>
                    Período{' '}
                    <select aria-label="Período" className={control} value={days} onChange={(e) => setDays(e.target.value)}>
                      {[
                        ['1', 'Hoje'],
                        ['7', 'Últimos 7 dias'],
                        ['30', 'Últimos 30 dias'],
                        ['90', 'Últimos 90 dias'],
                        ['custom', 'Personalizado']
                      ].map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                  {days === 'custom' && (
                    <>
                      <label>
                        De{' '}
                        <input
                          type="date"
                          className={control}
                          value={from}
                          onChange={(e) => setFrom(e.target.value)}
                        />
                      </label>
                      <label>
                        Até{' '}
                        <input
                          type="date"
                          className={control}
                          max={today}
                          value={to}
                          onChange={(e) => setTo(e.target.value)}
                        />
                      </label>
                    </>
                  )}
                </>
              )}
              <label>
                Foco{' '}
                <select aria-label="Foco" className={control} value={focus} onChange={(e) => setFocus(e.target.value)}>
                  <option value="">Todos</option>
                  {[...new Map(data.areas.map((a) => [a.focusId, a.focusName]))].map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Matéria{' '}
                <select aria-label="Matéria" className={control} value={subject} onChange={(e) => setSubject(e.target.value)}>
                  <option value="">Todas</option>
                  {data.areas
                    .filter((a) => !focus || a.focusId === focus)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                </select>
              </label>
            </div>
          </section>
          <nav className="flex flex-wrap gap-2">
            {['Visão geral', 'Evolução', 'Calendário', 'Áreas', 'Histórico'].map((v) => (
              <button
                key={v}
                className={view === v ? 'rounded-lg bg-bokken-pine px-3 py-2 text-white' : control}
                aria-pressed={view === v}
                onClick={() => setView(v)}
              >
                {v}
              </button>
            ))}
          </nav>
          {!valid && view !== 'Calendário' ? (
            <p role="alert">Selecione datas até hoje, em um intervalo de até um ano.</p>
          ) : (
            <>
              {view === 'Visão geral' && (
                <>
                  <section className={surface}>
                    <h2 className="text-xl font-semibold">Quizzes no período</h2>
                    <Indicators
                      values={[
                        ['Sessões iniciadas', c.started],
                        ['Concluídas', c.completed],
                        ['Respondidas', answers(c)],
                        ['Acertos', c.correct],
                        ['Erros', c.incorrect],
                        ['Sem avaliação', c.ungraded],
                        ['Puladas', c.skipped],
                        ['Acerto entre avaliadas', percent(accuracy(c))]
                      ]}
                    />
                  </section>
                  <section className={surface}>
                    <h2 className="text-xl font-semibold">Flashcards</h2>
                    <p>{reviews(c)} revisões no período.</p>
                    {data.asOf ? (
                      <>
                        <h3>Estado do catálogo na última sincronização</h3>
                        <Indicators
                          values={[
                            ['Novas', totals(areas, 'fresh')],
                            ['Dominadas', totals(areas, 'mastered')],
                            ['Em aprendizagem', totals(areas, 'learning')],
                            ['Pendentes', totals(areas, 'pending')],
                            ['Atrasadas', totals(areas, 'overdue')]
                          ]}
                        />
                      </>
                    ) : (
                      <p>Sincronize para consultar o catálogo oficial.</p>
                    )}
                  </section>
                  {streak && (
                    <section className={surface}>
                      <h2 className="text-xl font-semibold">Regularidade até hoje</h2>
                      <Indicators
                        values={[
                          ['Sequência atual', streak.current],
                          ['Maior sequência', streak.best],
                          ['Dias ativos', streak.active],
                          ['Dias nesta semana', streak.week],
                          ['Dias neste mês', streak.month]
                        ]}
                      />
                      <p>Um dia ativo tem pelo menos uma resposta de quiz ou uma revisão de flashcard.</p>
                    </section>
                  )}
                </>
              )}
              {view === 'Evolução' && (
                <>
                  <Trend
                    daily={result!.daily}
                    filter={filter}
                    baseline={
                      summarize(data, { ...filter, from: '0001-01-01', to: shiftDay(filter.from, -1) }).total
                    }
                  />
                  <section className={surface}>
                    <h2 className="text-xl font-semibold">Distribuição das avaliações</h2>
                    {reviews(c) ? (
                      ratings.map((r) => (
                        <div key={r}>
                          {ratingNames[r]} · {c[r]} <progress value={c[r]} max={reviews(c)} />
                        </div>
                      ))
                    ) : (
                      <p>Sem revisões no período.</p>
                    )}
                  </section>
                </>
              )}
              {view === 'Calendário' && (
                <Calendar
                  key={filter.to}
                  data={data}
                  filter={valid ? filter : { ...filter, to: today }}
                  today={today}
                />
              )}
              {view === 'Áreas' && <Areas data={data} filter={filter} />}
              {view === 'Histórico' && (
                <History
                  key={historyQuery(filter, 1)}
                  userId={userId}
                  data={data}
                  filter={filter}
                  local={state.history}
                />
              )}
            </>
          )}
        </>
      )}
    </main>
  );
}
export function StatisticsPage() {
  const { user } = useAuth();
  return user ? <Board key={user.id} userId={user.id} timezone={user.timezone} /> : null;
}
