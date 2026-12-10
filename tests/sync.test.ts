/**
 * Automated Cloud Synchronization, Internal Assertion (ca9/b815), Retry, Backoff & Idempotency Tests
 * Runs via `npm test` (`tsx --test`).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveFirestoreDatabaseId,
  computeBackoffDelayMs,
  diagnoseFirestoreError,
  buildDeterministicDocId,
  getConnectionStatus,
  resetConnectionStatus,
  beginPendingWrite,
  completePendingWrite,
  reportFirestoreSnapshotState,
  reportFirestoreErrorState,
  withFirestoreRetry,
  isFirestoreInternalAssertionError,
  isFirestoreClientFaulted,
  resetClientFaultTrackingForTests,
} from '../src/firebase.ts';
import {
  stopFirestoreSync,
  getLiveSnapshotCache,
  getActiveListenerCountForTests,
} from '../src/firestoreSync.ts';

describe('7. Cloud Firestore Database Resolution & Configuration', () => {
  test('resolves named database for quaint-rite-rn50x when env var is omitted or empty', () => {
    assert.strictEqual(
      resolveFirestoreDatabaseId('quaint-rite-rn50x', '', ''),
      'ai-studio-pennywisestudent-cccf9e65-15d8-4920-9bb8-91308706b858'
    );
    assert.strictEqual(
      resolveFirestoreDatabaseId('quaint-rite-rn50x', '(default)', ''),
      'ai-studio-pennywisestudent-cccf9e65-15d8-4920-9bb8-91308706b858'
    );
  });

  test('prioritizes explicit VITE_FIREBASE_FIRESTORE_DATABASE_ID over local config and fallback', () => {
    assert.strictEqual(
      resolveFirestoreDatabaseId('quaint-rite-rn50x', 'custom-prod-db', 'local-db'),
      'custom-prod-db'
    );
    assert.strictEqual(
      resolveFirestoreDatabaseId('custom-project', '', 'local-named-db'),
      'local-named-db'
    );
  });

  test('returns undefined (default database) for standard Firebase projects without named DB', () => {
    assert.strictEqual(resolveFirestoreDatabaseId('my-standard-firebase-app', '', ''), undefined);
    assert.strictEqual(
      resolveFirestoreDatabaseId('my-standard-firebase-app', '(default)', '(default)'),
      undefined
    );
  });
});

describe('8. Exponential Backoff & Error Diagnosis', () => {
  test('computes bounded exponential backoff delays accurately', () => {
    assert.strictEqual(computeBackoffDelayMs(0, 2000, 30000), 2000);
    assert.strictEqual(computeBackoffDelayMs(1, 2000, 30000), 4000);
    assert.strictEqual(computeBackoffDelayMs(2, 2000, 30000), 8000);
    assert.strictEqual(computeBackoffDelayMs(3, 2000, 30000), 16000);
    assert.strictEqual(computeBackoffDelayMs(4, 2000, 30000), 30000);
    assert.strictEqual(computeBackoffDelayMs(10, 2000, 30000), 30000);
    assert.strictEqual(computeBackoffDelayMs(-2, 2000, 30000), 2000);
  });

  test('diagnoses missing database, auth expiration, permission denied, transient outages, and ca9/b815 assertions distinctly', () => {
    resetClientFaultTrackingForTests();

    const missingDb = diagnoseFirestoreError(
      new Error('The database (default) does not exist for project quaint-rite-rn50x')
    );
    assert.strictEqual(missingDb.state, 'sync_failed');
    assert.strictEqual(missingDb.code, 'not-found');
    assert.strictEqual(missingDb.retryable, false);
    assert.strictEqual(missingDb.requiresReauth, false);

    const expiredAuth = diagnoseFirestoreError({ code: 'auth/user-token-expired' });
    assert.strictEqual(expiredAuth.state, 'sync_failed');
    assert.strictEqual(expiredAuth.requiresReauth, true);
    assert.strictEqual(expiredAuth.retryable, false);

    const permDenied = diagnoseFirestoreError({ code: 'permission-denied' });
    assert.strictEqual(permDenied.state, 'sync_failed');
    assert.strictEqual(permDenied.requiresReauth, true);
    assert.strictEqual(permDenied.retryable, false);

    const transient = diagnoseFirestoreError({ code: 'unavailable' });
    assert.strictEqual(transient.state, 'retrying');
    assert.strictEqual(transient.retryable, true);
    assert.strictEqual(transient.requiresReauth, false);

    const ca9 = diagnoseFirestoreError(
      new Error('FIRESTORE (13.5.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: ca9)')
    );
    assert.strictEqual(ca9.state, 'sync_failed');
    assert.strictEqual(ca9.code, 'internal-assertion');
    assert.strictEqual(ca9.isInternalAssertion, true);
    assert.strictEqual(ca9.retryable, false);

    const b815 = diagnoseFirestoreError(
      new Error('FIRESTORE (13.5.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: b815)')
    );
    assert.strictEqual(b815.state, 'sync_failed');
    assert.strictEqual(b815.code, 'internal-assertion');
    assert.strictEqual(b815.isInternalAssertion, true);
    assert.strictEqual(b815.retryable, false);
  });
});

describe('9. Idempotent Writes, 5-State Cloud Sync Lifecycle & Account Isolation', () => {
  test('generates deterministic document IDs when clientRequestId is provided to prevent duplicate retries', () => {
    const id1 = buildDeterministicDocId('tx', 'req-2026-abc-123');
    const id2 = buildDeterministicDocId('tx', 'req-2026-abc-123');
    assert.strictEqual(id1, id2, 'Retried submission with same clientRequestId must resolve to identical doc ID');
    assert.strictEqual(id1, 'tx_req-2026-abc-123');

    const random1 = buildDeterministicDocId('tx');
    const random2 = buildDeterministicDocId('tx');
    assert.notStrictEqual(random1, random2, 'Distinct requests without clientRequestId must produce unique IDs');
  });

  test('tracks 5-state transitions accurately without falsely claiming Synced from cache', () => {
    resetClientFaultTrackingForTests();
    resetConnectionStatus();
    const initial = getConnectionStatus();
    assert.strictEqual(initial.state, 'syncing');
    assert.strictEqual(initial.lastSyncedAt, null);

    // Cache-only snapshot must NEVER mark the app as Synced
    reportFirestoreSnapshotState(true, false);
    assert.strictEqual(getConnectionStatus().state, 'syncing');
    assert.strictEqual(getConnectionStatus().fromCache, true);
    assert.strictEqual(getConnectionStatus().lastSyncedAt, null);

    // Server-confirmed snapshot without pending writes marks Synced
    reportFirestoreSnapshotState(false, false);
    const synced = getConnectionStatus();
    assert.strictEqual(synced.state, 'synced');
    assert.strictEqual(synced.fromCache, false);
    assert.ok(synced.lastSyncedAt, 'Synced state must record server confirmation timestamp');

    // Pending write transitions to Syncing until server ack completes
    beginPendingWrite();
    assert.strictEqual(getConnectionStatus().state, 'syncing');
    assert.strictEqual(getConnectionStatus().pendingWritesCount, 1);
    assert.strictEqual(getConnectionStatus().hasPendingWrites, true);

    completePendingWrite(true);
    assert.strictEqual(getConnectionStatus().state, 'synced');
    assert.strictEqual(getConnectionStatus().pendingWritesCount, 0);
    assert.strictEqual(getConnectionStatus().hasPendingWrites, false);

    // Transient failure transitions to Retrying
    reportFirestoreErrorState({ code: 'unavailable' });
    assert.strictEqual(getConnectionStatus().state, 'retrying');

    // Auth expiration transitions to Sync failed with requiresReauth
    reportFirestoreErrorState({ code: 'unauthenticated' });
    assert.strictEqual(getConnectionStatus().state, 'sync_failed');
    assert.strictEqual(getConnectionStatus().requiresReauth, true);

    // Logout cleanup resets sync state, detaches listeners, and wipes live cache completely
    stopFirestoreSync();
    assert.strictEqual(getActiveListenerCountForTests(), 0);
    assert.strictEqual(getConnectionStatus().state, 'syncing');
    assert.strictEqual(getConnectionStatus().lastSyncedAt, null);
    assert.strictEqual(getLiveSnapshotCache('any-user-id'), null);
  });

  test('withFirestoreRetry retries transient failures, halts permanent errors, and circuit-breaks ca9/b815 assertions', async () => {
    resetClientFaultTrackingForTests();
    resetConnectionStatus();

    let transientAttempts = 0;
    const result = await withFirestoreRetry(
      async () => {
        transientAttempts++;
        if (transientAttempts < 2) {
          throw Object.assign(new Error('Service unavailable'), { code: 'unavailable' });
        }
        return 'ok';
      },
      { maxRetries: 2, baseDelayMs: 10 }
    );
    assert.strictEqual(result, 'ok');
    assert.strictEqual(transientAttempts, 2);

    let permanentAttempts = 0;
    await assert.rejects(
      () =>
        withFirestoreRetry(
          async () => {
            permanentAttempts++;
            throw Object.assign(new Error('Database does not exist for project'), { code: 'not-found' });
          },
          { maxRetries: 2, baseDelayMs: 10 }
        ),
      /does not exist/
    );
    assert.strictEqual(permanentAttempts, 1, 'Permanent not-found errors must not spin useless retries');

    // Fatal SDK internal assertion (ca9 -> b815): must fail fast, latch faulted flag, and block cascade retries
    assert.strictEqual(
      isFirestoreInternalAssertionError(
        new Error('FIRESTORE (13.5.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: ca9)')
      ),
      true
    );
    assert.strictEqual(
      isFirestoreInternalAssertionError(
        new Error('FIRESTORE (13.5.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: b815)')
      ),
      true
    );

    let assertionAttempts = 0;
    await assert.rejects(
      () =>
        withFirestoreRetry(
          async () => {
            assertionAttempts++;
            throw new Error('FIRESTORE (13.5.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: ca9)');
          },
          { maxRetries: 3, baseDelayMs: 10 }
        ),
      /ID: ca9/
    );
    assert.strictEqual(assertionAttempts, 1, 'Internal assertion must NEVER retry against broken AsyncQueue');
    assert.strictEqual(isFirestoreClientFaulted(), true, 'Client fault latch must engage immediately');
    assert.strictEqual(getConnectionStatus().state, 'sync_failed');
    assert.strictEqual(getConnectionStatus().lastErrorCode, 'internal-assertion');

    // Follow-up calls while faulted must short-circuit BEFORE touching the broken Firestore AsyncQueue
    let followUpExecutions = 0;
    await assert.rejects(
      () =>
        withFirestoreRetry(async () => {
          followUpExecutions++;
          return 'should-not-run';
        }),
      /recovery/i
    );
    assert.strictEqual(followUpExecutions, 0, 'Faulted client must short-circuit before triggering b815 cascade');

    resetClientFaultTrackingForTests();
    resetConnectionStatus();
  });
});

describe('10. Firestore ca9/b815 Architectural Regression Guards', () => {
  test('firebase.ts enforces singleton app init, preserves IndexedDB data, and avoids redundant enableNetwork calls', () => {
    const firebaseSrc = fs.readFileSync(path.resolve('src/firebase.ts'), 'utf8');
    const firebaseCodeOnly = firebaseSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.ok(
      firebaseCodeOnly.includes('getApps().length > 0 ? getApp() : initializeApp(firebaseConfig)'),
      'Must guard initializeApp with getApps() singleton check'
    );
    assert.strictEqual(
      firebaseCodeOnly.includes('clearIndexedDbPersistence'),
      false,
      'Must NEVER clear IndexedDB persistence or wipe local user data'
    );
    assert.strictEqual(
      /\benableNetwork\s*\(/.test(firebaseCodeOnly),
      false,
      'Must not call redundant enableNetwork() during active WatchStream / online transitions'
    );
  });

  test('firestoreSync.ts avoids composite-index WatchStream rejections and preserves healthy listeners on retry', () => {
    const syncSrc = fs.readFileSync(path.resolve('src/firestoreSync.ts'), 'utf8');
    assert.strictEqual(
      /\borderBy\s*\(/.test(syncSrc),
      false,
      'Per-user live listeners must use single-field userId queries with in-memory sort to prevent composite-index watch-target rejection storms'
    );
    assert.ok(
      syncSrc.includes('activeListeners = new Map'),
      'Must track listeners individually by collection key so healthy listeners are never torn down on retry'
    );
    assert.ok(
      syncSrc.includes('if (data.userId !== uid) continue;'),
      'Must preserve strict client-side UID account isolation on every collection mapper'
    );
  });
});
