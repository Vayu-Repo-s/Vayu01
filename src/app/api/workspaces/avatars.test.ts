import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JPEG, PNG, WEBP, jpegOfSize } from "@/test/avatar-images";
import { createFakeSupabase, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => state.admin?.client,
}));

const upload = await import("./[workspaceId]/avatars/route");
const read = await import("./[workspaceId]/avatars/[fileName]/route");

const WS = 10;
const FILE = "0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png";
type Role = "owner" | "admin" | "editor" | null;

const eqValue = (call: FakeCall, column: string): unknown =>
  call.filters.find((f) => f.method === "eq" && f.args[0] === column)?.args[1];

function signIn(role: Role = "owner", userId: string | null = "user-1") {
  state.user = createFakeSupabase({
    userId,
    respond: (call) =>
      call.table === "workspace_members"
        ? ok(role !== null && eqValue(call, "workspace_id") === WS ? { role } : null)
        : call.table === "claim_avatar_upload"
          ? ok(0)
          : ok(null),
  });
}

function storage(respond: (call: FakeCall) => FakeResult = (call) => ok(call.op === "upload" ? { path: "x" } : null)) {
  state.admin = createFakeSupabase({ respond });
  return state.admin;
}

const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");

function uploadRequest(bytes: Uint8Array<ArrayBuffer> | null, { name = "a.png", type = "image/png" } = {}) {
  const form = new FormData();
  if (bytes !== null) form.set("file", new File([bytes], name, { type }));
  return new NextRequest(`http://localhost/api/workspaces/${WS}/avatars`, { method: "POST", body: form });
}
/** The multipart encoding of a form, as a browser would send it. */
async function encodeForm(form: FormData): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string }> {
  const encoded = new Response(form);
  return { bytes: new Uint8Array(await encoded.arrayBuffer()), contentType: encoded.headers.get("content-type") ?? "" };
}

/**
 * A request whose body arrives as a chunked stream with NO Content-Length.
 * `pulled` counts the bytes the route actually read.
 */
function streamedRequest({ bytes, contentType, chunk = 64 * 1024 }: { bytes: Uint8Array; contentType: string; chunk?: number }) {
  const progress = { pulled: 0, cancelled: false };
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      const part = bytes.slice(offset, offset + chunk);
      offset += part.length;
      progress.pulled += part.length;
      controller.enqueue(part);
    },
    cancel() {
      progress.cancelled = true;
    },
  });
  const request = new NextRequest(`http://localhost/api/workspaces/${WS}/avatars`, {
    method: "POST",
    body,
    headers: { "content-type": contentType },
    duplex: "half",
  });
  return { request, progress };
}

const ws = (workspaceId: string | number = WS) => ({ params: Promise.resolve({ workspaceId: String(workspaceId) }) });
const file = (fileName: string, workspaceId: string | number = WS) => ({
  params: Promise.resolve({ workspaceId: String(workspaceId), fileName }),
});
const readRequest = (fileName: string) => new NextRequest(`http://localhost/api/workspaces/${WS}/avatars/${fileName}`);

const uploads = (admin: FakeClient) => admin.calls.filter((c) => c.op === "upload");

beforeEach(() => {
  state.user = null;
  state.admin = null;
});

