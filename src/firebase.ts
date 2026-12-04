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
 * 3. Otherwise, omit the database ID and call `getFirestore(app)` directly so the default database is used.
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

if (isFirebaseConfigured) {
  appInstance = initializeApp(firebaseConfig);
  try {
    dbInstance = initializeFirestore(
      appInstance,
      { experimentalAutoDetectLongPolling: true },
      resolvedDatabaseId
    );
  } catch {
    dbInstance = resolvedDatabaseId
      ? getFirestore(appInstance, resolvedDatabaseId)
      : getFirestore(appInstance);
  }
  authInstance = getAuth(appInstance);
}

export const db = dbInstance as Firestore;
export const auth = authInstance as Auth;
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export { getRedirectResult };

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

// Validate connection to Firestore on boot only when Firebase is configured
async function testConnection() {
  if (!isFirebaseConfigured || !dbInstance) return;
  try {
    await getDocFromServer(doc(dbInstance, 'test', 'connection'));
    isFirestoreReachable = true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
      // Permission denial confirms Firestore is live and enforcing security rules
      isFirestoreReachable = true;
    } else if (msg.includes('the client is offline') || msg.includes('unavailable')) {
      isFirestoreReachable = false;
      console.warn(
        `Firestore database "${firebaseConfig.firestoreDatabaseId}" is currently unreachable on project "${firebaseConfig.projectId}". Verify that Cloud Firestore has been created in Firebase Console for this project.`
      );
    }
  }
}
if (typeof window !== 'undefined' && isFirebaseConfigured) {
  testConnection();
}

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

export function formatFriendlyFirestoreError(
  error: unknown,
  fallbackMessage = 'Database operation failed.'
): string {
  const rawMessage = error instanceof Error ? error.message : String(error);
  if (
    rawMessage.includes('Missing or insufficient permissions') ||
    rawMessage.includes('permission-denied')
  ) {
    return 'Unable to access your cloud profile right now due to database permission settings. Please try signing in again.';
  }
  if (rawMessage.includes('the client is offline') || rawMessage.includes('unavailable')) {
    return 'Network connection to Cloud Firestore is currently unavailable. Please check your internet connection.';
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
