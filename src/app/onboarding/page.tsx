import type { Metadata } from "next";
import { Suspense } from "react";
import { AccessStatus } from "@/components/access";
import { OnboardingGate } from "./gate";

export const metadata: Metadata = { title: "Set up workspace" };

export default function OnboardingPage() {
  return (
    <Suspense fallback={<AccessStatus>Checking workspace…</AccessStatus>}>
      <OnboardingGate />
    </Suspense>
  );
}