describe("POST /avatars", () => {
  it.each([
    ["PNG", PNG, "png", "image/png"],
    ["JPEG", JPEG, "jpg", "image/jpeg"],
    ["WebP", WEBP, "webp", "image/webp"],
  ])("stores a %s under a server-made name and returns its path (201)", async (_label, bytes, ext, contentType) => {
    signIn("admin");
    const admin = storage();
    // The client's name and type are ignored: only the bytes decide.
    const response = await upload.POST(uploadRequest(bytes, { name: "evil.svg", type: "image/svg+xml" }), ws());
    expect(response.status).toBe(201);
    const body: unknown = await response.json();
    expect(body).toEqual({ avatar_url: expect.stringMatching(new RegExp(`^/api/workspaces/10/avatars/[0-9a-f-]{36}\\.${ext}$`)) });
    const [call] = uploads(admin);
    expect(call?.table).toBe("storage:editor-avatars");
    const key = String(call?.filters[0]?.args[0]);
    expect(key).toMatch(new RegExp(`^10/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.${ext}$`));
    // The returned path names the stored object.
    expect(body).toEqual({ avatar_url: `/api/workspaces/10/avatars/${key.slice("10/".length)}` });
    expect(call?.payload).toMatchObject({ options: { contentType, upsert: false } });
  });

  it.each([
    ["SVG", SVG],
    ["HTML", HTML],
    ["unknown bytes", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])],
    ["a RIFF that is not WebP", new Uint8Array([...new TextEncoder().encode("RIFF"), 0, 0, 0, 0, ...new TextEncoder().encode("WAVE")])],
    ["a truncated PNG signature", PNG.slice(0, 7)],
    ["a signature-only PNG", PNG.slice(0, 8)],
    ["a truncated PNG", PNG.slice(0, -12)],
    ["a signature-only JPEG", JPEG.slice(0, 3)],
    ["a truncated JPEG", JPEG.slice(0, -2)],
    ["a signature-only WebP", WEBP.slice(0, 16)],
    ["a truncated WebP", WEBP.slice(0, -4)],
  ])("400s %s, even labelled image/png, and stores nothing", async (_label, bytes) => {
    signIn();
    const admin = storage();
    const response = await upload.POST(uploadRequest(bytes), ws());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request", message: "The file must be a PNG, JPEG or WebP image." } });
    expect(uploads(admin)).toEqual([]);
  });

  it("413s a file over 2 MB", async () => {
    signIn();
    const admin = storage();
    const big = jpegOfSize(2 * 1024 * 1024 + 1);
    const response = await upload.POST(uploadRequest(big), ws());
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "payload_too_large", max_bytes: 2097152 } });
    expect(uploads(admin)).toEqual([]);
  });

  it("accepts exactly 2 MB", async () => {
    signIn();
    const admin = storage();
    const max = jpegOfSize(2 * 1024 * 1024);
    expect((await upload.POST(uploadRequest(max), ws())).status).toBe(201);
    expect(uploads(admin)).toHaveLength(1);
  });

  it("413s by Content-Length before reading the body", async () => {
    signIn();
    const admin = storage();
    const request = new NextRequest(`http://localhost/api/workspaces/${WS}/avatars`, {
      method: "POST",
      body: "x",
      headers: { "content-length": String(3 * 1024 * 1024), "content-type": "multipart/form-data; boundary=x" },
    });
    expect((await upload.POST(request, ws())).status).toBe(413);
    expect(uploads(admin)).toEqual([]);
  });

  it("413s a chunked body with no Content-Length as soon as it passes the cap", async () => {
    signIn();
    const admin = storage();
    const { bytes, contentType } = await encodeForm(
      (() => {
        const form = new FormData();
        form.set("file", new File([jpegOfSize(4 * 1024 * 1024)], "big.jpg", { type: "image/jpeg" }));
        return form;
      })(),
    );
    const { request, progress } = streamedRequest({ bytes, contentType });
    expect(request.headers.get("content-length")).toBeNull();
    const response = await upload.POST(request, ws());
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "payload_too_large" } });
    // Reading stopped just past 2 MB + 64 KB (the stream may have pulled one
    // chunk ahead), far short of the 4 MB sent.
    expect(progress.pulled).toBeLessThanOrEqual(2 * 1024 * 1024 + 64 * 1024 + 2 * 64 * 1024);
    expect(progress.cancelled).toBe(true);
    expect(uploads(admin)).toEqual([]);
  });

  it("413s a small file sent with an oversized extra form field", async () => {
    signIn();
    const admin = storage();
    const form = new FormData();
    form.set("file", new File([PNG], "a.png", { type: "image/png" }));
    form.set("padding", "x".repeat(3 * 1024 * 1024));
    const { bytes, contentType } = await encodeForm(form);
    const { request, progress } = streamedRequest({ bytes, contentType });
    expect((await upload.POST(request, ws())).status).toBe(413);
    expect(progress.pulled).toBeLessThan(bytes.length);
    expect(uploads(admin)).toEqual([]);
  });

  it("413s an extra file part that takes the body past the cap", async () => {
    signIn();
    const admin = storage();
    const form = new FormData();
    form.set("file", new File([PNG], "a.png", { type: "image/png" }));
    // Not the `file` field, yet it alone takes the body past 2 MB + 64 KB.
    form.append("extra", new File([new Uint8Array(2 * 1024 * 1024 + 64 * 1024)], "extra.bin"));
    const { bytes, contentType } = await encodeForm(form);
    expect((await upload.POST(streamedRequest({ bytes, contentType }).request, ws())).status).toBe(413);
    expect(uploads(admin)).toEqual([]);
  });

  it("stores a valid image streamed without Content-Length", async () => {
    signIn();
    const admin = storage();
    const form = new FormData();
    form.set("file", new File([jpegOfSize(2 * 1024 * 1024)], "a.jpg", { type: "image/jpeg" }));
    const { bytes, contentType } = await encodeForm(form);
    const { request } = streamedRequest({ bytes, contentType });
    expect((await upload.POST(request, ws())).status).toBe(201);
    expect(uploads(admin)).toHaveLength(1);
  });

  it("400s a body whose stream fails mid-way", async () => {
    signIn();
    const admin = storage();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    const request = new NextRequest(`http://localhost/api/workspaces/${WS}/avatars`, {
      method: "POST",
      body,
      headers: { "content-type": "multipart/form-data; boundary=x" },
      duplex: "half",
    });
    expect((await upload.POST(request, ws())).status).toBe(400);
    expect(uploads(admin)).toEqual([]);
  });

  it.each([
    ["no file field", uploadRequest(null)],
    ["an empty file", uploadRequest(new Uint8Array())],
    ["a JSON body", new NextRequest(`http://localhost/api/workspaces/${WS}/avatars`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })],
  ])("400s %s", async (_label, request) => {
    signIn();
    const admin = storage();
    expect((await upload.POST(request, ws())).status).toBe(400);
    expect(uploads(admin)).toEqual([]);
  });

  it.each([
    ["an editor", "editor" as Role, 403],
    ["a non-member", null, 404],
  ])("refuses %s before touching storage", async (_label, role, status) => {
    signIn(role);
    const admin = storage();
    expect((await upload.POST(uploadRequest(PNG), ws())).status).toBe(status);
    expect(uploads(admin)).toEqual([]);
  });

  it("401s without a session and 404s a bad workspace id", async () => {
    signIn("owner", null);
    expect((await upload.POST(uploadRequest(PNG), ws())).status).toBe(401);
    signIn();
    expect((await upload.POST(uploadRequest(PNG), ws("abc"))).status).toBe(404);
  });

  // WS is 10: Number() reads every one of these as 10, so only the strict check refuses them.
  it.each(["0xa", "0XA", "1e1", "010", "+10", " 10", "10 ", "10.0", "1_0"])("404s the non-decimal workspace id %j before any lookup", async (raw) => {
    signIn();
    const admin = storage();
    expect((await upload.POST(uploadRequest(PNG), ws(raw))).status).toBe(404);
    expect(uploads(admin)).toEqual([]);
  });

  it("502s when Storage refuses the upload", async () => {
    signIn();
    storage(() => ({ data: null, error: { message: "boom", status: 500 } }));
    expect((await upload.POST(uploadRequest(PNG), ws())).status).toBe(502);
  });
});

