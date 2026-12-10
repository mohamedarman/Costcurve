import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  getRedirectResult,
  Auth,
  User as FirebaseUser,
} from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  waitForPendingWrites,
  terminate,
  doc,
  getDocFromServer,
  Timestamp,
  Firestore,
} from 'firebase/firestore';

const env = typeof import.meta !== 'undefined' ? (import.meta as any).env || {} : {};

// Optional local-only config file (gitignored in .gitignore) for local development.
// Production deployments (e.g. GitHub Pages) inject configuration via VITE_FIREBASE_* env vars.
const localConfigModules =
  typeof import.meta !== 'undefined' && typeof (import.meta as any).glob === 'function'
    ? (import.meta as any).glob('../firebase-applet-config.json', { eager: true })
    : {};
const rawLocalConfig: Record<string, any> =
  (Object.values(localConfigModules)[0] as any)?.default ||
  (Object.values(localConfigModules)[0] as any) ||
  {};

// Non-secret database resource name for the existing provisioned project (quaint-rite-rn50x),
// whose Cloud Firestore instance uses a named database rather than "(default)".
const KNOWN_PROJECT_NAMED_DATABASES: Record<string, string> = {
  'quaint-rite-rn50x': 'ai-studio-pennywisestudent-cccf9e65-15d8-4920-9bb8-91308706b858',
};

function isValidFirebaseApiKey(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  return (
    trimmed.startsWith('AIza') &&
    trimmed.length >= 35 &&
    !trimmed.includes('Dummy') &&
    !trimmed.includes('your_firebase')
  );
}

function isValidProjectValue(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  return (
    trimmed.length >= 4 &&
    !trimmed.includes('your-project-id') &&
    !trimmed.includes('000000000000')
  );
}

/**
 * Resolves the Cloud Firestore Database ID:
 * 1. Explicit VITE_FIREBASE_FIRESTORE_DATABASE_ID (if set and not "(default)").
 * 2. Local firebase-applet-config.json firestoreDatabaseId (if set and not "(default)").
 * 3. Known provisioned named database for projects that do not use "(default)".
 * 4. Otherwise undefined -> standard "(default)" Firestore database.
 */
export function resolveFirestoreDatabaseId(
  projectId: string,
  envDatabaseId?: string,
  localDatabaseId?: string
): string | undefined {
  const cleanEnv = (envDatabaseId || '').trim();
  if (cleanEnv && cleanEnv !== '(default)') {
    return cleanEnv;
  }
  const cleanLocal = (localDatabaseId || '').trim();
  if (cleanLocal && cleanLocal !== '(default)') {
    return cleanLocal;
  }
  const cleanProject = (projectId || '').trim();
  if (cleanProject && KNOWN_PROJECT_NAMED_DATABASES[cleanProject]) {
    return KNOWN_PROJECT_NAMED_DATABASES[cleanProject];
  }
  return undefined;
}

const activeProjectId = isValidProjectValue(env.VITE_FIREBASE_PROJECT_ID)
  ? env.VITE_FIREBASE_PROJECT_ID.trim()
  : isValidProjectValue(rawLocalConfig.projectId)
  ? rawLocalConfig.projectId.trim()
  : '';

const activeApiKey = isValidFirebaseApiKey(env.VITE_FIREBASE_API_KEY)
  ? env.VITE_FIREBASE_API_KEY.trim()
  : isValidFirebaseApiKey(rawLocalConfig.apiKey)
  ? rawLocalConfig.apiKey.trim()
  : '';

export const resolvedDatabaseId: string | undefined = resolveFirestoreDatabaseId(
  activeProjectId,
  env.VITE_FIREBASE_FIRESTORE_DATABASE_ID,
  typeof rawLocalConfig.firestoreDatabaseId === 'string'
    ? rawLocalConfig.firestoreDatabaseId
    : ''
);

export const isFirebaseConfigured: boolean = Boolean(activeApiKey && activeProjectId);

export const firebaseConfig = {
  apiKey: activeApiKey,
  authDomain: isValidProjectValue(env.VITE_FIREBASE_AUTH_DOMAIN)
    ? env.VITE_FIREBASE_AUTH_DOMAIN.trim()
    : isValidProjectValue(rawLocalConfig.authDomain)
    ? rawLocalConfig.authDomain.trim()
    : activeProjectId
    ? `${activeProjectId}.firebaseapp.com`
    : '',
  projectId: activeProjectId,
  storageBucket: isValidProjectValue(env.VITE_FIREBASE_STORAGE_BUCKET)
    ? env.VITE_FIREBASE_STORAGE_BUCKET.trim()
    : isValidProjectValue(rawLocalConfig.storageBucket)
    ? rawLocalConfig.storageBucket.trim()
    : activeProjectId
    ? `${activeProjectId}.firebasestorage.app`
    : '',
  messagingSenderId: isValidProjectValue(env.VITE_FIREBASE_MESSAGING_SENDER_ID)
    ? env.VITE_FIREBASE_MESSAGING_SENDER_ID.trim()
    : isValidProjectValue(rawLocalConfig.messagingSenderId)
    ? rawLocalConfig.messagingSenderId.trim()
    : '',
  appId: isValidProjectValue(env.VITE_FIREBASE_APP_ID)
    ? env.VITE_FIREBASE_APP_ID.trim()
    : isValidProjectValue(rawLocalConfig.appId)
    ? rawLocalConfig.appId.trim()
    : '',
  firestoreDatabaseId: resolvedDatabaseId || '(default)',
};

