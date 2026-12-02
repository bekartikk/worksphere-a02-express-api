"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useAuth } from "@/components/auth-provider";

export function SignOutButton() {
  const router = useRouter();
  const { logout } = useAuth();
  const [submitting, setSubmitting] = useState(false);
  const submissionInProgress = useRef(false);

  async function handleSignOut() {
    if (submissionInProgress.current) return;
    submissionInProgress.current = true;
    setSubmitting(true);
    try {
      await logout();
      router.replace("/login");
    } catch {
      // The cookie may have been cleared even though database revocation failed.
      // Leave the workspace and tell the user that server revocation is unconfirmed.
      router.replace("/login?logout=unconfirmed");
    } finally {
      submissionInProgress.current = false;
      setSubmitting(false);
    }
  }

  return <>
    <button className="secondary-button" onClick={() => void handleSignOut()} disabled={submitting}>
      {submitting ? "Signing out…" : "Sign out"}
    </button>
  </>;
}
