// Run after .claude/skills/vayu-qa/e2e/run.sh builds the isolated local app.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";

const local = JSON.parse(execFileSync("node_modules/.bin/supabase", ["status", "-o", "json"], { encoding: "utf8" }));
assert.equal(local.API_URL, "http://127.0.0.1:54321");
const base = "http://127.0.0.1:3193";
const admin = createClient(local.API_URL, local.SECRET_KEY, { auth: { persistSession: false } });
const server = spawn("bun", ["--bun", "next", "start", "-p", "3193", "-H", "127.0.0.1"], {
  cwd: homedir() + "/Library/Caches/vayu-qa/app",
  env: {
    PATH: process.env.PATH, HOME: homedir(), APP_URL: base, BILLING_ENABLED: "true",
    NEXT_PUBLIC_SUPABASE_URL: local.API_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: local.PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: local.SECRET_KEY, NEXT_TELEMETRY_DISABLED: "1",
  },
  stdio: "inherit",
});
let uid;
try {
  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) throw Error("Local server exited");
    if ((await fetch(base + "/login").catch(() => null))?.ok) break;
    await delay(250);
  }
  assert.equal(server.exitCode, null);
  const credentials = { email: randomUUID() + "@example.test", password: randomUUID() };
  const { data, error } = await admin.auth.admin.createUser({ ...credentials, email_confirm: true });
  assert.ifError(error);
  uid = data.user.id;
  let cookie;
  const client = createServerClient(local.API_URL, local.PUBLISHABLE_KEY, {
    cookies: { getAll: () => [], setAll: rows => { cookie = rows.map(r => r.name + "=" + r.value).join("; "); } },
  });
  assert.ifError((await client.auth.signInWithPassword(credentials)).error);
  const request = async (path, body) => {
    const res = await fetch(base + "/api/" + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body),
      headers: { cookie, origin: base, "content-type": "application/json" }, redirect: "error",
    });
    return { status: res.status, json: await res.json() };
  };
  const create = () => request("workspaces", { name: "Free race" });
  const [winner, loser] = (await Promise.all([create(), create()])).sort((a,b) => a.status - b.status);
  assert.deepEqual([winner.status, loser.status], [201, 402]);
  assert.equal(loser.json.error.reason, "workspace_limit_reached");
  assert.equal(winner.json.trial_ends_at, null);
  const workspace_id = winner.json.workspace_id;
  const billing = await request("workspaces/" + workspace_id + "/billing");
  assert.equal(billing.json.has_cloud, false);
  assert.equal(billing.json.access, "full");
  const csv = { workspace_id, mode: "csv_only", ad_account_id: "act_987654" };
  assert.equal((await request("meta/connections", csv)).status, 201);
  assert.equal((await request("meta/connections", { ...csv, display_name: "New" })).status, 200);
  assert.equal((await request("meta/connections", { ...csv, access_token: "rejected" })).status, 400);
  assert.equal((await request("meta/zernio/accounts?workspace_id=" + workspace_id)).json.error.reason, "cloud_required");
  console.log("ok - Free HTTP race 201/402, full Free access, CSV create/edit, token refusal and Cloud gate");
} finally {
  server.kill();
  if (uid) {
    assert.match(uid, /^[0-9a-f-]{36}$/);
    execFileSync("docker", ["exec", "supabase_db_vayu_performance.tracker", "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1",
      "-c", "delete from public.workspaces where created_by = '" + uid + "'; delete from auth.users where id = '" + uid + "'"]);
  }
}
