import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Link } from 'react-router-dom';
import { SyncStatusIndicator } from '../content/SyncStatusIndicator.js';

interface PageHeaderProps {
  title: string;
  subtitle?: ReactNode;
  backTo?: string;
  backLabel?: string;
  width?: 'max-w-3xl' | 'max-w-5xl' | 'max-w-6xl';
  children?: ReactNode;
}

export function PageHeader({
  title, subtitle, backTo = '/', backLabel = 'Voltar ao painel', width = 'max-w-5xl', children
}: PageHeaderProps) {
  return (
    <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
      <div className={`mx-auto flex min-h-16 items-center gap-1 px-2 py-2 sm:gap-3 sm:px-4 ${width}`}>
        <Link to={backTo} aria-label={backLabel} title={backLabel}
          className="grid h-10 w-10 shrink-0 place-items-center rounded-xl text-slate-600 transition hover:bg-slate-100 hover:text-slate-900">
          <ArrowLeft size={20} aria-hidden="true" />
        </Link>
        <div className="min-w-0 flex-1">
          <h1 title={title} className="line-clamp-2 text-base font-bold leading-5 tracking-tight text-bokken-navy [overflow-wrap:anywhere] sm:text-lg">
            {title}
          </h1>
          {subtitle && <div className="mt-0.5 flex items-center gap-1.5 text-xs font-medium text-slate-500">{subtitle}</div>}
        </div>
        <div className="flex shrink-0 items-center sm:gap-2">
          <SyncStatusIndicator compactOnMobile />
          {children}
        </div>
      </div>
    </header>
  );
}
