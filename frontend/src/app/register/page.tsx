import { AuthForm } from "@/components/auth-form";
import { redirect } from "next/navigation";
import { getRequestUser } from "@/lib/server-auth";
import { safeReturnTo } from "@/lib/workspace.mjs";

export default async function RegisterPage({ searchParams }: { searchParams: Promise<{ returnTo?: string }> }) {
  const params = await searchParams;
  const returnTo = safeReturnTo(params.returnTo);
  const user = await getRequestUser();
  if (user.status === "ok") redirect(returnTo);
  return <AuthForm mode="register" returnTo={returnTo} />;
}
