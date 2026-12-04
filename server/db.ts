/**
 * File-backed ACID Persistent Database with Decimal Precision and User Isolation
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
  DatabaseSchema,
  User,
  Category,
  Transaction,
  Budget,
  SavingsGoal,
  RecurringPayment,
  SplitExpense,
  DebtRecord,
} from './types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../data');
const DB_FILE = path.resolve(DATA_DIR, 'db.json');

// Ensure data folder exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export const DEFAULT_STUDENT_CATEGORIES: Omit<Category, 'userId'>[] = [
  // Expenses
  { id: 'cat-food', name: 'Food & Mess', kind: 'expense', color: '#10b981', icon: 'Utensils', isEssential: true },
  { id: 'cat-hostel', name: 'Hostel & Rent', kind: 'expense', color: '#06b6d4', icon: 'Home', isEssential: true },
  { id: 'cat-books', name: 'Books & Academics', kind: 'expense', color: '#3b82f6', icon: 'BookOpen', isEssential: true },
  { id: 'cat-fees', name: 'College Fees', kind: 'expense', color: '#6366f1', icon: 'GraduationCap', isEssential: true },
  { id: 'cat-transport', name: 'Transport & Commute', kind: 'expense', color: '#8b5cf6', icon: 'Bus', isEssential: true },
  { id: 'cat-bills', name: 'Bills & Mobile Recharge', kind: 'expense', color: '#ec4899', icon: 'Smartphone', isEssential: true },
  { id: 'cat-health', name: 'Health & Pharmacy', kind: 'expense', color: '#14b8a6', icon: 'HeartPulse', isEssential: true },
  { id: 'cat-entertainment', name: 'Entertainment & Outings', kind: 'expense', color: '#f59e0b', icon: 'Film', isEssential: false },
  { id: 'cat-shopping', name: 'Shopping & Gear', kind: 'expense', color: '#f97316', icon: 'ShoppingBag', isEssential: false },
  { id: 'cat-personal', name: 'Personal Care', kind: 'expense', color: '#eab308', icon: 'Sparkles', isEssential: false },
  { id: 'cat-other-exp', name: 'Other Expenses', kind: 'expense', color: '#64748b', icon: 'MoreHorizontal', isEssential: false },
  // Income
  { id: 'cat-allowance', name: 'Allowance / Pocket Money', kind: 'income', color: '#10b981', icon: 'Wallet', isEssential: true },
  { id: 'cat-scholarship', name: 'Scholarship / Grant', kind: 'income', color: '#06b6d4', icon: 'Award', isEssential: true },
  { id: 'cat-job', name: 'Part-time Job / Internship', kind: 'income', color: '#3b82f6', icon: 'Briefcase', isEssential: true },
  { id: 'cat-freelance', name: 'Freelance / Tutoring', kind: 'income', color: '#8b5cf6', icon: 'Laptop', isEssential: true },
  { id: 'cat-gift', name: 'Gifts & Awards', kind: 'income', color: '#f59e0b', icon: 'Gift', isEssential: false },
  { id: 'cat-other-inc', name: 'Other Income', kind: 'income', color: '#64748b', icon: 'ArrowDownLeft', isEssential: false },
];

/**
 * Precision money formatting (2 decimal places)
 */
