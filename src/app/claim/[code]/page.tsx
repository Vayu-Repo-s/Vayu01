import type { Metadata } from "next";
import { Suspense } from "react";
import { AccessStatus } from "@/components/access";
import { getPromoOfferForCode } from "@/lib/promo/promo";
import { createClient } from "@/lib/supabase/server";
import { ClaimView } from "./claim-view";

export const metadata: Metadata = { title: "Claim Vayu Cloud invite" };

export default function ClaimPage({
  params,
}: {
  params: Promise<{ code: string }>;
}) {
  return (
    <Suspense fallback={<AccessStatus>Checking invite…</AccessStatus>}>
      <ClaimGate params={params} />
    </Suspense>
  );
}

async function ClaimGate({
  params,
}: {
  params: Promise<{ code: string }>;
}) {
  const { code } = await params;
  const [offer, supabase] = await Promise.all([
    getPromoOfferForCode(code),
    createClient(),
  ]);
  const { data } = await supabase.auth.getClaims();
  const email =
    data?.claims
      ? (typeof data.claims.email === "string" ? data.claims.email : "Signed in")
      : null;

  return <ClaimView code={code} offer={offer} email={email} />;
}
