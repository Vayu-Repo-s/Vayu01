"use client";

import { useState } from "react";
import { Check, Film, Plus } from "lucide-react";
import { Popover } from "radix-ui";
import { Avatar } from "@/components/analytics-dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type {
  LibraryCellValue,
  LibraryColumn,
  LibraryTagGroup,
} from "@/lib/validation/creative-library";
import { workspaceAvatar } from "../_manage/avatar";
import { CustomCell } from "./cell-editor";
import {
  editorRoleBadge,
  formatCurrencyAmount,
  formatImpressions,
  formatRate,
  formatRatio,
  formatStatusLabel,
  indexTagOptions,
  isValidHexColor,
  safeThumbnailUrl,
  sortByPosition,
  tagBadgeColors,
  visibleColumns,
  type LibraryItem,
  type ManagerLibraryItem,
} from "./model";

function isManagerItem(item: LibraryItem): item is ManagerLibraryItem {
  return "spend" in item && "revenue" in item;
}

function AdThumbnail({ url, name }: { url: string | null; name: string }) {
  const safe = safeThumbnailUrl(url);
  return (
    <span className="relative grid h-14 w-11 shrink-0 place-items-center overflow-hidden rounded-lg border border-border bg-secondary text-muted-foreground">
      <Film aria-hidden className="size-4" />
      {safe && (
        // External Meta CDN thumbnails are short-lived and served from varying HTTPS hosts.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={safe}
          alt={name ? `Thumbnail for ${name}` : ""}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="absolute inset-0 size-full object-cover"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
    </span>
  );
}

function StatusBadge({ status }: { status: string | null }) {
  const label = formatStatusLabel(status);
  const normalized = status?.trim().toUpperCase() ?? "";
  const active = normalized === "ACTIVE";
  const paused = normalized.includes("PAUSED");
  return (
    <span
      className={cn(
        "inline-flex w-fit items-center rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium leading-none",
        active && "border-emerald-200 bg-emerald-50 text-emerald-800",
        paused && "border-amber-200 bg-amber-50 text-amber-800",
        !active && !paused && "border-border bg-muted text-muted-foreground",
      )}
    >
      {label}
    </span>
  );
}

function EditorsList({
  workspaceId,
  editors,
}: {
  workspaceId: number;
  editors: LibraryItem["editors"];
}) {
  if (editors.length === 0) {
    return <span className="text-xs text-muted-foreground">Unassigned</span>;
  }
  return (
    <ul className="flex flex-col gap-1.5">
      {editors.map((editor) => (
        <li key={editor.editor_id} className="flex min-w-0 items-center gap-2">
          <Avatar
            src={workspaceAvatar(editor.avatar_url, workspaceId)}
            name={editor.display_name}
            size={22}
          />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-xs font-medium text-foreground">
              {editor.display_name}
            </span>
            <span className="flex flex-wrap gap-1">
              {editor.roles.map((role) => (
                <Badge key={role} variant="secondary" className="h-4 px-1.5 text-[10px] font-medium">
                  {editorRoleBadge(role)}
                </Badge>
              ))}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

function AdTagPicker({
  adName,
  tagOptionIds,
  tagGroups,
  onToggleTag,
  onOpenManageTags,
}: {
  adName: string;
  tagOptionIds: readonly number[];
  tagGroups: readonly LibraryTagGroup[];
  onToggleTag: (tagOptionId: number, applied: boolean) => Promise<void>;
  onOpenManageTags: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const optionIndex = indexTagOptions(tagGroups);
  const selectedOptions = tagOptionIds
    .map((id) => optionIndex.get(id))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  const sortedGroups = sortByPosition(tagGroups);

  async function toggle(optionId: number, nextApplied: boolean) {
    if (pendingId !== null) return;
    setPendingId(optionId);
    setError(null);
    try {
      await onToggleTag(optionId, nextApplied);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Could not update tag.");
    } finally {
      setPendingId(null);
    }
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {selectedOptions.map(({ option }) => {
        const colors = tagBadgeColors(option.color);
        return (
          <span
            key={option.id}
            style={colors ?? undefined}
            className={cn(
              "inline-flex min-w-0 max-w-full items-center rounded-md border px-2 py-0.5 text-[11px] font-medium leading-tight",
              !colors && "border-border bg-secondary text-secondary-foreground",
            )}
          >
            <span className="wrap-anywhere">{option.name}</span>
          </span>
        );
      })}
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            aria-label={`Edit tags for ${adName}`}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-dashed border-input px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none data-[state=open]:bg-muted"
          >
            <Plus aria-hidden className="size-3" />
            {selectedOptions.length === 0 ? "Tag" : "Edit"}
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align="start"
            sideOffset={6}
            collisionPadding={12}
            aria-label={`Tags for ${adName}`}
            className="z-50 max-h-(--radix-popover-content-available-height) w-64 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg outline-none"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold">Creative tags</span>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpenManageTags();
                }}
                className="cursor-pointer text-[11px] font-medium text-primary hover:underline"
              >
                Manage
              </button>
            </div>
            {sortedGroups.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No tag groups yet. Open Manage Tags to add starter tags.
              </p>
            ) : (
              <div className="space-y-3">
                {sortedGroups.map((group) => (
                  <div key={group.id} className="space-y-1">
                    <div className="wrap-anywhere text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {group.name}
                    </div>
                    {group.options.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No options</p>
                    ) : (
                      <div className="space-y-0.5">
                        {sortByPosition(group.options).map((option) => {
                          const applied = tagOptionIds.includes(option.id);
                          const busy = pendingId === option.id;
                          return (
                            <button
                              key={option.id}
                              type="button"
                              aria-disabled={pendingId !== null}
                              aria-pressed={applied}
                              onClick={() => {
                                if (pendingId !== null) return;
                                void toggle(option.id, !applied);
                              }}
                              className={cn(
                                "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-disabled:cursor-wait aria-disabled:opacity-60",
                                applied && "bg-accent/60 font-medium",
                              )}
                            >
                              <span className="flex min-w-0 flex-1 items-center gap-2">
                                <span
                                  aria-hidden
                                  style={
                                    isValidHexColor(option.color)
                                      ? { backgroundColor: option.color }
                                      : undefined
                                  }
                                  className={cn(
                                    "size-2.5 shrink-0 rounded-full",
                                    !isValidHexColor(option.color) && "bg-muted-foreground/40",
                                  )}
                                />
                                <span className="min-w-0 wrap-anywhere">{option.name}</span>
                              </span>
                              {busy ? (
                                <span className="shrink-0 text-[10px] text-muted-foreground">…</span>
                              ) : applied ? (
                                <Check aria-hidden className="size-3.5 shrink-0 text-primary" />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {error && (
              <p role="alert" className="mt-2 text-xs text-destructive">
                {error}
              </p>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}

export function LibraryTable({
  workspaceId,
  isManager,
  items,
  columns,
  tagGroups,
  onSaveCell,
  onToggleTag,
  onOpenManageTags,
}: {
  workspaceId: number;
  /** Strictly true ONLY for verified owner/admin sessions. */
  isManager: boolean;
  items: readonly LibraryItem[];
  columns: readonly LibraryColumn[];
  tagGroups: readonly LibraryTagGroup[];
  onSaveCell: (adId: number, columnId: number, value: LibraryCellValue | null) => Promise<void>;
  onToggleTag: (adId: number, tagOptionId: number, applied: boolean) => Promise<void>;
  onOpenManageTags: () => void;
}) {
  const shownColumns = visibleColumns(columns);

  return (
    <>
      {/* Desktop table */}
      <div className="hidden overflow-x-auto rounded-xl border border-border bg-card md:block">
        <table className="w-full min-w-[760px] border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-border bg-secondary/50 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              <th scope="col" className="min-w-[230px] px-4 py-3">
                Creative
              </th>
              <th scope="col" className="min-w-[150px] px-3 py-3">
                Editors
              </th>
              <th scope="col" className="min-w-[170px] px-3 py-3">
                Tags
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-3 text-right">
                Impressions
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-3 text-right">
                Thumbstop
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-3 text-right">
                Hold
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-3 text-right">
                CTR
              </th>
              {isManager && (
                <>
                  <th scope="col" className="min-w-[170px] px-3 py-3">
                    Placement
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-3 text-right">
                    Spend
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-3 text-right">
                    Revenue
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-3 text-right">
                    ROAS
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-3 text-right">
                    CPA
                  </th>
                </>
              )}
              {shownColumns.map((column) => (
                <th
                  key={column.id}
                  scope="col"
                  className={cn(
                    "min-w-[140px] px-3 py-3",
                    column.column_type === "number" && "text-right",
                  )}
                >
                  {column.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {items.map((item) => {
              const managerRow = isManager && isManagerItem(item) ? item : null;
              return (
                <tr key={item.ad_id} className="align-top transition-colors hover:bg-secondary/25">
                  <td className="px-4 py-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <AdThumbnail url={item.thumbnail_url} name={item.name} />
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <span className="line-clamp-2 font-medium leading-snug text-foreground">
                          {item.name}
                        </span>
                        <StatusBadge status={item.status} />
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-3">
                    <EditorsList workspaceId={workspaceId} editors={item.editors} />
                  </td>
                  <td className="px-3 py-3">
                    <AdTagPicker
                      adName={item.name}
                      tagOptionIds={item.tag_option_ids}
                      tagGroups={tagGroups}
                      onToggleTag={(optionId, applied) => onToggleTag(item.ad_id, optionId, applied)}
                      onOpenManageTags={onOpenManageTags}
                    />
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                    {formatImpressions(item.impressions)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                    {formatRate(item.thumbstop_rate)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                    {formatRate(item.hold_rate)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                    {formatRate(item.ctr)}
                  </td>
                  {isManager && managerRow && (
                    <>
                      <td className="px-3 py-3 text-xs">
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <span className="truncate font-medium text-foreground" title={managerRow.campaign_name}>
                            {managerRow.campaign_name}
                          </span>
                          <span className="truncate text-muted-foreground" title={managerRow.ad_set_name}>
                            {managerRow.ad_set_name}
                          </span>
                          {managerRow.product_name && (
                            <span className="truncate text-muted-foreground" title={managerRow.product_name}>
                              Product: {managerRow.product_name}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                        {formatCurrencyAmount(managerRow.spend, managerRow.currency)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                        {formatCurrencyAmount(managerRow.revenue, managerRow.currency)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                        {formatRatio(managerRow.roas)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                        {formatCurrencyAmount(managerRow.cpa, managerRow.currency)}
                      </td>
                    </>
                  )}
                  {shownColumns.map((column) => (
                    <td
                      key={column.id}
                      className={cn(
                        "max-w-[220px] px-3 py-2.5",
                        column.column_type === "number" && "text-right",
                      )}
                    >
                      <CustomCell
                        adName={item.name}
                        column={column}
                        value={item.cells[String(column.id)]}
                        onSave={(value) => onSaveCell(item.ad_id, column.id, value)}
                      />
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Mobile stacked cards (375px-safe) */}
      <div className="flex flex-col gap-3 md:hidden">
        {items.map((item) => {
          const managerRow = isManager && isManagerItem(item) ? item : null;
          return (
            <article
              key={item.ad_id}
              className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4"
            >
              <div className="flex min-w-0 items-start gap-3">
                <AdThumbnail url={item.thumbnail_url} name={item.name} />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <h3 className="break-words text-sm font-semibold leading-snug text-foreground">
                    {item.name}
                  </h3>
                  <StatusBadge status={item.status} />
                </div>
              </div>

              <div className="border-t border-border pt-2.5">
                <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Editors
                </div>
                <EditorsList workspaceId={workspaceId} editors={item.editors} />
              </div>

              <div className="border-t border-border pt-2.5">
                <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Tags
                </div>
                <AdTagPicker
                  adName={item.name}
                  tagOptionIds={item.tag_option_ids}
                  tagGroups={tagGroups}
                  onToggleTag={(optionId, applied) => onToggleTag(item.ad_id, optionId, applied)}
                  onOpenManageTags={onOpenManageTags}
                />
              </div>

              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border pt-2.5 text-xs tabular-nums">
                <div>
                  <dt className="text-muted-foreground">Impressions</dt>
                  <dd className="font-semibold text-foreground">{formatImpressions(item.impressions)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Thumbstop</dt>
                  <dd className="font-semibold text-foreground">{formatRate(item.thumbstop_rate)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Hold</dt>
                  <dd className="font-semibold text-foreground">{formatRate(item.hold_rate)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">CTR</dt>
                  <dd className="font-semibold text-foreground">{formatRate(item.ctr)}</dd>
                </div>
              </dl>

              {isManager && managerRow && (
                <div className="space-y-2 border-t border-border pt-2.5 text-xs">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      Campaign &amp; Ad set
                    </span>
                    <span className="break-words font-medium text-foreground">
                      {managerRow.campaign_name}
                    </span>
                    <span className="break-words text-muted-foreground">
                      {managerRow.ad_set_name}
                    </span>
                    {managerRow.product_name && (
                      <span className="break-words text-muted-foreground">
                        Product: {managerRow.product_name}
                      </span>
                    )}
                  </div>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2 tabular-nums">
                    <div>
                      <dt className="text-muted-foreground">Spend</dt>
                      <dd className="font-semibold text-foreground">
                        {formatCurrencyAmount(managerRow.spend, managerRow.currency)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Revenue</dt>
                      <dd className="font-semibold text-foreground">
                        {formatCurrencyAmount(managerRow.revenue, managerRow.currency)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">ROAS</dt>
                      <dd className="font-semibold text-foreground">{formatRatio(managerRow.roas)}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">CPA</dt>
                      <dd className="font-semibold text-foreground">
                        {formatCurrencyAmount(managerRow.cpa, managerRow.currency)}
                      </dd>
                    </div>
                  </dl>
                </div>
              )}

              {shownColumns.length > 0 && (
                <div className="space-y-2 border-t border-border pt-2.5">
                  {shownColumns.map((column) => (
                    <div key={column.id} className="flex min-w-0 flex-col gap-0.5 text-xs">
                      <span className="break-words font-medium text-muted-foreground">
                        {column.name}
                      </span>
                      <CustomCell
                        adName={item.name}
                        column={column}
                        value={item.cells[String(column.id)]}
                        onSave={(value) => onSaveCell(item.ad_id, column.id, value)}
                      />
                    </div>
                  ))}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}
