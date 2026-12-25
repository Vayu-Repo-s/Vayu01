"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { beginRequest, scheduleCancellable, type ActiveRequest } from "@/lib/request-lifecycle";
import { cn } from "@/lib/utils";
import { ModalDialog } from "./section-tabs";
import { ApiError } from "./shared";
import {
  connectZernioAdAccount,
  disconnectMetaConnection,
  fetchZernioAccounts,
  startZernioConnect,
  zernioSwitchLabel,
  zernioUnavailableReason,
  type DisconnectConnectionResponse,
  type ZernioAdAccount,
  type ZernioAccountsResponse,
  type ZernioConnectedAccount,
} from "./zernio";

export type { ZernioConnectedAccount };

function errorText(error: unknown): string {
  return error instanceof ApiError
    ? error.message
    : "Could not complete the request. Check your connection and try again.";
}

export function ZernioAccountList({
  accounts,
  busy,
  connectingId,
  onSelect,
}: {
  accounts: readonly ZernioAdAccount[];
  busy: boolean;
  connectingId: string | null;
  onSelect: (account: ZernioAdAccount) => void;
}) {
  return (
    <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-background">
      {accounts.map((account) => {
        const switchLabel =
          !account.already_connected && account.connection
            ? zernioSwitchLabel(account.connection.provider)
            : null;
        const isConnecting = connectingId === account.id;
        const accountLabel = account.name ?? account.id;
        return (
          <li
            key={account.id}
            className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3 text-sm"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="font-medium wrap-anywhere">
                  {accountLabel}
                </strong>
                {account.already_connected && (
                  <Badge variant="secondary" className="bg-emerald-500/12 font-medium text-emerald-700">
                    Connected
                  </Badge>
                )}
                {switchLabel && (
                  <Badge variant="secondary" className="bg-sidebar-accent font-medium text-sidebar-accent-foreground">
                    {switchLabel}
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere">
                {account.id} · {account.currency ?? "No currency"}
              </p>
              {switchLabel && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Existing ads &amp; history are kept.
                </p>
              )}
              {!account.selectable && !account.already_connected && (
                <p className="mt-1 text-xs text-muted-foreground">
                  {zernioUnavailableReason(account.account_status)}
                </p>
              )}
            </div>
            <div className="shrink-0">
              {account.already_connected ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled
                  aria-label={`${accountLabel} already connected`}
                >
                  Connected
                </Button>
              ) : !account.selectable ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled
                  aria-label={`${accountLabel} unavailable`}
                >
                  Unavailable
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  aria-label={switchLabel ? `${switchLabel} for ${accountLabel}` : `Connect ${accountLabel}`}
                  onClick={() => onSelect(account)}
                >
                  {isConnecting ? "Connecting…" : switchLabel ?? "Connect"}
                </Button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function ZernioAccountPickerModal({
  open,
  onOpenChange,
  workspaceId,
  onConnected,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: number;
  onConnected: (connection: ZernioConnectedAccount) => void;
}) {
  const [reloadKey, setReloadKey] = useState(0);
  const [fetchState, setFetchState] = useState<{
    key: string;
    data?: ZernioAccountsResponse;
    error?: { message: string; canReconnect: boolean };
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [startingLogin, setStartingLogin] = useState(false);

  const busyRef = useRef(false);
  const activeRequestRef = useRef<ActiveRequest | null>(null);

  const resetActionState = useCallback(() => {
    activeRequestRef.current?.abort();
    activeRequestRef.current = null;
    busyRef.current = false;
    setConnectingId(null);
    setStartingLogin(false);
    setActionError(null);
  }, []);

  const requestKey = `${workspaceId}:${reloadKey}`;
  const current = fetchState?.key === requestKey ? fetchState : null;
  const loading = open && current === null;
  const data = current?.data ?? null;
  const loadError = current?.error ?? null;

  useEffect(() => {
    if (!open) return;
    return scheduleCancellable((signal) => fetchZernioAccounts(workspaceId, signal), {
      onSuccess: (response) => {
        setFetchState({ key: requestKey, data: response });
      },
      onError: (error) => {
        const canReconnect = error instanceof ApiError && error.reason === "zernio_reconnect_required";
        setFetchState({ key: requestKey, error: { message: errorText(error), canReconnect } });
      },
    });
  }, [open, workspaceId, requestKey]);

  useEffect(() => {
    return () => {
      activeRequestRef.current?.abort();
      activeRequestRef.current = null;
      busyRef.current = false;
    };
  }, []);

  const busy = connectingId !== null || startingLogin;

  async function handleStartLogin(reconnect: boolean) {
    if (busyRef.current) return;
    busyRef.current = true;
    setStartingLogin(true);
    setActionError(null);
    const req = beginRequest();
    activeRequestRef.current = req;
    try {
      const { url } = await startZernioConnect({ workspaceId, reconnect, signal: req.signal });
      if (req.signal.aborted) return;
      req.finish();
      window.location.assign(url);
    } catch (error) {
      if (req.signal.aborted) return;
      setActionError(errorText(error));
      busyRef.current = false;
      setStartingLogin(false);
    } finally {
      req.finish();
      if (activeRequestRef.current === req) activeRequestRef.current = null;
    }
  }

  async function handleSelectAccount(account: ZernioAdAccount) {
    if (busyRef.current) return;
    busyRef.current = true;
    setConnectingId(account.id);
    setActionError(null);
    const req = beginRequest();
    activeRequestRef.current = req;
    try {
      const connection = await connectZernioAdAccount({
        workspaceId,
        adAccountId: account.id,
        signal: req.signal,
      });
      if (req.signal.aborted) return;
      req.finish();
      busyRef.current = false;
      setConnectingId(null);
      onConnected(connection);
    } catch (error) {
      if (req.signal.aborted) return;
      setActionError(errorText(error));
      busyRef.current = false;
      setConnectingId(null);
    } finally {
      req.finish();
      if (activeRequestRef.current === req) activeRequestRef.current = null;
    }
  }

  return (
    <ModalDialog
      open={open}
      preventDismiss={busy}
      disableCloseButton={busy}
      onOpenChange={(next) => {
        if (!next && busyRef.current) return;
        if (!next) {
          resetActionState();
          setFetchState(null);
        }
        onOpenChange(next);
      }}
      title="Select a Meta ad account"
      description="Choose an ad account to sync into this workspace. Switching an existing account keeps all ads and history."
      className="max-w-lg"
    >
      <div className="flex min-w-0 flex-col gap-4">
        {actionError && (
          <p role="alert" className="text-sm text-destructive wrap-anywhere">
            {actionError}
          </p>
        )}

        {loading ? (
          <p role="status" className="py-4 text-sm text-muted-foreground">
            Loading your Meta ad accounts…
          </p>
        ) : loadError ? (
          <div role="alert" className="flex flex-col gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm">
            <p className="text-destructive wrap-anywhere">{loadError.message}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setReloadKey((n) => n + 1)}
              >
                Retry
              </Button>
              {loadError.canReconnect && (
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleStartLogin(true)}
                >
                  {startingLogin ? "Opening Meta…" : "Reconnect Meta"}
                </Button>
              )}
            </div>
          </div>
        ) : data && !data.connected ? (
          <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed border-border bg-muted/20 p-4 text-sm">
            <p className="text-muted-foreground">
              No Facebook account is connected to this workspace yet. Sign in with Facebook to choose an ad account.
            </p>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => void handleStartLogin(false)}
            >
              {startingLogin ? "Opening Meta…" : "Connect Meta"}
            </Button>
          </div>
        ) : data && data.accounts.length === 0 ? (
          <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed border-border bg-muted/20 p-4 text-sm">
            <p className="text-muted-foreground">
              No Meta ad accounts were found for this Facebook login. Try another Facebook account that has ad account access.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void handleStartLogin(true)}
            >
              {startingLogin ? "Opening Meta…" : "Use a different Facebook account"}
            </Button>
          </div>
        ) : data ? (
          <ZernioAccountList
            accounts={data.accounts}
            busy={busy}
            connectingId={connectingId}
            onSelect={(account) => void handleSelectAccount(account)}
          />
        ) : null}

        <div className={cn("flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4")}>
          {data?.connected && data.accounts.length > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void handleStartLogin(true)}
            >
              {startingLogin ? "Opening Meta…" : "Use a different Facebook account"}
            </Button>
          ) : (
            <span />
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              if (busyRef.current) return;
              resetActionState();
              setFetchState(null);
              onOpenChange(false);
            }}
          >
            Close
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}

export function DisconnectConnectionModal({
  connection,
  workspaceId,
  onClose,
  onDisconnected,
}: {
  connection: { id: number; ad_account_id: string; display_name: string | null } | null;
  workspaceId: number;
  onClose: () => void;
  onDisconnected: (result: DisconnectConnectionResponse<ZernioConnectedAccount>) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const activeRequestRef = useRef<ActiveRequest | null>(null);

  const reset = useCallback(() => {
    activeRequestRef.current?.abort();
    activeRequestRef.current = null;
    busyRef.current = false;
    setBusy(false);
    setError(null);
  }, []);

  const [prevConnectionId, setPrevConnectionId] = useState<number | null>(connection?.id ?? null);
  if ((connection?.id ?? null) !== prevConnectionId) {
    setPrevConnectionId(connection?.id ?? null);
    setBusy(false);
    setError(null);
  }

  useEffect(() => {
    return () => {
      activeRequestRef.current?.abort();
      activeRequestRef.current = null;
      busyRef.current = false;
    };
  }, []);

  async function handleConfirm() {
    if (!connection || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const req = beginRequest();
    activeRequestRef.current = req;
    try {
      const result = await disconnectMetaConnection<ZernioConnectedAccount>({
        connectionId: connection.id,
        workspaceId,
        signal: req.signal,
      });
      if (req.signal.aborted) return;
      req.finish();
      busyRef.current = false;
      setBusy(false);
      onDisconnected(result);
    } catch (err) {
      if (req.signal.aborted) return;
      setError(errorText(err));
      busyRef.current = false;
      setBusy(false);
    } finally {
      req.finish();
      if (activeRequestRef.current === req) activeRequestRef.current = null;
    }
  }

  const label = connection?.display_name ?? connection?.ad_account_id ?? "ad account";

  return (
    <ModalDialog
      open={connection !== null}
      preventDismiss={busy}
      disableCloseButton={busy}
      onOpenChange={(next) => {
        if (!next && busyRef.current) return;
        if (!next) {
          reset();
          onClose();
        }
      }}
      title={`Disconnect ${label}?`}
      description="This switches the connection to CSV-only and keeps all existing ads and metrics."
    >
      <div className="flex flex-col gap-4 text-sm">
        <p className="text-muted-foreground">
          Automatic Meta sync will stop, and your saved Meta access will be removed. All ads, editor
          assignments, and historical metrics stay intact.
        </p>
        {error && (
          <p role="alert" className="text-sm text-destructive wrap-anywhere">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              reset();
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {busy ? "Disconnecting…" : "Disconnect"}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
