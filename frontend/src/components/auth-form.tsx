"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, login, register, validateLogin, validateRegistration, type FieldErrors } from "@/lib/api.mjs";
import { useAuth } from "@/components/auth-provider";
import { safeReturnTo } from "@/lib/workspace.mjs";

type Mode = "login" | "register";

function safeError(error: unknown) {
  if (error instanceof ApiError) return error.message;
  return "We could not complete your request. Please try again.";
}

export function AuthForm({ mode, returnTo = "/workspace", logoutUnconfirmed = false }: {
  mode: Mode;
  returnTo?: string;
  logoutUnconfirmed?: boolean;
}) {
  const router = useRouter();
  const { status, acceptUser, refresh } = useAuth();
  const isRegister = mode === "register";
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submissionInProgress = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (status === "authenticated") router.replace(safeReturnTo(returnTo));
  }, [status, router, returnTo]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submissionInProgress.current) return;
    setMessage("");
    const values = isRegister ? { name, email, password } : { email, password };
    const validation = isRegister
      ? validateRegistration(values as { name: string; email: string; password: string })
      : validateLogin(values);
    setErrors(validation);
    if (Object.keys(validation).length) {
      const firstInvalidInput = validation.name ? nameInput.current
        : validation.email ? emailInput.current
          : passwordInput.current;
      firstInvalidInput?.focus();
      return;
    }

    submissionInProgress.current = true;
    setSubmitting(true);
    try {
      const result = isRegister
        ? await register(values as { name: string; email: string; password: string })
        : await login(values);
      acceptUser(result.user);
      if (isRegister) setMessage("Your account is ready.");
      router.replace(safeReturnTo(returnTo));
    } catch (error) {
      setMessage(safeError(error));
      if (status === "unavailable") await refresh();
    } finally {
      submissionInProgress.current = false;
      setSubmitting(false);
    }
  }

  const fieldError = (field: keyof FieldErrors) => errors[field]
    ? <span className="field-error" id={`${field}-error`}>{errors[field]}</span>
    : null;

  return (
    <main className="auth-shell">
      <Link className="auth-brand" href="/" aria-label="WorkSphere home">WorkSphere</Link>
      <section className="auth-card" aria-labelledby="auth-title">
        <p className="eyebrow">YOUR WORKSPACE STARTS HERE</p>
        <h1 id="auth-title">{isRegister ? "Create your account" : "Welcome back"}</h1>
        <p className="auth-subtitle">{isRegister ? "Set up your WorkSphere account to continue." : "Sign in to continue to WorkSphere."}</p>
        {logoutUnconfirmed && <p className="form-message" role="alert">
          We could not confirm that your server session was revoked. Please sign in again; WorkSphere will verify your session before showing protected pages.
        </p>}
        <form onSubmit={handleSubmit} noValidate>
          {Object.keys(errors).length > 0 && (
            <div className="validation-summary" role="alert" aria-live="assertive" aria-label="Form validation errors">
              <p>Please correct the highlighted fields. {Object.keys(errors).length} {Object.keys(errors).length === 1 ? "error" : "errors"}.</p>
            </div>
          )}
          {isRegister && <div className="form-field">
            <label htmlFor="name">Full name</label>
            <input ref={nameInput} id="name" name="name" autoComplete="name" maxLength={160} required value={name}
              onChange={(event) => setName(event.target.value)} aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? "name-error" : undefined} />
            {fieldError("name")}
          </div>}
          <div className="form-field">
            <label htmlFor="email">Email address</label>
            <input ref={emailInput} id="email" name="email" type="email" autoComplete="email" maxLength={320} required value={email}
              onChange={(event) => setEmail(event.target.value)} aria-invalid={Boolean(errors.email)}
              aria-describedby={errors.email ? "email-error" : undefined} />
            {fieldError("email")}
          </div>
          <div className="form-field">
            <label htmlFor="password">Password</label>
            <input ref={passwordInput} id="password" name="password" type="password" autoComplete={isRegister ? "new-password" : "current-password"}
              required value={password} onChange={(event) => setPassword(event.target.value)} aria-invalid={Boolean(errors.password)}
              aria-describedby={errors.password ? "password-error" : undefined} />
            {fieldError("password")}
          </div>
          <div className="form-message" role="status" aria-live="polite">{message}</div>
          <button className="auth-submit" type="submit" disabled={submitting || status === "loading"}>
            {submitting ? "Please wait…" : isRegister ? "Create account" : "Sign in"}
          </button>
        </form>
        <p className="auth-switch">
          {isRegister ? "Already have an account? " : "New to WorkSphere? "}
          <Link href={isRegister ? "/login" : "/register"}>{isRegister ? "Sign in" : "Create an account"}</Link>
        </p>
      </section>
    </main>
  );
}
