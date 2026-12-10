import {
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  Unsubscribe,
  where,
  QuerySnapshot,
  DocumentData,
} from 'firebase/firestore';
import {
  db,
  auth,
  isFirebaseConfigured,
  formatTimestamp,
  sanitizeId,
  isMissingIndexError,
  reportFirestoreSnapshotState,
  reportFirestoreErrorState,
  updateConnectionStatus,
  resetConnectionStatus,
  verifyCloudConnectivity,
  computeBackoffDelayMs,
  registerReconnectHook,
  isNavigatorOnline,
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
  transactions: 200,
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

// Singleton active listener registry — guarantees at most ONE onSnapshot listener
// per collection across the entire app, preventing duplicate subscriptions.
let activeUid: string | null = null;
let activeUnsubs: Unsubscribe[] = [];
let currentState: LiveUserDataState = createEmptyState(null);
const subscribers = new Set<(state: LiveUserDataState) => void>();

// Track per-collection metadata so global sync state accurately reflects cache & pending writes
const collectionMeta = new Map<string, { fromCache: boolean; hasPendingWrites: boolean }>();

// Automatic exponential backoff retry timer
let autoRetryTimer: ReturnType<typeof setTimeout> | null = null;
let autoRetryAttempt = 0;
let manualRetryInFlight: Promise<ConnectivityCheckResult> | null = null;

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

function updateAggregateMetadata(key: string, fromCache: boolean, hasPendingWrites: boolean): void {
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

  if (anyServerConfirmed && !anyPending) {
    // Genuine server confirmation received — reset automatic retry counter
    clearAutoRetryTimer();
    autoRetryAttempt = 0;
  }

  reportFirestoreSnapshotState(allFromCache, anyPending);
}

function scheduleAutomaticRetry(uid: string, error: unknown): void {
  if (activeUid !== uid) return;
  const diagnosis = reportFirestoreErrorState(error);

  // Never spin retries if offline (window 'online' handler triggers recovery)
  // or if the backend error is non-retryable (e.g. missing DB or expired auth requiring re-login)
  if (!diagnosis.retryable || diagnosis.state === 'offline') {
    clearAutoRetryTimer();
    return;
  }

  if (autoRetryTimer) {
    // Already have a scheduled retry in flight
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
    if (activeUid !== uid) return;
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

    if (activeUid !== uid) return;

    if (check.ok) {
      autoRetryAttempt = 0;
      attachListenersInternal(uid);
    } else if (check.state === 'offline') {
      return;
    } else if (autoRetryAttempt < MAX_AUTO_RETRY_ATTEMPTS && check.state === 'retrying') {
      scheduleAutomaticRetry(uid, new Error(check.message));
    } else {
      updateConnectionStatus({
        state: 'sync_failed',
        retryAttempt: autoRetryAttempt,
        nextRetryInMs: null,
        message: check.message,
        lastErrorCode: check.code,
        requiresReauth: check.requiresReauth,
      });
    }
  }, delayMs);
}

function logSnapshotError(uid: string, error: unknown, operationType: OperationType, path: string): void {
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
  scheduleAutomaticRetry(uid, error);
}

// Strict UID filter + deduplication by doc ID on every collection mapper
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
  items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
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
  return items;
}

function detachListenersOnly(): void {
  activeUnsubs.forEach((unsub) => {
    try {
      unsub();
    } catch {
      // Ignore cleanup errors
    }
  });
  activeUnsubs = [];
  collectionMeta.clear();
}

/**
 * Detaches every active Firestore onSnapshot listener, cancels background retries,
 * and wipes in-memory user data cleanly (prevents cross-account leakage on logout).
 */
export function stopFirestoreSync(): void {
  clearAutoRetryTimer();
  autoRetryAttempt = 0;
  detachListenersOnly();
  activeUid = null;
  emitState(createEmptyState(null));
  resetConnectionStatus();
}

