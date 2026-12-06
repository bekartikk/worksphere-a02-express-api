# Incident Report IR-2026-002: SSE Stream Teardown Deadlock in Realtime Verification

- **Date:** 2026-12-04
- **Severity:** SEV-2 (Availability / socket lifecycle defect caught in unit test runner)
- **Status:** Resolved & regression-tested (`backend/test/unit/a07-realtime.test.js`)

## 1. Summary

When running `backend/test/unit/a07-realtime.test.js`, Test 2 (`SSE endpoint enforces authentication, tenant membership, overrides, cross-tenant isolation, and reconnect replay`) passed all assertions (`ok 1`, live events, and reconnect assertions) yet caused the Node test runner process to hang indefinitely during teardown.

## 2. Root Cause

1. **`node:test` FIFO teardown ordering:** Registering `t.after(() => broker.closeAll())` and `server.close(resolve)` before opening SSE client streams caused `server.close()` to run before `reconnect.close()`.
2. **Missing HTTP response closure in `broker.closeAll()`:** `TenantRealtimeBroker.subscribe` stored only `{ send }`, and `createEventsRouter` did not register its `cleanup()` handler via `{ onClose: cleanup }`, so closing the broker did not clear `heartbeatTimer` or call `response.end()` on open keep-alive SSE streams.
3. **Keep-alive connection pooling:** Default HTTP client pooling kept idle sockets open while `server.close()` awaited connection drain without `server.closeAllConnections?.()`.

## 3. Resolution & Verification

- Added `{ onClose }` hook propagation in [`backend/src/realtime/broker.js`](../../backend/src/realtime/broker.js) and registered `cleanup` in [`backend/src/routes/events.js`](../../backend/src/routes/events.js).
- Updated [`backend/test/unit/a07-realtime.test.js`](../../backend/test/unit/a07-realtime.test.js) to use `agent: false`, explicit `3000ms` request timeouts, `try ... finally` stream cleanup, `server.closeAllConnections?.()`, deterministic polling, and an assertion that `broker.closeAll()` ends active SSE responses.
- Re-verified `node --test test/unit/a07-realtime.test.js` (`3 pass, 0 fail` in ~370ms) and full `backend` `npm.cmd run test:unit`.

## 4. Preventive Guardrails

- All long-lived streaming tests must wrap clients in `try ... finally`, register server connection force-close on teardown, and avoid unbounded sleeps when asserting asynchronous frames.
