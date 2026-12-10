import {
  collection,
  doc,
  limit,
  onSnapshot,
  query,
  Unsubscribe,
  where,
  QuerySnapshot,
  DocumentData,
} from 'firebase/firestore';
import {
  getDb,
  auth,
  isFirebaseConfigured,
  formatTimestamp,
  sanitizeId,
  reportFirestoreSnapshotState,
  reportFirestoreErrorState,
  updateConnectionStatus,
  resetConnectionStatus,
  verifyCloudConnectivity,
  flushPendingCloudWrites,
  computeBackoffDelayMs,
  registerReconnectHook,
  registerInternalAssertionHook,
  isNavigatorOnline,
  isFirestoreInternalAssertionError,
  isFirestoreClientFaulted,
  recoverFirestoreClient,
  OperationType,
  ConnectivityCheckResult,
} from './firebase.ts';
import {
  User,
  Transaction,
  Category,
  Budget,
  SavingsGoal,
  RecurringPayment,
  SplitExpense,
  DebtRecord,
} from './types.ts';
import { DEFAULT_SYSTEM_CATEGORIES } from './financialEngine.ts';

export const QUERY_LIMITS = {
  transactions: 250,
  categories: 100,
  budgets: 100,
  savingsGoals: 50,
  recurringPayments: 100,
  splitExpenses: 100,
  debts: 100,
  adminUsers: 200,
  adminRecords: 100,
} as const;

const MAX_AUTO_RETRY_ATTEMPTS = 5;
const INITIAL_SYNC_WATCHDOG_MS = 10000;

export type SyncListenerKey =
  | 'users'
  | 'transactions'
  | 'categories'
  | 'budgets'
  | 'savingsGoals'
  | 'recurringPayments'
  | 'splitExpenses'
  | 'debts';

export interface LiveUserDataState {
  uid: string | null;
  transactions: Transaction[];
  categories: Category[];
  budgets: Budget[];
  goals: SavingsGoal[];
  recurring: RecurringPayment[];
  splits: SplitExpense[];
  debts: DebtRecord[];
  profile: Partial<User> | null;
  loadedCollections: {
    transactions: boolean;
    categories: boolean;
    budgets: boolean;
    goals: boolean;
    recurring: boolean;
    splits: boolean;
    debts: boolean;
  };
  fromCache: boolean;
  hasPendingWrites: boolean;
  syncError: string | null;
}

function createEmptyState(uid: string | null = null): LiveUserDataState {
  return {
    uid,
    transactions: [],
    categories: [...DEFAULT_SYSTEM_CATEGORIES],
    budgets: [],
    goals: [],
    recurring: [],
    splits: [],
    debts: [],
    profile: null,
    loadedCollections: {
      transactions: false,
      categories: false,
      budgets: false,
      goals: false,
      recurring: false,
      splits: false,
      debts: false,
    },
    fromCache: false,
    hasPendingWrites: false,
    syncError: null,
  };
}

// Singleton active listener registry keyed by collection — guarantees at most ONE onSnapshot
// listener per collection and prevents destructive teardown/re-subscribe churn on healthy streams.
let activeUid: string | null = null;
let syncSessionEpoch = 0;
const activeListeners = new Map<SyncListenerKey, Unsubscribe>();
const failedListeners = new Set<SyncListenerKey>();
let currentState: LiveUserDataState = createEmptyState(null);
const subscribers = new Set<(state: LiveUserDataState) => void>();

// Track per-collection metadata so global sync state accurately reflects cache & pending writes
const collectionMeta = new Map<SyncListenerKey, { fromCache: boolean; hasPendingWrites: boolean }>();

// Timers & single-flight locks
let autoRetryTimer: ReturnType<typeof setTimeout> | null = null;
let initialWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
let autoRetryAttempt = 0;
let manualRetryInFlight: Promise<ConnectivityCheckResult> | null = null;
let assertionRecoveryInFlight = false;

const PROFILE_CACHE_PREFIX = 'costcurve_profile_cache_v1_';

