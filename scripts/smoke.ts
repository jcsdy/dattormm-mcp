/**
 * Self-check: starts a mock Datto RMM API and the built server over HTTP, then exercises auth and
 * the tools. Exits non-zero on any failure.
 *
 *   npm run build && npm run smoke
 */
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ALERT, COMPONENT, DEVICE, fail, JOB, revokeTokens, SITE, startMockDatto, stats } from "./mock-datto.js";

const MOCK_PORT = 4520;
const MCP_PORT = 4521;
const TOKEN = "test-bearer-token-0123456789";
const URL_BASE = `http://127.0.0.1:${MCP_PORT}`;

const mock = await startMockDatto(MOCK_PORT);

function startServer(extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["dist/index.js"], {
    env: {
      PATH: process.env.PATH ?? "",
      TRANSPORT: "http",
      HOST: "127.0.0.1",
      PORT: String(MCP_PORT),
      DATTO_API_URL: `http://127.0.0.1:${MOCK_PORT}`,
      DATTO_API_KEY: "key",
      DATTO_API_SECRET: "secret",
      MCP_BEARER_TOKEN: TOKEN,
      CHARACTER_LIMIT: "5000",
      READ_ONLY: "false",
      ...extraEnv
    },
    stdio: ["ignore", "ignore", "pipe"]
  });
  return new Promise((resolve, reject) => {
    child.stderr!.on("data", (d: Buffer) => {
      const s = d.toString();
      if (process.env.DEBUG) process.stderr.write(s);
      if (s.includes("listening")) resolve(child);
    });
    child.on("exit", code => reject(new Error(`server exited ${code}`)));
  });
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    child.once("exit", resolve);
    child.kill();
  });
}

async function connect() {
  const client = new Client({ name: "smoke", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${URL_BASE}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } }
    })
  );
  return client;
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${URL_BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body)
  });

