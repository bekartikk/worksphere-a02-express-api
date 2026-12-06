"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { restoreCurrentUser, logout as requestLogout, type SafeUser } from "@/lib/api.mjs";

type AuthStatus = "loading" | "authenticated" | "unauthenticated" | "unavailable";
interface AuthContextValue {
  status: AuthStatus;
  user: SafeUser | null;
  refresh: () => Promise<void>;
  acceptUser: (user: SafeUser) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: Readonly<{ children: React.ReactNode }>) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [user, setUser] = useState<SafeUser | null>(null);
  const authCheckId = useRef(0);
  const logoutRequest = useRef<Promise<void> | null>(null);

  const refresh = useCallback(async () => {
    const checkId = ++authCheckId.current;
    setStatus("loading");
    try {
      const result = await restoreCurrentUser();
      if (checkId !== authCheckId.current) return;
      if (result.status === "authenticated") {
        setUser(result.user);
        setStatus("authenticated");
      } else {
        setUser(null);
        setStatus("unauthenticated");
      }
    } catch {
      if (checkId === authCheckId.current) {
        setUser(null);
        setStatus("unavailable");
      }
    }
  }, []);

  useEffect(() => {
    let active = true;
    const checkId = ++authCheckId.current;
    restoreCurrentUser().then((result) => {
      if (!active || checkId !== authCheckId.current) return;
      if (result.status === "authenticated") {
        setUser(result.user);
        setStatus("authenticated");
      } else {
        setUser(null);
        setStatus("unauthenticated");
      }
    }).catch(() => {
      if (active && checkId === authCheckId.current) {
        setUser(null);
        setStatus("unavailable");
      }
    });
    return () => { active = false; };
  }, []);

  const acceptUser = useCallback((nextUser: SafeUser) => {
    setUser(nextUser);
    setStatus("authenticated");
  }, []);

  const logout = useCallback(() => {
    if (logoutRequest.current) return logoutRequest.current;

    // The backend expires the browser cookie even when it cannot confirm that
    // server-side revocation succeeded. Hide authenticated client state at once.
    ++authCheckId.current;
    setUser(null);
    setStatus("unauthenticated");
    const attempt = requestLogout().finally(() => {
      setUser(null);
      setStatus("unauthenticated");
      logoutRequest.current = null;
    });
    logoutRequest.current = attempt;
    return attempt;
  }, []);

  const value = useMemo(() => ({ status, user, refresh, acceptUser, logout }), [status, user, refresh, acceptUser, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used within AuthProvider.");
  return context;
}