export function getCachedUserProfile(uid: string): User | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(`${PROFILE_CACHE_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.id === uid && typeof parsed.email === 'string') {
      return parsed as User;
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

export function saveCachedUserProfile(user: User): void {
  if (typeof localStorage === 'undefined' || !user?.id) return;
  try {
    localStorage.setItem(`${PROFILE_CACHE_PREFIX}${user.id}`, JSON.stringify(user));
  } catch {
    // Ignore quota errors
  }
}

export function clearCachedUserProfile(uid?: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (uid) {
      localStorage.removeItem(`${PROFILE_CACHE_PREFIX}${uid}`);
    } else {
      Object.keys(localStorage).forEach((key) => {
        if (key.startsWith(PROFILE_CACHE_PREFIX)) {
          localStorage.removeItem(key);
        }
      });
    }
  } catch {
    // Ignore storage errors
  }
}

function clearAutoRetryTimer(): void {
  if (autoRetryTimer) {
    clearTimeout(autoRetryTimer);
    autoRetryTimer = null;
  }
}

function clearInitialWatchdog(): void {
  if (initialWatchdogTimer) {
    clearTimeout(initialWatchdogTimer);
    initialWatchdogTimer = null;
  }
}

function emitState(next: LiveUserDataState): void {
  currentState = next;
  subscribers.forEach((cb) => {
    try {
      cb(currentState);
    } catch {
      // Ignore listener errors
    }
  });
}

function updateAggregateMetadata(
  key: SyncListenerKey,
  fromCache: boolean,
  hasPendingWrites: boolean
): void {
  collectionMeta.set(key, { fromCache, hasPendingWrites });

  let anyPending = false;
  let anyServerConfirmed = false;
  let allFromCache = true;

  collectionMeta.forEach((meta) => {
    if (meta.hasPendingWrites) anyPending = true;
    if (!meta.fromCache) {
      anyServerConfirmed = true;
      allFromCache = false;
    }
  });

  if (anyServerConfirmed) {
    clearInitialWatchdog();
  }

  if (anyServerConfirmed && !anyPending && failedListeners.size === 0) {
    // Genuine server confirmation received — reset automatic retry counter
    clearAutoRetryTimer();
    autoRetryAttempt = 0;
  }

  reportFirestoreSnapshotState(allFromCache, anyPending);
}

/**
 * Safely recovers the sync session if an upstream Firestore SDK internal assertion
 * (ID: ca9 / ID: b815) faults the AsyncQueue — without deleting IndexedDB or user data.
 */
async function handleFatalAssertionRecovery(): Promise<void> {
  if (assertionRecoveryInFlight) return;
  const uid = activeUid;
  const epoch = syncSessionEpoch;

  assertionRecoveryInFlight = true;
  clearAutoRetryTimer();
  clearInitialWatchdog();
  detachAllListeners();

  try {
    if (!uid) return;

    updateConnectionStatus({
      state: 'syncing',
      message: 'Resetting cloud sync connection cleanly...',
      lastErrorCode: null,
    });

    const recovered = await recoverFirestoreClient();
    if (!recovered || activeUid !== uid || syncSessionEpoch !== epoch) {
      return;
    }

    // Wait one clean tick before re-attaching listeners on the fresh Firestore client
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    if (activeUid !== uid || syncSessionEpoch !== epoch) {
      return;
    }

    autoRetryAttempt = 0;
    failedListeners.clear();
    ensureListenersAttached(uid, epoch);
  } finally {
    assertionRecoveryInFlight = false;
  }
}

function scheduleAutomaticRetry(uid: string, epoch: number, error: unknown): void {
  if (activeUid !== uid || syncSessionEpoch !== epoch) return;

  if (isFirestoreInternalAssertionError(error) || isFirestoreClientFaulted()) {
    void handleFatalAssertionRecovery();
    return;
  }

  const diagnosis = reportFirestoreErrorState(error);

  // Never spin retries if offline (window 'online' handler handles recovery)
  // or if the backend error is non-retryable (e.g. missing DB or expired auth requiring re-login)
  if (!diagnosis.retryable || diagnosis.state === 'offline') {
    clearAutoRetryTimer();
    return;
  }

  if (autoRetryTimer) {
    return;
  }

  if (autoRetryAttempt >= MAX_AUTO_RETRY_ATTEMPTS) {
    updateConnectionStatus({
      state: 'sync_failed',
      retryAttempt: autoRetryAttempt,
      nextRetryInMs: null,
      message: `${diagnosis.message} Automatic retries paused — click Retry to reconnect.`,
    });
    return;
  }

  const delayMs = computeBackoffDelayMs(autoRetryAttempt, 2000, 30000);
  const attemptNumber = autoRetryAttempt + 1;
  autoRetryAttempt = attemptNumber;

  updateConnectionStatus({
    state: 'retrying',
    retryAttempt: attemptNumber,
    nextRetryInMs: delayMs,
    message: `Retrying cloud sync (attempt ${attemptNumber}/${MAX_AUTO_RETRY_ATTEMPTS}) in ${Math.round(delayMs / 1000)}s...`,
  });

  autoRetryTimer = setTimeout(async () => {
    autoRetryTimer = null;
    if (activeUid !== uid || syncSessionEpoch !== epoch) return;
    if (isFirestoreClientFaulted()) {
      void handleFatalAssertionRecovery();
      return;
    }
    if (!isNavigatorOnline()) {
      updateConnectionStatus({
        state: 'offline',
        navigatorOnline: false,
        nextRetryInMs: null,
        message: 'Offline — waiting for internet connection to resume sync.',
      });
      return;
    }

    updateConnectionStatus({
      state: 'retrying',
      retryAttempt: attemptNumber,
      nextRetryInMs: null,
      message: `Retrying cloud sync (attempt ${attemptNumber}/${MAX_AUTO_RETRY_ATTEMPTS})...`,
    });

    const check = await verifyCloudConnectivity(uid, {
      forceTokenRefresh: attemptNumber >= 2,
      timeoutMs: 8000,
    });

    if (activeUid !== uid || syncSessionEpoch !== epoch) return;

    if (check.ok) {
      autoRetryAttempt = 0;
      // Only re-attach listeners that actually failed — NEVER tear down healthy streams
      ensureListenersAttached(uid, epoch);
      emitState({ ...currentState, syncError: null });
    } else if (check.state === 'offline') {
      return;
    } else if (check.code === 'internal-assertion') {
      void handleFatalAssertionRecovery();
    } else if (autoRetryAttempt < MAX_AUTO_RETRY_ATTEMPTS && check.state === 'retrying') {
      scheduleAutomaticRetry(uid, epoch, new Error(check.message));
    } else {
      updateConnectionStatus({
        state: 'sync_failed',
        retryAttempt: autoRetryAttempt,
        nextRetryInMs: null,
        message: check.message,
        lastErrorCode: check.code,
        requiresReauth: check.requiresReauth,
        requiresReload: check.requiresReload,
      });
    }
  }, delayMs);
}

function handleListenerError(
  uid: string,
  epoch: number,
  key: SyncListenerKey,
  error: unknown,
  operationType: OperationType,
  path: string
): void {
  if (activeUid !== uid || syncSessionEpoch !== epoch) return;

  // Firestore permanently terminates a listener once its error callback fires.
  // Remove only this key from activeListeners without calling unsub() synchronously inside the callback.
  activeListeners.delete(key);
  failedListeners.add(key);

  const currentUser = auth?.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
    },
  };
  console.warn('Firestore onSnapshot warning:', JSON.stringify(errInfo));
  scheduleAutomaticRetry(uid, epoch, error);
}

// Strict UID filter + deduplication by doc ID + deterministic in-memory sorting on every collection mapper
// (Eliminates all composite-index failed-precondition watch rejections & unsub/resub storms!)
function mapTransactionSnapshot(uid: string, snap: QuerySnapshot<DocumentData>): Transaction[] {
  const seen = new Set<string>();
  const items: Transaction[] = [];
  for (const d of snap.docs) {
    if (seen.has(d.id)) continue;
    const data = d.data();
    if (data.userId !== uid) continue; // Strict client-side account isolation guard
    seen.add(d.id);
    items.push({
      id: d.id,
      userId: data.userId,
      amount: Number(data.amount) || 0,
      kind: data.kind === 'income' ? 'income' : 'expense',
      categoryId: data.categoryId || 'cat-other-exp',
      categoryName: data.categoryName || 'General Expense',
      description: data.description || 'Expense',
      merchant: data.merchant || '',
      date: data.date || new Date().toISOString().split('T')[0],
      paymentMethod: data.paymentMethod || 'UPI',
      account: data.account || 'Primary Bank',
      notes: data.notes || '',
      recurringId: data.recurringId,
      createdAt: formatTimestamp(data.createdAt),
      updatedAt: formatTimestamp(data.updatedAt),
    });
  }
  items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.createdAt < b.createdAt ? 1 : -1));
  return items;
}

function mapCategorySnapshot(uid: string, snap: QuerySnapshot<DocumentData>): Category[] {
  const seen = new Set<string>();
  const custom: Category[] = [];
  for (const d of snap.docs) {
    if (seen.has(d.id)) continue;
    const data = d.data();
    if (data.userId !== uid) continue;
    seen.add(d.id);
    custom.push({
      id: d.id,
      userId: data.userId,
      name: data.name,
      kind: data.kind === 'income' ? 'income' : 'expense',
      color: data.color || '#2dd4bf',
      icon: data.icon || 'Tag',
      isEssential: !!data.isEssential,
      createdAt: formatTimestamp(data.createdAt),
      updatedAt: formatTimestamp(data.updatedAt),
    });
  }
  return [...DEFAULT_SYSTEM_CATEGORIES, ...custom];
}

function mapBudgetSnapshot(uid: string, snap: QuerySnapshot<DocumentData>): Budget[] {
  const seen = new Set<string>();
  const items: Budget[] = [];
  for (const d of snap.docs) {
    if (seen.has(d.id)) continue;
    const data = d.data();
    if (data.userId !== uid) continue;
    seen.add(d.id);
    items.push({
      id: d.id,
      userId: data.userId,
      categoryId: data.categoryId,
      period: data.period || 'monthly',
      month: data.month,
      amount: Number(data.amount) || 0,
      warningThreshold: Number(data.warningThreshold) || 80,
      createdAt: formatTimestamp(data.createdAt),
      updatedAt: formatTimestamp(data.updatedAt),
    });
  }
  items.sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : 0));
  return items;
}

function mapGoalSnapshot(uid: string, snap: QuerySnapshot<DocumentData>): SavingsGoal[] {
  const seen = new Set<string>();
  const items: SavingsGoal[] = [];
  for (const d of snap.docs) {
    if (seen.has(d.id)) continue;
    const data = d.data();
    if (data.userId !== uid) continue;
    seen.add(d.id);
    items.push({
      id: d.id,
      userId: data.userId,
      title: data.title,
      targetAmount: Number(data.targetAmount) || 0,
      currentAmount: Number(data.currentAmount) || 0,
      targetDate: data.targetDate,
      category: data.category || 'General',
      icon: data.icon || 'Target',
      status: data.status === 'completed' ? 'completed' : 'in_progress',
      createdAt: formatTimestamp(data.createdAt),
      updatedAt: formatTimestamp(data.updatedAt),
    });
  }
  return items;
}

function mapRecurringSnapshot(uid: string, snap: QuerySnapshot<DocumentData>): RecurringPayment[] {
  const seen = new Set<string>();
  const items: RecurringPayment[] = [];
  for (const d of snap.docs) {
    if (seen.has(d.id)) continue;
    const data = d.data();
    if (data.userId !== uid) continue;
    seen.add(d.id);
    items.push({
      id: d.id,
      userId: data.userId,
      title: data.title,
      amount: Number(data.amount) || 0,
      kind: data.kind === 'income' ? 'income' : 'expense',
      categoryId: data.categoryId || 'cat-bills',
      frequency: data.frequency || 'monthly',
      nextDueDate: data.nextDueDate,
      paymentMethod: data.paymentMethod || 'UPI',
      status: data.status || 'active',
      autoLog: !!data.autoLog,
      notes: data.notes || '',
      createdAt: formatTimestamp(data.createdAt),
      updatedAt: formatTimestamp(data.updatedAt),
    });
  }
  items.sort((a, b) => (a.nextDueDate > b.nextDueDate ? 1 : a.nextDueDate < b.nextDueDate ? -1 : 0));
  return items;
}

function mapSplitSnapshot(uid: string, snap: QuerySnapshot<DocumentData>): SplitExpense[] {
  const seen = new Set<string>();
  const items: SplitExpense[] = [];
  for (const d of snap.docs) {
    if (seen.has(d.id)) continue;
    const data = d.data();
    if (data.userId !== uid) continue;
    seen.add(d.id);
    items.push({
      id: d.id,
      userId: data.userId,
      title: data.title,
      totalAmount: Number(data.totalAmount) || 0,
      userShare: Number(data.userShare) || 0,
      date: data.date,
      paidBy: data.paidBy || 'You',
      status: data.status === 'settled' ? 'settled' : 'pending',
      participants: Array.isArray(data.participants) ? data.participants : [],
      createdAt: formatTimestamp(data.createdAt),
      updatedAt: formatTimestamp(data.updatedAt),
    });
  }
  items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return items;
}

function mapDebtSnapshot(uid: string, snap: QuerySnapshot<DocumentData>): DebtRecord[] {
  const seen = new Set<string>();
  const items: DebtRecord[] = [];
  for (const d of snap.docs) {
    if (seen.has(d.id)) continue;
    const data = d.data();
    if (data.userId !== uid) continue;
    seen.add(d.id);
    items.push({
      id: d.id,
      userId: data.userId,
      personName: data.personName,
      type: data.type === 'you_owe' ? 'you_owe' : 'owes_you',
      amount: Number(data.amount) || 0,
      description: data.description,
      dueDate: data.dueDate || '',
      status: data.status === 'settled' ? 'settled' : 'pending',
      createdAt: formatTimestamp(data.createdAt),
      updatedAt: formatTimestamp(data.updatedAt),
    });
  }
  items.sort((a, b) => ((a.dueDate || '9999') > (b.dueDate || '9999') ? 1 : -1));
  return items;
}

function detachAllListeners(): void {
  activeListeners.forEach((unsub) => {
    try {
      unsub();
    } catch {
      // Ignore cleanup errors (e.g. if AsyncQueue already failed with b815)
    }
  });
  activeListeners.clear();
  failedListeners.clear();
  collectionMeta.clear();
}

/**
 * Detaches every active Firestore onSnapshot listener, cancels background retries,
 * bumps the session epoch, and wipes in-memory user data cleanly (prevents cross-account leakage on logout).
 */
export function stopFirestoreSync(): void {
  syncSessionEpoch += 1;
  clearAutoRetryTimer();
  clearInitialWatchdog();
  autoRetryAttempt = 0;
  detachAllListeners();
  activeUid = null;
  emitState(createEmptyState(null));
  resetConnectionStatus();
}

/**
 * Attaches ONLY missing or previously failed listeners for `uid` using clean single-field
 * `where('userId', '==', uid)` + `limit(...)` queries. Healthy active listeners are NEVER
 * torn down or re-subscribed — preventing WatchChangeAggregator ID: ca9 target churn.
 */
function ensureListenersAttached(uid: string, epoch: number): void {
  if (activeUid !== uid || syncSessionEpoch !== epoch || isFirestoreClientFaulted()) {
    return;
  }

  const db = getDb();
  if (!db) return;

  const attachCollectionIfNeeded = (
    key: Exclude<SyncListenerKey, 'users'>,
    maxDocs: number,
    onData: (snap: QuerySnapshot<DocumentData>) => void,
    markLoaded: () => void
  ) => {
    if (activeListeners.has(key)) return;
    failedListeners.delete(key);

    const boundedQuery = query(
      collection(db, key),
      where('userId', '==', uid),
      limit(maxDocs)
    );

    const unsub = onSnapshot(
      boundedQuery,
      { includeMetadataChanges: true },
      (snap) => {
        if (activeUid !== uid || syncSessionEpoch !== epoch) return;
        updateAggregateMetadata(key, snap.metadata.fromCache, snap.metadata.hasPendingWrites);
        onData(snap);
      },
      (error) => {
        if (activeUid !== uid || syncSessionEpoch !== epoch) return;
        handleListenerError(uid, epoch, key, error, OperationType.LIST, key);
        markLoaded();
        emitState({
          ...currentState,
          syncError: isFirestoreInternalAssertionError(error)
            ? 'Cloud sync client reset required.'
            : error instanceof Error
            ? error.message
            : String(error),
        });
      }
    );
    activeListeners.set(key, unsub);
  };

  // 1. User profile live document listener (users/{uid})
  if (!activeListeners.has('users')) {
    failedListeners.delete('users');
    const userDocUnsub = onSnapshot(
      doc(db, 'users', uid),
      { includeMetadataChanges: true },
      (snap) => {
        if (activeUid !== uid || syncSessionEpoch !== epoch) return;
        updateAggregateMetadata('users', snap.metadata.fromCache, snap.metadata.hasPendingWrites);
        if (snap.exists()) {
          const data = snap.data();
          emitState({
            ...currentState,
            fromCache: snap.metadata.fromCache,
            hasPendingWrites: snap.metadata.hasPendingWrites,
            syncError: null,
            profile: {
              id: uid,
              name: data.name || 'Student User',
              email: data.email || '',
              currency: data.currency || '₹',
              theme: data.theme === 'light' ? 'light' : 'dark',
              monthlyBudget: typeof data.monthlyBudget === 'number' ? data.monthlyBudget : 15000,
              semesterBudget: typeof data.semesterBudget === 'number' ? data.semesterBudget : 60000,
              semesterEndDate: data.semesterEndDate || `${new Date().getFullYear()}-12-31`,
              collegeName: data.collegeName || 'College / University',
              degreeSemester: data.degreeSemester || 'Semester 1',
              status: data.status === 'suspended' ? 'suspended' : 'active',
              createdAt: formatTimestamp(data.createdAt),
              updatedAt: formatTimestamp(data.updatedAt),
            },
          });
        }
      },
      (error) => {
        if (activeUid !== uid || syncSessionEpoch !== epoch) return;
        handleListenerError(uid, epoch, 'users', error, OperationType.GET, `users/${uid}`);
        emitState({
          ...currentState,
          syncError: isFirestoreInternalAssertionError(error)
            ? 'Cloud sync client reset required.'
            : error instanceof Error
            ? error.message
            : String(error),
        });
      }
    );
    activeListeners.set('users', userDocUnsub);
  }

  // 2. Transactions
  attachCollectionIfNeeded(
    'transactions',
    QUERY_LIMITS.transactions,
    (snap) => {
      emitState({
        ...currentState,
        transactions: mapTransactionSnapshot(uid, snap),
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
        syncError: null,
        loadedCollections: { ...currentState.loadedCollections, transactions: true },
      });
    },
    () => {
      emitState({
        ...currentState,
        loadedCollections: { ...currentState.loadedCollections, transactions: true },
      });
    }
  );

  // 3. Categories
  attachCollectionIfNeeded(
    'categories',
    QUERY_LIMITS.categories,
    (snap) => {
      emitState({
        ...currentState,
        categories: mapCategorySnapshot(uid, snap),
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
        syncError: null,
        loadedCollections: { ...currentState.loadedCollections, categories: true },
      });
    },
    () => {
      emitState({
        ...currentState,
        loadedCollections: { ...currentState.loadedCollections, categories: true },
      });
    }
  );

  // 4. Budgets
  attachCollectionIfNeeded(
    'budgets',
    QUERY_LIMITS.budgets,
    (snap) => {
      emitState({
        ...currentState,
        budgets: mapBudgetSnapshot(uid, snap),
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
        syncError: null,
        loadedCollections: { ...currentState.loadedCollections, budgets: true },
      });
    },
    () => {
      emitState({
        ...currentState,
        loadedCollections: { ...currentState.loadedCollections, budgets: true },
      });
    }
  );

  // 5. Savings Goals
  attachCollectionIfNeeded(
    'savingsGoals',
    QUERY_LIMITS.savingsGoals,
    (snap) => {
      emitState({
        ...currentState,
        goals: mapGoalSnapshot(uid, snap),
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
        syncError: null,
        loadedCollections: { ...currentState.loadedCollections, goals: true },
      });
    },
    () => {
      emitState({
        ...currentState,
        loadedCollections: { ...currentState.loadedCollections, goals: true },
      });
    }
  );

  // 6. Recurring Payments
  attachCollectionIfNeeded(
    'recurringPayments',
    QUERY_LIMITS.recurringPayments,
    (snap) => {
      emitState({
        ...currentState,
        recurring: mapRecurringSnapshot(uid, snap),
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
        syncError: null,
        loadedCollections: { ...currentState.loadedCollections, recurring: true },
      });
    },
    () => {
      emitState({
        ...currentState,
        loadedCollections: { ...currentState.loadedCollections, recurring: true },
      });
    }
  );

  // 7. Split Expenses
  attachCollectionIfNeeded(
    'splitExpenses',
    QUERY_LIMITS.splitExpenses,
    (snap) => {
      emitState({
        ...currentState,
        splits: mapSplitSnapshot(uid, snap),
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
        syncError: null,
        loadedCollections: { ...currentState.loadedCollections, splits: true },
      });
    },
    () => {
      emitState({
        ...currentState,
        loadedCollections: { ...currentState.loadedCollections, splits: true },
      });
    }
  );

  // 8. Debts
  attachCollectionIfNeeded(
    'debts',
    QUERY_LIMITS.debts,
    (snap) => {
      emitState({
        ...currentState,
        debts: mapDebtSnapshot(uid, snap),
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
        syncError: null,
        loadedCollections: { ...currentState.loadedCollections, debts: true },
      });
    },
    () => {
      emitState({
        ...currentState,
        loadedCollections: { ...currentState.loadedCollections, debts: true },
      });
    }
  );
}

/**
 * Starts exactly ONE onSnapshot listener per collection for the authenticated UID.
 * Reads from IndexedDB persistent local cache first, then streams live deltas from Firestore
 * WITHOUT firing competing cold-start getDocFromServer / enableNetwork calls.
 */
export function startFirestoreSync(rawUid: string): void {
  if (!isFirebaseConfigured || !getDb()) return;
  const uid = sanitizeId(rawUid);

  // Deduplicate: never recreate listeners if already actively synced for this UID
  if (activeUid === uid && activeListeners.size > 0 && !isFirestoreClientFaulted()) {
    return;
  }

  syncSessionEpoch += 1;
  const epoch = syncSessionEpoch;
  clearAutoRetryTimer();
  clearInitialWatchdog();
  autoRetryAttempt = 0;
  detachAllListeners();
  activeUid = uid;
  emitState(createEmptyState(uid));

  const navOnline = isNavigatorOnline();
  updateConnectionStatus({
    state: navOnline ? 'syncing' : 'offline',
    navigatorOnline: navOnline,
    retryAttempt: 0,
    nextRetryInMs: null,
    message: navOnline
      ? 'Syncing your ledger with Cloud Firestore...'
      : 'Offline — showing cached data until reconnected.',
    lastErrorCode: navOnline ? null : 'offline',
    requiresReauth: false,
    requiresReload: false,
  });

  if (isFirestoreClientFaulted()) {
    void handleFatalAssertionRecovery();
    return;
  }

  ensureListenersAttached(uid, epoch);

  // Non-competing watchdog: only probe the server if 10 seconds elapse online
  // without a single server-confirmed snapshot from the live WatchStream listeners.
  if (navOnline) {
    initialWatchdogTimer = setTimeout(() => {
      initialWatchdogTimer = null;
      if (activeUid !== uid || syncSessionEpoch !== epoch || !isNavigatorOnline()) return;

      let anyServerConfirmed = false;
      collectionMeta.forEach((m) => {
        if (!m.fromCache) anyServerConfirmed = true;
      });
      if (anyServerConfirmed) return;

      void verifyCloudConnectivity(uid, { forceTokenRefresh: false, timeoutMs: 8000 }).then((res) => {
        if (activeUid !== uid || syncSessionEpoch !== epoch) return;
        if (!res.ok && res.state === 'retrying') {
          scheduleAutomaticRetry(uid, epoch, new Error(res.message));
        }
      });
    }, INITIAL_SYNC_WATCHDOG_MS);
  }
}

/**
 * Manual Retry trigger for the Retry button:
 * 1. If the Firestore SDK AsyncQueue faulted (ID: ca9 / ID: b815), recovers the client cleanly
 *    without touching IndexedDB or user data.
 * 2. Cancels pending backoff timers & forces auth token refresh.
 * 3. Runs a genuine single-flight server connectivity check & flushes pending offline writes.
 * 4. Re-attaches ONLY failed/missing listeners (never tearing down healthy streams).
 */
export async function performManualCloudRetry(): Promise<ConnectivityCheckResult> {
  if (manualRetryInFlight) {
    return manualRetryInFlight;
  }

  const uid = activeUid || auth?.currentUser?.uid || null;
  const epoch = syncSessionEpoch;
  clearAutoRetryTimer();
  clearInitialWatchdog();
  autoRetryAttempt = 0;

  updateConnectionStatus({
    state: 'syncing',
    retryAttempt: 0,
    nextRetryInMs: null,
    message: 'Checking cloud connectivity and syncing pending changes...',
    lastErrorCode: null,
  });

  const promise = (async (): Promise<ConnectivityCheckResult> => {
    if (isFirestoreClientFaulted()) {
      detachAllListeners();
      const recovered = await recoverFirestoreClient();
      if (!recovered) {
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
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }

    const result = await verifyCloudConnectivity(uid, {
      forceTokenRefresh: true,
      timeoutMs: 9000,
    });

    if (result.ok && uid && activeUid === uid && syncSessionEpoch === epoch) {
      ensureListenersAttached(uid, epoch);
      emitState({ ...currentState, syncError: null });
    } else if (!result.ok && result.state !== 'offline') {
      updateConnectionStatus({
        state: 'sync_failed',
        retryAttempt: 0,
        nextRetryInMs: null,
        message: result.message,
        lastErrorCode: result.code,
        requiresReauth: result.requiresReauth,
        requiresReload: result.requiresReload,
      });
      emitState({ ...currentState, syncError: result.message });
    }

    return result;
  })();

  manualRetryInFlight = promise;
  try {
    return await promise;
  } finally {
    manualRetryInFlight = null;
  }
}

// Automatically flush queued offline writes and restore any failed listeners when internet returns
// WITHOUT tearing down healthy active onSnapshot listeners.
registerReconnectHook(() => {
  const uid = activeUid;
  const epoch = syncSessionEpoch;
  if (!uid || isFirestoreClientFaulted()) return;

  void (async () => {
    // Allow Firestore's native ConnectivityMonitor a brief window to re-open the WatchStream first
    await new Promise<void>((resolve) => setTimeout(resolve, 400));
    if (activeUid !== uid || syncSessionEpoch !== epoch || !isNavigatorOnline()) return;

    if (failedListeners.size > 0 || activeListeners.size === 0) {
      ensureListenersAttached(uid, epoch);
    }

    const flushed = await flushPendingCloudWrites(6000);
    if (activeUid !== uid || syncSessionEpoch !== epoch) return;

    if (flushed && failedListeners.size === 0) {
      reportFirestoreSnapshotState(false, false);
    }
  })();
});

// Immediately intercept any global AsyncQueue internal assertion (ID: ca9 / ID: b815)
registerInternalAssertionHook(() => {
  void handleFatalAssertionRecovery();
});

export function subscribeLiveUserData(
  listener: (state: LiveUserDataState) => void
): () => void {
  subscribers.add(listener);
  listener(currentState);
  return () => {
    subscribers.delete(listener);
  };
}

export function getLiveSnapshotCache(uid: string): LiveUserDataState | null {
  const cleanUid = sanitizeId(uid);
  if (activeUid === cleanUid && currentState.uid === cleanUid) {
    return currentState;
  }
  return null;
}

export function getActiveListenerCountForTests(): number {
  return activeListeners.size;
}

export function retryFirestoreSync(): Promise<ConnectivityCheckResult> {
  return performManualCloudRetry();
}
