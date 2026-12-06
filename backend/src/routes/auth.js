import { Router } from "express";
import { createHash } from "node:crypto";
import { hashPassword, verifyPassword, PasswordWorkCapacityError } from "../auth/passwords.js";
import {
  createRefreshToken, createSessionToken, digestSessionToken, expiredRefreshCookie,
  expiredSessionCookie, refreshCookie, refreshCookieName, readSessionCookie,
  sessionCookie, sessionCookieName
} from "../auth/sessions.js";
import { createOriginGuard, createRateLimiter } from "../auth/request-security.js";
import { createLoginTicket } from "../auth/login-tickets.js";
import { withTransaction } from "../db/transactions.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";

const DUMMY_PASSWORD_HASH = `scrypt$v1$N=32768,r=8,p=1,keylen=64$${Buffer.alloc(16).toString("base64url")}$${Buffer.alloc(64).toString("base64url")}`;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

function safeUser(row) {
  return { id: row.id, email: row.email, fullName: row.full_name, createdAt: row.created_at };
}

function validEmail(value) {
  return typeof value === "string" && value.length <= 320 && EMAIL_PATTERN.test(value);
}

function validationError(response) {
  response.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Name, email, or password is invalid" } });
}

function unavailable(response) {
  response.status(503).json({ error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Authentication is temporarily unavailable" } });
}

export function createAuthHandlers({
  pool,
  nodeEnv,
  diagnosticLogger = console,
  hashPasswordFn = hashPassword,
  verifyPasswordFn = verifyPassword,
  createTokenFn = createSessionToken,
  createRefreshTokenFn = createRefreshToken,
  createLoginTicketFn = createLoginTicket,
  ticketKey,
  ticketKeyId,
  ticketAudience,
  enableRefreshTokens = false
}) {
  const cookieName = sessionCookieName(nodeEnv);
  const refreshName = refreshCookieName(nodeEnv);
  const authentication = createAuthenticationMiddleware({ pool, cookieName });

  return {
    authentication,
    async register(request, response) {
      const { name, email, password } = request.body ?? {};
      const fullName = typeof name === "string" ? name.trim() : "";
      if (!fullName || fullName.length > 160 || typeof email !== "string" || email.length > 320 ||
          typeof password !== "string" || password.length === 0 || Buffer.byteLength(password, "utf8") > 1024) {
        validationError(response);
        return;
      }

      const normalizedEmail = email.trim().toLowerCase();
      if (!validEmail(normalizedEmail)) {
        validationError(response);
        return;
      }

      try {
        const passwordHash = await hashPasswordFn(password);
        const token = createTokenFn();
        const tokenHash = digestSessionToken(token);
        const refreshToken = enableRefreshTokens ? createRefreshTokenFn() : null;
        const refreshTokenHash = refreshToken ? digestSessionToken(refreshToken) : null;
        const user = await withTransaction(pool, async (client) => {
          const inserted = await client.query(
            "SELECT * FROM worksphere_auth.register_user($1, $2, $3, $4)",
            [normalizedEmail, passwordHash, fullName, tokenHash]
          );
          const createdUser = inserted.rows[0];
          if (enableRefreshTokens) {
            const refreshResult = await client.query(
              "SELECT * FROM worksphere_auth.issue_refresh_token($1, $2)",
              [tokenHash, refreshTokenHash]
            );
            createdUser.refresh_expires_at = refreshResult.rows[0]?.refresh_expires_at;
          }
          return createdUser;
        });

        response.setHeader(
          "Set-Cookie",
          enableRefreshTokens
            ? [
                sessionCookie(token, nodeEnv, user.expires_at),
                refreshCookie(refreshToken, nodeEnv, user.refresh_expires_at)
              ]
            : sessionCookie(token, nodeEnv, user.expires_at)
        );
        response.status(201).json({ user: safeUser(user) });
      } catch (error) {
        if (error instanceof PasswordWorkCapacityError) {
          unavailable(response);
        } else if (error?.code === "23505") {
          response.status(409).json({ error: { code: "REGISTRATION_UNAVAILABLE", message: "Unable to register with these details" } });
        } else {
          unavailable(response);
        }
      }
    },

    async login(request, response) {
      const { email, password } = request.body ?? {};
      if (typeof email !== "string" || typeof password !== "string") {
        response.status(401).json({ error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
        return;
      }
      const normalizedEmail = email.trim().toLowerCase();
      let stage = "user_lookup";

      try {
        const result = validEmail(normalizedEmail)
          ? await pool.query(
              "SELECT * FROM worksphere_auth.lookup_user_for_login($1)",
              [normalizedEmail]
            )
          : { rows: [] };
        const row = result.rows[0];
        stage = "password_verification";
        const matches = await verifyPasswordFn(password, row?.password_hash ?? DUMMY_PASSWORD_HASH);
        if (!row || !matches) {
          response.status(401).json({ error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
          return;
        }

        stage = "session_token_generation";
        const token = createTokenFn();
        const tokenHash = digestSessionToken(token);
        const refreshToken = enableRefreshTokens ? createRefreshTokenFn() : null;
        const refreshTokenHash = refreshToken ? digestSessionToken(refreshToken) : null;
        stage = "login_ticket_signing";
        const ticket = createLoginTicketFn({ userId: row.id, tokenHash, audience: ticketAudience, keyId: ticketKeyId, key: ticketKey });
        stage = "session_transaction";
        const session = await withTransaction(pool, async (client) => {
          const created = await client.query(
            "SELECT worksphere_auth.create_login_session_ticket($1, $2, $3, $4, $5, $6, $7) AS expires_at",
            [row.id, tokenHash, ticket.audience, ticket.expiresAtMs, ticket.nonceHex, ticket.keyId, ticket.mac]
          );
          const createdSession = created.rows[0];
          if (enableRefreshTokens) {
            const refreshResult = await client.query(
              "SELECT * FROM worksphere_auth.issue_refresh_token($1, $2)",
              [tokenHash, refreshTokenHash]
            );
            createdSession.refresh_expires_at = refreshResult.rows[0]?.refresh_expires_at;
          }
          return createdSession;
        });

        stage = "session_cookie";
        response.setHeader(
          "Set-Cookie",
          enableRefreshTokens
            ? [
                sessionCookie(token, nodeEnv, session.expires_at),
                refreshCookie(refreshToken, nodeEnv, session.refresh_expires_at)
              ]
            : sessionCookie(token, nodeEnv, session.expires_at)
        );
        response.status(200).json({ user: safeUser(row) });
      } catch (error) {
        const errorName = typeof error?.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name)
          ? error.name
          : "Error";
        const postgresCode = typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
          ? error.code
          : undefined;
        try {
          diagnosticLogger.warn?.("WorkSphere login operation failed", {
            diagnosticId: "WORKSPHERE_LOGIN_FAILURE",
            stage,
            errorName,
            ...(postgresCode ? { postgresCode } : {})
          });
        } catch {
          // Diagnostic logging must never change the generic authentication response.
        }
        if (error instanceof PasswordWorkCapacityError) unavailable(response);
        else unavailable(response);
      }
    },

    async refresh(request, response) {
      if (!enableRefreshTokens) {
        response.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
        return;
      }
      const presentedRefresh = readSessionCookie(request, refreshName);
      if (!presentedRefresh) {
        response.setHeader("Set-Cookie", expiredRefreshCookie(nodeEnv));
        response.status(401).json({
          error: { code: "INVALID_REFRESH_TOKEN", message: "Refresh token is invalid or expired" }
        });
        return;
      }
      if (!pool) {
        unavailable(response);
        return;
      }

      try {
        const currentRefreshHash = digestSessionToken(presentedRefresh);
        const nextRefreshToken = createRefreshTokenFn();
        const nextSessionToken = createTokenFn();
        const nextRefreshHash = digestSessionToken(nextRefreshToken);
        const nextSessionHash = digestSessionToken(nextSessionToken);

        const rotation = await withTransaction(pool, async (client) => {
          const result = await client.query(
            "SELECT * FROM worksphere_auth.rotate_refresh_token($1, $2, $3)",
            [currentRefreshHash, nextRefreshHash, nextSessionHash]
          );
          return result.rows[0];
        });

        if (!rotation || rotation.outcome !== "rotated") {
          if (rotation?.outcome === "reuse_detected") {
            try {
              diagnosticLogger.warn?.("WorkSphere refresh token reuse detected; family revoked", {
                diagnosticId: "WORKSPHERE_REFRESH_REUSE_DETECTED",
                outcome: "reuse_detected"
              });
            } catch {
              // Diagnostic logging must never alter generic auth responses.
            }
          }
          response.setHeader("Set-Cookie", [
            expiredSessionCookie(nodeEnv),
            expiredRefreshCookie(nodeEnv)
          ]);
          response.status(401).json({
            error: { code: "INVALID_REFRESH_TOKEN", message: "Refresh token is invalid or expired" }
          });
          return;
        }

        response.setHeader("Set-Cookie", [
          sessionCookie(nextSessionToken, nodeEnv, rotation.session_expires_at),
          refreshCookie(nextRefreshToken, nodeEnv, rotation.refresh_expires_at)
        ]);
        response.status(200).json({
          user: {
            id: rotation.user_id,
            email: rotation.email,
            fullName: rotation.full_name,
            createdAt: rotation.user_created_at
          }
        });
      } catch {
        unavailable(response);
      }
    },

    async logout(request, response) {
      const token = readSessionCookie(request, cookieName);
      const presentedRefresh = enableRefreshTokens ? readSessionCookie(request, refreshName) : null;
      let failed = false;
      if (!pool) {
        failed = true;
      } else if (token || (enableRefreshTokens && presentedRefresh)) {
        const runRevocations = async (executor) => {
          if (token) {
            await executor.query(
              "SELECT worksphere_auth.revoke_session($1)",
              [digestSessionToken(token)]
            );
          }
          if (enableRefreshTokens && presentedRefresh) {
            await executor.query(
              "SELECT worksphere_auth.revoke_refresh_token_family($1)",
              [digestSessionToken(presentedRefresh)]
            );
          }
        };
        try {
          if (typeof pool.connect === "function") {
            await withTransaction(pool, (client) => runRevocations(client));
          } else {
            await runRevocations(pool);
          }
        } catch {
          failed = true;
        }
      }
      response.setHeader(
        "Set-Cookie",
        enableRefreshTokens
          ? [expiredSessionCookie(nodeEnv), expiredRefreshCookie(nodeEnv)]
          : expiredSessionCookie(nodeEnv)
      );
      if (failed) unavailable(response);
      else response.status(204).end();
    },

    async me(request, response) {
      // The middleware attaches only a projection built from the validated session row.
      response.status(200).json({ user: request.user });
    },
    cookieName,
    refreshCookieName: refreshName
  };
}

export function createAuthRouter(options) {
  const router = Router();
  const handlers = createAuthHandlers(options);
  const originGuard = createOriginGuard(options.corsOrigins ?? []);
  const windowMs = 15 * 60 * 1000;
  const registrationClientLimit = createRateLimiter({ limit: 20, windowMs });
  const registrationAccountLimit = createRateLimiter({ limit: 5, windowMs, keyGenerator: accountRateLimitKey });
  const loginClientLimit = createRateLimiter({ limit: 60, windowMs });
  const loginAccountLimit = createRateLimiter({ limit: 10, windowMs, keyGenerator: accountRateLimitKey });
  const refreshClientLimit = createRateLimiter({ limit: 60, windowMs });
  const logoutLimit = createRateLimiter({ limit: 30, windowMs: 15 * 60 * 1000 });

  router.post("/register", originGuard, registrationClientLimit, registrationAccountLimit, handlers.register);
  router.post("/login", originGuard, loginClientLimit, loginAccountLimit, handlers.login);
  if (options?.enableRefreshTokens) {
    router.post("/refresh", originGuard, refreshClientLimit, handlers.refresh);
  }
  router.post("/logout", originGuard, logoutLimit, handlers.logout);
  router.get("/me", handlers.authentication, handlers.me);
  return router;
}

export function accountRateLimitKey(request) {
  const email = request.body?.email;
  const client = request.rateLimitIp ?? request.ip ?? "unknown";
  const clientDigest = createHash("sha256").update(String(client), "utf8").digest("hex");
  if (typeof email !== "string") return `invalid-account:${clientDigest}`;
  const normalized = email.trim().toLowerCase().slice(0, 512);
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex");
  return `account:${digest}:client:${clientDigest}`;
}