describe("GET /avatars/:fileName", () => {
  const blob = (bytes: Uint8Array<ArrayBuffer>, type: string) => new Blob([bytes], { type });

  it.each(["owner", "admin", "editor"] as const)("serves the bytes to a workspace %s with safe headers", async (role) => {
    signIn(role);
    const admin = storage(() => ok(blob(PNG, "text/html")));
    const response = await read.GET(readRequest(FILE), file(FILE));
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    // The type comes from the validated extension, never from Storage metadata.
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(admin.calls).toEqual([expect.objectContaining({ table: "storage:editor-avatars", op: "download", filters: [{ method: "path", args: [`10/${FILE}`] }] })]);
  });

  it.each([
    ["jpg", "image/jpeg"],
    ["webp", "image/webp"],
  ])("serves .%s as %s", async (ext, type) => {
    signIn();
    storage(() => ok(blob(JPEG, "application/octet-stream")));
    const name = FILE.replace(".png", `.${ext}`);
    expect((await read.GET(readRequest(name), file(name))).headers.get("content-type")).toBe(type);
  });

  it.each([
    "../11/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png",
    "..%2F11%2F0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png",
    "0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.svg",
    "0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.PNG",
    "0B6F0A4E-1C2D-4E5F-8A9B-0C1D2E3F4A5B.png",
    "0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png.html",
    "------------------------------------.png",
    "x.png",
  ])("404s the file name %j without touching storage", async (name) => {
    signIn();
    const admin = storage();
    expect((await read.GET(readRequest("x"), file(name))).status).toBe(404);
    expect(admin.calls).toEqual([]);
  });

  it("404s a non-member (another workspace) without touching storage", async () => {
    signIn(null);
    const admin = storage();
    expect((await read.GET(readRequest(FILE), file(FILE))).status).toBe(404);
    expect((await read.GET(readRequest(FILE), file(FILE, 11))).status).toBe(404);
    expect(admin.calls).toEqual([]);
  });

  it.each(["0xa", "0XA", "1e1", "010", "+10", " 10", "10 ", "10.0", "1_0"])("404s the non-decimal workspace id %j without touching storage", async (raw) => {
    signIn();
    const admin = storage(() => ok(blob(PNG, "image/png")));
    expect((await read.GET(readRequest(FILE), file(FILE, raw))).status).toBe(404);
    expect(admin.calls).toEqual([]);
  });

  it("401s without a session", async () => {
    signIn("owner", null);
    storage();
    expect((await read.GET(readRequest(FILE), file(FILE))).status).toBe(401);
  });

  it.each([400, 404])("404s a missing object (Storage %i)", async (status) => {
    signIn();
    storage(() => ({ data: null, error: { message: "Object not found", status } }));
    expect((await read.GET(readRequest(FILE), file(FILE))).status).toBe(404);
  });

  it("502s other Storage errors", async () => {
    signIn();
    storage(() => ({ data: null, error: { message: "boom", status: 503 } }));
    expect((await read.GET(readRequest(FILE), file(FILE))).status).toBe(502);
  });
});

