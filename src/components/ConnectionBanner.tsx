import React, { useEffect, useState } from 'react';
import { WifiOff, RefreshCw } from 'lucide-react';
import {
  FirestoreConnectionStatus,
  getConnectionStatus,
  subscribeConnectionStatus,
  testConnection,
} from '../firebase.ts';
import { retryFirestoreSync } from '../firestoreSync.ts';

interface ConnectionBannerProps {
  syncError?: string | null;
}

export const ConnectionBanner: React.FC<ConnectionBannerProps> = ({ syncError }) => {
  const [status, setStatus] = useState<FirestoreConnectionStatus>(getConnectionStatus);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    return subscribeConnectionStatus(setStatus);
  }, []);

  const isOfflineOrUnavailable = status.mode !== 'online' || Boolean(syncError);
  if (!isOfflineOrUnavailable) {
    return null;
  }

  const displayMessage =
    status.message ||
    syncError ||
    'Cloud sync is temporarily unavailable. Showing cached data.';

  const handleRetry = async () => {
    setRetrying(true);
    try {
      const ok = await testConnection();
      if (ok || (typeof navigator !== 'undefined' && navigator.onLine)) {
        retryFirestoreSync();
      }
    } finally {
      setTimeout(() => setRetrying(false), 600);
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="border-b hairline-border bg-[#f59e0b]/10 text-ink-primary px-4 sm:px-6 py-2 text-[12px] flex flex-wrap items-center justify-between gap-2"
    >
      <div className="flex items-center gap-2 min-w-0">
        <WifiOff className="w-3.5 h-3.5 text-[#f59e0b] shrink-0" strokeWidth={1.75} />
        <span className="text-ink-secondary leading-snug break-words">{displayMessage}</span>
      </div>
      <button
        type="button"
        onClick={handleRetry}
        disabled={retrying}
        className="h-7 px-2.5 btn-secondary rounded-md text-[12px] font-normal flex items-center gap-1.5 shrink-0 disabled:opacity-50"
      >
        <RefreshCw className={`w-3 h-3 ${retrying ? 'animate-spin' : ''}`} strokeWidth={1.75} />
        <span>{retrying ? 'Retrying...' : 'Retry'}</span>
      </button>
    </div>
  );
};
