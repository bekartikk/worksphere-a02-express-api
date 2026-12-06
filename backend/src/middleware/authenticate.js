import { digestSessionToken, digestSessionTokenHex, readSessionCookie } from "../auth/sessions.js";

export function createAuthenticationMiddleware({ pool, cookieName }) {
  return async function authenticate(request, response, next) {
    const token = readSessionCookie(request, cookieName);
    if (!token) {
      response.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Authentication required" } });
      return;
    }

    try {
      const tokenHash = digestSessionToken(token);
      const result = await pool.query(
        "SELECT * FROM worksphere_auth.authenticate_session($1)",
        [tokenHash]
      );
      const row = result.rows[0];
      if (!row) {
        response.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Authentication required" } });
        return;
      }

      request.auth = Object.freeze({
        userId: row.user_id,
        sessionId: row.session_id,
        sessionTokenHash: digestSessionTokenHex(token)
      });
      request.user = Object.freeze({
        id: row.user_id,
        email: row.email,
        fullName: row.full_name,
        createdAt: row.created_at
      });
      // This is request-start validation. Revoking the session cannot cancel work
      // that has already passed next(); downstream writes may need in-transaction checks.
      next();
    } catch {
      response.status(503).json({ error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Authentication is temporarily unavailable" } });
    }
  };
}
