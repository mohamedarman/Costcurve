import { initializeApp, FirebaseApp } from 'firebase/app';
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

const rawEnvDatabaseId = (env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || '').trim();
const rawLocalDatabaseId =
  typeof rawLocalConfig.firestoreDatabaseId === 'string'
    ? rawLocalConfig.firestoreDatabaseId.trim()
    : '';

/**
 * Determine the Firestore Database ID:
 * 1. If VITE_FIREBASE_FIRESTORE_DATABASE_ID is explicitly set to a custom named database (not "(default)"), use it.
 * 2. Otherwise, if local firebase-applet-config.json specifies a custom named database (not "(default)"), use it.
 * 3. Otherwise, omit the database ID so the "(default)" database is used.
 */
export const resolvedDatabaseId: string | undefined =
  rawEnvDatabaseId && rawEnvDatabaseId !== '(default)'
    ? rawEnvDatabaseId
    : rawLocalDatabaseId && rawLocalDatabaseId !== '(default)'
    ? rawLocalDatabaseId
    : undefined;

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
  appInstance = initializeApp(firebaseConfig);
  dbInstance = createFirestoreInstance(appInstance);
  authInstance = getAuth(appInstance);
}

export const db = dbInstance as Firestore;
export const auth = authInstance as Auth;
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export { getRedirectResult };

// --- Connection State & Offline Resilience ---

export type FirestoreConnectionMode = 'online' | 'offline' | 'unavailable';

export interface FirestoreConnectionStatus {
  mode: FirestoreConnectionMode;
  navigatorOnline: boolean;
  fromCache: boolean;
  message: string | null;
  lastErrorCode: string | null;
}

const initialOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
let connectionStatus: FirestoreConnectionStatus = {
  mode: initialOnline ? 'online' : 'offline',
  navigatorOnline: initialOnline,
  fromCache: false,
  message: initialOnline
    ? null
    : 'You are offline. Showing cached data — changes will sync when you reconnect.',
  lastErrorCode: null,
};

const connectionListeners = new Set<(status: FirestoreConnectionStatus) => void>();

function emitConnectionStatus(partial: Partial<FirestoreConnectionStatus>) {
  const next: FirestoreConnectionStatus = { ...connectionStatus, ...partial };
  if (
    next.mode === connectionStatus.mode &&
    next.navigatorOnline === connectionStatus.navigatorOnline &&
    next.fromCache === connectionStatus.fromCache &&
    next.message === connectionStatus.message &&
    next.lastErrorCode === connectionStatus.lastErrorCode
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

export function reportFirestoreSnapshotState(fromCache: boolean) {
  const navOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  if (!navOnline) {
    emitConnectionStatus({
      mode: 'offline',
      navigatorOnline: false,
      fromCache: true,
      message: 'You are offline. Showing cached data — changes will sync when you reconnect.',
    });
    return;
  }

  if (!fromCache) {
    isFirestoreReachable = true;
    emitConnectionStatus({
      mode: 'online',
      navigatorOnline: true,
      fromCache: false,
      message: null,
      lastErrorCode: null,
    });
  } else {
    emitConnectionStatus({ fromCache: true });
  }
}

export function reportFirestoreErrorState(error: unknown) {
  const navOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  const code = getFirestoreErrorCode(error);

  if (!navOnline) {
    emitConnectionStatus({
      mode: 'offline',
      navigatorOnline: false,
      fromCache: true,
      message: 'You are offline. Showing cached data — changes will sync automatically when reconnected.',
      lastErrorCode: code || 'offline',
    });
    return;
  }

  if (isTransientFirestoreError(error)) {
    isFirestoreReachable = false;
    emitConnectionStatus({
      mode: 'unavailable',
      navigatorOnline: true,
      fromCache: true,
      message:
        'Cloud sync is temporarily paused. Showing cached data and retrying automatically in the background.',
      lastErrorCode: code || 'unavailable',
    });
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    emitConnectionStatus({
      mode: isFirestoreReachable ? 'online' : 'unavailable',
      navigatorOnline: true,
      message: isFirestoreReachable
        ? null
        : 'Reconnected to the internet. Syncing with Cloud Firestore...',
    });
    void testConnection();
  });

  window.addEventListener('offline', () => {
    emitConnectionStatus({
      mode: 'offline',
      navigatorOnline: false,
      fromCache: true,
      message: 'You are offline. Showing cached data — changes will sync when you reconnect.',
      lastErrorCode: 'offline',
    });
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

export let isFirestoreReachable = isFirebaseConfigured;

// Validate connection to Firestore asynchronously on boot without blocking first render
export async function testConnection(): Promise<boolean> {
  if (!isFirebaseConfigured || !dbInstance) return false;
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    emitConnectionStatus({
      mode: 'offline',
      navigatorOnline: false,
      fromCache: true,
      message: 'You are offline. Showing cached data — changes will sync when you reconnect.',
    });
    return false;
  }

  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('unavailable: connection probe timed out')), 6000);
    });
    await Promise.race([
      getDocFromServer(doc(dbInstance, 'test', 'connection')),
      timeoutPromise,
    ]);
    isFirestoreReachable = true;
    emitConnectionStatus({
      mode: 'online',
      navigatorOnline: true,
      fromCache: false,
      message: null,
      lastErrorCode: null,
    });
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
      // Permission denial confirms Firestore is live and enforcing security rules
      isFirestoreReachable = true;
      emitConnectionStatus({
        mode: 'online',
        navigatorOnline: true,
        fromCache: false,
        message: null,
        lastErrorCode: null,
      });
      return true;
    }

    isFirestoreReachable = false;
    reportFirestoreErrorState(error);
    console.warn(
      `Firestore database "${firebaseConfig.firestoreDatabaseId}" is currently unreachable on project "${firebaseConfig.projectId}". Verify that Cloud Firestore has been created in Firebase Console for this project.`
    );
    return false;
  }
}

