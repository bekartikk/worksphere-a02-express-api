-- Global authentication sessions. Session lookup is not tenant-scoped and
-- intentionally does not use organization or user PostgreSQL session settings.
-- Revoked and expired rows remain until a later cleanup policy is introduced;
-- deleting a user cascades to all of their retained session rows.

BEGIN;

CREATE TABLE public.user_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  token_hash BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  CONSTRAINT user_sessions_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT user_sessions_token_hash_length CHECK (octet_length(token_hash) = 32),
  CONSTRAINT user_sessions_expiry_after_creation CHECK (expires_at > created_at),
  CONSTRAINT user_sessions_revocation_after_creation CHECK (
    revoked_at IS NULL OR revoked_at >= created_at
  ),
  CONSTRAINT user_sessions_last_seen_after_creation CHECK (
    last_seen_at IS NULL OR last_seen_at >= created_at
  )
);

CREATE INDEX user_sessions_user_active_idx
  ON public.user_sessions(user_id, expires_at)
  WHERE revoked_at IS NULL;

CREATE INDEX user_sessions_user_id_idx
  ON public.user_sessions(user_id);

CREATE INDEX user_sessions_expiry_idx
  ON public.user_sessions(expires_at)
  WHERE revoked_at IS NULL;

COMMIT;
