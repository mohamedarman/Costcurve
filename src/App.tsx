/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useMemo, Suspense, lazy } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { Navbar } from './components/Navbar.tsx';
import { Sidebar, NavTab } from './components/Sidebar.tsx';
import { DashboardView } from './components/DashboardView.tsx';
import { AuthModal } from './components/AuthModal.tsx';
import { AppShellSkeleton, ViewSkeleton } from './components/AppSkeleton.tsx';
import { ConnectionBanner } from './components/ConnectionBanner.tsx';
import {
  User,
  Transaction,
  Category,
  Budget,
  BudgetResponse,
  SavingsGoal,
  RecurringPayment,
  SplitExpense,
  DebtRecord,
  AnalyticsResponse,
  FinancialInsight,
  TransactionKind,
} from './types.ts';
import {
  api,
  clearLegacyLocalStorage,
  ensureUserProfileInFirestore,
  buildInstantUserFromAuth,
} from './api.ts';
import { auth, getRedirectResult, isFirebaseConfigured } from './firebase.ts';
import {
  startFirestoreSync,
  stopFirestoreSync,
  subscribeLiveUserData,
  saveCachedUserProfile,
  LiveUserDataState,
} from './firestoreSync.ts';
import {
  DEFAULT_SYSTEM_CATEGORIES,
  computeBudgetsResponse,
  computeAnalyticsResponse,
  computeInsightsResponse,
} from './financialEngine.ts';
import { clientStore } from './clientStore.ts';

// Code-split secondary views and heavy modals so initial bundle stays lean and fast
const TransactionsView = lazy(() =>
  import('./components/TransactionsView.tsx').then((m) => ({ default: m.TransactionsView }))
);
const BudgetsGoalsView = lazy(() =>
  import('./components/BudgetsGoalsView.tsx').then((m) => ({ default: m.BudgetsGoalsView }))
);
const StudentHubView = lazy(() =>
  import('./components/StudentHubView.tsx').then((m) => ({ default: m.StudentHubView }))
);
const SubscriptionsView = lazy(() =>
  import('./components/SubscriptionsView.tsx').then((m) => ({ default: m.SubscriptionsView }))
);
const AnalyticsView = lazy(() =>
  import('./components/AnalyticsView.tsx').then((m) => ({ default: m.AnalyticsView }))
);
const SettingsReportsView = lazy(() =>
  import('./components/SettingsReportsView.tsx').then((m) => ({ default: m.SettingsReportsView }))
);
const AdminConsoleView = lazy(() =>
  import('./components/AdminConsoleView.tsx').then((m) => ({ default: m.AdminConsoleView }))
);
const AssistantModal = lazy(() =>
  import('./components/AssistantModal.tsx').then((m) => ({ default: m.AssistantModal }))
);
const TransactionFormModal = lazy(() =>
  import('./components/TransactionFormModal.tsx').then((m) => ({ default: m.TransactionFormModal }))
);
const LogoutConfirmModal = lazy(() =>
  import('./components/LogoutConfirmModal.tsx').then((m) => ({ default: m.LogoutConfirmModal }))
);