let server = await startServer();
try {
  // ---- inbound auth ----
  const listBody = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await post(listBody)).status, 401, "request without bearer must be rejected");
  assert.equal((await post(listBody, { authorization: "Bearer wrong" })).status, 401, "wrong bearer must be rejected");
  const health = (await (await fetch(`${URL_BASE}/health`)).json()) as Record<string, unknown>;
  assert.equal(health.status, "ok");
  assert.equal(health.dattoConfigured, true);

  // ---- older clients: classic initialize handshake ----
  const init = await post(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "legacy", version: "0" } }
    },
    { authorization: `Bearer ${TOKEN}` }
  );
  assert.equal(init.status, 200);
  assert.match(await init.text(), /"name":"dattormm-mcp"/);

  // ---- tool list ----
  let client = await connect();
  const { tools } = await client.listTools();
  console.error(`tools: ${tools.length}`);
  assert.equal(tools.length, 21);
  for (const tool of tools) {
    assert.ok(tool.name.startsWith("datto_"), `${tool.name} prefix`);
    assert.ok(tool.description && tool.annotations, `${tool.name} needs description + annotations`);
  }

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { ...result, text: (result.content as { text: string }[])[0]?.text ?? "" };
  };
  /** Calls a tool that must succeed and parses its JSON, inside or outside <datto-data>. */
  const data = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    assert.ok(!result.isError, `${name}: ${result.text}`);
    return JSON.parse(/^<datto-data>\n([\s\S]*)\n<\/datto-data>/.exec(result.text)?.[1] ?? result.text);
  };

  // ---- sign-in, token reuse and renewal ----
  assert.equal((await data("datto_check_connection")).account.name, "Contoso MSP");
  assert.equal((await data("datto_list_sites", { name: "CONT" })).sites[0].uid, SITE);
  assert.equal(stats.logins, 1, "token must be reused");
  revokeTokens();
  await data("datto_check_connection");
  assert.equal(stats.logins, 2, "401 must trigger one new sign-in");

  // ---- paging and truncation ----
  assert.equal((await data("datto_list_devices", { max: 5 })).hasMore, true);
  const all = await data("datto_list_devices", { max: 100 });
  assert.match(all._truncated, /of 61 items/);
  for (const siteUid of [undefined, SITE]) {
    const found = await data("datto_find_device", { hostname: "app-hv-host06", siteUid });
    assert.equal(found.devices[0].uid, DEVICE, "must search past the first page");
  }
  assert.equal((await call("datto_find_device", { hostname: "nope" })).isError, true);
  assert.equal((await data("datto_get_device_patches", { deviceUid: DEVICE })).patches[0].patchId, "p1");
  const components = await data("datto_list_components", { name: "disk" });
  assert.equal(components.components[0].variables[0].defaultValue, "C");

  // ---- device text can't close the data block; empty fields dropped ----
  const device = await call("datto_get_device", { deviceUid: DEVICE });
  assert.equal(device.text.match(/<\/datto-data>/g)?.length, 1);
  assert.ok(!device.text.includes("udf2"));

  // ---- alert card ----
  const alert = await call("datto_get_alert", { alertUid: ALERT });
  const card = alert._meta?.["dattormm-mcp/alert-card"] as Record<string, unknown>;
  assert.equal(card.title, "Disk usage alert");
  assert.equal(card.device, "PC-1");
  assert.equal(card.canResolve, true);
  const cardTool = tools.find(t => t.name === "datto_get_alert")!;
  const uri = (cardTool._meta?.ui as { resourceUri: string }).resourceUri;
  const resource = await client.readResource({ uri });
  assert.match((resource.contents[0] as { text: string }).text, /dattormm-mcp\/alert-card/);

  // ---- jobs ----
  const runs = await data("datto_list_device_jobs", { deviceUid: DEVICE });
  assert.equal(runs.jobs.length, 2);
  assert.equal(runs.jobs[0].status, "Success");
  assert.equal(runs.jobs[1].status, undefined, "older run must not borrow the latest result");
  assert.equal((await data("datto_list_device_jobs", { deviceUid: DEVICE, name: "disk cleanup" })).returned, 2);
  assert.equal((await data("datto_get_job_components", { jobUid: JOB })).components[0].uid, COMPONENT);
  assert.equal((await data("datto_get_job_stdout", { jobUid: JOB, deviceUid: DEVICE }))[0].stdData, "freed 3 GB");

  // ---- writes ----
  const job = await data("datto_run_quickjob", {
    deviceUid: DEVICE,
    jobName: "Tidy",
    componentUid: COMPONENT,
    variables: { Drive: "D" }
  });
  assert.equal(job.job.uid, JOB);
  await data("datto_set_device_udf", { deviceUid: DEVICE, udf: { udf3: "Finance" } });
  await data("datto_resolve_alert", { alertUid: ALERT });
  assert.deepEqual(stats.writes, [
    {
      path: `/device/${DEVICE}/quickjob`,
      method: "PUT",
      body: { jobName: "Tidy", jobComponent: { componentUid: COMPONENT, variables: [{ name: "Drive", value: "D" }] } }
    },
    { path: `/device/${DEVICE}/udf`, method: "POST", body: { udf3: "Finance" } },
    { path: `/alert/${ALERT}/resolve`, method: "POST", body: undefined }
  ]);

  // ---- bad input never reaches the API ----
  const before = stats.calls;
  assert.equal((await call("datto_get_device", { deviceUid: "../alert/x" })).isError, true);
  assert.equal((await call("datto_set_device_udf", { deviceUid: DEVICE, udf: { udf301: "x" } })).isError, true);
  assert.equal(stats.calls, before);
  assert.equal((await call("datto_get_site", { siteUid: ALERT })).isError, true, "redirects must not be followed");
  assert.match((await call("datto_get_job", { jobUid: "missing" })).text, /404/);

  // ---- a server error never submits a job twice ----
  fail.status = 500;
  const beforeJob = stats.calls;
  assert.equal(
    (await call("datto_run_quickjob", { deviceUid: DEVICE, jobName: "Tidy", componentUid: COMPONENT })).isError,
    true
  );
  assert.equal(stats.calls, beforeJob + 1);

  // ---- 429: no retry, and later calls are held back ----
  fail.status = 429;
  fail.headers = { "retry-after": "30" };
  const beforeLimit = stats.calls;
  const limited = await call("datto_list_sites");
  assert.match(limited.text, /Try again in 30 s/);
  assert.deepEqual(limited.structuredContent, { error_type: "rate_limited", retry_after_seconds: 30 });
  fail.status = 0;
  assert.match((await call("datto_list_sites")).text, /HTTP 429/);
  assert.equal(stats.calls, beforeLimit + 1, "no calls while rate-limited");
  await client.close();
  await stop(server);

  // ---- read-only is the default and hides write tools ----
  server = await startServer({ READ_ONLY: "" });
  client = await connect();
  const ro = await client.listTools();
  assert.equal(ro.tools.length, 18);
  assert.ok(ro.tools.every(t => t.annotations?.readOnlyHint), "READ_ONLY must hide write tools");
  const roAlert = await call("datto_get_alert", { alertUid: ALERT });
  assert.equal((roAlert._meta?.["dattormm-mcp/alert-card"] as Record<string, unknown>).canResolve, false);
  const writes = stats.writes.length;
  await client.callTool({ name: "datto_resolve_alert", arguments: { alertUid: ALERT } }).then(
    r => assert.equal(r.isError, true),
    () => undefined
  );
  assert.equal(stats.writes.length, writes, "write tools must be refused in read-only mode");
  await client.close();
  await stop(server);

  // ---- refuses to start without auth ----
  await assert.rejects(startServer({ MCP_BEARER_TOKEN: "" }), /server exited 1/);

  console.error("Smoke test passed");
} finally {
  await stop(server);
  mock.close();
}