if (typeof window !== 'undefined' && isFirebaseConfigured) {
  // Defer connection probe slightly so it never competes with first paint or auth hydration
  setTimeout(() => {
    void testConnection();
  }, 500);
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
  if (error && typeof error === 'object' && 'code' in error && typeof (error as any).code === 'string') {
    return (error as any).code;
  }
  const msg = error instanceof Error ? error.message : String(error || '');
  if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
    return 'permission-denied';
  }
  if (msg.includes('failed-precondition') || msg.includes('requires an index')) {
    return 'failed-precondition';
  }
  if (msg.includes('unavailable') || msg.includes('the client is offline') || msg.includes('Failed to get document because the client is offline')) {
    return 'unavailable';
  }
  if (msg.includes('deadline-exceeded')) {
    return 'deadline-exceeded';
  }
  return '';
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
 * Executes a Firestore async operation with bounded exponential backoff retries
 * for transient network/availability errors. Non-retryable errors (like permission-denied)
 * fail immediately without wasting time.
 */
export async function withFirestoreRetry<T>(
  operation: () => Promise<T>,
  options: { maxRetries?: number; baseDelayMs?: number } = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 350;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const result = await operation();
      return result;
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries || !isTransientFirestoreError(error)) {
        throw error;
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        reportFirestoreErrorState(error);
        throw error;
      }
      const delay = baseDelayMs * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

export function formatFriendlyFirestoreError(
  error: unknown,
  fallbackMessage = 'Unable to sync changes right now. Please try again in a moment.'
): string {
  const navOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  if (!navOnline) {
    return 'You appear to be offline. Changes are saved locally where possible and will sync once your connection returns.';
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  if (
    rawMessage.includes('Missing or insufficient permissions') ||
    rawMessage.includes('permission-denied')
  ) {
    return 'Unable to access your cloud profile right now due to database permission settings. Please try signing in again.';
  }
  if (
    rawMessage.includes('the client is offline') ||
    rawMessage.includes('unavailable') ||
    rawMessage.includes('deadline-exceeded')
  ) {
    return 'Cloud sync is temporarily unreachable. Showing your cached data while we reconnect in the background.';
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

export function sanitizeString(val: unknown, maxLen: number, fallback = ''): string {
  const str = typeof val === 'string' ? val.trim() : fallback;
  return str.slice(0, maxLen);
}
