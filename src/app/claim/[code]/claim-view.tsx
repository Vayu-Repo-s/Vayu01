"use client";

import { AlertCircle, ArrowRight, Check, Clock } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AccessCard, SignOut } from "@/components/access";
import { Button } from "@/components/ui/button";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import {
  claimNextPath,
  claimPromoCode,
  formatPromoDuration,
  promoUnavailableCopy,
  type ClaimedPromoState,
} from "./model";

type PromoOfferView = Exclude<ClaimedPromoState, { kind: "none" }>;

const OFFER_PERKS = [
  "Unlimited workspaces & editors — zero per-seat fees",
  "Connect Meta, Smart Sync & AI Auto-Classify",
  "Applies automatically when you create your workspace",
] as const;

export function ClaimView({
  code,
  offer,
  email,
}: {
  code: string;
  offer: PromoOfferView;
  email: string | null;
}) {
  const [liveOffer, setLiveOffer] = useState<PromoOfferView>(offer);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<ActiveRequest | null>(null);
  const signedIn = email !== null;

  useEffect(() => () => request.current?.abort(), []);

  async function handleClaim() {
    if (request.current) return;
    const active = beginRequest();
    request.current = active;
    setError(null);
    setPending(true);

    const result = await claimPromoCode(code, active.signal);
    active.finish();
    if (active.signal.aborted) return;

    if (result.kind === "ok") {
      window.location.assign(claimNextPath(code, signedIn));
      return;
    }

    request.current = null;
    setPending(false);

    if (result.kind === "unavailable") {
      setLiveOffer({ kind: "unavailable", reason: result.reason });
      return;
    }
    if (result.kind === "throttled") {
      setLiveOffer({ kind: "throttled" });
      setError(result.message);
      return;
    }
    setError(result.message);
  }

  const header = (() => {
    switch (liveOffer.kind) {
      case "available": {
        const offerLabel = formatPromoDuration(liveOffer.freeDays);
        return {
          title: offerLabel,
          description: `You've been invited to ${offerLabel} — no credit card required.`,
          eyebrow: (
            <span className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
              <span aria-hidden="true">🥳</span>
              Free Vayu Cloud
            </span>
          ),
        };
      }
      case "unavailable":
        return {
          title: "Invite unavailable",
          description: promoUnavailableCopy(liveOffer.reason),
          eyebrow: (
            <span className="inline-flex size-11 items-center justify-center rounded-2xl border border-input bg-card text-muted-foreground">
              <AlertCircle className="size-5" aria-hidden="true" />
            </span>
          ),
        };
      case "throttled":
        return {
          title: "Too many attempts",
          description: error ?? "Too many invite attempts. Please wait a few minutes and try again.",
          eyebrow: (
            <span className="inline-flex size-11 items-center justify-center rounded-2xl border border-input bg-card text-muted-foreground">
              <Clock className="size-5" aria-hidden="true" />
            </span>
          ),
        };
      case "error":
        return {
          title: "Could not check invite",
          description: "Something went wrong while checking this invite link. Please try again in a moment.",
          eyebrow: (
            <span className="inline-flex size-11 items-center justify-center rounded-2xl border border-input bg-card text-muted-foreground">
              <AlertCircle className="size-5" aria-hidden="true" />
            </span>
          ),
        };
    }
  })();

  return (
    <AccessCard eyebrow={header.eyebrow} title={header.title} description={header.description}>
      {liveOffer.kind === "available" ? (
        <div className="flex flex-col gap-4">
          <div className="rounded-2xl border border-input bg-card p-5 shadow-[0_1px_2px_rgba(20,20,20,0.04)]">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground">Vayu Cloud</p>
                <p className="mt-0.5 text-xs text-muted-foreground">Full workspace access · No card needed</p>
              </div>
              <span className="shrink-0 rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-semibold text-primary">
                Free
              </span>
            </div>

            <div className="my-3.5 border-t border-border" aria-hidden="true" />

            <ul className="space-y-2.5 text-xs text-foreground/80">
              {OFFER_PERKS.map((perk) => (
                <li key={perk} className="flex items-start gap-2.5">
                  <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary/12 text-primary">
                    <Check className="size-2.5 stroke-[2.5]" aria-hidden="true" />
                  </span>
                  <span className="leading-relaxed">{perk}</span>
                </li>
              ))}
            </ul>
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <Button
            type="button"
            disabled={pending}
            className="gap-2"
            onClick={() => void handleClaim()}
          >
            <span>
              {pending
                ? "Applying invite…"
                : signedIn
                  ? "Claim & continue to setup"
                  : "Claim offer & sign up"}
            </span>
            {!pending && <ArrowRight className="size-4" aria-hidden="true" />}
          </Button>

          {!signedIn && (
            <p className="text-center text-xs text-muted-foreground">
              Already have an account?{" "}
              <Link
                href={claimNextPath(code, false)}
                className="font-medium text-foreground underline underline-offset-4 hover:text-primary"
              >
                Sign in
              </Link>
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {liveOffer.kind === "error" && (
            <Button type="button" variant="outline" onClick={() => window.location.reload()}>
              Try again
            </Button>
          )}
          <Button asChild>
            <Link href="/login">Sign in or get started free with CSV</Link>
          </Button>
        </div>
      )}

      {email !== null && (
        <div className="mt-6 flex items-center justify-between gap-2 border-t border-border pt-4 text-xs text-muted-foreground">
          <span className="truncate">{email}</span>
          <SignOut />
        </div>
      )}
    </AccessCard>
  );
}
