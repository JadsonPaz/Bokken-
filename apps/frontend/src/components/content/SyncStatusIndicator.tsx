import { Link } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.js';
import { useSync } from '../../context/SyncContext.js';
import { RefreshCw, CheckCircle, WifiOff, AlertTriangle } from 'lucide-react';

const compactStates = {
  idle: { label: 'Sincronizar conteúdos', color: 'text-slate-600', icon: RefreshCw },
  syncing: { label: 'Sincronizando…', color: 'text-blue-700', icon: RefreshCw },
  synced: { label: 'Sincronizado. Sincronizar novamente', color: 'text-emerald-700', icon: CheckCircle },
  offline: { label: 'Dados locais. Reconectar', color: 'text-amber-700', icon: WifiOff },
  error: { label: 'Falha na sincronização. Tentar novamente', color: 'text-rose-700', icon: AlertTriangle }
};

export const SyncStatusIndicator = ({ compactOnMobile = false }: { compactOnMobile?: boolean }) => {
  const { pending, syncStatus, syncNow, isSyncing } = useSync();
  const { needsLogin } = useAuth();
  if (needsLogin) return <Link className="text-xs text-amber-800" to="/login">Entrar para sincronizar</Link>;
  if (!compactOnMobile) return <FullSyncStatus />;

  const { label, color, icon: Icon } = compactStates[syncStatus];
  return (
    <>
      <button
        type="button"
        className={`relative sm:hidden grid place-items-center w-10 h-10 rounded-xl hover:bg-slate-100 ${color}`}
        title={label}
        aria-label={pending ? label + ' · ' + pending + ' pendentes' : label}
        disabled={isSyncing}
        onClick={() => syncNow()}
      >
        {!!pending && <span className="absolute right-0 top-0 rounded-full bg-amber-100 px-1 text-[10px] text-amber-900">{pending}</span>}
        <Icon aria-hidden="true" size={20} className={isSyncing ? 'animate-spin' : undefined} />
      </button>
      <div className="hidden sm:flex"><FullSyncStatus /></div>
    </>
  );
};

const FullSyncStatus = () => {
  const { pending, syncStatus, syncNow, isSyncing, syncError } = useSync();

  if (pending && syncStatus !== 'syncing') {
    return <button onClick={() => syncNow()} title={syncError ?? 'Sincronizar agora'} className="text-xs text-amber-800 px-2 py-1 rounded-lg bg-amber-50">
      {syncStatus === 'offline' ? 'Offline · ' : ''}{pending} {pending === 1 ? 'pendente' : 'pendentes'}{syncStatus === 'error' && ' · tentar'}
    </button>;
  }
  if (syncStatus === 'syncing') {
    return (
      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-blue-50 text-blue-700 border border-blue-200 shadow-sm animate-pulse">
        <RefreshCw className="w-3.5 h-3.5 animate-spin text-blue-600" />
        <span>Sincronizando...</span>
      </div>
    );
  }

  if (syncStatus === 'synced') {
    return (
      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-800 border border-emerald-200 shadow-sm group">
        <CheckCircle className="w-3.5 h-3.5 text-emerald-600" />
        <span>Sincronizado</span>
        <button
          onClick={() => syncNow()}
          disabled={isSyncing}
          className="ml-1 inline-grid min-h-8 min-w-8 place-items-center text-emerald-600 hover:text-emerald-800 opacity-70 group-hover:opacity-100 transition"
          aria-label="Sincronizar novamente agora"
          title="Sincronizar novamente agora"
        >
          <RefreshCw className="w-3 h-3" />
        </button>
      </div>
    );
  }

  if (syncStatus === 'offline') {
    return (
      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-amber-50 text-amber-800 border border-amber-200 shadow-sm">
        <WifiOff className="w-3.5 h-3.5 text-amber-600" />
        <span>Offline (dados locais)</span>
        <button
          onClick={() => syncNow()}
          className="ml-1 underline text-amber-700 hover:text-amber-900"
          title="Verificar conexão e sincronizar"
        >
          reconectar
        </button>
      </div>
    );
  }

  if (syncStatus === 'error') {
    return (
      <div
        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-rose-50 text-rose-800 border border-rose-200 shadow-sm"
        title={syncError || 'Falha na sincronização'}
      >
        <AlertTriangle className="w-3.5 h-3.5 text-rose-600" />
        <span>Falha no sync</span>
        <button
          onClick={() => syncNow()}
          disabled={isSyncing}
          className="ml-1 underline text-rose-700 hover:text-rose-900"
        >
          tentar
        </button>
      </div>
    );
  }

  // Idle
  return (
    <button
      onClick={() => syncNow()}
      disabled={isSyncing}
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-slate-100 text-slate-600 hover:bg-slate-200 transition border border-slate-200"
      title="Sincronizar conteúdos"
    >
      <RefreshCw className="w-3 h-3 text-slate-500" />
      <span>Sincronizar</span>
    </button>
  );
};
