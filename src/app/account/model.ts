import type { AccountStatus } from "@/lib/account/deletion";

export type Status = Pick<AccountStatus, "email" | "has_password" | "blockers"> & {
  recent_auth_ok: boolean;
  can_delete: boolean;
};

export function proofFor(status: Pick<Status, "has_password" | "recent_auth_ok">) {
  if (status.recent_auth_ok) return "recent";
  return status.has_password ? "password" : "signin";
}

export function confirmed(kind: "workspace" | "account", value: string, expected: string) {
  if (!value.trim()) return false;
  return kind === "account" ? value.trim().toLowerCase() === expected.toLowerCase() : value === expected;
}

export function canPromote(owner: boolean, role: string) {
  return owner && role === "admin";
}

export function exitDestination(next: number | null) {
  return next === null ? "/onboarding" : "/";
}