function applyThemeClass(theme?: string) {
  if (theme === 'light') {
    document.documentElement.classList.remove('dark');
  } else {
    document.documentElement.classList.add('dark');
  }
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authMode, setAuthMode] = useState<'firebase' | 'local' | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [currentTab, setCurrentTab] = useState<NavTab>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [currency, setCurrency] = useState('₹');

  // Single-source-of-truth collection states (populated by onSnapshot in Firebase mode, or clientStore in local mode)
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [categories, setCategories] = useState<Category[]>([...DEFAULT_SYSTEM_CATEGORIES]);
  const [rawBudgets, setRawBudgets] = useState<Budget[]>([]);
  const [goals, setGoals] = useState<SavingsGoal[]>([]);
  const [recurring, setRecurring] = useState<RecurringPayment[]>([]);
  const [splits, setSplits] = useState<SplitExpense[]>([]);
  const [debts, setDebts] = useState<DebtRecord[]>([]);
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  // Modals
  const [showAddTxModal, setShowAddTxModal] = useState(false);
  const [addTxDefaultKind, setAddTxDefaultKind] = useState<TransactionKind>('expense');
  const [txToEdit, setTxToEdit] = useState<Transaction | null>(null);
  const [showAIModal, setShowAIModal] = useState(false);
  const [showLogoutConfirmModal, setShowLogoutConfirmModal] = useState(false);

  const clearUserDataState = useCallback(() => {
    setTransactions([]);
    setCategories([...DEFAULT_SYSTEM_CATEGORIES]);
    setRawBudgets([]);
    setGoals([]);
    setRecurring([]);
    setSplits([]);
    setDebts([]);
    setIsLoadingData(false);
    setSyncError(null);
  }, []);

  // Derive budgets, analytics, and insights purely in-memory from single live snapshots
  // (eliminates redundant repeated getDocs calls on transactions and categories)
  const budgets: BudgetResponse | null = useMemo(() => {
    if (!user) return null;
    if (authMode === 'local') {
      return clientStore.getBudgets();
    }
    return computeBudgetsResponse(user, rawBudgets, transactions);
  }, [user, authMode, rawBudgets, transactions]);

  const analytics: AnalyticsResponse | null = useMemo(() => {
    if (!user) return null;
    if (authMode === 'local') {
      return clientStore.getAnalytics();
    }
    return computeAnalyticsResponse(user, transactions, categories);
  }, [user, authMode, transactions, categories]);

  const insights: FinancialInsight[] = useMemo(() => {
    if (!user) return [];
    if (authMode === 'local') {
      return clientStore.getInsights().insights;
    }
    return computeInsightsResponse(user, transactions).insights;
  }, [user, authMode, transactions]);

  // Local clientStore refresh helper (used only when running in offline/local email fallback mode)
  const refreshLocalData = useCallback(() => {
    if (!user || user.status === 'suspended' || authMode !== 'local') return;
    try {
      const txRes = clientStore.getTransactions({ limit: 200 });
      setTransactions(txRes.items);
      setCategories(clientStore.getCategories());
      setRawBudgets(clientStore.getBudgets().allBudgets);
      setGoals(clientStore.getGoals());
      setRecurring(clientStore.getRecurring());
      setSplits(clientStore.getSplits());
      setDebts(clientStore.getDebts());
    } catch (err) {
      console.error('Error loading local workspace data:', err);
    }
  }, [user, authMode]);

  // Unified callback passed to child views:
  // In Firebase mode, live onSnapshot listeners update UI automatically with zero refetch storms.
  // In local mode, refreshes local clientStore state immediately.
  const refreshAllData = useCallback(() => {
    if (authMode === 'local') {
      refreshLocalData();
    }
  }, [authMode, refreshLocalData]);

  // Subscribe to Firebase Authentication state changes — NEVER block first render on Firestore network
  useEffect(() => {
    document.documentElement.classList.add('dark');
    clearLegacyLocalStorage();

    if (!isFirebaseConfigured || !auth) {
      const localUser = clientStore.getCurrentUser();
      if (localUser) {
        setAuthMode('local');
        setUser(localUser);
        setCurrency(localUser.currency || '₹');
        applyThemeClass(localUser.theme);
      } else {
        setAuthMode(null);
        setUser(null);
        clearUserDataState();
        setCurrentTab('dashboard');
      }
      setLoadingAuth(false);
      return;
    }

    let cancelled = false;

    // Handle redirect result if mobile browser used signInWithRedirect
    getRedirectResult(auth)
      .then((result) => {
        if (!cancelled && result?.user) {
          clientStore.setCurrentUserId(null);
          const instant = buildInstantUserFromAuth(result.user);
          setAuthMode('firebase');
          setUser(instant);
          setCurrency(instant.currency || '₹');
          applyThemeClass(instant.theme);
          setLoadingAuth(false);
          // Sync full profile in background without blocking UI
          void ensureUserProfileInFirestore(result.user).then((profile) => {
            if (!cancelled) {
              setUser(profile);
              setCurrency(profile.currency || '₹');
              applyThemeClass(profile.theme);
            }
          });
        }
      })
      .catch(() => {
        // Ignore redirect check errors when not returning from redirect
      });

    const unsubscribe = onAuthStateChanged(auth, (fbUser) => {
      if (cancelled) return;

      if (!fbUser) {
        stopFirestoreSync();
        const localUser = clientStore.getCurrentUser();
        if (localUser) {
          setAuthMode('local');
          setUser(localUser);
          setCurrency(localUser.currency || '₹');
          applyThemeClass(localUser.theme);
          setLoadingAuth(false);
          return;
        }

        setAuthMode(null);
        setUser(null);
        clearUserDataState();
        setCurrentTab('dashboard');
        setLoadingAuth(false);
        return;
      }

      // Immediately render UI using cached profile or Auth claims (0ms Firestore wait!)
      clientStore.setCurrentUserId(null);
      const instantUser = buildInstantUserFromAuth(fbUser);
      setAuthMode('firebase');
      setUser(instantUser);
      setCurrency(instantUser.currency || '₹');
      applyThemeClass(instantUser.theme);
      setLoadingAuth(false);

      // Hydrate/create users/{uid} document in the background
      void ensureUserProfileInFirestore(fbUser)
        .then((profile) => {
          if (cancelled) return;
          setUser(profile);
          setCurrency(profile.currency || '₹');
          applyThemeClass(profile.theme);
        })
        .catch((err) => {
          console.warn('Background profile sync warning:', err);
        });
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [clearUserDataState]);

  // Attach exactly ONE onSnapshot listener per collection for Firebase users (auto-cleanup on unmount/UID change)
  const activeUserId = user?.id ?? null;
  const activeUserStatus = user?.status ?? null;

  useEffect(() => {
    if (!activeUserId || activeUserStatus === 'suspended') {
      stopFirestoreSync();
      clearUserDataState();
      return;
    }

    if (authMode === 'local') {
      setIsLoadingData(false);
      refreshLocalData();
      return;
    }

    if (authMode !== 'firebase' || !isFirebaseConfigured) {
      return;
    }

    setIsLoadingData(true);
    startFirestoreSync(activeUserId);

    const unsubLive = subscribeLiveUserData((live: LiveUserDataState) => {
      if (live.uid !== activeUserId) return;

      setTransactions(live.transactions);
      setCategories(live.categories);
      setRawBudgets(live.budgets);
      setGoals(live.goals);
      setRecurring(live.recurring);
      setSplits(live.splits);
      setDebts(live.debts);
      setSyncError(live.syncError);

      if (live.loadedCollections.transactions) {
        setIsLoadingData(false);
      }

      if (live.profile) {
        setUser((prev) => {
          if (!prev || prev.id !== activeUserId) return prev;
          const merged: User = {
            ...prev,
            name: live.profile?.name ?? prev.name,
            email: live.profile?.email || prev.email,
            currency: live.profile?.currency ?? prev.currency,
            theme: live.profile?.theme ?? prev.theme,
            monthlyBudget: live.profile?.monthlyBudget ?? prev.monthlyBudget,
            semesterBudget: live.profile?.semesterBudget ?? prev.semesterBudget,
            semesterEndDate: live.profile?.semesterEndDate ?? prev.semesterEndDate,
            collegeName: live.profile?.collegeName ?? prev.collegeName,
            degreeSemester: live.profile?.degreeSemester ?? prev.degreeSemester,
            status: live.profile?.status ?? prev.status,
            updatedAt: live.profile?.updatedAt ?? prev.updatedAt,
          };
          const unchanged =
            merged.name === prev.name &&
            merged.currency === prev.currency &&
            merged.theme === prev.theme &&
            merged.monthlyBudget === prev.monthlyBudget &&
            merged.semesterBudget === prev.semesterBudget &&
            merged.semesterEndDate === prev.semesterEndDate &&
            merged.collegeName === prev.collegeName &&
            merged.degreeSemester === prev.degreeSemester &&
            merged.status === prev.status;
          if (unchanged) return prev;
          saveCachedUserProfile(merged);
          setCurrency(merged.currency || '₹');
          applyThemeClass(merged.theme);
          return merged;
        });
      }
    });

    // Safety ceiling: stop skeleton pulse even if database is unreachable offline
    const skeletonTimeout = setTimeout(() => {
      setIsLoadingData(false);
    }, 3500);

    return () => {
      clearTimeout(skeletonTimeout);
      unsubLive();
      stopFirestoreSync();
    };
  }, [activeUserId, activeUserStatus, authMode, clearUserDataState, refreshLocalData]);

  const handleLogout = async () => {
    setShowLogoutConfirmModal(false);
    stopFirestoreSync();
    clearUserDataState();
    setAuthMode(null);
    setUser(null);
    setCurrentTab('dashboard');
    try {
      await api.logout();
    } catch (err) {
      console.error('Logout error:', err);
    }
  };

  const handleToggleTheme = () => {
    if (!user) return;
    const newTheme = user.theme === 'dark' ? 'light' : 'dark';
    const nextUser = { ...user, theme: newTheme as 'light' | 'dark' };
    setUser(nextUser);
    saveCachedUserProfile(nextUser);
    applyThemeClass(newTheme);
    api.updateProfile({ theme: newTheme }).catch(console.error);
  };

  const handleCurrencyChange = (newCurr: string) => {
    setCurrency(newCurr);
    if (user) {
      const nextUser = { ...user, currency: newCurr };
      setUser(nextUser);
      saveCachedUserProfile(nextUser);
      api.updateProfile({ currency: newCurr }).catch(console.error);
    }
  };

  const handleOpenAddTx = (defaultKind: TransactionKind = 'expense') => {
    setTxToEdit(null);
    setAddTxDefaultKind(defaultKind);
    setShowAddTxModal(true);
  };

  const handleEditTx = (tx: Transaction) => {
    setTxToEdit(tx);
    setShowAddTxModal(true);
  };

  const handleLogRecurring = async (id: string) => {
    try {
      await api.logRecurringTransaction(id);
      refreshAllData();
    } catch (err: any) {
      console.error(err?.message || err);
    }
  };

  // Non-blocking first render: show app shell skeleton immediately while Auth initializes
  if (loadingAuth) {
    return <AppShellSkeleton />;
  }

  if (!user) {
    return (
      <AuthModal
        onSuccess={(u) => {
          clearUserDataState();
          const mode = isFirebaseConfigured && auth?.currentUser ? 'firebase' : 'local';
          setAuthMode(mode);
          setUser(u);
          setCurrency(u.currency || '₹');
          applyThemeClass(u.theme);
        }}
      />
    );
  }

  // Handle suspended accounts
  if (user.status === 'suspended') {
    return (
      <div className="min-h-screen surface-page text-ink-primary flex items-center justify-center p-6 font-sans">
        <div className="max-w-md w-full p-6 rounded-xl surface-card space-y-4 text-[13px]">
          <div className="text-[12px] font-mono text-negative">Account status: Suspended</div>
          <h1 className="text-[20px] font-medium text-ink-primary">
            Your CostCurve account has been suspended
          </h1>
          <p className="text-ink-secondary leading-relaxed">
            Access to your workspace has been restricted by the platform administrator. If you believe this is an error, please contact the platform owner.
          </p>
          <div className="pt-2">
            <button
              type="button"
              onClick={handleLogout}
              className="h-9 px-4 btn-secondary rounded-lg text-[13px]"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const healthScore = analytics?.currentMonth.healthScore ?? 100;

  return (
    <div className="min-h-screen w-full max-w-full surface-page text-ink-primary flex flex-col font-sans">
      {/* Top Navbar */}
      <Navbar
        user={user}
        onOpenAddTx={handleOpenAddTx}
        onOpenAI={() => setShowAIModal(true)}
        onToggleTheme={handleToggleTheme}
        onLogout={() => setShowLogoutConfirmModal(true)}
        onToggleMobileMenu={() => setMobileMenuOpen(!mobileMenuOpen)}
        currency={currency}
        onCurrencyChange={handleCurrencyChange}
      />

      {/* 5-State Cloud Sync Status Banner (Synced, Syncing, Offline, Retrying, Sync failed) */}
      {authMode === 'firebase' && (
        <ConnectionBanner syncError={syncError} onReauthenticate={handleLogout} />
      )}

      <div className="flex-1 flex min-w-0 w-full">
        {/* Sidebar */}
        <Sidebar
          currentTab={currentTab}
          onSelectTab={setCurrentTab}
          user={user}
          healthScore={healthScore}
          isOpenMobile={mobileMenuOpen}
          onCloseMobile={() => setMobileMenuOpen(false)}
          onOpenAI={() => setShowAIModal(true)}
        />

        {/* Main Content Area */}
        <main className="flex-1 min-w-0 overflow-y-auto p-4 sm:p-6 lg:p-8 max-w-[1440px] mx-auto w-full">
          {currentTab === 'dashboard' && (
            <DashboardView
              user={user}
              currency={currency}
              transactions={transactions}
              budgets={budgets}
              recurring={recurring}
              goals={goals}
              analytics={analytics}
              insights={insights}
              isLoadingData={isLoadingData}
              onOpenAddTx={handleOpenAddTx}
              onNavigateTab={setCurrentTab}
              onLogRecurring={handleLogRecurring}
              onEditTx={handleEditTx}
            />
          )}

          <Suspense fallback={<ViewSkeleton />}>
            {currentTab === 'transactions' && (
              <TransactionsView
                user={user}
                currency={currency}
                transactions={transactions}
                categories={categories}
                onOpenAddTx={handleOpenAddTx}
                onEditTx={handleEditTx}
                onRefresh={refreshAllData}
              />
            )}

            {currentTab === 'budgets' && (
              <BudgetsGoalsView
                user={user}
                currency={currency}
                budgets={budgets}
                goals={goals}
                categories={categories}
                onRefresh={refreshAllData}
              />
            )}

            {currentTab === 'student_hub' && (
              <StudentHubView
                user={user}
                currency={currency}
                splits={splits}
                debts={debts}
                analytics={analytics}
                onRefresh={refreshAllData}
              />
            )}

            {currentTab === 'subscriptions' && (
              <SubscriptionsView
                user={user}
                currency={currency}
                recurring={recurring}
                categories={categories}
                onRefresh={refreshAllData}
                onLogRecurring={handleLogRecurring}
              />
            )}

            {currentTab === 'analytics' && (
              <AnalyticsView
                user={user}
                currency={currency}
                analytics={analytics}
                insights={insights}
              />
            )}

            {currentTab === 'settings' && (
              <SettingsReportsView
                user={user}
                currency={currency}
                categories={categories}
                transactions={transactions}
                budgets={budgets}
                analytics={analytics}
                onRefreshUser={() => {
                  api.getMe(true).then((res) => setUser(res.user)).catch(console.error);
                }}
                onRefreshAll={refreshAllData}
                onLogout={handleLogout}
              />
            )}

            {currentTab === 'admin' && user.isAdmin && (
              <AdminConsoleView currentUser={user} currency={currency} />
            )}
          </Suspense>
        </main>
      </div>

      {/* Lazy-loaded Modals (only downloaded when opened) */}
      <Suspense fallback={null}>
        {showAddTxModal && (
          <TransactionFormModal
            isOpen={showAddTxModal}
            onClose={() => {
              setShowAddTxModal(false);
              setTxToEdit(null);
            }}
            categories={categories}
            currency={currency}
            transactionToEdit={txToEdit}
            defaultKind={addTxDefaultKind}
            onSuccess={refreshAllData}
          />
        )}

        {showAIModal && (
          <AssistantModal
            user={user}
            currency={currency}
            isOpen={showAIModal}
            onClose={() => setShowAIModal(false)}
          />
        )}

        {showLogoutConfirmModal && (
          <LogoutConfirmModal
            isOpen={showLogoutConfirmModal}
            user={user}
            onCancel={() => setShowLogoutConfirmModal(false)}
            onConfirmLogout={handleLogout}
          />
        )}
      </Suspense>
    </div>
  );
}