export const OWNER_ADMIN_EMAIL = (
  env.VITE_OWNER_ADMIN_EMAIL || 'costcurveexpensetracker@gmail.com'
).toLowerCase();

export const BOOTSTRAPPED_ADMIN_EMAILS = new Set([
  OWNER_ADMIN_EMAIL,
  'costcurveexpensetracker@gmail.com',
  'mohamedarman536@gmail.com',
]);

let appInstance: FirebaseApp | null = null;
let dbInstance: Firestore | null = null;
let authInstance: Auth | null = null;

function createFirestoreInstance(app: FirebaseApp): Firestore {
  const canUseIndexedDb = typeof window !== 'undefined' && typeof indexedDB !== 'undefined';

  if (canUseIndexedDb) {
    try {
      return initializeFirestore(
        app,
        {
          experimentalAutoDetectLongPolling: true,
          localCache: persistentLocalCache({
            tabManager: persistentMultipleTabManager(),
          }),
        },
        resolvedDatabaseId
      );
    } catch {
      // Fall through if IndexedDB is blocked (private browsing) or already initialized
    }
  }

  try {
    return initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: memoryLocalCache(),
      },
      resolvedDatabaseId
    );
  } catch {
    return resolvedDatabaseId ? getFirestore(app, resolvedDatabaseId) : getFirestore(app);
  }
}

if (isFirebaseConfigured) {
  // Guarantee a strict singleton FirebaseApp instance across module reloads
  appInstance = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
  dbInstance = createFirestoreInstance(appInstance);
  authInstance = getAuth(appInstance);
}

// Export live ES module binding for `db` so non-destructive client recovery updates all consumers seamlessly
export let db = dbInstance as Firestore;
export const auth = authInstance as Auth;
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function getDb(): Firestore {
  return dbInstance as Firestore;
}

export { getRedirectResult };

// --- Fatal Firestore SDK Internal Assertion Guard (ID: ca9 / ID: b815) ---

const MAX_IN_PLACE_CLIENT_RECOVERIES = 1;
let firestoreClientFaulted = false;
let clientRecoveryCount = 0;
let recoveryInFlight: Promise<boolean> | null = null;
const internalAssertionHooks = new Set<(error: unknown) => void>();

export function isFirestoreInternalAssertionError(error: unknown): boolean {
  const msg =
    error instanceof Error
      ? `${error.name} ${error.message} ${error.stack || ''}`
      : typeof error === 'object' && error !== null && 'message' in error
      ? String((error as any).message || '')
      : String(error || '');
  return (
    msg.includes('INTERNAL ASSERTION FAILED') ||
    msg.includes('Unexpected state (ID: ca9)') ||
    msg.includes('Unexpected state (ID: b815)') ||
    /\(ID:\s*(ca9|b815)\)/i.test(msg)
  );
}

export function isFirestoreClientFaulted(): boolean {
  return firestoreClientFaulted;
}

export function registerInternalAssertionHook(hook: (error: unknown) => void): () => void {
  internalAssertionHooks.add(hook);
  return () => {
    internalAssertionHooks.delete(hook);
  };
}

export function resetClientFaultTrackingForTests(): void {
  firestoreClientFaulted = false;
  clientRecoveryCount = 0;
  recoveryInFlight = null;
}

export function markFirestoreClientFaulted(error: unknown): void {
  const alreadyFaulted = firestoreClientFaulted;
  firestoreClientFaulted = true;
  isFirestoreReachable = false;

  const exhausted = clientRecoveryCount >= MAX_IN_PLACE_CLIENT_RECOVERIES;
  updateConnectionStatus({
    state: 'sync_failed',
    navigatorOnline: isNavigatorOnline(),
    fromCache: true,
    nextRetryInMs: null,
    lastErrorCode: 'internal-assertion',
    requiresReauth: false,
    requiresReload: exhausted,
    message: exhausted
      ? 'Cloud sync needs a fresh connection. Reload the page to resume syncing safely — your saved data is intact.'
      : 'Cloud sync encountered an internal SDK state error. Click Retry to reset the connection safely.',
  });

  if (!alreadyFaulted) {
    internalAssertionHooks.forEach((fn) => {
      try {
        fn(error);
      } catch {
        // Ignore subscriber hook errors
      }
    });
  }
}

/**
 * Safely recovers from a faulted Firestore SDK AsyncQueue (ID: ca9 -> ID: b815)
 * WITHOUT clearing IndexedDB persistence or deleting any user data.
 * Terminates the broken in-memory client service registration and instantiates
 * a clean Firestore client attached to the same preserved IndexedDB cache.
 */
