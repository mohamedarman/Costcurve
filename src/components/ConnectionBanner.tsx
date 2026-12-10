import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  RefreshCw,
  WifiOff,
  AlertCircle,
  LogIn,
} from 'lucide-react';
import {
  CloudSyncState,
  FirestoreConnectionStatus,
  getConnectionStatus,
  subscribeConnectionStatus,
} from '../firebase.ts';
import { performManualCloudRetry } from '../firestoreSync.ts';

interface ConnectionBannerProps {
  syncError?: string | null;
  onReauthenticate?: () => void;
}

function formatSyncTime(iso: string | null): string {
  if (!iso) return '';
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

export const ConnectionBanner: React.FC<ConnectionBannerProps> = ({
  syncError,
  onReauthenticate,
}) => {
  const [status, setStatus] = useState<FirestoreConnectionStatus>(getConnectionStatus);
  const [manualRetrying, setManualRetrying] = useState(false);

  useEffect(() => {
    return subscribeConnectionStatus(setStatus);
  }, []);

  // Determine the true active state — NEVER show "Synced" unless server confirmation exists
  let effectiveState: CloudSyncState = status.state;
  if (effectiveState === 'synced' && !status.lastSyncedAt) {
    effectiveState = status.navigatorOnline ? 'syncing' : 'offline';
  }
  if (effectiveState === 'synced' && syncError) {
    effectiveState = 'sync_failed';
  }

  const handleRetry = async () => {
    if (status.requiresReload && typeof window !== 'undefined') {
      window.location.reload();
      return;
    }
    if (manualRetrying) return;
    setManualRetrying(true);
    try {
      await performManualCloudRetry();
    } finally {
      setManualRetrying(false);
    }
  };

  // State 1: Synced (only after real server acknowledgement)
  if (effectiveState === 'synced') {
    const syncedTime = formatSyncTime(status.lastSyncedAt);
    return (
      <div
        role="status"
        aria-live="polite"
        className="border-b hairline-border bg-emerald-500/[0.06] text-ink-primary px-4 sm:px-6 py-1.5 text-[12px] flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2 min-w-0">
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" strokeWidth={1.75} />
          <span className="font-medium text-emerald-600 dark:text-emerald-400 shrink-0">
            Synced
          </span>
          <span className="text-ink-muted truncate">
            {syncedTime ? `Cloud backup up to date · ${syncedTime}` : 'Cloud backup up to date'}
          </span>
        </div>
        <button
          type="button"
          onClick={handleRetry}
          disabled={manualRetrying}
          title="Verify cloud sync"
          className="h-6 px-2 text-[11px] text-ink-muted hover:text-ink-primary rounded flex items-center gap-1 transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${manualRetrying ? 'animate-spin' : ''}`} strokeWidth={1.75} />
          <span>Sync now</span>
        </button>
      </div>
    );
  }

  // State 2: Syncing
  if (effectiveState === 'syncing') {
    const detail =
      status.pendingWritesCount > 0
        ? `Uploading ${status.pendingWritesCount} pending ${
            status.pendingWritesCount === 1 ? 'change' : 'changes'
          } to Cloud Firestore...`
        : status.message || 'Synchronizing your records with Cloud Firestore...';

    return (
      <div
        role="status"
        aria-live="polite"
        className="border-b hairline-border bg-sky-500/[0.08] text-ink-primary px-4 sm:px-6 py-2 text-[12px] flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2 min-w-0">
          <RefreshCw className="w-3.5 h-3.5 text-sky-500 animate-spin shrink-0" strokeWidth={1.75} />
          <span className="font-medium text-sky-600 dark:text-sky-400 shrink-0">Syncing</span>
          <span className="text-ink-secondary leading-snug break-words">{detail}</span>
        </div>
      </div>
    );
  }

  // State 3: Offline
  if (effectiveState === 'offline') {
    const detail =
      status.message ||
      'No internet connection. Showing cached data — changes will sync automatically when you reconnect.';

    return (
      <div
        role="status"
        aria-live="polite"
        className="border-b hairline-border bg-amber-500/10 text-ink-primary px-4 sm:px-6 py-2 text-[12px] flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2 min-w-0">
          <WifiOff className="w-3.5 h-3.5 text-amber-500 shrink-0" strokeWidth={1.75} />
          <span className="font-medium text-amber-600 dark:text-amber-400 shrink-0">Offline</span>
          <span className="text-ink-secondary leading-snug break-words">{detail}</span>
        </div>
        <button
          type="button"
          onClick={handleRetry}
          disabled={manualRetrying}
          className="h-7 px-2.5 btn-secondary rounded-md text-[12px] font-normal flex items-center gap-1.5 shrink-0 disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${manualRetrying ? 'animate-spin' : ''}`} strokeWidth={1.75} />
          <span>{manualRetrying ? 'Checking...' : 'Retry'}</span>
        </button>
      </div>
    );
  }

  // State 4: Retrying (automatic backoff in progress)
  if (effectiveState === 'retrying') {
    const detail =
      status.message ||
      (status.retryAttempt > 0
        ? `Reconnecting to Cloud Firestore (attempt ${status.retryAttempt})...`
        : 'Reconnecting to Cloud Firestore automatically...');

    return (
      <div
        role="status"
        aria-live="polite"
        className="border-b hairline-border bg-amber-500/10 text-ink-primary px-4 sm:px-6 py-2 text-[12px] flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2 min-w-0">
          <RefreshCw className="w-3.5 h-3.5 text-amber-500 animate-spin shrink-0" strokeWidth={1.75} />
          <span className="font-medium text-amber-600 dark:text-amber-400 shrink-0">Retrying</span>
          <span className="text-ink-secondary leading-snug break-words">{detail}</span>
        </div>
        <button
          type="button"
          onClick={handleRetry}
          disabled={manualRetrying}
          className="h-7 px-2.5 btn-secondary rounded-md text-[12px] font-normal flex items-center gap-1.5 shrink-0 disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${manualRetrying ? 'animate-spin' : ''}`} strokeWidth={1.75} />
          <span>{manualRetrying ? 'Retrying...' : 'Retry now'}</span>
        </button>
      </div>
    );
  }

  // State 5: Sync failed (real backend failure, expired session, or SDK internal assertion)
  const errorDetail =
    status.message ||
    syncError ||
    'Cloud synchronization failed. Your local changes are preserved — click Retry to reconnect.';

  return (
    <div
      role="alert"
      aria-live="assertive"
      className="border-b hairline-border bg-rose-500/10 text-ink-primary px-4 sm:px-6 py-2 text-[12px] flex flex-wrap items-center justify-between gap-2"
    >
      <div className="flex items-center gap-2 min-w-0">
        <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" strokeWidth={1.75} />
        <span className="font-medium text-rose-600 dark:text-rose-400 shrink-0">Sync failed</span>
        <span className="text-ink-secondary leading-snug break-words">{errorDetail}</span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {status.requiresReauth && onReauthenticate && (
          <button
            type="button"
            onClick={onReauthenticate}
            className="h-7 px-2.5 btn-secondary rounded-md text-[12px] font-normal flex items-center gap-1.5"
          >
            <LogIn className="w-3 h-3" strokeWidth={1.75} />
            <span>Sign in again</span>
          </button>
        )}
        <button
          type="button"
          onClick={handleRetry}
          disabled={manualRetrying}
          className="h-7 px-2.5 btn-secondary rounded-md text-[12px] font-normal flex items-center gap-1.5 disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${manualRetrying ? 'animate-spin' : ''}`} strokeWidth={1.75} />
          <span>
            {status.requiresReload ? 'Reload & Sync' : manualRetrying ? 'Retrying...' : 'Retry'}
          </span>
        </button>
      </div>
    </div>
  );
};
