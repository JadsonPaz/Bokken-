import { pushChanges, prepareCorrections, syncPractice } from '../services/offlineSync.js';
import { ConflictNotice } from '../components/content/ConflictNotice.js';
import { liveQuery } from 'dexie';
import { syncStatistics } from '../services/statistics.js';
import React, { createContext, useContext, useState, useEffect, useRef, useCallback, ReactNode } from 'react';
import { useAuth } from './AuthContext.js';
import { syncAllContentForActiveAccount, type ContentSyncPageFetcher } from '../services/contentSync.js';
import { ActiveAccountChangedError } from '../db/contentSync.js';
import { db } from '../db/index.js';
import { pushPendingForActiveAccount } from '../services/outboxSync.js';

import { pushSrs } from '../services/srsOffline.js';

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'error' | 'offline';

export interface SyncContextType {
  syncStatus: SyncStatus;
  pending: number;
  lastSyncedAt: number | null;
  syncError: string | null;
  syncNow: () => Promise<void>;
  isSyncing: boolean;
}

const SyncContext = createContext<SyncContextType | undefined>(undefined);

export const SyncProvider: React.FC<{ children: ReactNode; customFetcher?: ContentSyncPageFetcher }> = ({
  children,
  customFetcher
}) => {
  const { user, token, needsLogin, isLoading: isAuthLoading, isOnline } = useAuth();
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const [pending, setPending] = useState(0);
  useEffect(() => {
    setPending(0);
    if (!user) return;
    const sub = liveQuery(async () => {
      const changes = await db.changes.where('userId').equals(user.id).count();
      const attempts = await db.outbox.where('userId').equals(user.id).filter(o => o.status !== 'SYNCED').count();
      const reviews = await db.srsEvents.where('userId').equals(user.id).filter(e => e.status !== 'SYNCED').count();
      return changes + attempts + reviews;
    }).subscribe(setPending);
    void navigator.storage?.persist?.().catch(() => false);
    return () => sub.unsubscribe();
  }, [user?.id]);

  const isSyncingRef = useRef(false);
  const pendingAccountSyncRef = useRef(false);
  const observedUserIdRef = useRef<string | null>(user?.id ?? null);
  const activeUserIdRef = useRef<string | null>(user?.id ?? null);
  activeUserIdRef.current = user?.id ?? null;

  const syncNow = useCallback(async () => {
    if (needsLogin) {
      setSyncStatus('error');
      setSyncError('Entre novamente para sincronizar.');
      return;
    }
    if (isSyncingRef.current) {
      if (activeUserIdRef.current) {
        pendingAccountSyncRef.current = true;
      }
      return;
    }
    if (!navigator.onLine) {
      setSyncStatus('offline');
      return;
    }

    const currentUserId = activeUserIdRef.current;
    if (!currentUserId || !token) {
      setSyncStatus('idle');
      return;
    }

    isSyncingRef.current = true;
    setSyncStatus('syncing');
    setSyncError(null);

    try {
      let pushError: unknown;
      try {
        await pushChanges(currentUserId, token);
      } catch (error) {
        pushError = error;
      }
      try {
        const pushed = await pushPendingForActiveAccount(undefined, db);
        if (pushed.conflicts > 0) throw new Error(`${pushed.conflicts} operação(ões) precisam de revisão por conflito.`);
        if (pushed.retryPending) throw new Error('Há operações aguardando dependências anteriores para sincronizar.');
      } catch (error) {
        pushError = error;
      }
      try {
        await pushSrs(currentUserId);
      } catch (error) {
        pushError = error;
      }
      let pullError: unknown;
      try {
        await syncAllContentForActiveAccount(customFetcher, db, 100);
        await prepareCorrections(currentUserId, token);
        if (activeUserIdRef.current === currentUserId) setLastSyncedAt(Date.now());
      } catch (error) {
        pullError = error;
      }
      let statisticsError: unknown;
      try {
        await syncStatistics(currentUserId);
        await syncPractice(currentUserId, token);
      } catch (error) {
        statisticsError = error;
      }
      if (pushError) throw pushError;
      if (pullError) throw pullError;
      if (statisticsError) throw statisticsError;

      // Só atualiza o estado se a conta ainda for a mesma
      if (activeUserIdRef.current === currentUserId) {
        setSyncStatus('synced');
        setSyncError(null);
      }
    } catch (err: any) {
      if (err instanceof ActiveAccountChangedError) {
        // Conta alternada durante a sincronização: cancela silenciosamente sem contaminar a nova conta
        return;
      }

      if (activeUserIdRef.current === currentUserId) {
        const isOffline = !navigator.onLine || err?.status === 0;
        if (isOffline) {
          setSyncStatus('offline');
          setSyncError('Sem conexão com o servidor. Usando dados locais.');
        } else {
          setSyncStatus('error');
          setSyncError(err?.message || 'Falha na sincronização de conteúdo.');
        }
      }
    } finally {
      isSyncingRef.current = false;
      if (pendingAccountSyncRef.current) {
        pendingAccountSyncRef.current = false;
        if (activeUserIdRef.current && token && navigator.onLine) {
          window.setTimeout(() => void syncNow(), 0);
        }
      }
    }
  }, [token, customFetcher, needsLogin]);

  // Gatilho 1: Bootstrap / Sync inicial após login ou restauração de sessão
  useEffect(() => {
    if (isAuthLoading) return;
    if (observedUserIdRef.current !== (user?.id ?? null)) {
      observedUserIdRef.current = user?.id ?? null;
      setSyncStatus('idle');
      setLastSyncedAt(null);
      setSyncError(null);
    }
    if (user?.id && isOnline) {
      // Carrega cursor armazenado previamente para saber se já foi sincronizado
      db.syncCursors.get([user.id, 'content']).then(cursorRecord => {
        if (cursorRecord) {
          if (activeUserIdRef.current === user.id) setLastSyncedAt(cursorRecord.updatedAt);
        }
        // Inicia sync automático
        syncNow();
      }).catch(() => {
        syncNow();
      });
    } else if (!user) {
      setSyncStatus('idle');
      setLastSyncedAt(null);
      setSyncError(null);
    } else if (!isOnline) {
      setSyncStatus('offline');
    }
  }, [isAuthLoading, user?.id, isOnline, syncNow]);

  // Gatilho 2: Reconexão de rede (evento 'online') com debounce para evitar tempestade
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    const handleOnline = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (activeUserIdRef.current) {
          syncNow();
        }
      }, 1000);
    };

    const handleOffline = () => {
      if (timer) clearTimeout(timer);
      setSyncStatus('offline');
    };

    window.addEventListener('bokken-srs-review', handleOnline);
    window.addEventListener('bokken-local-write', handleOnline);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('bokken-srs-review', handleOnline);
      window.removeEventListener('bokken-local-write', handleOnline);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [syncNow]);

  // Retomar também uma fila que ficou pendente logo após o último push.
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && activeUserIdRef.current && navigator.onLine) {
        void syncNow();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [syncNow]);

  useEffect(() => {
    if (!user || !isOnline || needsLogin || !pending) return;
    const timer = window.setInterval(() => void syncNow(), 30000);
    return () => window.clearInterval(timer);
  }, [user?.id, isOnline, needsLogin, pending, syncNow]);

  return (
    <SyncContext.Provider
      value={{
        pending,
        syncStatus,
        lastSyncedAt,
        syncError,
        syncNow,
        isSyncing: syncStatus === 'syncing'
      }}
    >
      {user && <ConflictNotice key={user.id} userId={user.id} />}
      {children}
    </SyncContext.Provider>
  );
};

export const useSync = (): SyncContextType => {
  const context = useContext(SyncContext);
  if (!context) {
    throw new Error('useSync deve ser utilizado dentro de um SyncProvider');
  }
  return context;
};