export async function recoverFirestoreClient(): Promise<boolean> {
  if (!isFirebaseConfigured || !appInstance) {
    return false;
  }
  if (recoveryInFlight) {
    return recoveryInFlight;
  }
  if (clientRecoveryCount >= MAX_IN_PLACE_CLIENT_RECOVERIES) {
    updateConnectionStatus({
      state: 'sync_failed',
      requiresReload: true,
      lastErrorCode: 'internal-assertion',
      message:
        'Cloud sync needs a fresh page session to reset safely. Click Reload & Sync — your data is preserved.',
    });
    return false;
  }

  clientRecoveryCount += 1;
  const promise = (async (): Promise<boolean> => {
    const oldDb = dbInstance;
    if (oldDb) {
      try {
        // terminate() removes the service registration synchronously before awaiting _delete()
        await Promise.race([
          terminate(oldDb),
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
      } catch {
        // Expected if old AsyncQueue already failed with b815; service instance is already unregistered
      }
    }

    // Yield a macrotask so any stray callbacks from the dead client drain cleanly
    await new Promise<void>((resolve) => setTimeout(resolve, 80));

    try {
      const freshDb = createFirestoreInstance(appInstance!);
      dbInstance = freshDb;
      db = freshDb;
      firestoreClientFaulted = false;
      return true;
    } catch (err) {
      console.error('Unable to recreate Firestore client after internal assertion:', err);
      firestoreClientFaulted = true;
      updateConnectionStatus({
        state: 'sync_failed',
        requiresReload: true,
        lastErrorCode: 'internal-assertion',
        message:
          'Unable to reset the cloud sync client in place. Click Reload & Sync — all saved data is preserved.',
      });
      return false;
    }
  })();

  recoveryInFlight = promise;
  try {
    return await promise;
  } finally {
    recoveryInFlight = null;
  }
}

// --- 5-State Cloud Synchronization Status Machine ---

export type CloudSyncState = 'synced' | 'syncing' | 'offline' | 'retrying' | 'sync_failed';

export interface FirestoreConnectionStatus {
  state: CloudSyncState;
  navigatorOnline: boolean;
  fromCache: boolean;
  hasPendingWrites: boolean;
  pendingWritesCount: number;
  retryAttempt: number;
  nextRetryInMs: number | null;
  lastSyncedAt: string | null;
  message: string | null;
  lastErrorCode: string | null;
  requiresReauth: boolean;
  requiresReload: boolean;
}

export function isNavigatorOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

const initialOnline = isNavigatorOnline();
let connectionStatus: FirestoreConnectionStatus = {
  state: initialOnline ? 'syncing' : 'offline',
  navigatorOnline: initialOnline,
  fromCache: false,
  hasPendingWrites: false,
  pendingWritesCount: 0,
  retryAttempt: 0,
  nextRetryInMs: null,
  lastSyncedAt: null,
  message: initialOnline
    ? 'Connecting to Cloud Firestore...'
    : 'You are offline. Changes will be saved locally and synced when you reconnect.',
  lastErrorCode: null,
  requiresReauth: false,
  requiresReload: false,
};

const connectionListeners = new Set<(status: FirestoreConnectionStatus) => void>();

export function updateConnectionStatus(partial: Partial<FirestoreConnectionStatus>): void {
  const next: FirestoreConnectionStatus = { ...connectionStatus, ...partial };
  if (
    next.state === connectionStatus.state &&
    next.navigatorOnline === connectionStatus.navigatorOnline &&
    next.fromCache === connectionStatus.fromCache &&
    next.hasPendingWrites === connectionStatus.hasPendingWrites &&
    next.pendingWritesCount === connectionStatus.pendingWritesCount &&
    next.retryAttempt === connectionStatus.retryAttempt &&
    next.nextRetryInMs === connectionStatus.nextRetryInMs &&
    next.lastSyncedAt === connectionStatus.lastSyncedAt &&
    next.message === connectionStatus.message &&
    next.lastErrorCode === connectionStatus.lastErrorCode &&
    next.requiresReauth === connectionStatus.requiresReauth &&
    next.requiresReload === connectionStatus.requiresReload
  ) {
    return;
  }
  connectionStatus = next;
  connectionListeners.forEach((cb) => {
    try {
      cb(connectionStatus);
    } catch {
      // Ignore subscriber errors
    }
  });
}

export function resetConnectionStatus(): void {
  const navOnline = isNavigatorOnline();
  updateConnectionStatus({
    state: navOnline ? 'syncing' : 'offline',
    navigatorOnline: navOnline,
    fromCache: false,
    hasPendingWrites: false,
    pendingWritesCount: 0,
    retryAttempt: 0,
    nextRetryInMs: null,
    lastSyncedAt: null,
    message: navOnline
      ? 'Connecting to Cloud Firestore...'
      : 'You are offline. Changes will be saved locally and synced when you reconnect.',
    lastErrorCode: null,
    requiresReauth: false,
    requiresReload: false,
  });
}

export function getConnectionStatus(): FirestoreConnectionStatus {
  return connectionStatus;
}

export function subscribeConnectionStatus(
  listener: (status: FirestoreConnectionStatus) => void
): () => void {
  connectionListeners.add(listener);
  listener(connectionStatus);
  return () => {
    connectionListeners.delete(listener);
  };
}

export function beginPendingWrite(): void {
  const navOnline = isNavigatorOnline();
  const nextCount = connectionStatus.pendingWritesCount + 1;
  updateConnectionStatus({
    pendingWritesCount: nextCount,
    hasPendingWrites: true,
    state: navOnline ? 'syncing' : 'offline',
    message: navOnline
      ? 'Syncing changes to Cloud Firestore...'
      : 'Saved offline. Will upload automatically when internet reconnects.',
  });
}

export function completePendingWrite(succeeded: boolean, error?: unknown): void {
  const navOnline = isNavigatorOnline();
  const nextCount = Math.max(0, connectionStatus.pendingWritesCount - 1);

  if (succeeded) {
    if (nextCount === 0 && navOnline && connectionStatus.state !== 'sync_failed') {
      isFirestoreReachable = true;
      updateConnectionStatus({
        pendingWritesCount: 0,
        hasPendingWrites: false,
        state: 'synced',
        fromCache: false,
        retryAttempt: 0,
        nextRetryInMs: null,
        lastSyncedAt: new Date().toISOString(),
        message: 'All changes synced with Cloud Firestore.',
        lastErrorCode: null,
        requiresReauth: false,
        requiresReload: false,
      });
    } else {
      updateConnectionStatus({
        pendingWritesCount: nextCount,
        hasPendingWrites: nextCount > 0,
      });
    }
    return;
  }

  updateConnectionStatus({
    pendingWritesCount: nextCount,
    hasPendingWrites: nextCount > 0,
  });
  if (error) {
    reportFirestoreErrorState(error);
  }
}

export function reportFirestoreSnapshotState(fromCache: boolean, hasPendingWrites = false): void {
  if (firestoreClientFaulted) {
    return;
  }
  const navOnline = isNavigatorOnline();
  if (!navOnline) {
    updateConnectionStatus({
      state: 'offline',
      navigatorOnline: false,
      fromCache: true,
      hasPendingWrites: hasPendingWrites || connectionStatus.pendingWritesCount > 0,
      message: 'Offline — showing cached data. Changes will sync when internet returns.',
    });
    return;
  }

  if (!fromCache && !hasPendingWrites && connectionStatus.pendingWritesCount === 0) {
    isFirestoreReachable = true;
    updateConnectionStatus({
      state: 'synced',
      navigatorOnline: true,
      fromCache: false,
      hasPendingWrites: false,
      retryAttempt: 0,
      nextRetryInMs: null,
      lastSyncedAt: new Date().toISOString(),
      message: 'Cloud data synced.',
      lastErrorCode: null,
      requiresReauth: false,
      requiresReload: false,
    });
  } else if (hasPendingWrites || connectionStatus.pendingWritesCount > 0) {
    updateConnectionStatus({
      state: 'syncing',
      navigatorOnline: true,
      fromCache,
      hasPendingWrites: true,
      message: 'Uploading pending changes to Cloud Firestore...',
    });
  } else if (fromCache && connectionStatus.state !== 'retrying' && connectionStatus.state !== 'sync_failed') {
    updateConnectionStatus({
      state: 'syncing',
      navigatorOnline: true,
      fromCache: true,
      message: 'Showing cached data while syncing with Cloud Firestore...',
    });
  }
}

export interface ErrorDiagnosis {
  state: CloudSyncState;
  code: string;
  message: string;
  retryable: boolean;
  requiresReauth: boolean;
  requiresReload: boolean;
  isInternalAssertion: boolean;
}

export function diagnoseFirestoreError(error: unknown): ErrorDiagnosis {
  if (isFirestoreInternalAssertionError(error)) {
    const exhausted = clientRecoveryCount >= MAX_IN_PLACE_CLIENT_RECOVERIES;
    return {
      state: 'sync_failed',
      code: 'internal-assertion',
      message: exhausted
        ? 'Cloud sync needs a fresh connection. Click Reload & Sync — your saved data is safe.'
        : 'Cloud sync encountered an internal SDK state conflict. Click Retry to reset the connection safely.',
      retryable: false,
      requiresReauth: false,
      requiresReload: exhausted,
      isInternalAssertion: true,
    };
  }

  const navOnline = isNavigatorOnline();
  const code = getFirestoreErrorCode(error);
  const rawMessage = error instanceof Error ? error.message : String(error || '');

  if (!navOnline) {
    return {
      state: 'offline',
      code: 'offline',
      message: 'Offline — no internet connection. Showing cached data until reconnected.',
      retryable: true,
      requiresReauth: false,
      requiresReload: false,
      isInternalAssertion: false,
    };
  }

  if (isAuthSessionError(error)) {
    return {
      state: 'sync_failed',
      code: code || 'unauthenticated',
      message: 'Your sign-in session expired. Click Retry or sign in again to resume cloud sync.',
      retryable: false,
      requiresReauth: true,
      requiresReload: false,
      isInternalAssertion: false,
    };
  }

  if (
    code === 'not-found' ||
    rawMessage.includes('does not exist for project') ||
    (rawMessage.includes('database') && rawMessage.includes('not exist'))
  ) {
    return {
      state: 'sync_failed',
      code: 'not-found',
      message: `Cloud Firestore database "${firebaseConfig.firestoreDatabaseId}" was not found on project "${firebaseConfig.projectId}". Verify VITE_FIREBASE_FIRESTORE_DATABASE_ID.`,
      retryable: false,
      requiresReauth: false,
      requiresReload: false,
      isInternalAssertion: false,
    };
  }

  if (code === 'permission-denied') {
    return {
      state: 'sync_failed',
      code: 'permission-denied',
      message: 'Cloud sync was denied by Firestore security rules. Click Retry to refresh your session or sign in again.',
      retryable: false,
      requiresReauth: true,
      requiresReload: false,
      isInternalAssertion: false,
    };
  }

  if (isTransientFirestoreError(error)) {
    return {
      state: 'retrying',
      code: code || 'unavailable',
      message: 'Unable to reach Cloud Firestore right now. Retrying automatically...',
      retryable: true,
      requiresReauth: false,
      requiresReload: false,
      isInternalAssertion: false,
    };
  }

  return {
    state: 'sync_failed',
    code: code || 'unknown',
    message: formatFriendlyFirestoreError(error, 'Cloud synchronization failed. Click Retry to try again.'),
    retryable: true,
    requiresReauth: false,
    requiresReload: false,
    isInternalAssertion: false,
  };
}

export function reportFirestoreErrorState(error: unknown): ErrorDiagnosis {
  const diagnosis = diagnoseFirestoreError(error);
  if (diagnosis.isInternalAssertion) {
    markFirestoreClientFaulted(error);
    return diagnosis;
  }
  if (diagnosis.state !== 'synced') {
    if (diagnosis.code === 'unavailable' || diagnosis.code === 'not-found' || diagnosis.code === 'offline') {
      isFirestoreReachable = false;
    }
    updateConnectionStatus({
      state: diagnosis.state,
      navigatorOnline: isNavigatorOnline(),
      fromCache: true,
      message: diagnosis.message,
      lastErrorCode: diagnosis.code,
      requiresReauth: diagnosis.requiresReauth,
      requiresReload: diagnosis.requiresReload,
    });
  }
  return diagnosis;
}

// Browser online/offline event callbacks registered by firestoreSync
const reconnectHooks = new Set<() => void>();

export function registerReconnectHook(hook: () => void): () => void {
  reconnectHooks.add(hook);
  return () => {
    reconnectHooks.delete(hook);
  };
}

if (typeof window !== 'undefined') {
  // Note: Do NOT call enableNetwork() here — Firestore's internal OnlineStateTracker
  // already listens to window 'online'/'offline'. Calling enableNetwork() concurrently
  // triggers overlapping AsyncQueue network transitions & WatchStream ca9 races.
  window.addEventListener('online', () => {
    if (firestoreClientFaulted) {
      return;
    }
    updateConnectionStatus({
      state: 'syncing',
      navigatorOnline: true,
      message: 'Internet restored — syncing pending changes with Cloud Firestore...',
      lastErrorCode: null,
    });
    reconnectHooks.forEach((fn) => {
      try {
        fn();
      } catch {}
    });
  });

  window.addEventListener('offline', () => {
    updateConnectionStatus({
      state: 'offline',
      navigatorOnline: false,
      fromCache: true,
      nextRetryInMs: null,
      message: 'Offline — no internet connection. Showing cached data until reconnected.',
      lastErrorCode: 'offline',
    });
  });

  // Intercept any background AsyncQueue internal assertion (ID: ca9 / ID: b815)
  // so we halt retry floods immediately and trigger clean non-destructive recovery.
  window.addEventListener('unhandledrejection', (event) => {
    if (isFirestoreInternalAssertionError(event.reason)) {
      markFirestoreClientFaulted(event.reason);
    }
  });

  window.addEventListener('error', (event) => {
    if (isFirestoreInternalAssertionError(event.error || event.message)) {
      markFirestoreClientFaulted(event.error || new Error(event.message));
    }
  });
}

/**
 * Awaits Firebase Auth state resolution and ensures the current user's ID token
 * is ready before any Firestore document request is issued.
 */
export async function waitForAuthUser(): Promise<FirebaseUser | null> {
  if (!isFirebaseConfigured || !authInstance) {
    return null;
  }
  if (typeof (authInstance as any).authStateReady === 'function') {
    await (authInstance as any).authStateReady();
  } else {
    await new Promise<void>((resolve) => {
      const unsub = onAuthStateChanged(authInstance!, () => {
        unsub();
        resolve();
      });
    });
  }
  const current = authInstance.currentUser;
  if (current) {
    try {
      await current.getIdToken();
    } catch {
      // Ignore token pre-fetch errors
    }
  }
  return authInstance.currentUser;
}

/**
 * Refreshes the authenticated user's Firebase ID token and reports whether
 * re-authentication is required.
 */
export async function refreshAuthSession(
  fbUser?: FirebaseUser | null,
  forceRefresh = true
): Promise<{ ok: boolean; requiresReauth: boolean; error?: string }> {
  const target = fbUser ?? authInstance?.currentUser;
  if (!target) {
    return {
      ok: false,
      requiresReauth: true,
      error: 'No active cloud session. Please sign in to synchronize.',
    };
  }
  try {
    await target.getIdToken(forceRefresh);
    return { ok: true, requiresReauth: false };
  } catch (err: any) {
    const code = String(err?.code || '');
    const requiresReauth =
      code === 'auth/user-token-expired' ||
      code === 'auth/invalid-user-token' ||
      code === 'auth/user-disabled' ||
      code === 'auth/user-not-found' ||
      code === 'auth/requires-recent-login';
    return {
      ok: false,
      requiresReauth,
      error: requiresReauth
        ? 'Your authentication session expired. Please sign in again.'
        : err?.message || 'Unable to refresh authentication token.',
    };
  }
}

export let isFirestoreReachable = false;

export interface ConnectivityCheckResult {
  ok: boolean;
  state: CloudSyncState;
  message: string;
  code: string | null;
  requiresReauth: boolean;
  requiresReload: boolean;
}

// Single-flight guard so concurrent connectivity probes can never collide on WatchStream/getDocFromServer
let connectivityProbeInFlight: Promise<ConnectivityCheckResult> | null = null;

/**
 * Flushes locally queued offline writes when online without tearing down WatchStream targets.
 */
export async function flushPendingCloudWrites(timeoutMs = 5000): Promise<boolean> {
  if (!isFirebaseConfigured || !dbInstance || firestoreClientFaulted || !isNavigatorOnline()) {
    return false;
  }
  try {
    await Promise.race([
      waitForPendingWrites(dbInstance),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('deadline-exceeded: Pending write flush timed out.')), timeoutMs)
      ),
    ]);
    return true;
  } catch (error) {
    if (isFirestoreInternalAssertionError(error)) {
      markFirestoreClientFaulted(error);
    }
    return false;
  }
}

