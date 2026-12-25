"use client";

import { isBillingRequired, notifyPausedWrite, pausedWriteMessage } from "../_billing/refresh";
import { workspaceVerificationGate } from "../workspace-guard.model";
import { Fragment, createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { CircleCheck, CircleDashed, CircleDot, CircleAlert, LockKeyhole, Plus, Tag as TagIcon } from "lucide-react";
import { Popover } from "radix-ui";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { scheduleCancellable } from "@/lib/request-lifecycle";

import {
  canHideAutoTag,
  feedbackTagSchema,
  hiddenAutoTagSchema,
  myHiddenAutoTagSchema,
  feedbackTagLabelSchema,
  type FeedbackTag as Tag,
} from "@/lib/validation/feedback-tag";

type Automatic = { code: string; label: string; title?: string };
type Change =
  | { action: "add"; label: string; unit_key: string | null }
  | { action: "remove"; id: number }
  | { action: "visibility"; unit_key: string | null; code: string; hidden: boolean };
type Save = (change: Change) => Promise<void>;

export function feedbackUrl(workspace: number, managerEditorId?: number) {
  const path = managerEditorId === undefined ? "my-performance" : "editors/" + managerEditorId;
  return "/api/workspaces/" + workspace + "/" + path + "/tags";
}

export function groupTags(payload: unknown, manager: boolean) {
  const grouped = new Map<string | null, Tag[]>();
  for (const tag of z.object({ tags: z.array(feedbackTagSchema) }).parse(payload).tags) {
    if (!manager && tag.unit_key === null) continue;
    const list = grouped.get(tag.unit_key) ?? [];
    list.push(tag);
    grouped.set(tag.unit_key, list);
  }
  return grouped;
}

export function feedbackState(payload: unknown, manager: boolean) {
  const groups = groupTags(payload, manager);
  const hidden = new Map<string | null, Set<string>>();
  const parsed = z.object({
    hidden: z.array(hiddenAutoTagSchema),
  }).parse(payload);
  for (const item of parsed.hidden) {
    if (!canHideAutoTag(item.code)) continue;
    if (!manager && !myHiddenAutoTagSchema.safeParse(item).success) continue;
    const { unit_key, code } = item;
    const codes = hidden.get(unit_key) ?? new Set<string>();
    codes.add(code);
    hidden.set(unit_key, codes);
  }
  return { groups, hidden };
}

export async function saveFeedback(url: string, change: Change) {
  const verified = await workspaceVerificationGate.waitUntilVerified();
  if (!verified) {
    throw new Error("Could not verify your active workspace. Reload to continue.");
  }
  const response = change.action === "remove"
    ? await fetch(url + "/" + change.id, { method: "DELETE" })
    : await fetch(url, {
        method: change.action === "add" ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change.action === "add"
          ? { label: change.label.trim(), unit_key: change.unit_key }
          : { code: change.code, unit_key: change.unit_key, hidden: change.hidden }),
      });
  if (response.status === 402) {
    const body = await response.json().catch(() => null);
    if (isBillingRequired(response.status, body?.error)) throw new Error(pausedWriteMessage(notifyPausedWrite(url)));
  }
  if (response.status === 409) throw new Error("This tag already exists.");
  if (response.status === 400) throw new Error("Invalid tag or target. Check the tag and try again.");
  if (response.status === 422 || response.status === 404)
    throw new Error("This item has changed. Refresh and try again.");
  if (!response.ok) throw new Error("Couldn’t update tags. Try again.");
}

export function watchTags(
  url: string,
  manager: boolean,
  publish: (next: ReturnType<typeof feedbackState> | "clear" | "retry") => void,
) {
  let cancel = () => {};
  function refresh() {
    cancel();
    cancel = scheduleCancellable(
      async (signal) => {
        const response = await fetch(url, { signal, cache: "no-store" });
        if ([401, 403, 404].includes(response.status)) return "clear" as const;
        if (!response.ok) throw new Error();
        return feedbackState(await response.json(), manager);
      },
      {
        onSuccess(next) {
          publish(next);
        },
        onError() {
          publish("retry");
        },
      },
    );
  }
  refresh();
  window.addEventListener("focus", refresh);
  const timer = manager
    ? undefined
    : window.setInterval(() => {
        if (!document.hidden) refresh();
      }, 30000);
  return () => {
    cancel();
    window.removeEventListener("focus", refresh);
    window.clearInterval(timer);
  };
}

