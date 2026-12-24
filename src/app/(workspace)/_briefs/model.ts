import type { Tables } from "@/lib/supabase/database.types";
import { httpsUrlSchema } from "@/lib/validation/https-url";
import type { Editor, Product } from "../_manage/model";

export type Brief = Tables<"briefs">;
export type Detail = {
  brief: Brief;
  revisions: Omit<Tables<"brief_revisions">, "workspace_id">[];
};
export type Catalog = {
  editors: Pick<Editor, "id" | "display_name" | "level" | "is_active" | "avatar_url">[];
  products: Pick<Product, "id" | "name" | "is_active">[];
};
export const statuses = {
  assigned: "Assigned",
  in_progress: "In progress",
  waiting_for_review: "Waiting for review",
  revising: "Revising",
  approved: "Approved",
  cancelled: "Cancelled",
} satisfies Record<Brief["status"], string>;
export const roles = {
  full: "Full video",
  hook: "Hook",
  body: "Body",
  cta: "CTA",
} satisfies Record<Brief["role"], string>;

export type Action = "accept" | "submit" | "approve" | "request-revision" | "cancel";
export function actions(status: Brief["status"], manager: boolean): Action[] {
  if (status === "approved" || status === "cancelled") return [];
  if (manager)
    return status === "waiting_for_review" ? ["approve", "request-revision", "cancel"] : ["cancel"];
  if (status === "assigned") return ["accept"];
  return status === "in_progress" || status === "revising" ? ["submit"] : [];
}

export type Filters = Partial<Record<"status" | "editor_id" | "product_id" | "role", string>>;
export function listUrl(base: string, filters: Filters, manager: boolean) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(filters)) {
    if (value && (manager || name === "status" || name === "role")) params.set(name, value);
  }
  return `${base}/briefs${params.size ? `?${params}` : ""}`;
}

export function localTime(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function text(form: FormData, name: string) {
  return String(form.get(name) ?? "");
}
export function linkError(value: string) {
  return httpsUrlSchema.safeParse(value).success
    ? ""
    : "Enter a valid https:// link (up to 2,048 characters).";
}

type Metadata = Pick<Brief, "title" | "brief_url" | "notes" | "due_at">;
export function metadata(form: FormData, original?: Metadata) {
  const due = text(form, "due_at");
  const notes = text(form, "notes").replace(/\r\n?/g, "\n");
  const title = text(form, "title").trim();
  const link = text(form, "brief_url").trim();
  const changes: Partial<Metadata> = {};
  if (title !== original?.title) changes.title = title;
  if (link !== (original?.brief_url ?? "")) changes.brief_url = link || null;
  if (notes !== (original?.notes ?? "").replace(/\r\n?/g, "\n")) changes.notes = notes || null;
  // Compare at the precision displayed, preserving seconds and offsets on unrelated edits.
  if (due !== localTime(original?.due_at ?? "")) changes.due_at = due ? new Date(due).toISOString() : null;
  return changes;
}

export function createBody(form: FormData) {
  return {
    editor_id: Number(form.get("editor_id")),
    product_id: Number(form.get("product_id")),
    role: text(form, "role"),
    ...metadata(form),
  };
}

/** An editor's own finished video. The server decides the editor and the source. */
export function submissionBody(form: FormData) {
  const notes = text(form, "notes").replace(/\r\n?/g, "\n");
  return {
    product_id: Number(form.get("product_id")),
    role: text(form, "role"),
    title: text(form, "title").trim(),
    drive_url: text(form, "drive_url").trim(),
    notes: notes.trim() ? notes : null,
  };
}

export function actionBody(action: Action, form: FormData) {
  if (action === "submit") return { drive_url: text(form, "drive_url").trim() };
  if (action === "request-revision")
    return { feedback: text(form, "feedback").replace(/\r\n?/g, "\n").trim() || null };
  return {};
}
