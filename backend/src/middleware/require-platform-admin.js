import { withAuthenticatedSessionContext } from "../db/session-context.js";

/** Must be mounted after createAuthenticationMiddleware. */
export function createPlatformAdminMiddleware({ pool }) {
  return async function requirePlatformAdmin(request, response, next) {
    const sessionTokenHash = request.auth?.sessionTokenHash;
    if (typeof sessionTokenHash !== "string") {
      response.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Authentication required" } });
      return;
    }

    let isPlatformAdmin;
    try {
      isPlatformAdmin = await withAuthenticatedSessionContext(pool, sessionTokenHash, async (client) => {
        const result = await client.query(
          "SELECT worksphere_auth.is_current_platform_admin() AS is_platform_admin"
        );
        return result.rows[0]?.is_platform_admin === true;
      });
    } catch {
      response.status(503).json({
        error: { code: "AUTHORIZATION_UNAVAILABLE", message: "Authorization is temporarily unavailable" }
      });
      return;
    }

    if (!isPlatformAdmin) {
      response.status(403).json({ error: { code: "FORBIDDEN", message: "Platform administrator access required" } });
      return;
    }
    request.isPlatformAdmin = true;
    next();
  };
}
