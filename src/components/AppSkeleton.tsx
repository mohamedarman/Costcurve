import React from 'react';

export const AppShellSkeleton: React.FC = () => (
  <div className="min-h-screen w-full surface-page text-ink-primary flex flex-col font-sans">
    {/* Header skeleton */}
    <header className="h-14 border-b hairline-border surface-deep px-4 md:px-6 flex items-center justify-between gap-4">
      <div className="flex items-center gap-2.5">
        <div className="w-6 h-6 rounded-md bg-[var(--bg-raised)] animate-pulse" />
        <div className="w-24 h-4 rounded bg-[var(--bg-raised)] animate-pulse" />
      </div>
      <div className="flex items-center gap-2">
        <div className="w-16 h-8 rounded-lg bg-[var(--bg-raised)] animate-pulse" />
        <div className="w-24 h-8 rounded-lg bg-[var(--bg-raised)] animate-pulse" />
      </div>
    </header>

    <div className="flex-1 flex min-w-0 w-full">
      {/* Sidebar skeleton */}
      <aside className="hidden md:flex w-60 shrink-0 border-r hairline-border surface-deep p-4 flex-col gap-2">
        {Array.from({ length: 7 }).map((_, i) => (
          <div key={i} className="h-9 rounded-lg bg-[var(--bg-raised)]/70 animate-pulse" />
        ))}
      </aside>

      {/* Main dashboard skeleton */}
      <main className="flex-1 min-w-0 p-4 sm:p-6 lg:p-8 max-w-[1440px] mx-auto w-full">
        <ViewSkeleton />
      </main>
    </div>
  </div>
);

export const ViewSkeleton: React.FC = () => (
  <div className="space-y-6 pb-12 w-full min-w-0" aria-busy="true" aria-label="Loading view">
    <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
      <div className="space-y-2">
        <div className="w-36 h-3 rounded bg-[var(--bg-raised)] animate-pulse" />
        <div className="w-52 h-7 rounded bg-[var(--bg-raised)] animate-pulse" />
      </div>
      <div className="flex gap-2">
        <div className="w-28 h-9 rounded-lg bg-[var(--bg-raised)] animate-pulse" />
        <div className="w-28 h-9 rounded-lg bg-[var(--bg-raised)] animate-pulse" />
      </div>
    </div>

    <div className="p-6 rounded-xl surface-card space-y-4">
      <div className="w-48 h-3 rounded bg-[var(--bg-raised)] animate-pulse" />
      <div className="w-40 h-10 rounded bg-[var(--bg-raised)] animate-pulse" />
      <div className="w-full h-2 rounded bg-[var(--bg-raised)] animate-pulse" />
    </div>

    <div className="rounded-xl surface-card grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 sm:divide-x hairline-divide">
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="p-5 space-y-2.5">
          <div className="w-24 h-3 rounded bg-[var(--bg-raised)] animate-pulse" />
          <div className="w-32 h-7 rounded bg-[var(--bg-raised)] animate-pulse" />
          <div className="w-36 h-3 rounded bg-[var(--bg-raised)]/70 animate-pulse" />
        </div>
      ))}
    </div>

    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      <div className="lg:col-span-8 h-64 rounded-xl surface-card animate-pulse" />
      <div className="lg:col-span-4 h-64 rounded-xl surface-card animate-pulse" />
    </div>
  </div>
);

export const ChartSkeleton: React.FC = () => (
  <div className="relative h-[240px] flex items-end justify-between gap-3 pt-6 px-2" aria-busy="true">
    {[48, 72, 60, 88, 54, 76].map((h, i) => (
      <div key={i} className="flex-1 flex flex-col items-center gap-2">
        <div
          className="w-full max-w-[36px] rounded-t bg-[var(--bg-raised)] animate-pulse"
          style={{ height: `${h}%` }}
        />
        <div className="w-8 h-2.5 rounded bg-[var(--bg-raised)] animate-pulse" />
      </div>
    ))}
  </div>
);