function attachListenersInternal(uid: string): void {
  detachListenersOnly();

  const register = (unsub: Unsubscribe) => {
    activeUnsubs.push(unsub);
  };

  // Helper that attaches an ordered query listener with metadata change tracking
  // and automatically falls back to an unordered bounded query if composite index is not deployed.
  const attachCollectionListener = (
    collectionName: string,
    orderedField: string | null,
    orderedDirection: 'asc' | 'desc',
    maxDocs: number,
    onData: (snap: QuerySnapshot<DocumentData>) => void,
    markLoaded: () => void
  ) => {
    const attachFallback = () => {
      if (activeUid !== uid) return;
      const fallbackQuery = query(
        collection(db, collectionName),
        where('userId', '==', uid),
        limit(maxDocs)
      );
      const fallbackUnsub = onSnapshot(
        fallbackQuery,
        { includeMetadataChanges: true },
        (snap) => {
          if (activeUid !== uid) return;
          updateAggregateMetadata(collectionName, snap.metadata.fromCache, snap.metadata.hasPendingWrites);
          onData(snap);
        },
        (error) => {
          if (activeUid !== uid) return;
          logSnapshotError(uid, error, OperationType.LIST, collectionName);
          markLoaded();
          emitState({
            ...currentState,
            syncError: error instanceof Error ? error.message : String(error),
          });
        }
      );
      register(fallbackUnsub);
    };

    const primaryQuery = orderedField
      ? query(
          collection(db, collectionName),
          where('userId', '==', uid),
          orderBy(orderedField, orderedDirection),
          limit(maxDocs)
        )
      : query(collection(db, collectionName), where('userId', '==', uid), limit(maxDocs));

    let primaryUnsub: Unsubscribe | null = null;
    primaryUnsub = onSnapshot(
      primaryQuery,
      { includeMetadataChanges: true },
      (snap) => {
        if (activeUid !== uid) return;
        updateAggregateMetadata(collectionName, snap.metadata.fromCache, snap.metadata.hasPendingWrites);
        onData(snap);
      },
      (error) => {
        if (activeUid !== uid) return;
        if (orderedField && isMissingIndexError(error)) {
          try {
            primaryUnsub?.();
          } catch {}
          attachFallback();
          return;
        }
        logSnapshotError(uid, error, OperationType.LIST, collectionName);
        markLoaded();
        emitState({
          ...currentState,
          syncError: error instanceof Error ? error.message : String(error),
        });
      }
    );
    register(primaryUnsub);
  };

  // 1. User profile live document listener (users/{uid})
  const userDocUnsub = onSnapshot(
    doc(db, 'users', uid),
    { includeMetadataChanges: true },
    (snap) => {
      if (activeUid !== uid) return;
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
      if (activeUid !== uid) return;
      logSnapshotError(uid, error, OperationType.GET, `users/${uid}`);
      emitState({
        ...currentState,
        syncError: error instanceof Error ? error.message : String(error),
      });
    }
  );
  register(userDocUnsub);

  // 2. Transactions (1 listener, bounded & ordered by date desc)
  attachCollectionListener(
    'transactions',
    'date',
    'desc',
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

  // 3. Categories (1 listener, bounded)
  attachCollectionListener(
    'categories',
    null,
    'asc',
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

  // 4. Budgets (1 listener, bounded)
  attachCollectionListener(
    'budgets',
    'month',
    'desc',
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

  // 5. Savings Goals (1 listener, bounded)
  attachCollectionListener(
    'savingsGoals',
    null,
    'asc',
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

  // 6. Recurring Payments (1 listener, bounded)
  attachCollectionListener(
    'recurringPayments',
    'nextDueDate',
    'asc',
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

  // 7. Split Expenses (1 listener, bounded)
  attachCollectionListener(
    'splitExpenses',
    'date',
    'desc',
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

  // 8. Debts (1 listener, bounded)
  attachCollectionListener(
    'debts',
    'dueDate',
    'asc',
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
 * Reads from IndexedDB persistent local cache first, then streams live deltas from Firestore.
 */
export function startFirestoreSync(rawUid: string): void {
  if (!isFirebaseConfigured || !db) return;
  const uid = sanitizeId(rawUid);

  // Deduplicate: never create duplicate listeners for the same UID
  if (activeUid === uid && activeUnsubs.length > 0) {
    return;
  }

  clearAutoRetryTimer();
  autoRetryAttempt = 0;
  detachListenersOnly();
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
  });

  attachListenersInternal(uid);

  // Kick off a genuine server verification in the background so if the DB is unreachable
  // or misconfigured, the user sees an accurate status rather than staying stuck in "syncing"
  if (navOnline) {
    void verifyCloudConnectivity(uid, { forceTokenRefresh: false, timeoutMs: 8000 }).then((res) => {
      if (activeUid !== uid) return;
      if (!res.ok && res.state === 'retrying') {
        scheduleAutomaticRetry(uid, new Error(res.message));
      }
    });
  }
}

/**
 * Manual Retry trigger for the Retry button:
 * 1. Cancels any pending backoff timer.
 * 2. Refreshes Firebase Auth session token if needed.
 * 3. Runs a genuine server connectivity check & flushes pending offline writes.
 * 4. Re-attaches live listeners and updates UI ONLY after receiving an actual backend response.
 */
export async function performManualCloudRetry(): Promise<ConnectivityCheckResult> {
  if (manualRetryInFlight) {
    return manualRetryInFlight;
  }

  const uid = activeUid || auth?.currentUser?.uid || null;
  clearAutoRetryTimer();
  autoRetryAttempt = 0;

  updateConnectionStatus({
    state: 'syncing',
    retryAttempt: 0,
    nextRetryInMs: null,
    message: 'Checking cloud connectivity and syncing pending changes...',
    lastErrorCode: null,
  });

  const promise = (async (): Promise<ConnectivityCheckResult> => {
    const result = await verifyCloudConnectivity(uid, {
      forceTokenRefresh: true,
      timeoutMs: 9000,
    });

    if (result.ok && uid && activeUid === uid) {
      attachListenersInternal(uid);
      emitState({ ...currentState, syncError: null });
    } else if (!result.ok && result.state !== 'offline') {
      // Surface actual backend failure explicitly instead of misleading "retrying"
      updateConnectionStatus({
        state: 'sync_failed',
        retryAttempt: 0,
        nextRetryInMs: null,
        message: result.message,
        lastErrorCode: result.code,
        requiresReauth: result.requiresReauth,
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

// Automatically trigger real reconnection & pending-write flush when browser regains internet
registerReconnectHook(() => {
  if (activeUid) {
    void performManualCloudRetry();
  }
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

export function retryFirestoreSync(): Promise<ConnectivityCheckResult> {
  return performManualCloudRetry();
}
