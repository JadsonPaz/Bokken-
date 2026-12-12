import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { SafeUser, AuthResponse } from '@bokken/shared';
import { liveQuery } from 'dexie';
import { reconcileSession } from '../db/sessionValidation.js';
import { db } from '../db/index.js';
import { request, ApiError } from '../services/api.js';

interface AuthContextType {
  user: SafeUser | null;
  token: string | null;
  isLoading: boolean;
  isOnline: boolean;
  login: (credentials: { email: string; password: string }) => Promise<void>;
  register: (data: { name: string; email: string; password: string; timezone?: string }) => Promise<void>;
  logout: () => Promise<void>;
  needsLogin: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<SafeUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [expired, setExpired] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isOnline, setIsOnline] = useState<boolean>(navigator.onLine);

  // Monitoramento do status de conectividade
  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // IndexedDB changes also reach other tabs. Keep the profile and credential paired.
  useEffect(() => {
    let checkedToken: string | null = null;
    const sub = liveQuery(() => db.session.get('active_session')).subscribe({
      next: session => {
        const active = session && session.user.id === session.userId ? session : undefined;
        setUser(active?.user ?? null);
        setToken(active?.token ?? null);
        setIsLoading(false);
        if (active && navigator.onLine && checkedToken !== active.token) {
          checkedToken = active.token;
          void request<{ user: SafeUser }>('/auth/me', { method: 'GET' }, active.token)
            .then(result => reconcileSession(active, result.user))
            .catch(async error => {
              if (error instanceof ApiError && error.status === 401) setExpired(active.token);
            }).catch(() => console.error('Falha ao persistir a validação da sessão.'));
        } else if (!active) checkedToken = null;
      },
      error: () => { setUser(null); setToken(null); setIsLoading(false); }
    });
    return () => sub.unsubscribe();
  }, [isOnline]);

  useEffect(() => {
    if (!token) return;
    const expiredToken = (event: Event) => {
      if ((event as CustomEvent).detail === token) setExpired(token);
    };
    window.addEventListener('bokken-auth-expired', expiredToken);
    return () => window.removeEventListener('bokken-auth-expired', expiredToken);
  }, [token]);

  const login = async (credentials: { email: string; password: string }) => {
    const response = await request<AuthResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(credentials)
    });

    await db.session.put({
      key: 'active_session',
      userId: response.user.id,
      token: response.token,
      user: response.user,
      savedAt: Date.now()
    });

    setUser(response.user);
    setToken(response.token);
  };

  const register = async (data: { name: string; email: string; password: string; timezone?: string }) => {
    // Fallback de fuso horário
    const detectedTimezone = data.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo';

    const response = await request<AuthResponse>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        ...data,
        timezone: detectedTimezone
      })
    });

    await db.session.put({
      key: 'active_session',
      userId: response.user.id,
      token: response.token,
      user: response.user,
      savedAt: Date.now()
    });

    setUser(response.user);
    setToken(response.token);
  };

  const logout = async () => {
    const removed = await db.transaction('rw', db.session, async () => {
      const current = await db.session.get('active_session');
      if (!current || current.token !== token || current.userId !== user?.id) return false;
      await db.session.delete('active_session');
      return true;
    });
    if (removed) {
      setUser(null);
      setToken(null);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isLoading,
        isOnline,
        login,
        register,
        needsLogin: !!token && expired === token,
        logout
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth deve ser utilizado dentro de um AuthProvider');
  }
  return context;
};
