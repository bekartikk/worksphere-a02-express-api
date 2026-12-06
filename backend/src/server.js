import { app } from "./app.js";
import { env } from "./config/env.js";
import { checkDatabase, pool } from "./db/pool.js";
import { installGracefulShutdown } from "./server-lifecycle.js";

try {
  await checkDatabase();
} catch {
  console.error("WorkSphere API startup blocked: configure an available database connection using the worksphere_app runtime role.");
  await pool?.end().catch(() => {});
  process.exit(1);
}

const server = app.listen(env.port, env.host, () => console.log(`WorkSphere API gateway listening on port ${env.port}`));
installGracefulShutdown({ server, closeResources: () => pool?.end() });
