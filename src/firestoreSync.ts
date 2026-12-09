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
  isFirebaseConfigured,
  formatTimestamp,
  sanitizeId,
  isMissingIndexError,
  reportFirestoreSnapshotState,
  reportFirestoreErrorState,
  formatFriendlyFirestoreError,
  OperationType,
  auth,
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
    syncError: null,
  };
}

// Singleton active listener registry — guarantees at most ONE onSnapshot listener
// per collection across the entire app, preventing duplicate subscriptions.
let activeUid: string | null = null;
let activeUnsubs: Unsubscribe[] = [];
let currentState: LiveUserDataState = createEmptyState(null);
const subscribers = new Set<(state: LiveUserDataState) => void>();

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

function emitState(next: LiveUserDataState) {
  currentState = next;
  subscribers.forEach((cb) => {
    try {
      cb(currentState);
    } catch {
      // Ignore listener errors
    }
  });
}

function logSnapshotError(error: unknown, operationType: OperationType, path: string) {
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
  reportFirestoreErrorState(error);
}

function mapTransactionSnapshot(snap: QuerySnapshot<DocumentData>): Transaction[] {
  const items: Transaction[] = snap.docs.map((d) => {
    const data = d.data();
    return {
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
    };
  });
  items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return items;
}

function mapCategorySnapshot(snap: QuerySnapshot<DocumentData>): Category[] {
  const custom: Category[] = snap.docs.map((d) => {
    const data = d.data();
    return {
      id: d.id,
      userId: data.userId,
      name: data.name,
      kind: data.kind === 'income' ? 'income' : 'expense',
      color: data.color || '#2dd4bf',
      icon: data.icon || 'Tag',
      isEssential: !!data.isEssential,
      createdAt: formatTimestamp(data.createdAt),
      updatedAt: formatTimestamp(data.updatedAt),
    };
  });
  return [...DEFAULT_SYSTEM_CATEGORIES, ...custom];
}

function mapBudgetSnapshot(snap: QuerySnapshot<DocumentData>): Budget[] {
  return snap.docs.map((d) => {
    const data = d.data();
    return {
      id: d.id,
      userId: data.userId,
      categoryId: data.categoryId,
      period: data.period || 'monthly',
      month: data.month,
      amount: Number(data.amount) || 0,
      warningThreshold: Number(data.warningThreshold) || 80,
      createdAt: formatTimestamp(data.createdAt),
      updatedAt: formatTimestamp(data.updatedAt),
    };
  });
}

function mapGoalSnapshot(snap: QuerySnapshot<DocumentData>): SavingsGoal[] {
  return snap.docs.map((d) => {
    const data = d.data();
    return {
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
    };
  });
}

function mapRecurringSnapshot(snap: QuerySnapshot<DocumentData>): RecurringPayment[] {
  return snap.docs.map((d) => {
    const data = d.data();
    return {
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
    };
  });
}

function mapSplitSnapshot(snap: QuerySnapshot<DocumentData>): SplitExpense[] {
  return snap.docs.map((d) => {
    const data = d.data();
    return {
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
    };
  });
}

function mapDebtSnapshot(snap: QuerySnapshot<DocumentData>): DebtRecord[] {
  return snap.docs.map((d) => {
    const data = d.data();
    return {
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
    };
  });
}

/**
 * Detaches every active Firestore onSnapshot listener cleanly.
 */
export function stopFirestoreSync(): void {
  activeUnsubs.forEach((unsub) => {
    try {
      unsub();
    } catch {
      // Ignore cleanup errors
    }
  });
  activeUnsubs = [];
  activeUid = null;
  emitState(createEmptyState(null));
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

  stopFirestoreSync();
  activeUid = uid;
  emitState(createEmptyState(uid));

  const register = (unsub: Unsubscribe) => {
    activeUnsubs.push(unsub);
  };

  // Helper that attaches an ordered query listener and automatically falls back
  // to an unordered bounded query if the composite index is not yet created.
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
        { includeMetadataChanges: false },
        (snap) => {
          if (activeUid !== uid) return;
          reportFirestoreSnapshotState(snap.metadata.fromCache);
          onData(snap);
        },
        (error) => {
          if (activeUid !== uid) return;
          logSnapshotError(error, OperationType.LIST, collectionName);
          markLoaded();
          emitState({
            ...currentState,
            syncError: formatFriendlyFirestoreError(error),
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
      { includeMetadataChanges: false },
      (snap) => {
        if (activeUid !== uid) return;
        reportFirestoreSnapshotState(snap.metadata.fromCache);
        onData(snap);
      },
      (error) => {
        if (activeUid !== uid) return;
        if (orderedField && isMissingIndexError(error)) {
          // Composite index not deployed yet — seamlessly downgrade without disrupting UI
          try {
            primaryUnsub?.();
          } catch {}
          attachFallback();
          return;
        }
        logSnapshotError(error, OperationType.LIST, collectionName);
        markLoaded();
        emitState({
          ...currentState,
          syncError: formatFriendlyFirestoreError(error),
        });
      }
    );
    register(primaryUnsub);
  };

  // 1. User profile live document listener (users/{uid})
  const userDocUnsub = onSnapshot(
    doc(db, 'users', uid),
    { includeMetadataChanges: false },
    (snap) => {
      if (activeUid !== uid) return;
      reportFirestoreSnapshotState(snap.metadata.fromCache);
      if (snap.exists()) {
        const data = snap.data();
        emitState({
          ...currentState,
          fromCache: snap.metadata.fromCache,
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
      logSnapshotError(error, OperationType.GET, `users/${uid}`);
      emitState({
        ...currentState,
        syncError: formatFriendlyFirestoreError(error),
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
        transactions: mapTransactionSnapshot(snap),
        fromCache: snap.metadata.fromCache,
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
        categories: mapCategorySnapshot(snap),
        fromCache: snap.metadata.fromCache,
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
        budgets: mapBudgetSnapshot(snap),
        fromCache: snap.metadata.fromCache,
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
        goals: mapGoalSnapshot(snap),
        fromCache: snap.metadata.fromCache,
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
        recurring: mapRecurringSnapshot(snap),
        fromCache: snap.metadata.fromCache,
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
        splits: mapSplitSnapshot(snap),
        fromCache: snap.metadata.fromCache,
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
        debts: mapDebtSnapshot(snap),
        fromCache: snap.metadata.fromCache,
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

export function retryFirestoreSync(): void {
  if (!activeUid) return;
  const uidToRestart = activeUid;
  stopFirestoreSync();
  startFirestoreSync(uidToRestart);
}
