import type { SafeUser } from '@bokken/shared';
import { db, type BokkenDatabase, type LocalSession } from './index.js';

/** A late /me response may only update the exact session that issued it. */
export async function reconcileSession(original: LocalSession, user: SafeUser | null, database: BokkenDatabase = db) {
  return database.transaction('rw', database.session, async () => {
    const active = await database.session.get('active_session');
    if (!active || active.userId !== original.userId || active.token !== original.token) return;
    if (user === null) await database.session.delete('active_session');
    else if (user.id === active.userId) await database.session.put({ ...active, user, savedAt: Date.now() });
  });
}