/**
 * Genuine single-flight Cloud Firestore connectivity & auth verification.
 * Performs a real server round-trip (getDocFromServer) and flushes pending writes
 * WITHOUT calling redundant enableNetwork() or competing with cold-start listeners.
 */
export async function verifyCloudConnectivity(
  uid?: string | null,
  options: { forceTokenRefresh?: boolean; timeoutMs?: number } = {}
): Promise<ConnectivityCheckResult> {
  if (connectivityProbeInFlight) {
    return connectivityProbeInFlight;
  }

  const runProbe = async (): Promise<ConnectivityCheckResult> => {
    if (!isFirebaseConfigured || !dbInstance) {
      return {
        ok: false,
        state: 'sync_failed',
        message: 'Cloud Firestore is not configured for this environment.',
        code: 'not-configured',
        requiresReauth: false,
        requiresReload: false,
      };
    }

    if (firestoreClientFaulted) {
      const recovered = await recoverFirestoreClient();
      if (!recovered || !dbInstance) {
        return {
          ok: false,
          state: 'sync_failed',
          message:
            'Cloud sync needs a fresh page session to reset safely. Click Reload & Sync — your data is preserved.',
          code: 'internal-assertion',
          requiresReauth: false,
          requiresReload: true,
        };
      }
    }

    if (!isNavigatorOnline()) {
      const msg = 'Offline — no internet connection. Reconnect to sync with Cloud Firestore.';
      updateConnectionStatus({
        state: 'offline',
        navigatorOnline: false,
        fromCache: true,
        message: msg,
        lastErrorCode: 'offline',
      });
      return {
        ok: false,
        state: 'offline',
        message: msg,
        code: 'offline',
        requiresReauth: false,
        requiresReload: false,
      };
    }

    const currentUser = authInstance?.currentUser;
    if (currentUser && options.forceTokenRefresh) {
      const tokenRes = await refreshAuthSession(currentUser, true);
      if (!tokenRes.ok && tokenRes.requiresReauth) {
        updateConnectionStatus({
          state: 'sync_failed',
          message: tokenRes.error || 'Authentication session expired. Please sign in again.',
          lastErrorCode: 'unauthenticated',
          requiresReauth: true,
          requiresReload: false,
        });
        return {
          ok: false,
          state: 'sync_failed',
          message: tokenRes.error || 'Authentication session expired. Please sign in again.',
          code: 'unauthenticated',
          requiresReauth: true,
          requiresReload: false,
        };
      }
    }

    const timeoutMs = options.timeoutMs ?? 8000;
    const targetUid = uid || currentUser?.uid;
    const probeRef = targetUid
      ? doc(dbInstance, 'users', sanitizeId(targetUid))
      : doc(dbInstance, 'test', 'connection');

    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('deadline-exceeded: Cloud Firestore did not respond in time.')), timeoutMs);
      });

      await Promise.race([getDocFromServer(probeRef), timeoutPromise]);

      if (targetUid && !firestoreClientFaulted) {
        await Promise.race([
          waitForPendingWrites(dbInstance),
          new Promise<void>((resolve) => setTimeout(resolve, 4000)),
        ]);
      }

      isFirestoreReachable = true;
      updateConnectionStatus({
        state: 'synced',
        navigatorOnline: true,
        fromCache: false,
        hasPendingWrites: false,
        pendingWritesCount: 0,
        retryAttempt: 0,
        nextRetryInMs: null,
        lastSyncedAt: new Date().toISOString(),
        message: 'Cloud data synced.',
        lastErrorCode: null,
        requiresReauth: false,
        requiresReload: false,
      });
      return {
        ok: true,
        state: 'synced',
        message: 'Cloud data synced.',
        code: null,
        requiresReauth: false,
        requiresReload: false,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);

      if (!targetUid && (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions'))) {
        isFirestoreReachable = true;
        return {
          ok: true,
          state: 'synced',
          message: 'Cloud Firestore is reachable.',
          code: null,
          requiresReauth: false,
          requiresReload: false,
        };
      }

      const diagnosis = reportFirestoreErrorState(error);
      console.warn(
        `Cloud Firestore check failed (project="${firebaseConfig.projectId}", database="${firebaseConfig.firestoreDatabaseId}"):`,
        msg
      );
      return {
        ok: false,
        state: diagnosis.state,
        message: diagnosis.message,
        code: diagnosis.code,
        requiresReauth: diagnosis.requiresReauth,
        requiresReload: diagnosis.requiresReload,
      };
    }
  };

  connectivityProbeInFlight = runProbe();
  try {
    return await connectivityProbeInFlight;
  } finally {
    connectivityProbeInFlight = null;
  }
}

