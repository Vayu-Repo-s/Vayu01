import type { Metadata } from "next";
import { Suspense } from "react";
import { AccessStatus } from "@/components/access";
import { safeNextPath } from "@/lib/destinations";
import { ForgotPasswordForm } from "./forgot-password-form";

export const metadata: Metadata = { title: "Reset password" };

type Props = { searchParams: Promise<{ next?: string | string[] }> };

export default function ForgotPasswordPage(props: Props) {
  return (
    <Suspense fallback={<AccessStatus>Loading password reset…</AccessStatus>}>
      <ForgotPasswordView {...props} />
    </Suspense>
  );
}

async function ForgotPasswordView({ searchParams }: Props) {
  const { next } = await searchParams;
  return <ForgotPasswordForm next={safeNextPath(next)} />;
}
