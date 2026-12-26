/**
 * A tiny in-memory stand-in for a supabase-js client, for unit tests.
 *
 * Every query (`from(...)...` or `rpc(...)`) is recorded as a FakeCall and
 * answered by the test's `respond` function with `{ data, error }`.
 */
import type { Db } from "@/lib/meta/bookkeeping";

export type FakeOp = "select" | "insert" | "update" | "upsert" | "delete" | "rpc" | "upload" | "download" | "remove";

export type FakeCall = {
  table: string;
  op: FakeOp;
  payload: unknown;
  filters: { method: string; args: unknown[] }[];
  single: boolean;
  /** The column list of the last `.select(...)`, when one was given. */
  columns?: string;
  /** The options of the last `.select(columns, options)` (e.g. `{ count: "exact", head: true }`). */
  selectOptions?: unknown;
};

export type FakeResult = {
  data: unknown;
  error: { message: string; code?: string; hint?: string; status?: number } | null;
  /** Row count, for `select(..., { count })` reads. */
  count?: number | null;
};
export type Responder = (call: FakeCall) => FakeResult;

const FILTER_METHODS = ["eq", "neq", "lt", "lte", "gt", "gte", "or", "in", "is", "not", "ilike", "filter", "order", "limit", "range", "match"];

function builder(call: FakeCall, respond: Responder, calls: FakeCall[]) {
  const finish = () => {
    calls.push(call);
    return Promise.resolve(respond(call));
  };
  const self: Record<string, unknown> = {
    select: (columns?: unknown, options?: unknown) => {
      // `.insert(...).select("id")` keeps the write op.
      if (typeof columns === "string") call.columns = columns;
      if (options !== undefined) call.selectOptions = options;
      return self;
    },
    single: () => {
      call.single = true;
      return self;
    },
    maybeSingle: () => {
      call.single = true;
      return self;
    },
    then: (onFulfilled: (value: FakeResult) => unknown, onRejected?: (reason: unknown) => unknown) =>
      finish().then(onFulfilled, onRejected),
  };
  for (const method of FILTER_METHODS) {
    self[method] = (...args: unknown[]) => {
      call.filters.push({ method, args });
      return self;
    };
  }
  for (const op of ["insert", "update", "upsert", "delete"] as const) {
    self[op] = (payload?: unknown) => {
      call.op = op;
      call.payload = payload ?? null;
      return self;
    };
  }
  return self;
}

export type FakeClient = {
  calls: FakeCall[];
  broadcasts: { topic: string; event: string; payload: unknown }[];
  client: Record<string, unknown>;
};

export function createFakeSupabase({
  respond,
  userId = "user-1",
  sessionId,
}: {
  respond: Responder;
  userId?: string | null;
  /** The `session_id` claim. */
  sessionId?: string;
}): FakeClient {
  const calls: FakeCall[] = [];
  const broadcasts: FakeClient["broadcasts"] = [];
  const client: Record<string, unknown> = {
    from: (table: string) => builder({ table, op: "select", payload: null, filters: [], single: false }, respond, calls),
    rpc: (name: string, args: unknown) => {
      const call: FakeCall = { table: name, op: "rpc", payload: args, filters: [], single: false };
      calls.push(call);
      return Promise.resolve(respond(call));
    },
    channel: (topic: string) => ({
      httpSend: async (event: string, payload: unknown) => {
        broadcasts.push({ topic, event, payload });
        return { success: true };
      },
    }),
    removeChannel: async () => "ok",
    // Storage calls are recorded with table "storage:<bucket>"; the path is
    // in filters[0] (method "path") and the body and options in payload.
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, body: unknown, options: unknown) => {
          const call: FakeCall = {
            table: `storage:${bucket}`,
            op: "upload",
            payload: { body, options },
            filters: [{ method: "path", args: [path] }],
            single: true,
          };
          calls.push(call);
          return respond(call);
        },
        remove: async (paths: string[]) => {
          const call: FakeCall = { table: `storage:${bucket}`, op: "remove", payload: paths, filters: [], single: false };
          calls.push(call);
          return respond(call);
        },
        download: async (path: string) => {
          const call: FakeCall = { table: `storage:${bucket}`, op: "download", payload: null, filters: [{ method: "path", args: [path] }], single: true };
          calls.push(call);
          return respond(call);
        },
      }),
    },
    auth: {
      getClaims: async () =>
        userId === null
          ? { data: null, error: { message: "no session" } }
          : { data: { claims: { sub: userId, ...(sessionId === undefined ? {} : { session_id: sessionId }) } }, error: null },
    },
  };
  return { calls, broadcasts, client };
}

/** The fake, typed as the real client. The one cast in the test suite. */
export function asDb(fake: FakeClient): Db {
  return fake.client as unknown as Db;
}

export const ok = (data: unknown): FakeResult => ({ data, error: null });
export const fail = (message: string): FakeResult => ({ data: null, error: { message } });
