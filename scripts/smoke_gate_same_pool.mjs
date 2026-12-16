/**
 * smoke_gate_same_pool.mjs — minimal regression test for withCheckedGate same-pool rejection.
 * 
 * This test:
 * 1. Creates fake pool that counts connect calls without network/DB operations
 * 2. Calls withCheckedGate(fakePool, fakePool, callback) using SAME pool as both arguments
 * 3. Expects immediate GATE_SECURITY_UNSAFE rejection WITHOUT calling pool.connect at all
 * 4. Expects callback NOT invoked (counter stays 0)
 * 
 * Any success/wrong exception/connect call → exit 1.
 * No paths/addresses/secrets involved. Pure synthetic test.
 */

import { withCheckedGate } from '../apps/api/src/gate-security-transaction.ts';

function log(msg) {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] ${msg}`);
}

function error(msg) {
  const timestamp = new Date().toISOString();
  console.error(`[${timestamp}] ERROR: ${msg}`);
}

async function main() {
  let stage = 'init';
  
  // Counters accessible in both try and catch blocks
  let connectCallCount = 0;
  let callbackInvoked = false;
  let callbackCounter = 0;
  
  try {
    // Step 1: Create fake pool with counting behavior (no network/DB)
    stage = 'create-fake-pool';
    
    const fakeClient = {
      query: async () => ({ rows: [] }),
      release: () => {},
    };
    
    // Fake pool: counts connect calls but doesn't actually connect to anything
    const fakePool = {
      connect: async () => {
        connectCallCount++;
        return fakeClient;
      },
    };
    
    log(`✓ Fake pool created (connectCallCount starts at ${connectCallCount})`);
    
    // Step 2: Call withCheckedGate with SAME pool as both runtime and operator pools
    stage = 'call-with-checked-gate';
    
    const result = await withCheckedGate(fakePool, fakePool, async () => {
      callbackInvoked = true;
      callbackCounter++;
      return 'callback-result';
    });
    
    // Step 3: Verify expected behavior — immediate rejection without calling connect
    stage = 'verify-behavior';
    
    if (connectCallCount > 0) {
      error(`SAME_POOL_NOT_REJECTED_EARLY: pool.connect was called ${connectCallCount} time(s), but should NOT have been called at all.`);
      process.exit(1);
    }
    
    if (callbackInvoked) {
      error(`UNEXPECTED_CALLBACK_INVOCATION: callback was invoked, but should NOT have been called. counter=${callbackCounter}`);
      process.exit(1);
    }
    
    // If we reach here, withCheckedGate succeeded unexpectedly (should reject)
    error(`Unexpected success: withCheckedGate returned result instead of rejecting with GATE_SECURITY_UNSAFE.`);
    console.log('FAIL: smoke_gate_same_pool — expected rejection but got success');
    process.exitCode = 1;
    
  } catch (err) {
    // Expected: GATE_SECURITY_UNSAFE rejection
    if (err.message !== 'GATE_SECURITY_UNSAFE') {
      error(`Unexpected error at stage=${stage}, code=${err.code || err.message}`);
      process.exit(1);
    }
    
    // CRITICAL: Assert counters in catch block after receiving expected exception
    stage = 'verify-counters-in-catch';
    
    if (connectCallCount !== 0) {
      error(`SAME_POOL_NOT_REJECTED_EARLY: pool.connect was called ${connectCallCount} time(s), but should NOT have been called at all.`);
      process.exit(1);
    }
    
    if (callbackCounter !== 0) {
      error(`UNEXPECTED_CALLBACK_INVOCATION: callback was invoked, but should NOT have been called. counter=${callbackCounter}`);
      process.exit(1);
    }
    
    log(`✓ Negative case passed: withCheckedGate correctly rejected with GATE_SECURITY_UNSAFE`);
    console.log('PASS: smoke_gate_same_pool completed successfully');
    process.exitCode = 0;
    
  } finally {
    // No timers to clean up (pure synthetic test)
    log('✓ Cleanup complete');
  }
}

main().catch(err => {
  error(`Fatal error: ${err.message}`);
  process.exit(1);
});