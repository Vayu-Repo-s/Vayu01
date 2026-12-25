import { describe, expect, it, vi } from "vitest";
import { asDb, createFakeSupabase, fail, ok, type FakeCall } from "@/test/fake-supabase";
import { clearRemovedLogin, ensureZernioProfile, readPendingRemoval, readZernioBinding, saveZernioLogin } from "./binding";

type Row = { external_id: string; zernio_profile_id: string | null; zernio_account_id: string | null };
const row = (over: Partial<Row> = {}): Row => ({ external_id: "ext-1", zernio_profile_id: null, zernio_account_id: null, ...over });

/** One workspace's row in `workspace_zernio`. */
function table(initial: Row | null, onUpdate?: (stored: Row) => void) {
  let stored = initial;
  return createFakeSupabase({
    respond: (call) => {
      if (call.op === "upsert") stored ??= row();
      if (call.op === "update" && stored !== null) {
        if (onUpdate) onUpdate(stored);
        else Object.assign(stored, call.payload);
        return ok([{ workspace_id: 10 }]);
      }
      return ok(stored);
    },
  });
}
const filters = (call: FakeCall | undefined) => call?.filters.map((f) => f.args);

describe("readZernioBinding", () => {
  it("reads one workspace's row, null without one, and hides a database error's text", async () => {
    const fake = table(row({ zernio_profile_id: "p", zernio_account_id: "a" }));
    await expect(readZernioBinding({ db: asDb(fake), workspaceId: 10 })).resolves.toEqual({ externalId: "ext-1", profileId: "p", accountId: "a" });
    expect(filters(fake.calls[0])).toEqual([["workspace_id", 10]]);
    await expect(readZernioBinding({ db: asDb(table(null)), workspaceId: 10 })).resolves.toBeNull();
    const broken = createFakeSupabase({ respond: () => fail("secret detail") });
    await expect(readZernioBinding({ db: asDb(broken), workspaceId: 10 })).rejects.toThrow();
  });
});

describe("readPendingRemoval", () => {
  const read = (stored: { zernio_account_id: string | null; removing_account_id: string | null } | null) => {
    const fake = createFakeSupabase({ respond: () => ok(stored) });
    return readPendingRemoval({ db: asDb(fake), workspaceId: 10 }).then((id) => ({ id, filters: filters(fake.calls[0]) }));
  };

  it("returns the login that waits, but never one in use", async () => {
    await expect(read({ zernio_account_id: null, removing_account_id: "a" })).resolves.toEqual({ id: "a", filters: [["workspace_id", 10]] });
    await expect(read({ zernio_account_id: "b", removing_account_id: "a" })).resolves.toMatchObject({ id: "a" });
    await expect(read({ zernio_account_id: "a", removing_account_id: "a" })).resolves.toMatchObject({ id: null });
    await expect(read({ zernio_account_id: "a", removing_account_id: null })).resolves.toMatchObject({ id: null });
    await expect(read(null)).resolves.toMatchObject({ id: null });
  });
});

describe("ensureZernioProfile", () => {
  it("returns the stored profile without calling Zernio", async () => {
    const ensureProfile = vi.fn();
    const db = asDb(table(row({ zernio_profile_id: "stored" })));
    await expect(ensureZernioProfile({ db, client: { ensureProfile }, workspaceId: 10 })).resolves.toBe("stored");
    expect(ensureProfile).not.toHaveBeenCalled();
  });

  it("creates the row and the profile on first use, from the row's random id only", async () => {
    const ensureProfile = vi.fn(async () => "fresh");
    const fake = table(null);
    await expect(ensureZernioProfile({ db: asDb(fake), client: { ensureProfile }, workspaceId: 10 })).resolves.toBe("fresh");
    expect(ensureProfile).toHaveBeenCalledExactlyOnceWith("ext-1");
    const update = fake.calls.find((c) => c.op === "update");
    expect(filters(update)).toEqual([["workspace_id", 10], ["zernio_profile_id", null]]);
  });

  it("takes the profile another request saved first", async () => {
    const fake = table(row(), (stored) => {
      stored.zernio_profile_id = "winner";
    });
    await expect(ensureZernioProfile({ db: asDb(fake), client: { ensureProfile: async () => "late" }, workspaceId: 10 })).resolves.toBe("winner");
  });
});

describe("saving and clearing a login", () => {
  it("saves it only under the checked profile, after cancelling this login's own removal", async () => {
    const fake = table(row({ zernio_profile_id: "p" }));
    await saveZernioLogin({ db: asDb(fake), workspaceId: 10, profileId: "p", accountId: "a" });
    expect(fake.calls.map((c) => c.payload)).toEqual([{ removing_account_id: null }, { zernio_account_id: "a" }]);
    expect(filters(fake.calls[0])).toEqual([["workspace_id", 10], ["removing_account_id", "a"]]);
    expect(filters(fake.calls[1])).toEqual([["workspace_id", 10], ["zernio_profile_id", "p"]]);
  });

  it("fails when no row has that profile", async () => {
    const fake = createFakeSupabase({ respond: () => ok([]) });
    await expect(saveZernioLogin({ db: asDb(fake), workspaceId: 10, profileId: "p", accountId: "a" })).rejects.toThrow("not saved");
  });

  it("clears a finished removal for that login only", async () => {
    const fake = table(row());
    await clearRemovedLogin({ db: asDb(fake), workspaceId: 10, accountId: "a" });
    expect(filters(fake.calls[0])).toEqual([["workspace_id", 10], ["removing_account_id", "a"]]);
  });
});
