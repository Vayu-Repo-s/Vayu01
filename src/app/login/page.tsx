import type { Metadata } from "next";
import { Suspense } from "react";
import { AccessStatus } from "@/components/access";
import { isGoogleSignInEnabled } from "@/lib/auth/google";
import { oauthFailureMessage } from "@/lib/auth/oauth-failure";
import { safeNextPath } from "@/lib/destinations";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Sign in" };

export default function LoginPage(props: PageProps<"/login">) {
  return (
    <Suspense fallback={<AccessStatus>Loading sign in…</AccessStatus>}>
      <Access {...props} />
    </Suspense>
  );
}
async function Access({ searchParams }: PageProps<"/login">) {
  const { next, mode, error, deleted } = await searchParams;
  const initialMode = mode === "signup" ? "signup" : "signin";
  const googleEnabled = isGoogleSignInEnabled();
  const initialError =
    typeof error === "string" && oauthFailureMessage(error) !== null ? error : undefined;
  return (
    <LoginForm
      key={initialError ? `${initialMode}:${initialError}` : initialMode}
      deleted={deleted === "account"}
      next={safeNextPath(next)}
      initialMode={initialMode}
      googleEnabled={googleEnabled}
      initialError={initialError}
    />
  );
}
