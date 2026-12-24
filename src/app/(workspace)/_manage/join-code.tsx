"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  buildJoinUrl,
  formatJoinCodeTimestamp,
  nextConfirmAction,
  parseJoinCodeStatusResponse,
  parseRotatedJoinCodeResponse,
  type JoinCodeConfirmAction,
  type JoinCodeStatus,
} from "./join-code-model";
import { useFocusReturn } from "./confirm-focus";
import { api, Panel, useAction, useResource } from "./shared";

const emptySubscribe = () => () => undefined;

function readOrigin(): string {
  return window.location.origin;
}

export function JoinCodePanel({ base }: { base: string }) {
  const endpoint = base + "/join-code";
  const statusResource = useResource<JoinCodeStatus>(endpoint);
  const origin = useSyncExternalStore(emptySubscribe, readOrigin, () => "");
  const joinUrl = buildJoinUrl(origin);
  const action = useAction();
  const focusReturn = useFocusReturn();

  const [oneTimeCode, setOneTimeCode] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<JoinCodeConfirmAction>("none");
  const [copyStatus, setCopyStatus] = useState("");
  const [linkCopyStatus, setLinkCopyStatus] = useState("");
  const mountedRef = useRef(true);
  const requestRef = useRef<ActiveRequest | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current?.abort();
      requestRef.current = null;
      setOneTimeCode(null);
    };
  }, []);

  const parsedStatus = statusResource.data
    ? parseJoinCodeStatusResponse(statusResource.data)
    : null;
  const enabled = parsedStatus?.enabled ?? false;
  const rotatedLabel = formatJoinCodeTimestamp(parsedStatus?.rotated_at ?? null);
  const disabledLabel = formatJoinCodeTimestamp(parsedStatus?.disabled_at ?? null);

  function clearOneTimeCode() {
    setOneTimeCode(null);
    setCopyStatus("");
    action.clear();
  }

  function runRotate() {
    void action.run(async () => {
      if (!mountedRef.current) return;
      requestRef.current?.abort();
      const request = beginRequest();
      requestRef.current = request;
      try {
        const raw = await api<unknown>(endpoint, "POST", undefined, request.signal);
        request.finish();
        if (!mountedRef.current || request.signal.aborted) return;
        const rotated = parseRotatedJoinCodeResponse(raw);
        if (!rotated) throw new Error("Unexpected response when generating code.");
        setConfirming("none");
        setCopyStatus("");
        setOneTimeCode(rotated.code);
        statusResource.reload();
      } finally {
        request.finish();
        if (requestRef.current === request) requestRef.current = null;
      }
    }, "Generating admin code…");
  }

  function runDisable() {
    void action.run(async () => {
      if (!mountedRef.current) return;
      requestRef.current?.abort();
      const request = beginRequest();
      requestRef.current = request;
      try {
        const raw = await api<unknown>(endpoint, "DELETE", undefined, request.signal);
        request.finish();
        if (!mountedRef.current || request.signal.aborted) return;
        const next = parseJoinCodeStatusResponse(raw);
        if (!next) throw new Error("Unexpected response when disabling code.");
        setConfirming("none");
        setOneTimeCode(null);
        setCopyStatus("");
        statusResource.reload();
        return "Admin code disabled.";
      } finally {
        request.finish();
        if (requestRef.current === request) requestRef.current = null;
      }
    }, "Disabling admin code…");
  }

  async function copyText(value: string, onResult: (msg: string) => void, success: string) {
    try {
      await navigator.clipboard.writeText(value);
      onResult(success);
    } catch {
      onResult("Select the value above and copy it manually.");
    }
  }

  return (
    <Panel
      title="Editor & Intern Self-Onboarding (Admin Code)"
      hint="Share one reusable admin code with new Editors and Interns so they can create their own profile at /join. Only a hash is stored."
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 text-sm">
          <Badge variant={enabled ? "default" : "secondary"}>
            {parsedStatus ? (enabled ? "Enabled" : "Disabled") : "Checking…"}
          </Badge>
          {rotatedLabel && (
            <span className="text-muted-foreground">Last generated {rotatedLabel}</span>
          )}
          {!enabled && disabledLabel && (
            <span className="text-muted-foreground">Disabled {disabledLabel}</span>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <label htmlFor="join-link-input" className="text-xs font-medium text-muted-foreground">
          Join link (share alongside the admin code)
        </label>
        <div className="flex flex-wrap gap-2">
          <Input
            id="join-link-input"
            aria-label="Workspace join link"
            readOnly
            value={joinUrl}
            className="min-w-56 flex-1 font-mono text-xs"
            onFocus={(event) => event.target.select()}
          />
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              void copyText(joinUrl, setLinkCopyStatus, "Join link copied.")
            }
          >
            Copy join link
          </Button>
        </div>
        {linkCopyStatus && (
          <p role="status" className="text-xs text-muted-foreground">
            {linkCopyStatus}
          </p>
        )}
      </div>

      {oneTimeCode && (
        <div
          role="region"
          aria-label="One-time admin code"
          className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
        >
          <p className="text-sm font-medium">
            Copy this admin code now. It won’t be shown again after you dismiss or leave this page.
          </p>
          <Input
            aria-label="One-time admin code value"
            readOnly
            value={oneTimeCode}
            className="font-mono text-base tracking-widest"
            onFocus={(event) => event.target.select()}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              onClick={() =>
                void copyText(oneTimeCode, setCopyStatus, "Admin code copied.")
              }
            >
              Copy code
            </Button>
            <Button type="button" variant="outline" onClick={clearOneTimeCode}>
              Dismiss
            </Button>
          </div>
          {copyStatus && (
            <p role="status" className="text-xs text-muted-foreground">
              {copyStatus}
            </p>
          )}
        </div>
      )}

      {statusResource.notice}
      {action.notice}

      {parsedStatus && confirming === "none" && (
        <div className="flex flex-wrap gap-2">
          {!enabled ? (
            <form
              method="post"
              onSubmit={(event) => {
                event.preventDefault();
                runRotate();
              }}
            >
              <Button type="submit" disabled={action.busy}>
                Generate admin code
              </Button>
            </form>
          ) : (
            <>
              <Button
                ref={focusReturn.trigger("rotate")}
                type="button"
                disabled={action.busy}
                onClick={() => {
                  const decision = nextConfirmAction({ enabled, requested: "generate" });
                  if (decision.mode === "confirm") setConfirming(decision.action);
                  else runRotate();
                }}
              >
                Rotate admin code
              </Button>
              <Button
                ref={focusReturn.trigger("disable")}
                type="button"
                variant="outline"
                disabled={action.busy}
                onClick={() => {
                  const decision = nextConfirmAction({ enabled, requested: "disable" });
                  if (decision.mode === "confirm") setConfirming(decision.action);
                }}
              >
                Disable code
              </Button>
            </>
          )}
        </div>
      )}

      {confirming === "rotate" && (
        <div
          role="alertdialog"
          aria-label="Confirm admin code rotation"
          className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-sm"
        >
          <p>
            Rotating generates a new admin code and immediately stops the current code from
            working. Continue?
          </p>
          <div className="flex flex-wrap gap-2">
            <form
              method="post"
              onSubmit={(event) => {
                event.preventDefault();
                runRotate();
              }}
            >
              <Button type="submit" disabled={action.busy}>
                Confirm rotation
              </Button>
            </form>
            <Button
              type="button"
              variant="outline"
              disabled={action.busy}
              autoFocus
              onClick={() => {
                focusReturn.cancel("rotate");
                setConfirming("none");
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {confirming === "disable" && (
        <div
          role="alertdialog"
          aria-label="Confirm disabling admin code"
          className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-sm"
        >
          <p>
            Disable the current admin code? New Editors and Interns won’t be able to self-onboard
            until you generate a new code.
          </p>
          <div className="flex flex-wrap gap-2">
            <form
              method="post"
              onSubmit={(event) => {
                event.preventDefault();
                runDisable();
              }}
            >
              <Button type="submit" variant="destructive" disabled={action.busy}>
                Confirm disable
              </Button>
            </form>
            <Button
              type="button"
              variant="outline"
              disabled={action.busy}
              autoFocus
              onClick={() => {
                focusReturn.cancel("disable");
                setConfirming("none");
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </Panel>
  );
}
