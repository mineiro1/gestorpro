import React from 'react';

export const DashboardSkeleton: React.FC = () => (
  <div className="space-y-6 pb-8 animate-fade-in" aria-busy="true" aria-label="Carregando painel">
    {/* Header skeleton */}
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
      <div className="space-y-2">
        <div className="h-7 w-56 rounded-lg rs-skeleton" />
        <div className="h-4 w-72 rounded-md rs-skeleton" />
      </div>
      <div className="flex items-center gap-2.5">
        <div className="h-10 w-36 rounded-xl rs-skeleton" />
        <div className="h-10 w-28 rounded-xl rs-skeleton" />
      </div>
    </div>

    {/* 4 KPI cards */}
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      {[0, 1, 2, 3].map((idx) => (
        <div key={idx} className="rs-card p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="h-3.5 w-28 rounded rs-skeleton" />
            <div className="h-10 w-10 rounded-xl rs-skeleton" />
          </div>
          <div className="h-8 w-32 rounded-lg rs-skeleton" />
          <div className="h-3 w-24 rounded rs-skeleton" />
        </div>
      ))}
    </div>

    {/* Termômetro financeiro */}
    <div className="rs-card p-6 space-y-4">
      <div className="flex items-center justify-between">
        <div className="space-y-2">
          <div className="h-5 w-48 rounded-md rs-skeleton" />
          <div className="h-3.5 w-64 rounded rs-skeleton" />
        </div>
        <div className="h-8 w-20 rounded-lg rs-skeleton" />
      </div>
      <div className="h-3.5 w-full rounded-full rs-skeleton" />
      <div className="grid grid-cols-3 gap-3 pt-1">
        <div className="h-12 rounded-xl rs-skeleton" />
        <div className="h-12 rounded-xl rs-skeleton" />
        <div className="h-12 rounded-xl rs-skeleton" />
      </div>
    </div>

    {/* 2-column widgets */}
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
      {[0, 1].map((col) => (
        <div key={col} className="rs-card p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="h-5 w-44 rounded-md rs-skeleton" />
            <div className="h-6 w-20 rounded-lg rs-skeleton" />
          </div>
          <div className="space-y-3">
            {[0, 1, 2, 3].map((row) => (
              <div key={row} className="flex items-center justify-between gap-3 py-2 border-b border-[#EFEBF7] dark:border-[#2E2348] last:border-b-0">
                <div className="flex items-center gap-3 flex-1">
                  <div className="h-10 w-10 rounded-xl rs-skeleton shrink-0" />
                  <div className="space-y-1.5 flex-1">
                    <div className="h-4 w-40 rounded rs-skeleton" />
                    <div className="h-3 w-28 rounded rs-skeleton" />
                  </div>
                </div>
                <div className="h-7 w-20 rounded-lg rs-skeleton shrink-0" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  </div>
);

export const ClientsListSkeleton: React.FC = () => (
  <div className="space-y-5 pb-8" aria-busy="true" aria-label="Carregando clientes">
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="space-y-2">
        <div className="h-7 w-44 rounded-lg rs-skeleton" />
        <div className="h-4 w-64 rounded rs-skeleton" />
      </div>
      <div className="h-10 w-36 rounded-xl rs-skeleton" />
    </div>

    <div className="rs-card p-4 flex flex-col sm:flex-row gap-3">
      <div className="h-10 flex-1 rounded-xl rs-skeleton" />
      <div className="h-10 w-40 rounded-xl rs-skeleton" />
      <div className="h-10 w-36 rounded-xl rs-skeleton" />
    </div>

    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      {[0, 1, 2, 3, 4, 5].map((idx) => (
        <div key={idx} className="rs-card p-5 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="h-11 w-11 rounded-xl rs-skeleton shrink-0" />
              <div className="space-y-2">
                <div className="h-4 w-36 rounded rs-skeleton" />
                <div className="h-3 w-28 rounded rs-skeleton" />
              </div>
            </div>
            <div className="h-6 w-16 rounded-md rs-skeleton" />
          </div>
          <div className="space-y-2">
            <div className="h-3.5 w-full rounded rs-skeleton" />
            <div className="h-3.5 w-3/4 rounded rs-skeleton" />
          </div>
          <div className="pt-2 border-t border-[#EFEBF7] dark:border-[#2E2348] flex items-center justify-between gap-2">
            <div className="h-8 w-24 rounded-lg rs-skeleton" />
            <div className="flex gap-2">
              <div className="h-8 w-8 rounded-lg rs-skeleton" />
              <div className="h-8 w-8 rounded-lg rs-skeleton" />
            </div>
          </div>
        </div>
      ))}
    </div>
  </div>
);

export const RoutesSkeleton: React.FC = () => (
  <div className="space-y-5 pb-8" aria-busy="true" aria-label="Carregando rotas">
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="space-y-2">
        <div className="h-7 w-52 rounded-lg rs-skeleton" />
        <div className="h-4 w-64 rounded rs-skeleton" />
      </div>
      <div className="flex gap-2">
        <div className="h-10 w-32 rounded-xl rs-skeleton" />
        <div className="h-10 w-32 rounded-xl rs-skeleton" />
      </div>
    </div>

    <div className="flex gap-2 overflow-hidden">
      {[0, 1, 2, 3, 4, 5].map((idx) => (
        <div key={idx} className="h-10 w-24 rounded-xl rs-skeleton shrink-0" />
      ))}
    </div>

    <div className="space-y-3.5">
      {[0, 1, 2, 3].map((idx) => (
        <div key={idx} className="rs-card p-5 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="h-9 w-9 rounded-full rs-skeleton shrink-0" />
              <div className="space-y-1.5">
                <div className="h-4 w-44 rounded rs-skeleton" />
                <div className="h-3 w-56 rounded rs-skeleton" />
              </div>
            </div>
            <div className="h-8 w-24 rounded-lg rs-skeleton" />
          </div>
          <div className="flex gap-2 pt-2">
            <div className="h-9 flex-1 rounded-xl rs-skeleton" />
            <div className="h-9 flex-1 rounded-xl rs-skeleton" />
          </div>
        </div>
      ))}
    </div>
  </div>
);

export const ClientPortalSkeleton: React.FC = () => (
  <div className="max-w-4xl mx-auto space-y-6 pb-8" aria-busy="true" aria-label="Carregando portal do cliente">
    {/* Greeting banner skeleton */}
    <div className="rounded-2xl p-6 bg-gradient-to-r from-[#2E0B5C] via-[#4C1D95] to-[#6B21A8] border border-[#7C3AED]/40 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
      <div className="space-y-2.5">
        <div className="h-8 w-52 rounded-lg bg-white/20 animate-pulse" />
        <div className="h-4 w-64 rounded bg-white/15 animate-pulse" />
      </div>
      <div className="flex gap-2">
        <div className="h-9 w-28 rounded-xl bg-white/15 animate-pulse" />
        <div className="h-9 w-20 rounded-xl bg-white/15 animate-pulse" />
      </div>
    </div>

    {/* Pool Status Hero Card skeleton */}
    <div className="rs-card p-5 sm:p-6 grid grid-cols-1 md:grid-cols-12 gap-5 items-center">
      <div className="md:col-span-5 h-44 rounded-xl rs-skeleton" />
      <div className="md:col-span-7 space-y-4">
        <div className="space-y-2">
          <div className="h-5 w-48 rounded rs-skeleton" />
          <div className="h-3.5 w-64 rounded rs-skeleton" />
        </div>
        <div className="grid grid-cols-3 gap-2.5">
          <div className="h-16 rounded-xl rs-skeleton" />
          <div className="h-16 rounded-xl rs-skeleton" />
          <div className="h-16 rounded-xl rs-skeleton" />
        </div>
      </div>
    </div>

    {/* 3 summary cards */}
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
      {[0, 1, 2].map((idx) => (
        <div key={idx} className="rs-card p-5 flex items-center gap-4">
          <div className="h-12 w-12 rounded-full rs-skeleton shrink-0" />
          <div className="space-y-2 flex-1">
            <div className="h-3 w-28 rounded rs-skeleton" />
            <div className="h-6 w-32 rounded rs-skeleton" />
          </div>
        </div>
      ))}
    </div>

    {/* Visit history skeleton */}
    <div className="rs-card overflow-hidden">
      <div className="p-5 border-b border-[#EFEBF7] dark:border-[#2E2348] flex items-center justify-between">
        <div className="h-6 w-44 rounded rs-skeleton" />
        <div className="h-5 w-20 rounded rs-skeleton" />
      </div>
      <div className="p-5 space-y-4">
        {[0, 1].map((idx) => (
          <div key={idx} className="space-y-3 pb-4 border-b border-[#EFEBF7] dark:border-[#2E2348] last:border-b-0 last:pb-0">
            <div className="flex justify-between">
              <div className="h-4 w-40 rounded rs-skeleton" />
              <div className="h-4 w-32 rounded rs-skeleton" />
            </div>
            <div className="h-20 w-full rounded-xl rs-skeleton" />
          </div>
        ))}
      </div>
    </div>
  </div>
);

export const GenericPageSkeleton: React.FC<{ rows?: number }> = ({ rows = 5 }) => (
  <div className="space-y-5 pb-8" aria-busy="true" aria-label="Carregando conteúdo">
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="space-y-2">
        <div className="h-7 w-48 rounded-lg rs-skeleton" />
        <div className="h-4 w-64 rounded rs-skeleton" />
      </div>
      <div className="h-10 w-36 rounded-xl rs-skeleton" />
    </div>
    <div className="rs-card p-4 flex flex-col sm:flex-row gap-3">
      <div className="h-10 flex-1 rounded-xl rs-skeleton" />
      <div className="h-10 w-36 rounded-xl rs-skeleton" />
    </div>
    <div className="rs-card divide-y divide-[#EFEBF7] dark:divide-[#2E2348]">
      {Array.from({ length: rows }).map((_, idx) => (
        <div key={idx} className="p-4 sm:p-5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 flex-1">
            <div className="h-10 w-10 rounded-xl rs-skeleton shrink-0" />
            <div className="space-y-2 flex-1">
              <div className="h-4 w-48 rounded rs-skeleton" />
              <div className="h-3 w-32 rounded rs-skeleton" />
            </div>
          </div>
          <div className="h-8 w-24 rounded-lg rs-skeleton shrink-0" />
        </div>
      ))}
    </div>
  </div>
);