const Feedback = createContext<{ data: ReturnType<typeof feedbackState> | null; save?: Save } | null>(null);

// One request per detail page. Remount on identity changes to discard private data and drafts.
export function FeedbackProvider({
  workspace,
  editorId,
  children,
}: {
  workspace: number;
  editorId?: number;
  children?: ReactNode;
}) {
  const url = feedbackUrl(workspace, editorId);
  return (
    <TagStore key={url} url={url} manager={editorId !== undefined}>
      {children}
    </TagStore>
  );
}

function TagStore({ url, manager, children }: { url: string; manager: boolean; children: ReactNode }) {
  const [data, setData] = useState<ReturnType<typeof feedbackState> | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(
    () =>
      watchTags(url, manager, (next) => {
        if (next !== "retry") setData(next === "clear" ? null : next);
        setFailed(typeof next === "string");
      }),
    [url, manager, version],
  );

  function reload() {
    setVersion((v) => v + 1);
  }
  async function save(change: Change) {
    await saveFeedback(url, change);
    // Reflect confirmed removals even if the follow-up refresh is offline.
    setData((current) => {
      if (!current || change.action === "add") return current;
      if (change.action === "remove") {
        const groups = new Map(current.groups);
        for (const [key, tags] of groups) {
          if (tags.some((tag) => tag.id === change.id)) {
            groups.set(key, tags.filter((tag) => tag.id !== change.id));
            break;
          }
        }
        return { ...current, groups };
      }
      const hidden = new Map(current.hidden);
      const codes = new Set(hidden.get(change.unit_key));
      if (change.hidden) codes.add(change.code);
      else codes.delete(change.code);
      hidden.set(change.unit_key, codes);
      return { ...current, hidden };
    });
    reload();
  }
  return (
    <Feedback.Provider value={{ data, save: manager ? save : undefined }}>
      {failed && (
        <p role="alert" className="text-sm text-muted-foreground">
          Couldn’t load feedback tags.{" "}
          <button type="button" className="underline" onClick={reload}>
            Retry
          </button>
        </p>
      )}
      {children}
    </Feedback.Provider>
  );
}

type Target = {
  unitKey: string | null;
  automatic?: Automatic[];
  restoreLabels?: Record<string, string>;
};

export function FeedbackTags({ unitKey, automatic, restoreLabels }: Target) {
  const store = useContext(Feedback);
  if (!store || (!store.save && unitKey === null)) return null;
  return (
    <TagList
      tags={store.data?.groups.get(unitKey) ?? []}
      automatic={store.data ? automatic : automatic?.filter(({ code }) => !canHideAutoTag(code))}
      hidden={store.data?.hidden.get(unitKey)}
      restoreLabels={restoreLabels}
      unitKey={unitKey}
      save={store.save}
    />
  );
}

type ListProps = Target & { tags: Tag[]; save?: Save; hidden?: Set<string> };

const styles = {
  neutral: [CircleDashed, "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"],
  attention: [CircleAlert, "bg-orange-50 text-orange-800 dark:bg-orange-950 dark:text-orange-200"],
  positive: [CircleCheck, "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"],
  active: [CircleDot, "bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-200"],
  manual: [TagIcon, "bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-200"],
} as const;

function tagStyle(code?: string) {
  if (!code) return styles.manual;
  if (["low_data", "insufficient_data", "short_video", "testing_low_spend"].includes(code)) return styles.neutral;
  if (code.startsWith("fix_") || code === "needs_coaching" || code === "at_risk") return styles.attention;
  if (["strong", "excellent", "a_player", "strong_craft", "winner_iterate"].includes(code)) return styles.positive;
  return styles.active;
}

function Chip({ label, code, title }: { label: string; code?: string; title?: string }) {
  const [Icon, color] = tagStyle(code);
  return (
    <span title={title} className={`inline-flex min-h-6 min-w-0 max-w-full items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium ${color}`}>
      <Icon aria-hidden size={14} className="shrink-0" />
      <span className="wrap-anywhere">{label}</span>
    </span>
  );
}

