import { expect, it } from "vitest";
import { problem } from "../_manage/model";
import { submitEditorBriefSchema } from "@/lib/briefs/briefs";
import {
  actions,
  actionBody,
  createBody,
  linkError,
  listUrl,
  localTime,
  metadata,
  submissionBody,
} from "./model";

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

it("creates a typed assignment with optional values omitted and local time converted to UTC", () => {
  const due = "2026-12-22T14:30";
  const fields = form({ editor_id: "1", product_id: "2", role: "hook", title: " Intro ", due_at: due });
  expect(createBody(fields)).toEqual({
    editor_id: 1,
    product_id: 2,
    role: "hook",
    title: "Intro",
    due_at: new Date(due).toISOString(),
  });
});

it("preserves timestamp precision and only patches changed metadata", () => {
  const original = {
    title: "Intro",
    notes: "A\r\nB",
    brief_url: "https://example.org",
    due_at: "2026-12-21T12:27:42.123+05:30",
  };
  const fields = form({
    ...original,
    due_at: localTime(original.due_at),
    notes: "A\nB",
    editor_id: "3",
    status: "approved",
  });
  expect(metadata(fields, original)).toEqual({});
  fields.set("title", "Outro");
  expect(metadata(fields, original)).toEqual({ title: "Outro" });
  for (const key of ["brief_url", "notes", "due_at"]) fields.set(key, "");
  expect(metadata(fields, original)).toEqual({ title: "Outro", notes: null, brief_url: null, due_at: null });
});

it("omits unchanged multiline notes when the form supplies CRLF", () => {
  const original = { title: "Intro", notes: "A\nB\nC", brief_url: null, due_at: null };
  const fields = form({ title: "Intro", notes: "A\r\nB\r\nC" });
  expect(metadata(fields, original)).toEqual({});
  fields.set("title", "Outro");
  expect(metadata(fields, original)).toEqual({ title: "Outro" });
});

it("normalizes CRLF before sending notes at the 5,000-character limit", () => {
  const notes = "x".repeat(4998) + "\nB";
  const fields = form({
    title: "Intro", editor_id: "1", product_id: "2", role: "hook", notes: notes.replace("\n", "\r\n"),
  });
  expect(createBody(fields).notes).toBe(notes);
  expect(metadata(fields, { title: "Intro", notes: null, brief_url: null, due_at: null })).toEqual({ notes });
});

it("builds a self-submission the strict route body accepts, with no editor or source", () => {
  const fields = form({
    product_id: "2",
    role: "full",
    title: " Call edit ",
    drive_url: " https://drive.google.com/file/d/123 ",
    notes: "Sent on WhatsApp\r\nyesterday",
    editor_id: "9",
    source: "admin_assigned",
  });
  const body = submissionBody(fields);
  expect(body).toEqual({
    product_id: 2,
    role: "full",
    title: "Call edit",
    drive_url: "https://drive.google.com/file/d/123",
    notes: "Sent on WhatsApp\nyesterday",
  });
  expect(submitEditorBriefSchema.safeParse(body).success).toBe(true);
  fields.set("notes", " \r\n ");
  expect(submissionBody(fields).notes).toBeNull();
  expect(submitEditorBriefSchema.safeParse(submissionBody(fields)).success).toBe(true);
});

it("sends only the selected filters", () => {
  const filters = { editor_id: "3", product_id: "8", status: "assigned", role: "cta" };
  expect(listUrl("/w", filters, true)).toBe("/w/briefs?editor_id=3&product_id=8&status=assigned&role=cta");
  expect(listUrl("/w", filters, false)).toBe("/w/briefs?status=assigned&role=cta");
  expect(listUrl("/w", { role: "" }, true)).toBe("/w/briefs");
});

it.each([
  ["assigned", ["accept"], ["cancel"]],
  ["in_progress", ["submit"], ["cancel"]],
  ["waiting_for_review", [], ["approve", "request-revision", "cancel"]],
  ["revising", ["submit"], ["cancel"]],
  ["approved", [], []],
  ["cancelled", [], []],
] as const)("restricts %s transitions by role", (status, editor, manager) => {
  expect(actions(status, false)).toEqual(editor);
  expect(actions(status, true)).toEqual(manager);
});

it("keeps transition bodies disjoint and matches HTTPS validation", () => {
  const drive_url = "https://drive.google.com/file/d/123";
  const data = form({ feedback: " Shorten it\r\nnow\rline ", drive_url: ` ${drive_url} ` });
  expect(actionBody("submit", data)).toEqual({ drive_url });
  expect(actionBody("request-revision", data)).toEqual({ feedback: "Shorten it\nnow\nline" });
  expect(actionBody("approve", data)).toEqual({});
  expect(linkError(` ${drive_url} `)).toBe("");
  for (const bad of [
    "",
    "http://drive.google.com",
    "https:example.org",
    "https://u@host.org",
    "https://host.org/a b",
    "https://host.org/" + "x".repeat(2048),
  ]) {
    expect(linkError(bad)).toBeTruthy();
  }
});

it("distinguishes self-approval from other permissions and preserves conflict messages", () => {
  expect(problem(403, { reason: "cannot_self_approve" })).toMatch(/own submission/);
  expect(problem(403, { reason: "brief_editor_only" })).toMatch(/active editor profile/);
  expect(problem(403)).toMatch(/permission/);
  expect(problem(409, { message: "Brief closed." })).toBe("Brief closed.");
});
