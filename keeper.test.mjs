import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { test } from "node:test";
import { keep, report } from "./keeper.mjs";

const TOKEN = "sbp_fake";

// A fake Management API, and each project's Data API under /project/<ref>.
// A restored project reads RESTORING for `restoring` status reads, then ACTIVE_HEALTHY.
async function fakeSupabase(projects) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const data = req.url.match(/^\/project\/(\w+)\/graphql\/v1$/);
    if (data) {
      const project = projects[data[1]];
      if (req.headers.apikey !== `pk_${project.ref}`) return send(401, { message: "Invalid API key" });
      if (project.status !== "ACTIVE_HEALTHY" || project.dataApi === false) {
        return send(503, { message: "unavailable" });
      }
      return send(200, { data: { __typename: "Query" } });
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      return send(401, { message: "JWT could not be decoded" });
    }
    if (req.url === "/v1/projects") {
      return send(200, Object.values(projects).map(({ ref, name, status }) => ({ ref, name, status })));
    }
    const [, ref, rest] = req.url.match(/^\/v1\/projects\/(\w+)(\/.*)?$/) ?? [];
    const project = projects[ref];
    if (!project) return send(404, { message: "not found" });
    if (req.method === "GET" && !rest) {
      if (project.status === "RESTORING" && project.restoring-- <= 0) project.status = "ACTIVE_HEALTHY";
      return send(200, { ref, status: project.status });
    }
    if (req.method === "POST" && rest === "/restore") {
      if (project.refuse) return send(400, { message: project.refuse });
      project.status = "RESTORING";
      return send(201, {});
    }
    if (req.method === "GET" && rest === "/api-keys") {
      return send(200, [
        { name: "anon", type: "legacy", api_key: "eyJ..." },
        { name: "default", type: "publishable", api_key: `pk_${ref}` },
      ]);
    }
    send(404, { message: "not found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const run = (options = {}) =>
    keep({ token: TOKEN, api: url, projectUrl: (ref) => `${url}/project/${ref}`, pollMs: 1, waitMs: 2000, ...options });
  return { run, calls, close: () => server.close() && server.closeAllConnections() };
}

const byRef = (results) => Object.fromEntries(results.map((result) => [result.ref, result]));

test("finds every project in the account and sends each active one a Data API request", async (t) => {
  const fake = await fakeSupabase({
    aaa: { ref: "aaa", name: "dashboard", status: "ACTIVE_HEALTHY" },
    bbb: { ref: "bbb", name: "scratch", status: "ACTIVE_HEALTHY" },
  });
  t.after(fake.close);
  const results = byRef(await fake.run());
  assert.deepEqual(results.aaa, { ref: "aaa", name: "dashboard", done: ["kept active"], problem: null });
  assert.deepEqual(results.bbb.done, ["kept active"]);
  assert.ok(fake.calls.includes("POST /project/aaa/graphql/v1"));
  assert.ok(fake.calls.includes("POST /project/bbb/graphql/v1"));
  assert.ok(!fake.calls.some((call) => call.endsWith("/restore")));
});

test("restores a paused project, waits for it to come up, then keeps it active", async (t) => {
  const fake = await fakeSupabase({
    ccc: { ref: "ccc", name: "old-test", status: "INACTIVE", restoring: 3 },
  });
  t.after(fake.close);
  const [result] = await fake.run();
  assert.deepEqual(result.done, ["was paused, restore accepted", "back up", "kept active"]);
  assert.equal(result.problem, null);
  assert.equal(fake.calls.filter((call) => call === "GET /v1/projects/ccc").length, 4);
});

test("a refused restore is reported with Supabase's reason, and the other projects are still kept", async (t) => {
  const limit = "You have reached the limit of 2 active free projects"; // a stand-in for Supabase's wording
  const fake = await fakeSupabase({
    aaa: { ref: "aaa", name: "dashboard", status: "ACTIVE_HEALTHY" },
    ddd: { ref: "ddd", name: "third", status: "INACTIVE", refuse: limit },
  });
  t.after(fake.close);
  const results = await fake.run();
  const { aaa, ddd } = byRef(results);
  assert.deepEqual(aaa.done, ["kept active"]);
  assert.equal(ddd.problem, `Supabase refused to restore it (400: ${limit})`);
  const text = report(results);
  assert.match(text, /^Supabase keeper: 2 projects found, 1 not kept\./);
  assert.match(text, /- third \(ddd\): NOT KEPT: Supabase refused to restore it \(400: You have reached/);
  assert.match(text, /- dashboard \(aaa\): kept active/);
});

test("a project whose Data API does not answer is reported, not passed over", async (t) => {
  const fake = await fakeSupabase({
    eee: { ref: "eee", name: "no-api", status: "ACTIVE_HEALTHY", dataApi: false },
  });
  t.after(fake.close);
  const [result] = await fake.run();
  assert.match(result.problem, /^its Data API did not answer a request \(503: /);
});

test("a restore that never comes up is reported once the wait runs out", async (t) => {
  const fake = await fakeSupabase({
    fff: { ref: "fff", name: "slow", status: "INACTIVE", restoring: Infinity },
  });
  t.after(fake.close);
  const [result] = await fake.run({ waitMs: 50 });
  assert.deepEqual(result.done, ["was paused, restore accepted"]);
  assert.match(result.problem, /^it was still RESTORING after /);
});

test("a rejected token stops the run with what to do about it", async (t) => {
  const fake = await fakeSupabase({});
  t.after(fake.close);
  await assert.rejects(fake.run({ token: "sbp_revoked" }), (error) => {
    assert.match(error.message, /\(401: JWT could not be decoded\)/);
    assert.match(error.message, /gh secret set SUPABASE_ACCESS_TOKEN -R stefan1575\/supabase-keeper/);
    return true;
  });
});