/** The signed-in editor, with the avatar their row has now. */
function signInEditor({ avatarUrl = null, claim = ok(0) }: { avatarUrl?: string | null; claim?: FakeResult } = {}) {
  state.user = createFakeSupabase({
    respond: (call) => {
      if (call.table === "claim_avatar_upload") return claim;
      if (call.table === "regenerate_my_avatar") return ok("/peeps/v1/42.svg");
      return call.table === "editors" ? ok({ id: 123, avatar_url: avatarUrl }) : ok({ role: "editor" });
    },
  });
  return state.user;
}

/** The service client: `usedBy` are the editors still showing the old picture. */
function adminDb({ usedBy = [], update = ok({ id: 123 }), remove = ok([]) }: { usedBy?: unknown[]; update?: FakeResult; remove?: FakeResult } = {}) {
  return storage((call) => {
    if (call.op === "upload") return ok({ path: "x" });
    if (call.op === "remove") return remove;
    return call.op === "update" ? update : ok(usedBy);
  });
}
const removed = (admin: FakeClient) => admin.calls.filter((c) => c.op === "remove").flatMap((c) => c.payload);

describe("my-avatar", () => {
  const context = { params: Promise.resolve({ workspaceId: String(WS) }) };
  const route = import("./[workspaceId]/my-avatar/route");
  const OLD = `/api/workspaces/${WS}/avatars/${FILE}`;

  it("uses the caller's membership and never accepts a target editor", async () => {
    const user = signInEditor();
    adminDb();
    const response = await (await route).POST(uploadRequest(null), context);
    expect(await response.json()).toEqual({ avatar_url: "/peeps/v1/42.svg" });
    expect(user.calls.at(-1)).toMatchObject({ table: "regenerate_my_avatar", payload: { p_workspace_id: WS } });
  });

  it("refuses an unlinked member before storing a file", async () => {
    signIn("editor");
    const admin = storage();
    expect((await (await route).PUT(uploadRequest(PNG), context)).status).toBe(403);
    expect(admin.calls).toHaveLength(0);
  });

  it("saves only a validated upload to the signed-in editor's active row", async () => {
    signInEditor();
    const admin = adminDb();
    expect((await (await route).PUT(uploadRequest(SVG), context)).status).toBe(400);
    expect(admin.calls).toHaveLength(0);
    const response = await (await route).PUT(uploadRequest(PNG), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.avatar_url).toMatch(/^\/api\/workspaces\/10\/avatars\/[a-f0-9-]+\.png$/);
    expect(admin.calls[1]).toMatchObject({ table: "editors", op: "update", payload: body });
    expect(admin.calls[1]?.filters.map((f) => f.args)).toEqual([
      ["id", 123], ["workspace_id", WS], ["user_id", "user-1"], ["is_active", true],
    ]);
    expect(removed(admin)).toEqual([]); // no earlier photo
  });

  it("deletes the previous photo after a new upload and after a generated avatar", async () => {
    signInEditor({ avatarUrl: OLD });
    const afterUpload = adminDb();
    expect((await (await route).PUT(uploadRequest(PNG), context)).status).toBe(200);
    expect(removed(afterUpload)).toEqual([`${WS}/${FILE}`]);
    expect(afterUpload.calls.map((c) => c.op)).toEqual(["upload", "update", "select", "remove"]);

    const afterGenerate = adminDb();
    expect((await (await route).POST(uploadRequest(null), context)).status).toBe(200);
    expect(removed(afterGenerate)).toEqual([`${WS}/${FILE}`]);
  });

  it.each([
    ["an external link", "https://cdn.example.com/me.png"],
    ["a generated portrait", "/peeps/v1/7.svg"],
    ["another workspace's file", `/api/workspaces/11/avatars/${FILE}`],
  ])("never deletes %s", async (_label, avatarUrl) => {
    signInEditor({ avatarUrl });
    const admin = adminDb();
    expect((await (await route).PUT(uploadRequest(PNG), context)).status).toBe(200);
    expect(removed(admin)).toEqual([]);
  });

  it("keeps a photo another editor still uses", async () => {
    signInEditor({ avatarUrl: OLD });
    const admin = adminDb({ usedBy: [{ id: 9 }] });
    expect((await (await route).PUT(uploadRequest(PNG), context)).status).toBe(200);
    expect(removed(admin)).toEqual([]);
  });

  it("still succeeds when the old photo can't be deleted", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    signInEditor({ avatarUrl: OLD });
    adminDb({ remove: { data: null, error: { message: "storage down" } } });
    expect((await (await route).PUT(uploadRequest(PNG), context)).status).toBe(200);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("removes the new file, not the old one, when the row can't be updated", async () => {
    signInEditor({ avatarUrl: OLD });
    const admin = adminDb({ update: ok(null) });
    expect((await (await route).PUT(uploadRequest(PNG), context)).status).toBe(500);
    expect(removed(admin)).toEqual([uploads(admin)[0]?.filters[0]?.args[0]]);
    expect(removed(admin)).not.toContain(`${WS}/${FILE}`);
  });
});

describe("PATCH editor: the replaced photo", () => {
  const route = import("./[workspaceId]/editors/[editorId]/route");
  const OLD = `/api/workspaces/${WS}/avatars/${FILE}`;
  const NEW = `/api/workspaces/${WS}/avatars/1b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png`;

  /** An owner patching editor 1, whose row now shows `before`. */
  async function patch({ body, before = ok({ avatar_url: OLD }), update = ok({ id: 1 }) }: { body: unknown; before?: FakeResult; update?: FakeResult }) {
    const user = createFakeSupabase({
      respond: (call) => {
        if (call.table === "workspace_members") return ok({ role: "owner" });
        if (call.table === "get_editor_notes") return ok({});
        return call.op === "update" ? update : before;
      },
    });
    state.user = user;
    const request = new NextRequest(`http://localhost/api/workspaces/${WS}/editors/1`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
    const response = await (await route).PATCH(request, { params: Promise.resolve({ workspaceId: String(WS), editorId: "1" }) });
    return { response, user };
  }

  it.each([
    ["another upload", NEW],
    ["an external link", "https://cdn.example.com/me.png"],
    ["nothing", null],
  ])("is deleted once replaced by %s", async (_label, avatarUrl) => {
    const admin = adminDb();
    const { response, user } = await patch({ body: { avatar_url: avatarUrl } });
    expect(response.status).toBe(200);
    expect(removed(admin)).toEqual([`${WS}/${FILE}`]);
    const lookup = user.calls.find((c) => c.table === "editors" && c.op === "select");
    expect(lookup?.filters.map((f) => f.args)).toEqual([["id", 1], ["workspace_id", WS]]);
  });

  it.each([
    ["the request doesn't change the photo", { body: { level: "intern" } }],
    ["the same photo is saved again", { body: { avatar_url: OLD } }],
    ["the old photo is an external link", { body: { avatar_url: null }, before: ok({ avatar_url: "https://cdn.example.com/me.png" }) }],
    ["the old photo is another workspace's file", { body: { avatar_url: null }, before: ok({ avatar_url: `/api/workspaces/11/avatars/${FILE}` }) }],
    ["the old photo can't be looked up", { body: { avatar_url: null }, before: { data: null, error: { message: "db down" } } }],
  ])("touches no file when %s", async (_label, options) => {
    const admin = adminDb();
    expect((await patch(options)).response.status).toBe(200);
    expect(admin.calls).toEqual([]);
  });

  it.each([
    ["the save fails", { data: null, error: { message: "db down" } }, 500],
    ["the editor isn't found", ok(null), 404],
  ])("is kept when %s", async (_label, update, status) => {
    const admin = adminDb();
    expect((await patch({ body: { avatar_url: null }, update })).response.status).toBe(status);
    expect(admin.calls).toEqual([]);
  });

  it("is kept while another editor uses it", async () => {
    const admin = adminDb({ usedBy: [{ id: 9 }] });
    expect((await patch({ body: { avatar_url: null } })).response.status).toBe(200);
    expect(removed(admin)).toEqual([]);
  });

  it("doesn't fail the save when it can't be deleted", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    adminDb({ remove: { data: null, error: { message: "storage down" } } });
    expect((await patch({ body: { avatar_url: null } })).response.status).toBe(200);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe("the upload limit", () => {
  const context = { params: Promise.resolve({ workspaceId: String(WS) }) };

  it("429s with Retry-After and stores nothing, on both upload routes", async () => {
    const { PUT } = await import("./[workspaceId]/my-avatar/route");
    signInEditor({ claim: ok(420) });
    const admin = adminDb();
    const own = await PUT(uploadRequest(PNG), context);
    state.user = createFakeSupabase({
      respond: (call) => (call.table === "claim_avatar_upload" ? ok(420) : ok({ role: "owner" })),
    });
    const managed = await upload.POST(uploadRequest(PNG), ws());
    for (const response of [own, managed]) {
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("420");
      expect(await response.json()).toMatchObject({ error: { code: "throttled", reason: "avatar_upload_throttled" } });
    }
    expect(admin.calls).toEqual([]);
  });

  it.each([
    ["the count fails", { data: null, error: { message: "raw database text" } }],
    ["the count is not a number", ok(null)],
  ])("500s and stores nothing when %s", async (_label, claim) => {
    const { PUT } = await import("./[workspaceId]/my-avatar/route");
    signInEditor({ claim });
    const admin = adminDb();
    const response = await PUT(uploadRequest(PNG), context);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("raw database text");
    expect(admin.calls).toEqual([]);
  });

  it("refuses a cross-site upload before counting it", async () => {
    const { PUT } = await import("./[workspaceId]/my-avatar/route");
    const user = signInEditor();
    const request = uploadRequest(PNG);
    request.headers.set("sec-fetch-site", "cross-site");
    expect((await PUT(request, context)).status).toBe(403);
    expect(user.calls).toEqual([]);
  });
});
