import { useEffect, useState } from 'react';
import { liveQuery } from 'dexie';
import { db } from '../../db/index.js';
import { notifyWrite, type PendingChange, type Manifest } from '../../db/offline.js';
import { Modal } from '../ui/Modal.js';

export function ConflictNotice({ userId }: { userId: string }) {
  const [change, setChange] = useState<PendingChange>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const sub = liveQuery(() => db.changes.where('userId').equals(userId).first()).subscribe(setChange);
    return () => sub.unsubscribe();
  }, [userId]);
  if (!change?.conflict) return null;
  const { current, message } = change.conflict;
  const local = change.data as { name?: string; statement?: string } | null;

  async function resolve(row: PendingChange, keepLocal: boolean) {
    setError('');
    try {
      await db.transaction('rw', [db.session, db.changes, db.syncCursors, db.foci, db.subjects, db.questions, db.corrections], async () => {
        if ((await db.session.get('active_session'))?.userId !== userId) return;
        const stored = await db.changes.get(row.seq!);
        if (!stored?.conflict || stored.key !== row.key) return;
        if (keepLocal && current) {
          await db.changes.update(row.seq!, { key: crypto.randomUUID(), base: current.updatedAt, conflict: undefined });
          return;
        }
        const later = await db.changes.where('userId').equals(userId).toArray();
        const linked = later.some(c => c.seq !== row.seq && (c.id === row.id ||
          (c.kind === 'quiz' && (c.data as Manifest).items.some(i => i.questionId === row.id)) ||
          (c.data as { focusId?: string } | null)?.focusId === row.id ||
          (c.data as { subjectId?: string } | null)?.subjectId === row.id));
        if (linked || row.kind === 'quiz') throw Error('Há dados vinculados a esta alteração. Eles foram preservados para revisão.');
        await db.changes.delete(row.seq!);
        await db[row.kind].delete([userId,row.id]);
        if (row.kind === 'questions') await db.corrections.delete([userId,row.id]);
        await db.syncCursors.delete([userId,'content']);
      });
      setOpen(false);
      notifyWrite();
    } catch (e) { setError(e instanceof Error ? e.message : 'Falha ao resolver conflito.'); }
  }
  return <>
    <button className="fixed bottom-4 left-4 z-40 rounded-xl bg-amber-100 p-3 text-sm text-amber-950 shadow" onClick={() => setOpen(true)}>
      Revisar conflito de sincronização
    </button>
    {open && <Modal title="Revisar alteração" onClose={() => setOpen(false)}>
      <div className="space-y-4 p-5 text-sm">
        <p>{message}</p>
        <p>Alteração local · {change.action === 'delete' ? 'Excluir registro' : local?.name ?? local?.statement ?? 'Sessão de quiz'}</p>
        {current && <p>No servidor · {current.name ?? current.statement}</p>}
        {current && <button className="rounded-lg bg-bokken-pine p-3 text-white" onClick={() => resolve(change,true)}>
          {change.action === 'delete' ? 'Confirmar exclusão no servidor' : 'Aplicar minha edição sobre a do servidor'}
        </button>}
        {change.kind !== 'quiz' && <button className="block rounded-lg border p-3" onClick={() => resolve(change,false)}>
          Descartar esta alteração local e usar a versão do servidor
        </button>}
        {error && <p role="alert">{error}</p>}
      </div>
    </Modal>}
  </>;
}
