import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.js';
import { useSync } from '../context/SyncContext.js';
import { FocusWithCount } from '@bokken/shared';
import { listFoci, createFocus, updateFocus, deleteFocus } from '../services/contentApi.js';
import { getLocalFoci } from '../db/contentQueries.js';
import { FocusForm } from '../components/content/FocusForm.js';
import { SyncStatusIndicator } from '../components/content/SyncStatusIndicator.js';
import { Modal } from '../components/ui/Modal.js';
import {
  BookOpen, LogOut, Play, ChartColumnIncreasing, Plus, Pencil, Trash2,
  FolderKanban, ChevronRight, Layers, HelpCircle, Loader2, Cloud
} from 'lucide-react';
import { APP_NAME } from '@bokken/shared';

export const DashboardPage: React.FC = () => {
  const { user, logout, isOnline, token } = useAuth();
  const { lastSyncedAt } = useSync();

  const [foci, setFoci] = useState<FocusWithCount[]>([]);
  const [loadingFoci, setLoadingFoci] = useState(true);
  const [fetchError, setFetchError] = useState('');
  const [isUsingLocalData, setIsUsingLocalData] = useState(false);
  const loadSequence = useRef(0);

  // Modal states
  const [showCreate, setShowCreate] = useState(false);
  const [editFocus, setEditFocus] = useState<FocusWithCount | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [formLoading, setFormLoading] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadFoci = useCallback(async () => {
    const sequence = ++loadSequence.current;
    if (!user) return;
    setLoadingFoci(true);
    setFetchError('');
    setFoci([]);
    setIsUsingLocalData(false);

    if (navigator.onLine && token) {
      try {
        const remoteFoci = await listFoci(token);
        if (sequence !== loadSequence.current) return;
        setFoci(remoteFoci);
        setIsUsingLocalData(false);
        setLoadingFoci(false);
        return;
      } catch (err: any) {
        // Se a requisição falhar por rede, cai no fallback local
      }
    }

    // Fallback: carregar dados locais do IndexedDB
    try {
      const localFoci = await getLocalFoci(user.id);
      if (sequence !== loadSequence.current) return;
      setFoci(localFoci);
      setIsUsingLocalData(true);
    } catch (err: any) {
      if (sequence === loadSequence.current) setFetchError(err.message || 'Erro ao carregar focos locais.');
    } finally {
      if (sequence === loadSequence.current) setLoadingFoci(false);
    }
  }, [user?.id, token]);

  useEffect(() => {
    loadFoci();
  }, [loadFoci, lastSyncedAt]);

  const handleCreate = async (data: { name: string; description?: string; color: string }) => {
    if (!token) return;
    setFormLoading(true);
    try {
      const created = await createFocus(data, token);
      setFoci(prev => [created, ...prev]);
      setShowCreate(false);
    } finally {
      setFormLoading(false);
    }
  };

  const handleUpdate = async (data: { name: string; description?: string; color: string }) => {
    if (!token || !editFocus) return;
    setFormLoading(true);
    try {
      const updated = await updateFocus(editFocus.id, data, token);
      setFoci(prev => prev.map(f => f.id === updated.id ? updated : f));
      setEditFocus(null);
    } finally {
      setFormLoading(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!token) return;
    setDeletingId(id);
    try {
      await deleteFocus(id, token);
      setFoci(prev => prev.filter(f => f.id !== id));
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="min-h-screen bg-bokken-surface-soft flex flex-col">
      {/* Header */}
      <header className="border-b border-slate-200 bg-white/80 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-5xl mx-auto px-3 sm:px-4 min-h-16 py-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <div className="w-9 h-9 sm:w-10 sm:h-10 shrink-0 rounded-xl bg-bokken-navy flex items-center justify-center text-white shadow-sm">
              <BookOpen className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="font-bold text-base sm:text-lg text-bokken-navy tracking-tight">{APP_NAME}</h1>
              <div className="flex items-center gap-2 text-[11px] sm:text-xs font-medium">
                <span className="text-slate-500">Painel do Estudante</span>
                <span className={isOnline ? 'text-emerald-700' : 'text-amber-800'}>
                  <span aria-hidden="true" className="inline-block w-1.5 h-1.5 mr-1 align-middle rounded-full bg-current" />
                  {isOnline ? 'Online' : 'Offline'}
                </span>
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-3">
            <SyncStatusIndicator compactOnMobile />
            <button
              onClick={logout}
              title="Sair da conta"
              aria-label="Sair da conta"
              className="grid place-items-center w-10 h-10 rounded-xl text-slate-600 hover:text-slate-800 hover:bg-slate-100 transition"
            >
              <LogOut className="w-[18px] h-[18px]" />
            </button>
          </div>
        </div>
      </header>

      {/* Main */}
      <main className="max-w-5xl mx-auto px-4 py-8 flex-1 w-full space-y-8">
        {/* Aviso de Dados Locais quando offline */}
        {isUsingLocalData && (
          <div className="bg-amber-50 border border-amber-200 text-amber-900 text-xs px-4 py-3 rounded-xl flex items-center gap-2">
            <Cloud className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              Você está navegando com <strong>dados locais armazenados no dispositivo</strong>. Novas alterações serão sincronizadas quando você estiver online.
            </span>
          </div>
        )}

        {/* Boas-vindas */}
        <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm">
          <p className="text-sm text-slate-500">Bem-vindo de volta,</p>
          <h2 className="text-2xl font-bold text-slate-900 mt-0.5">{user?.name}</h2>
          <div className="mt-5 grid grid-cols-2 gap-2.5 sm:gap-3 max-w-md">
            <Link to="/quiz" className="flex items-center justify-center gap-1.5 sm:gap-2 min-h-11 rounded-xl bg-bokken-pine text-white text-sm font-semibold shadow-sm hover:bg-bokken-pine-light transition">
              <Play aria-hidden="true" className="w-4 h-4 fill-current" />
              Iniciar quiz
            </Link>
            <Link to="/estatisticas" className="flex items-center justify-center gap-1.5 sm:gap-2 min-h-11 rounded-xl border border-slate-300 bg-white text-bokken-navy text-sm font-semibold shadow-sm hover:bg-slate-50 transition">
              <ChartColumnIncreasing aria-hidden="true" className="w-[18px] h-[18px]" />
              Estatísticas
            </Link>
          </div>
        </div>

        {/* Focos */}
        <section>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <FolderKanban className="w-5 h-5 text-bokken-navy" />
              Meus Focos de Estudo
            </h2>
            <button
              onClick={() => setShowCreate(true)}
              disabled={isUsingLocalData}
              title={isUsingLocalData ? 'Operações de escrita requerem conexão online' : 'Criar novo foco'}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-bokken-navy text-white text-sm font-semibold hover:bg-bokken-navy-accent transition shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Plus className="w-4 h-4" />
              Novo Foco
            </button>
          </div>

          {loadingFoci ? (
            <div className="flex justify-center py-16">
              <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
            </div>
          ) : fetchError ? (
            <div className="bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-3 rounded-xl">
              {fetchError}
            </div>
          ) : foci.length === 0 ? (
            <div className="bg-white border border-dashed border-slate-300 rounded-2xl py-16 text-center">
              <FolderKanban className="w-10 h-10 text-slate-300 mx-auto mb-3" />
              <p className="text-slate-500 text-sm font-medium">Nenhum foco disponível.</p>
              <p className="text-slate-400 text-xs mt-1">
                {isUsingLocalData
                  ? 'Nenhum conteúdo sincronizado localmente. Conecte-se para sincronizar seus focos.'
                  : 'Crie seu primeiro foco para começar a organizar seus estudos.'}
              </p>
              {!isUsingLocalData && (
                <button
                  onClick={() => setShowCreate(true)}
                  className="mt-5 inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-bokken-navy text-white text-sm font-semibold hover:bg-bokken-navy-accent transition"
                >
                  <Plus className="w-4 h-4" /> Criar Primeiro Foco
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {foci.map(focus => (
                <div
                  key={focus.id}
                  className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm hover:shadow-md transition group"
                >
                  {/* Color + Name */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <div
                        className="w-3 h-3 rounded-full shrink-0 mt-0.5"
                        style={{ backgroundColor: focus.color ?? '#1e3a8a' }}
                      />
                      <h3 className="font-semibold text-slate-900 text-sm leading-tight">{focus.name}</h3>
                    </div>
                    {!isUsingLocalData && (
                      <div className="flex gap-1 sm:opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition shrink-0">
                        <button
                          onClick={() => setEditFocus(focus)}
                          className="p-1.5 text-slate-400 hover:text-bokken-navy hover:bg-blue-50 rounded-lg transition"
                          title="Editar foco"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => setConfirmDeleteId(focus.id)}
                          className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition"
                          title="Excluir foco"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>

                  {focus.description && (
                    <p className="text-xs text-slate-500 mt-2 line-clamp-2">{focus.description}</p>
                  )}

                  {/* Stats */}
                  <div className="flex gap-4 mt-4 text-xs text-slate-500">
                    <span className="flex items-center gap-1">
                      <Layers className="w-3.5 h-3.5" />
                      {focus.subjectsCount ?? 0} matéria{focus.subjectsCount !== 1 ? 's' : ''}
                    </span>
                    <span className="flex items-center gap-1">
                      <HelpCircle className="w-3.5 h-3.5" />
                      {focus.questionsCount ?? 0} pergunta{focus.questionsCount !== 1 ? 's' : ''}
                    </span>
                  </div>

                  <Link
                    to={`/foci/${focus.id}`}
                    className="mt-4 flex items-center gap-1 text-xs font-semibold text-bokken-navy hover:text-bokken-navy-accent transition"
                  >
                    Ver matérias <ChevronRight className="w-3.5 h-3.5" />
                  </Link>
                </div>
              ))}
            </div>
          )}
        </section>
      </main>

      <footer className="border-t border-slate-200 py-6 bg-white text-center text-xs text-slate-400">
        Bokken Estudos &copy; {new Date().getFullYear()} — Sessão de {user?.name}
      </footer>

      {/* Modal: Criar Foco */}
      {showCreate && (
        <Modal title="Novo Foco de Estudo" onClose={() => setShowCreate(false)}>
          <FocusForm
            onSubmit={handleCreate}
            onCancel={() => setShowCreate(false)}
            loading={formLoading}
          />
        </Modal>
      )}

      {/* Modal: Editar Foco */}
      {editFocus && (
        <Modal title="Editar Foco" onClose={() => setEditFocus(null)}>
          <FocusForm
            initial={editFocus}
            onSubmit={handleUpdate}
            onCancel={() => setEditFocus(null)}
            loading={formLoading}
          />
        </Modal>
      )}

      {/* Modal: Confirmar Exclusão */}
      {confirmDeleteId && (
        <Modal title="Excluir Foco" onClose={() => setConfirmDeleteId(null)}>
          <div className="space-y-4">
            <p className="text-sm text-slate-700">
              Tem certeza? Esta ação excluirá o foco e todas as matérias e perguntas associadas a ele.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setConfirmDeleteId(null)}
                className="flex-1 px-4 py-2 rounded-lg border border-slate-300 text-sm font-medium text-slate-700 hover:bg-slate-50 transition"
              >
                Cancelar
              </button>
              <button
                onClick={() => handleDelete(confirmDeleteId)}
                disabled={deletingId === confirmDeleteId}
                className="flex-1 px-4 py-2 rounded-lg bg-red-600 text-white text-sm font-semibold hover:bg-red-700 transition disabled:opacity-50"
              >
                {deletingId === confirmDeleteId ? 'Excluindo...' : 'Excluir'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};