export function TagList({ tags, unitKey, save, automatic = [], hidden, restoreLabels }: ListProps) {
  const visibility = !save
    ? "Feedback from your team"
    : unitKey === null
      ? "Only owners and admins can see these tags."
      : "Visible to this editor in My Performance.";
  const items = [
    ...automatic.filter(({ code }) => !canHideAutoTag(code) || !hidden?.has(code)).map((tag) => ({
      key: tag.code,
      label: tag.label,
      chip: <Chip {...tag} />,
      remove: canHideAutoTag(tag.code)
        ? { action: "visibility" as const, unit_key: unitKey, code: tag.code, hidden: true }
        : null,
    })),
    ...tags.map((tag) => ({
      key: tag.id,
      label: tag.label,
      chip: <Chip label={tag.label} title={visibility} />,
      remove: { action: "remove" as const, id: tag.id },
    })),
  ];
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      {items.map(({ key, chip }) => <Fragment key={key}>{chip}</Fragment>)}
      {save && (
        <Popover.Root>
          <Popover.Trigger asChild>
            <button
              type="button"
              aria-label={unitKey === null ? "Add private editor tag" : "Add video feedback tag"}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-lg border border-dashed px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground data-[state=open]:bg-muted"
            >
              <Plus aria-hidden size={13} /> Add
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              aria-label={unitKey === null ? "Editor tags" : "Video tags"}
              align="start"
              sideOffset={6}
              collisionPadding={12}
              className="z-[100] max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-24px)] overflow-y-auto rounded-xl border bg-popover p-3.5 text-popover-foreground shadow-lg outline-none"
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                input.current?.focus({ preventScroll: true });
              }}
            >
              <TagEditor {...{ input, unitKey, items, save, visibility, hidden, restoreLabels }} />
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      )}
    </>
  );
}

export function TagEditor({
  input, unitKey, items, save, visibility, hidden, restoreLabels,
}: Target & {
  input: React.RefObject<HTMLInputElement | null>;
  items: { key: string | number; label: string; chip: ReactNode; remove: Change | null }[];
  save: Save;
  visibility: string;
  hidden?: Set<string>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const restorable = Array.from(hidden ?? []).filter(canHideAutoTag);

  async function submit(change: Change) {
    if (pending) return;
    const field = input.current;
    setError("");
    setPending(true);
    try {
      await save(change);
      if (field && field === input.current) {
        if (change.action === "add") field.form?.reset();
        field.focus({ preventScroll: true });
      }
    } catch (err) {
      setError(err instanceof TypeError || !(err instanceof Error) ? "Couldn’t update tags. Try again." : err.message);
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <h3 className="text-sm font-semibold">{unitKey === null ? "Editor tags" : "Video tags"}</h3>
      <div className="my-3 max-h-44 space-y-1 overflow-y-auto" aria-live="polite">
        {!items.length && <p className="text-xs text-muted-foreground">No tags yet</p>}
        {items.map(({ key, chip, label, remove }) => (
          <div key={key} className="flex items-center justify-between gap-2">
            {chip}
            {remove ? (
              <button
                type="button"
                disabled={pending}
                aria-label={"Remove tag " + label}
                className="h-7 shrink-0 cursor-pointer rounded-md px-1.5 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                onClick={() => void submit(remove)}
              >
                Remove
              </button>
            ) : (
              <span className="inline-flex items-center gap-1 px-1.5 text-xs text-muted-foreground">
                <LockKeyhole size={12} aria-hidden /> Locked
              </span>
            )}
          </div>
        ))}
      </div>
      <form
        method="post"
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const label = feedbackTagLabelSchema.safeParse(input.current?.value);
          if (!label.success) return setError(label.error.issues[0].message);
          void submit({ action: "add", unit_key: unitKey, label: label.data });
        }}
      >
        <Input ref={input} name="label" aria-label="Tag text" placeholder="New tag" required
          autoComplete="off" readOnly={pending} className="h-8 min-w-0 flex-1 text-sm" />
        <Button type="submit" size="sm" disabled={pending}>Add</Button>
      </form>
      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
      <p className="mt-2 text-xs text-muted-foreground">{visibility}</p>
      {restorable.length > 0 && (
        <details className="mt-3 text-xs text-muted-foreground">
          <summary className="cursor-pointer">Hidden tags ({restorable.length})</summary>
          {restorable.map((code) => (
            <button key={code} type="button" disabled={pending}
              className="mt-2 block cursor-pointer hover:text-foreground hover:underline"
              onClick={() => void submit({ action: "visibility", unit_key: unitKey, code, hidden: false })}>
              Restore {restoreLabels?.[code] ?? code.replaceAll("_", " ")}
            </button>
          ))}
        </details>
      )}
    </>
  );
}
