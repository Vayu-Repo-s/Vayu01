import { isBillingRequired, notifyPausedWrite } from "../_billing/refresh";
import { isAccessLossStatus, workspaceCache, workspaceIdFromApiUrl } from "../_cache/swr-cache";
import { workspaceVerificationGate } from "../workspace-guard.model";
import type { WorkspaceRole } from "@/lib/api/http";
import type {
  LibraryCellValue,
  LibraryColumn,
  LibraryColumnType,
  LibraryOptionInput,
  LibraryTagGroup,
  LibraryTagOption,
} from "@/lib/validation/creative-library";
import {
  buildLibraryQueryString,
  formatLibraryError,
  parseLibraryResponse,
  type LibraryFilterState,
  type LibraryResponse,
} from "./model";

export class LibraryApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason?: string,
  ) {
    super(message);
    this.name = "LibraryApiError";
  }
}

async function requestJson<T>(
  url: string,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  if (method !== "GET") {
    const verified = await workspaceVerificationGate.waitUntilVerified(signal);
    if (!verified) {
      throw new LibraryApiError(
        "Could not verify your active workspace. Reload to continue.",
        409,
        "workspace_unverified",
      );
    }
  }
  const response = await fetch(url, {
    method,
    signal,
    cache: "no-store",
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload === null) {
    if (isAccessLossStatus(response.status)) {
      workspaceCache.clearAll();
    }
    const errorObj = payload && typeof payload === "object" && "error" in payload ? payload.error : undefined;
    const reason =
      errorObj && typeof errorObj === "object" && "reason" in errorObj && typeof errorObj.reason === "string"
        ? errorObj.reason
        : undefined;
    const canManage = method !== "GET" && isBillingRequired(response.status, errorObj) && notifyPausedWrite(url);
    throw new LibraryApiError(formatLibraryError(response.status, errorObj, canManage), response.status, reason);
  }
  if (method !== "GET") {
    const workspaceId = workspaceIdFromApiUrl(url);
    if (workspaceId !== null) {
      workspaceCache.invalidateWorkspace(workspaceId);
    } else {
      workspaceCache.clearAll();
    }
  }
  return payload as T;
}

function libraryCacheTarget(base: string, filters: LibraryFilterState, expectedRole: WorkspaceRole) {
  const qs = buildLibraryQueryString(filters);
  const url = `${base}/creative-library?${qs}`;
  const workspaceId = workspaceIdFromApiUrl(base);
  const scope = workspaceId !== null ? workspaceCache.resolveScope(workspaceId, expectedRole) : null;
  return { url, scope };
}

export function getCachedCreativeLibraryEntry({
  base,
  filters,
  expectedRole,
}: {
  base: string;
  filters: LibraryFilterState;
  expectedRole: WorkspaceRole;
}) {
  const { url, scope } = libraryCacheTarget(base, filters, expectedRole);
  if (!scope) return null;
  return workspaceCache.get<LibraryResponse>(scope, url);
}

export function getCachedCreativeLibrary({
  base,
  filters,
  expectedRole,
}: {
  base: string;
  filters: LibraryFilterState;
  expectedRole: WorkspaceRole;
}): LibraryResponse | null {
  return getCachedCreativeLibraryEntry({ base, filters, expectedRole })?.data ?? null;
}

export function seedCreativeLibrary({
  base,
  filters,
  expectedRole,
  data,
  ifAbsent = true,
}: {
  base: string;
  filters: LibraryFilterState;
  expectedRole: WorkspaceRole;
  data: LibraryResponse;
  ifAbsent?: boolean;
}): boolean {
  const { url, scope } = libraryCacheTarget(base, filters, expectedRole);
  if (!scope) return false;
  return workspaceCache.seed(scope, url, data, { ifAbsent });
}

export async function fetchCreativeLibrary({
  base,
  filters,
  expectedRole,
  signal,
  force = false,
}: {
  base: string;
  filters: LibraryFilterState;
  expectedRole: WorkspaceRole;
  signal?: AbortSignal;
  force?: boolean;
}): Promise<LibraryResponse> {
  const { url, scope } = libraryCacheTarget(base, filters, expectedRole);
  const runFetch = async (fetchSignal?: AbortSignal): Promise<LibraryResponse> => {
    const raw = await requestJson<unknown>(url, "GET", undefined, fetchSignal);
    const parsed = parseLibraryResponse(raw, expectedRole);
    if (parsed === null) {
      const reportedRole =
        raw && typeof raw === "object" && "role" in raw && typeof raw.role === "string" ? raw.role : null;
      if (reportedRole !== null && reportedRole !== expectedRole) {
        workspaceCache.clearAll();
        throw new LibraryApiError(
          "Your workspace role changed in another tab. Reload to continue.",
          409,
          "role_mismatch",
        );
      }
      throw new LibraryApiError("Could not read the creative library response.", 500);
    }
    return parsed;
  };
  if (!scope) {
    return runFetch(signal);
  }
  return workspaceCache.fetch<LibraryResponse>({
    scope,
    key: url,
    force,
    signal,
    fetcher: (fetchSignal) => runFetch(fetchSignal),
  });
}

export async function createLibraryColumn(
  base: string,
  input: {
    name: string;
    column_type: LibraryColumnType;
    options?: LibraryOptionInput[];
    is_visible?: boolean;
  },
): Promise<LibraryColumn> {
  const data = await requestJson<{ column: LibraryColumn }>(`${base}/creative-library/columns`, "POST", input);
  return data.column;
}

export async function updateLibraryColumn(
  base: string,
  columnId: number,
  patch: {
    name?: string;
    options?: LibraryOptionInput[];
    position?: number;
    is_visible?: boolean;
    expected_updated_at?: string;
  },
): Promise<LibraryColumn> {
  const data = await requestJson<{ column: LibraryColumn }>(
    `${base}/creative-library/columns/${columnId}`,
    "PATCH",
    patch,
  );
  return data.column;
}

export async function deleteLibraryColumn(base: string, columnId: number): Promise<void> {
  await requestJson<{ deleted: true; id: number }>(`${base}/creative-library/columns/${columnId}`, "DELETE");
}

export async function saveLibraryCell(
  base: string,
  input: { ad_id: number; column_id: number; value: LibraryCellValue | null },
): Promise<{ ad_id: number; column_id: number; value: LibraryCellValue | null }> {
  const data = await requestJson<{ cell: { ad_id: number; column_id: number; value: LibraryCellValue | null } }>(
    `${base}/creative-library/cells`,
    "PUT",
    input,
  );
  return data.cell;
}

export async function addStarterTagGroups(base: string): Promise<LibraryTagGroup[]> {
  const data = await requestJson<{ tagGroups: LibraryTagGroup[] }>(`${base}/creative-library/tag-groups`, "POST", {
    preset: "starter",
  });
  return data.tagGroups;
}

export async function createTagGroup(base: string, input: { name: string }): Promise<LibraryTagGroup> {
  const data = await requestJson<{ tagGroup: LibraryTagGroup }>(`${base}/creative-library/tag-groups`, "POST", input);
  return data.tagGroup;
}

export async function updateTagGroup(
  base: string,
  groupId: number,
  patch: { name?: string; position?: number },
): Promise<LibraryTagGroup> {
  const data = await requestJson<{ tagGroup: LibraryTagGroup }>(
    `${base}/creative-library/tag-groups/${groupId}`,
    "PATCH",
    patch,
  );
  return data.tagGroup;
}

export async function deleteTagGroup(base: string, groupId: number): Promise<void> {
  await requestJson<{ deleted: true; id: number }>(`${base}/creative-library/tag-groups/${groupId}`, "DELETE");
}

export async function createTagOption(
  base: string,
  groupId: number,
  input: { name: string; color?: string | null },
): Promise<LibraryTagOption> {
  const data = await requestJson<{ tagOption: LibraryTagOption }>(
    `${base}/creative-library/tag-groups/${groupId}/options`,
    "POST",
    input,
  );
  return data.tagOption;
}

export async function updateTagOption(
  base: string,
  optionId: number,
  patch: { name?: string; color?: string | null; position?: number },
): Promise<LibraryTagOption> {
  const data = await requestJson<{ tagOption: LibraryTagOption }>(
    `${base}/creative-library/tag-options/${optionId}`,
    "PATCH",
    patch,
  );
  return data.tagOption;
}

export async function deleteTagOption(base: string, optionId: number): Promise<void> {
  await requestJson<{ deleted: true; id: number }>(`${base}/creative-library/tag-options/${optionId}`, "DELETE");
}

export async function toggleAdTag(
  base: string,
  adId: number,
  input: { tag_option_id: number; applied: boolean },
): Promise<number[]> {
  const data = await requestJson<{ ad_id: number; tag_option_ids: number[] }>(
    `${base}/creative-library/ads/${adId}/tags`,
    "PUT",
    input,
  );
  return data.tag_option_ids;
}