export function roundMoney(amount: number | string): number {
  const num = typeof amount === 'string' ? parseFloat(amount) : amount;
  if (isNaN(num) || !isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

class Database {
  private data: DatabaseSchema;

  constructor() {
    this.data = this.load();
  }

  private load(): DatabaseSchema {
    if (fs.existsSync(DB_FILE)) {
      try {
        const raw = fs.readFileSync(DB_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        return {
          users: parsed.users || [],
          categories: parsed.categories || [],
          transactions: parsed.transactions || [],
          budgets: parsed.budgets || [],
          savingsGoals: parsed.savingsGoals || [],
          recurringPayments: parsed.recurringPayments || [],
          splitExpenses: parsed.splitExpenses || [],
          debts: parsed.debts || [],
        };
      } catch (err) {
        console.error('Error reading db.json, creating clean schema:', err);
      }
    }
    return {
      users: [],
      categories: DEFAULT_STUDENT_CATEGORIES.map((c) => ({ ...c, userId: null })),
      transactions: [],
      budgets: [],
      savingsGoals: [],
      recurringPayments: [],
      splitExpenses: [],
      debts: [],
    };
  }

  /**
   * Atomic flush to disk
   */
  private save(): void {
    const tempFile = `${DB_FILE}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload = JSON.stringify(this.data, null, 2);
    fs.writeFileSync(tempFile, payload, 'utf-8');
    fs.renameSync(tempFile, DB_FILE);
  }

  // --- User Operations ---
  public getUserById(id: string): User | undefined {
    return this.data.users.find((u) => u.id === id);
  }

  public getUserByEmail(email: string): User | undefined {
    return this.data.users.find((u) => u.email.toLowerCase() === email.toLowerCase());
  }

  public createUser(user: User): User {
    this.data.users.push(user);
    this.save();
    return user;
  }

  public updateUser(id: string, updates: Partial<User>): User | null {
    const idx = this.data.users.findIndex((u) => u.id === id);
    if (idx === -1) return null;
    this.data.users[idx] = { ...this.data.users[idx], ...updates };
    this.save();
    return this.data.users[idx];
  }

  public deleteUser(id: string): boolean {
    this.data.users = this.data.users.filter((u) => u.id !== id);
    this.data.transactions = this.data.transactions.filter((t) => t.userId !== id);
    this.data.budgets = this.data.budgets.filter((b) => b.userId !== id);
    this.data.savingsGoals = this.data.savingsGoals.filter((g) => g.userId !== id);
    this.data.recurringPayments = this.data.recurringPayments.filter((r) => r.userId !== id);
    this.data.splitExpenses = this.data.splitExpenses.filter((s) => s.userId !== id);
    this.data.debts = this.data.debts.filter((d) => d.userId !== id);
    this.save();
    return true;
  }

  // --- Category Operations ---
  public getCategories(userId: string): Category[] {
    return this.data.categories.filter((c) => c.userId === null || c.userId === userId);
  }

  public createCategory(userId: string, category: Omit<Category, 'id' | 'userId'>): Category {
    const newCat: Category = {
      ...category,
      id: 'cat-' + crypto.randomUUID(),
      userId,
    };
    this.data.categories.push(newCat);
    this.save();
    return newCat;
  }

  public deleteCategory(userId: string, categoryId: string): boolean {
    const idx = this.data.categories.findIndex((c) => c.id === categoryId && c.userId === userId);
    if (idx === -1) return false;
    this.data.categories.splice(idx, 1);
    this.save();
    return true;
  }

  // --- Transaction Operations ---
  public getTransactions(userId: string): Transaction[] {
    return this.data.transactions
      .filter((t) => t.userId === userId)
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  public getTransactionById(userId: string, id: string): Transaction | undefined {
    return this.data.transactions.find((t) => t.id === id && t.userId === userId);
  }

  public createTransaction(userId: string, tx: Omit<Transaction, 'id' | 'userId' | 'createdAt' | 'updatedAt'>): Transaction {
    const newTx: Transaction = {
      ...tx,
      id: 'tx-' + crypto.randomUUID(),
      userId,
      amount: roundMoney(tx.amount),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.data.transactions.push(newTx);
    this.save();
    return newTx;
  }

  public updateTransaction(userId: string, id: string, updates: Partial<Transaction>): Transaction | null {
    const idx = this.data.transactions.findIndex((t) => t.id === id && t.userId === userId);
    if (idx === -1) return null;
    if (updates.amount !== undefined) {
      updates.amount = roundMoney(updates.amount);
    }
    this.data.transactions[idx] = {
      ...this.data.transactions[idx],
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.data.transactions[idx];
  }

  public deleteTransaction(userId: string, id: string): boolean {
    const prevLen = this.data.transactions.length;
    this.data.transactions = this.data.transactions.filter((t) => !(t.id === id && t.userId === userId));
    if (this.data.transactions.length !== prevLen) {
      this.save();
      return true;
    }
    return false;
  }

  public bulkDeleteTransactions(userId: string, ids: string[]): number {
    const set = new Set(ids);
    const prevLen = this.data.transactions.length;
    this.data.transactions = this.data.transactions.filter((t) => !(t.userId === userId && set.has(t.id)));
    const deletedCount = prevLen - this.data.transactions.length;
    if (deletedCount > 0) {
      this.save();
    }
    return deletedCount;
  }

  // --- Budgets Operations ---
  public getBudgets(userId: string, month?: string): Budget[] {
    return this.data.budgets.filter((b) => b.userId === userId && (!month || b.month === month));
  }

  public setBudget(userId: string, budget: Omit<Budget, 'id' | 'userId'>): Budget {
    const existingIdx = this.data.budgets.findIndex(
      (b) => b.userId === userId && b.month === budget.month && b.categoryId === budget.categoryId
    );
    const amount = roundMoney(budget.amount);
    if (existingIdx !== -1) {
      this.data.budgets[existingIdx].amount = amount;
      this.data.budgets[existingIdx].warningThreshold = budget.warningThreshold || 80;
      this.save();
      return this.data.budgets[existingIdx];
    } else {
      const newB: Budget = {
        ...budget,
        id: 'b-' + crypto.randomUUID(),
        userId,
        amount,
        warningThreshold: budget.warningThreshold || 80,
      };
      this.data.budgets.push(newB);
      this.save();
      return newB;
    }
  }

  public deleteBudget(userId: string, id: string): boolean {
    const prevLen = this.data.budgets.length;
    this.data.budgets = this.data.budgets.filter((b) => !(b.id === id && b.userId === userId));
    if (this.data.budgets.length !== prevLen) {
      this.save();
      return true;
    }
    return false;
  }

  // --- Savings Goals ---
  public getSavingsGoals(userId: string): SavingsGoal[] {
    return this.data.savingsGoals.filter((g) => g.userId === userId);
  }

  public createSavingsGoal(userId: string, goal: Omit<SavingsGoal, 'id' | 'userId' | 'createdAt'>): SavingsGoal {
    const newGoal: SavingsGoal = {
      ...goal,
      id: 'goal-' + crypto.randomUUID(),
      userId,
      targetAmount: roundMoney(goal.targetAmount),
      currentAmount: roundMoney(goal.currentAmount || 0),
      createdAt: new Date().toISOString(),
    };
    this.data.savingsGoals.push(newGoal);
    this.save();
    return newGoal;
  }

  public updateSavingsGoal(userId: string, id: string, updates: Partial<SavingsGoal>): SavingsGoal | null {
    const idx = this.data.savingsGoals.findIndex((g) => g.id === id && g.userId === userId);
    if (idx === -1) return null;
    if (updates.targetAmount !== undefined) updates.targetAmount = roundMoney(updates.targetAmount);
    if (updates.currentAmount !== undefined) updates.currentAmount = roundMoney(updates.currentAmount);
    this.data.savingsGoals[idx] = { ...this.data.savingsGoals[idx], ...updates };
    this.save();
    return this.data.savingsGoals[idx];
  }

  public deleteSavingsGoal(userId: string, id: string): boolean {
    const prevLen = this.data.savingsGoals.length;
    this.data.savingsGoals = this.data.savingsGoals.filter((g) => !(g.id === id && g.userId === userId));
    if (this.data.savingsGoals.length !== prevLen) {
      this.save();
      return true;
    }
    return false;
  }

  // --- Recurring Payments ---
  public getRecurring(userId: string): RecurringPayment[] {
    return this.data.recurringPayments.filter((r) => r.userId === userId);
  }

  public createRecurring(userId: string, rec: Omit<RecurringPayment, 'id' | 'userId'>): RecurringPayment {
    const newRec: RecurringPayment = {
      ...rec,
      id: 'rec-' + crypto.randomUUID(),
      userId,
      amount: roundMoney(rec.amount),
    };
    this.data.recurringPayments.push(newRec);
    this.save();
    return newRec;
  }

  public updateRecurring(userId: string, id: string, updates: Partial<RecurringPayment>): RecurringPayment | null {
    const idx = this.data.recurringPayments.findIndex((r) => r.id === id && r.userId === userId);
    if (idx === -1) return null;
    if (updates.amount !== undefined) updates.amount = roundMoney(updates.amount);
    this.data.recurringPayments[idx] = { ...this.data.recurringPayments[idx], ...updates };
    this.save();
    return this.data.recurringPayments[idx];
  }

  public deleteRecurring(userId: string, id: string): boolean {
    const prevLen = this.data.recurringPayments.length;
    this.data.recurringPayments = this.data.recurringPayments.filter((r) => !(r.id === id && r.userId === userId));
    if (this.data.recurringPayments.length !== prevLen) {
      this.save();
      return true;
    }
    return false;
  }

  // --- Split Expenses ---
  public getSplits(userId: string): SplitExpense[] {
    return this.data.splitExpenses.filter((s) => s.userId === userId);
  }

  public createSplit(userId: string, split: Omit<SplitExpense, 'id' | 'userId'>): SplitExpense {
    const newSplit: SplitExpense = {
      ...split,
      id: 'split-' + crypto.randomUUID(),
      userId,
      totalAmount: roundMoney(split.totalAmount),
      userShare: roundMoney(split.userShare),
    };
    this.data.splitExpenses.push(newSplit);
    this.save();
    return newSplit;
  }

  public updateSplit(userId: string, id: string, updates: Partial<SplitExpense>): SplitExpense | null {
    const idx = this.data.splitExpenses.findIndex((s) => s.id === id && s.userId === userId);
    if (idx === -1) return null;
    const { id: _ignoredId, userId: _ignoredUid, ...safeUpdates } = updates;
    if (safeUpdates.totalAmount !== undefined) safeUpdates.totalAmount = roundMoney(safeUpdates.totalAmount);
    if (safeUpdates.userShare !== undefined) safeUpdates.userShare = roundMoney(safeUpdates.userShare);
    this.data.splitExpenses[idx] = { ...this.data.splitExpenses[idx], ...safeUpdates };
    this.save();
    return this.data.splitExpenses[idx];
  }

  public deleteSplit(userId: string, id: string): boolean {
    const prev = this.data.splitExpenses.length;
    this.data.splitExpenses = this.data.splitExpenses.filter((s) => !(s.id === id && s.userId === userId));
    if (this.data.splitExpenses.length !== prev) {
      this.save();
      return true;
    }
    return false;
  }

  // --- Debts ---
  public getDebts(userId: string): DebtRecord[] {
    return this.data.debts.filter((d) => d.userId === userId);
  }

  public createDebt(userId: string, debt: Omit<DebtRecord, 'id' | 'userId' | 'createdAt'>): DebtRecord {
    const newDebt: DebtRecord = {
      ...debt,
      id: 'debt-' + crypto.randomUUID(),
      userId,
      amount: roundMoney(debt.amount),
      createdAt: new Date().toISOString(),
    };
    this.data.debts.push(newDebt);
    this.save();
    return newDebt;
  }

  public updateDebt(userId: string, id: string, updates: Partial<DebtRecord>): DebtRecord | null {
    const idx = this.data.debts.findIndex((d) => d.id === id && d.userId === userId);
    if (idx === -1) return null;
    const { id: _ignoredId, userId: _ignoredUid, createdAt: _ignoredCreated, ...safeUpdates } = updates;
    if (safeUpdates.amount !== undefined) safeUpdates.amount = roundMoney(safeUpdates.amount);
    this.data.debts[idx] = { ...this.data.debts[idx], ...safeUpdates };
    this.save();
    return this.data.debts[idx];
  }

  public deleteDebt(userId: string, id: string): boolean {
    const prev = this.data.debts.length;
    this.data.debts = this.data.debts.filter((d) => !(d.id === id && d.userId === userId));
    if (this.data.debts.length !== prev) {
      this.save();
      return true;
    }
    return false;
  }

  /**
   * Complete data export for privacy compliance
   */
  public exportUserData(userId: string) {
    const user = this.getUserById(userId);
    if (!user) return null;
    return {
      profile: {
        id: user.id,
        name: user.name,
        email: user.email,
        currency: user.currency,
        college: user.collegeName,
        semester: user.degreeSemester,
        createdAt: user.createdAt,
      },
      categories: this.getCategories(userId),
      transactions: this.getTransactions(userId),
      budgets: this.getBudgets(userId),
      savingsGoals: this.getSavingsGoals(userId),
      recurringPayments: this.getRecurring(userId),
      splitExpenses: this.getSplits(userId),
      debts: this.getDebts(userId),
      exportDate: new Date().toISOString(),
    };
  }
}

export const db = new Database();