export async function testConnection(): Promise<boolean> {
  const res = await verifyCloudConnectivity(authInstance?.currentUser?.uid, {
    forceTokenRefresh: false,
    timeoutMs: 6000,
  });
  return res.ok;
}

export function getFirebaseConfigDiagnostics() {
  return {
    configured: isFirebaseConfigured,
    projectId: firebaseConfig.projectId || null,
    authDomain: firebaseConfig.authDomain || null,
    hasValidApiKey: Boolean(firebaseConfig.apiKey),
    hasAppId: Boolean(firebaseConfig.appId),
    firestoreDatabaseId: firebaseConfig.firestoreDatabaseId,
  };
}

// --- Structured Error Classification & Retry Utilities ---

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: boolean | string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function getFirestoreErrorCode(error: unknown): string {
  if (isFirestoreInternalAssertionError(error)) {
    return 'internal-assertion';
  }
  if (error && typeof error === 'object' && 'code' in error && typeof (error as any).code === 'string') {
    return (error as any).code;
  }
  const msg = error instanceof Error ? error.message : String(error || '');
  if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
    return 'permission-denied';
  }
  if (msg.includes('unauthenticated') || msg.includes('auth/user-token-expired') || msg.includes('auth/invalid-user-token')) {
    return 'unauthenticated';
  }
  if (msg.includes('does not exist for project') || msg.includes('NOT_FOUND')) {
    return 'not-found';
  }
  if (msg.includes('failed-precondition') || msg.includes('requires an index')) {
    return 'failed-precondition';
  }
  if (
    msg.includes('unavailable') ||
    msg.includes('the client is offline') ||
    msg.includes('Failed to get document because the client is offline')
  ) {
    return 'unavailable';
  }
  if (msg.includes('deadline-exceeded') || msg.includes('timed out') || msg.includes('did not respond')) {
    return 'deadline-exceeded';
  }
  return '';
}

