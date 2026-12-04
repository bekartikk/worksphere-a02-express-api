import test from "node:test";
import pg from "pg";
import {
  isTransactionIntegrationEnabled,
  resolveTransactionIntegrationTarget,
  verifyTransactionIsolation
} from "../transactions-integration-safety.js";

const postgresTest = isTransactionIntegrationEnabled()
  ? test
  : (name, callback) => test(name, {
      skip: "set WORKSPHERE_RUN_TRANSACTION_INTEGRATION=1 after configuring the verified local test database"
    }, callback);

postgresTest("transaction-local identity settings do not survive pooled connection reuse", async () => {
  const target = await resolveTransactionIntegrationTarget();
  const { Pool } = pg;
  const pool = new Pool({ ...target.connectionConfig, max: 1 });
  await verifyTransactionIsolation(pool, target.expectedIdentity);
});
