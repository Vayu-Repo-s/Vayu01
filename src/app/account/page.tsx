import { Suspense } from "react";
import { AccessStatus } from "@/components/access";
import { AccountGate } from "./gate";

export const metadata = { title: "Account" };

export default function AccountPage() {
  return (
    <Suspense fallback={<AccessStatus>Loading account…</AccessStatus>}>
      <AccountGate />
    </Suspense>
  );
}