export function isAuthSessionError(error: unknown): boolean {
  const code = getFirestoreErrorCode(error);
  return (
    code === 'unauthenticated' ||
    code === 'auth/user-token-expired' ||
    code === 'auth/invalid-user-token' ||
    code === 'auth/user-disabled' ||
    code === 'auth/requires-recent-login'
  );
}

export function isPermissionDeniedError(error: unknown): boolean {
  return getFirestoreErrorCode(error) === 'permission-denied';
}

export function isMissingIndexError(error: unknown): boolean {
  const code = getFirestoreErrorCode(error);
  const msg = error instanceof Error ? error.message : String(error || '');
  return code === 'failed-precondition' || msg.includes('requires an index');
}

export function isTransientFirestoreError(error: unknown): boolean {
  if (isFirestoreInternalAssertionError(error)) {
    return false;
  }
  const code = getFirestoreErrorCode(error);
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'aborted' ||
    code === 'internal' ||
    code === 'resource-exhausted'
  );
}

/**
 * Computes exponential backoff delay with bounded cap (pure & deterministic for testing).
 */
export function computeBackoffDelayMs(attempt: number, baseMs = 2000, maxMs = 30000): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
}

/**
 * Executes a Firestore async operation with:
 * - Immediate fail-fast on fatal SDK internal assertions (never spin b815 cascades)
 * - Automatic 1-time auth token refresh if permission-denied / unauthenticated
 * - Bounded exponential backoff retries for transient network/availability errors
 */
export async function withFirestoreRetry<T>(
  operation: () => Promise<T>,
  options: { maxRetries?: number; baseDelayMs?: number; refreshTokenOnAuthError?: boolean } = {}
): Promise<T> {
  if (firestoreClientFaulted) {
    throw new Error('Firestore sync client needs recovery before issuing new requests.');
  }

  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 350;
  const refreshTokenOnAuthError = options.refreshTokenOnAuthError ?? true;

  let refreshedToken = false;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      // Never retry a broken AsyncQueue (ID: ca9 / ID: b815) — immediately mark faulted
      if (isFirestoreInternalAssertionError(error)) {
        markFirestoreClientFaulted(error);
        throw error;
      }

      // Refresh expired Firebase ID token once before failing auth/permission errors
      if (
        refreshTokenOnAuthError &&
        !refreshedToken &&
        authInstance?.currentUser &&
        (isAuthSessionError(error) || isPermissionDeniedError(error))
      ) {
        refreshedToken = true;
        const tokenRes = await refreshAuthSession(authInstance.currentUser, true);
        if (tokenRes.ok) {
          continue;
        }
      }

      if (attempt >= maxRetries || !isTransientFirestoreError(error)) {
        throw error;
      }
      if (!isNavigatorOnline()) {
        reportFirestoreErrorState(error);
        throw error;
      }
      const delay = baseDelayMs * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

/**
 * Commits a Firestore write safely across both online and offline/persistent-cache modes.
 * - Online: awaits real server acknowledgement (with token-refresh retry) and updates sync status.
 * - Offline: writes into IndexedDB persistent cache immediately (without hanging the UI forever)
 *   while attaching a background listener to reconcile status once uploaded.
 */
export async function commitFirestoreWrite(
  writeFn: () => Promise<void>,
  operationType: OperationType,
  path: string
): Promise<{ queuedOffline: boolean }> {
  if (firestoreClientFaulted) {
    handleFirestoreError(
      new Error('INTERNAL ASSERTION FAILED: Sync engine reset required before saving.'),
      operationType,
      path
    );
  }

  beginPendingWrite();
  const isNavOffline = !isNavigatorOnline();

  const execWrite = async () => {
    await withFirestoreRetry(writeFn, { maxRetries: 1, baseDelayMs: 400 });
  };

  if (isNavOffline) {
    // With persistentLocalCache, Firestore queues the write immediately in IndexedDB
    // and resolves the promise once connectivity returns. Do not freeze the form modal.
    void execWrite()
      .then(() => completePendingWrite(true))
      .catch((err) => completePendingWrite(false, err));
    return { queuedOffline: true };
  }

  let settled = false;
  const writePromise = execWrite()
    .then(() => {
      settled = true;
      completePendingWrite(true);
      return { queuedOffline: false };
    })
    .catch((err) => {
      settled = true;
      completePendingWrite(false, err);
      throw err;
    });

  // If Firestore transport is momentarily stalled while cache accepted the write locally,
  // don't deadlock the UI indefinitely — resolve as queued and keep tracking the ack in background.
  const queueGraceMs = 4500;
  try {
    const result = await Promise.race([
      writePromise,
      new Promise<{ queuedOffline: boolean }>((resolve) =>
        setTimeout(() => {
          if (!settled && !firestoreClientFaulted) {
            updateConnectionStatus({
              state: 'retrying',
              hasPendingWrites: true,
              message: 'Saved locally — retrying cloud upload in the background...',
            });
            resolve({ queuedOffline: true });
          }
        }, queueGraceMs)
      ),
    ]);
    return result;
  } catch (error) {
    handleFirestoreError(error, operationType, path);
  }
}

export function formatFriendlyFirestoreError(
  error: unknown,
  fallbackMessage = 'Unable to sync changes right now. Please try again in a moment.'
): string {
  if (isFirestoreInternalAssertionError(error)) {
    return 'Cloud sync encountered an internal client error. Click Retry or reload the page — your data is safe.';
  }

  const navOnline = isNavigatorOnline();
  if (!navOnline) {
    return 'You are offline. Changes are saved locally and will sync automatically once your connection returns.';
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  if (rawMessage.includes('does not exist for project')) {
    return `Cloud Firestore database "${firebaseConfig.firestoreDatabaseId}" was not found on project "${firebaseConfig.projectId}".`;
  }
  if (
    rawMessage.includes('unauthenticated') ||
    rawMessage.includes('user-token-expired') ||
    rawMessage.includes('invalid-user-token')
  ) {
    return 'Your sign-in session expired. Please sign in again to continue syncing.';
  }
  if (
    rawMessage.includes('Missing or insufficient permissions') ||
    rawMessage.includes('permission-denied')
  ) {
    return 'Cloud sync was blocked by database permissions. Please retry or sign in again.';
  }
  if (
    rawMessage.includes('the client is offline') ||
    rawMessage.includes('unavailable') ||
    rawMessage.includes('deadline-exceeded')
  ) {
    return 'Cloud Firestore is temporarily unreachable. Showing cached data and retrying automatically.';
  }
  if (rawMessage.includes('requires an index') || rawMessage.includes('failed-precondition')) {
    return 'Database index is still preparing. Showing cached data in the meantime.';
  }
  try {
    const parsed = JSON.parse(rawMessage);
    if (parsed && typeof parsed.error === 'string') {
      if (parsed.error.includes('Missing or insufficient permissions')) {
        return 'Unable to access this record due to database permission rules.';
      }
      return parsed.error;
    }
  } catch {
    // Not a JSON error string
  }
  return rawMessage || fallbackMessage;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  reportFirestoreErrorState(error);
  const currentUser = authInstance?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(formatFriendlyFirestoreError(error));
}

export function formatTimestamp(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Timestamp) {
    return val.toDate().toISOString();
  }
  if (
    typeof val === 'object' &&
    val !== null &&
    'toDate' in val &&
    typeof (val as any).toDate === 'function'
  ) {
    return (val as any).toDate().toISOString();
  }
  if (typeof val === 'string') {
    return val;
  }
  return new Date().toISOString();
}

export const ID_REGEX = /^[a-zA-Z0-9_\-]+$/;

export function sanitizeId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);
  return cleaned || `id_${Date.now()}`;
}

export function buildDeterministicDocId(prefix: string, clientRequestId?: string): string {
  if (clientRequestId && clientRequestId.trim().length > 0) {
    return sanitizeId(`${prefix}_${clientRequestId.trim()}`);
  }
  const randomSuffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).substring(2, 10);
  return sanitizeId(`${prefix}_${Date.now()}_${randomSuffix}`);
}

export function sanitizeString(val: unknown, maxLen: number, fallback = ''): string {
  const str = typeof val === 'string' ? val.trim() : fallback;
  return str.slice(0, maxLen);
}
