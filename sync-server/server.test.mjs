import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSyncServer } from "./server.mjs";

async function startTestServer(opts = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "as-sync-test-"));
  const server = createSyncServer({
    dataDir: tmpDir,
    syncToken: opts.syncToken ?? "test-secret-token-123",
    readToken: opts.readToken ?? "readonly-ha-token-456",
    maxHistory: opts.maxHistory ?? 3,
    coordMinIntervalSecs: opts.coordMinIntervalSecs ?? 60,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    tmpDir,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

function makeEnvelope(label) {
  return {
    v: 1,
    alg: "xchacha20poly1305-pbkdf2-sha256-zlib",
    salt: Buffer.from(`salt-${label}`).toString("base64"),
    nonce: Buffer.from(`nonce-${label}`).toString("base64"),
    ciphertext: Buffer.from(`cipher-${label}`).toString("base64"),
  };
}

test("four WorkBuddy sources are combined in a ten day multi-device summary", async () => {
  const ctx = await startTestServer();
  const headers = { Authorization: "Bearer test-secret-token-123", "Content-Type": "application/json" };
  const date = offset => { const d = new Date(); d.setDate(d.getDate() - offset); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; };
  const totals = n => ({ inputTokens:n, outputTokens:0, thinkingTokens:0, cacheReadTokens:0, cacheWriteTokens:0, totalTokens:n });
  const keys = ["workbuddy", "workbuddy-ai", "codebuddy-cli", "codebuddy-ide"];
  try {
    for (const deviceId of ["one", "two"]) {
      const tokenUsage = Object.fromEntries(keys.map((key, i) => [key, { available:true, sessions:[{title:"private"}], daily:[{date:date(9), totals:totals(i+1)}, {date:date(10), totals:totals(100)}], dailyByModel:{[date(9)]: {model:totals(i+1)}} }]));
      assert.equal((await fetch(ctx.baseUrl + "/api/v1/telemetry/report", {method:"POST", headers, body:JSON.stringify({deviceId, providers:{}, tokenUsage})})).status, 200);
    }
    const summary = await (await fetch(ctx.baseUrl + "/api/v1/usage/summary?days=10", {headers})).json();
    assert.equal(summary.tokenUsage.totals.totalTokens, 20);
    assert.equal(summary.tokenUsage.agents.workbuddy.totals.totalTokens, 20);
    assert.equal(summary.tokenUsage.agents["workbuddy-ai"], undefined);
    assert.equal(summary.tokenUsage.models[0].totals.totalTokens, 20);
    const devices = (await (await fetch(ctx.baseUrl + "/api/v1/coord/devices", {headers})).json()).devices;
    assert.equal(devices[0].tokenUsage.workbuddy.daily.find(row => row.date === date(9)).totals.totalTokens, 10);
    assert.equal(devices[0].tokenUsage["codebuddy-cli"], undefined);
    assert.ok(!JSON.stringify(summary).includes("private"));
  } finally { await ctx.close(); }
});

test("token usage is stored per device and excludes session details", async () => {
  const ctx = await startTestServer();
  const headers = { Authorization: "Bearer test-secret-token-123", "Content-Type": "application/json" };
  const totals = { inputTokens: 10, outputTokens: 2, thinkingTokens: 1, cacheReadTokens: 4, cacheWriteTokens: 0, totalTokens: 17 };
  try {
    for (const [deviceId, count] of [["one", 17], ["two", 25]]) {
      const response = await fetch(ctx.baseUrl + "/api/v1/telemetry/report", {
        method: "POST", headers, body: JSON.stringify({ deviceId, providers: {}, tokenUsage: {
          codex: { available: true, sessions: [{ title: "private" }], daily: [
            { date: "2026-12-20", totals: { ...totals, totalTokens: count }, workspace: "private" },
            { date: "invalid", totals },
          ] },
        } }),
      });
      assert.equal(response.status, 200);
    }
    const devices = (await (await fetch(ctx.baseUrl + "/api/v1/coord/devices", { headers })).json()).devices;
    assert.equal(devices.find(d => d.deviceId === "one").tokenUsage.codex.daily[0].totals.totalTokens, 17);
    assert.equal(devices.find(d => d.deviceId === "two").tokenUsage.codex.daily[0].totals.totalTokens, 25);
    assert.equal(devices[0].tokenUsage.codex.daily.length, 1);
    assert.ok(!JSON.stringify(devices).includes("private"));
  } finally {
    await ctx.close();
  }
});

test("workbuddy task claims serialize per account and retain uncertain outcomes", async () => {
  const ctx = await startTestServer();
  const headers = { Authorization: "Bearer test-secret-token-123", "Content-Type": "application/json" };
  const post = async body => (await fetch(ctx.baseUrl + "/api/v1/coord/workbuddy-task", {
    method: "POST", headers, body: JSON.stringify(body),
  })).json();
  const accountKey = "a".repeat(64);
  try {
    const claims = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      post({ operation: "claim", accountKey, task: "checkin", deviceId: "pc" + i })));
    assert.equal(claims.filter(x => x.granted).length, 1);
    const winner = claims.findIndex(x => x.granted);
    assert.equal((await post({ operation: "complete", accountKey, task: "checkin",
      deviceId: "wrong", leaseId: claims[winner].leaseId, status: "success" })).error, "invalid_lease");
    assert.equal((await post({ operation: "complete", accountKey, task: "checkin",
      deviceId: "pc" + winner, leaseId: claims[winner].leaseId, status: "success" })).ok, true);
    assert.equal((await post({ operation: "claim", accountKey, task: "checkin", deviceId: "pc" })).reason, "already_completed");
    const travel = await post({ operation: "claim", accountKey, task: "travel", deviceId: "pc" });
    assert.equal(travel.granted, true);
    assert.equal((await post({ operation: "claim", accountKey, task: "travel", deviceId: "other" })).reason, "in_flight_or_unknown");
    assert.equal((await post({ operation: "complete", accountKey, task: "travel", deviceId: "pc",
      leaseId: travel.leaseId, status: "unknown" })).ok, true);
    assert.equal((await post({ operation: "claim", accountKey, task: "travel", deviceId: "other" })).reason, "in_flight_or_unknown");
    const persisted = JSON.parse(await fs.readFile(path.join(ctx.tmpDir, "workbuddy-tasks.json"), "utf8"));
    assert.equal(persisted[accountKey + ":travel"].status, "unknown");
    assert.ok(!JSON.stringify(persisted).includes(travel.leaseId));
    const unauthorized = await fetch(ctx.baseUrl + "/api/v1/coord/workbuddy-task", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "claim", accountKey, task: "travel", deviceId: "pc" }),
    });
    assert.equal(unauthorized.status, 401);
  } finally { await ctx.close(); }
});

test("remote control state is reported, retained and gates command delivery", async () => {
  const ctx = await startTestServer();
  const headers = { Authorization: "Bearer test-secret-token-123", "Content-Type": "application/json" };
  const get = async (path) => (await fetch(ctx.baseUrl + path, { headers })).json();
  const post = async (path, body) => (await fetch(ctx.baseUrl + path, {
    method: "POST", headers, body: JSON.stringify(body),
  })).json();
  try {
    await get("/api/v1/coord/commands?deviceId=old");
    let devices = (await get("/api/v1/coord/devices")).devices;
    assert.equal(devices.find(d => d.deviceId === "old").remoteControl, null);
    await get("/api/v1/coord/commands?deviceId=pc&remoteControl=true");
    assert.equal((await get("/api/v1/coord/devices")).devices.find(d => d.deviceId === "pc").remoteControl, true);
    await post("/api/v1/telemetry/report", { deviceId: "pc", providers: {} });
    assert.equal((await get("/api/v1/coord/devices")).devices.find(d => d.deviceId === "pc").remoteControl, true);
    await post("/api/v1/coord/command", { targetDeviceId: "pc", action: "refresh_all", provider: "codex" });
    assert.equal((await get("/api/v1/coord/commands?deviceId=pc&remoteControl=false")).commands.length, 0);
    assert.equal((await get("/api/v1/coord/devices")).devices.find(d => d.deviceId === "pc").remoteControl, false);
    assert.equal((await get("/api/v1/coord/commands?deviceId=pc&remoteControl=true")).commands.length, 1);
  } finally {
    await ctx.close();
  }
});

test("single account refresh validates and targets Codex", async () => {
  const ctx = await startTestServer();
  const headers = { Authorization: "Bearer test-secret-token-123", "Content-Type": "application/json" };
  const post = async (body) => (await fetch(ctx.baseUrl + "/api/v1/coord/command", {
    method: "POST", headers, body: JSON.stringify(body),
  })).json();
  try {
    assert.equal((await post({ targetDeviceId: "pc", action: "refresh_account", provider: "codex" })).error, "missing_account_id");
    assert.equal((await post({ targetDeviceId: "pc", action: "refresh_account", provider: "invalid", accountId: "a" })).error, "invalid_provider");
    const created = await post({ targetDeviceId: "pc", action: "refresh_account", provider: "codex", accountId: "a" });
    assert.equal(created.ok, true);
    const pending = await (await fetch(ctx.baseUrl + "/api/v1/coord/commands?deviceId=pc", { headers })).json();
    assert.equal(pending.commands[0].accountId, "a");
  } finally { await ctx.close(); }
});

test("active accounts remain associated with each reporting device", async () => {
  const ctx = await startTestServer();
  const headers = { Authorization: "Bearer test-secret-token-123", "Content-Type": "application/json" };
  const post = async (body) => (await fetch(ctx.baseUrl + "/api/v1/telemetry/report", {
    method: "POST", headers, body: JSON.stringify(body),
  })).json();
  const get = async () => (await (await fetch(ctx.baseUrl + "/api/v1/coord/devices", { headers })).json()).devices;
  try {
    await post({ deviceId: "a", providers: { codex: { accounts: [{ id: "one", name: "Alice", isActive: true, access_token: "secret" }] } } });
    await post({ deviceId: "b", providers: { codex: { accounts: [{ id: "two", name: "Bob", isActive: true }] } } });
    let devices = await get();
    assert.equal(devices.find(d => d.deviceId === "a").activeAccounts.codex.accounts[0].name, "Alice");
    assert.equal(devices.find(d => d.deviceId === "b").activeAccounts.codex.accounts[0].name, "Bob");
    assert.ok(!JSON.stringify(devices).includes("secret"));
    await post({ deviceId: "a", providers: { cursor: { accounts: [] } } });
    devices = await get();
    assert.equal(devices.find(d => d.deviceId === "a").activeAccounts.codex.accounts[0].name, "Alice");
    assert.deepEqual(devices.find(d => d.deviceId === "a").activeAccounts.cursor.accounts, []);
    await post({ deviceId: "a", providers: { codex: { accounts: [] } } });
    assert.deepEqual((await get()).find(d => d.deviceId === "a").activeAccounts.codex.accounts, []);
  } finally {
    await ctx.close();
  }
});

test("sync-server health, auth, push/pull, conflict 409, force overwrite, and history pruning", async () => {
  const ctx = await startTestServer({ maxHistory: 2 });
  const authHeaders = {
    Authorization: "Bearer test-secret-token-123",
    "Content-Type": "application/json",
  };

  try {
    const healthRes = await fetch(`${ctx.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.hasVault, false);
    assert.equal(health.revision, 0);

    // Built-in Docker Web Console served at /
    const webRes = await fetch(`${ctx.baseUrl}/`);
    assert.equal(webRes.status, 200);
    assert.ok((webRes.headers.get("content-type") || "").includes("text/html"));
    const html = await webRes.text();
    assert.ok(html.includes("Agent Switcher"));

    const unauthRes = await fetch(`${ctx.baseUrl}/api/v1/vault/meta`);
    assert.equal(unauthRes.status, 401);

    // Read-only token must NOT access encrypted vault!
    const readOnVault = await fetch(`${ctx.baseUrl}/api/v1/vault/meta`, {
      headers: { Authorization: "Bearer readonly-ha-token-456" },
    });
    assert.equal(readOnVault.status, 401);

    const meta0 = await (await fetch(`${ctx.baseUrl}/api/v1/vault/meta`, { headers: authHeaders })).json();
    assert.equal(meta0.exists, false);

    const put1Res = await fetch(`${ctx.baseUrl}/api/v1/vault`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        expectedRevision: 0,
        updatedBy: "pc-alpha",
        payload: makeEnvelope("rev1"),
      }),
    });
    assert.equal(put1Res.status, 200);
    assert.equal((await put1Res.json()).revision, 1);

    const conflictRes = await fetch(`${ctx.baseUrl}/api/v1/vault`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        expectedRevision: 0,
        updatedBy: "pc-beta",
        payload: makeEnvelope("conflict"),
      }),
    });
    assert.equal(conflictRes.status, 409);

    const put2Res = await fetch(`${ctx.baseUrl}/api/v1/vault`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        expectedRevision: 0,
        force: true,
        updatedBy: "pc-beta",
        payload: makeEnvelope("rev2"),
      }),
    });
    assert.equal(put2Res.status, 200);
    assert.equal((await put2Res.json()).revision, 2);

    const put3Res = await fetch(`${ctx.baseUrl}/api/v1/vault`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        expectedRevision: 2,
        updatedBy: "pc-gamma",
        payload: makeEnvelope("rev3"),
      }),
    });
    assert.equal(put3Res.status, 200);
    assert.equal((await put3Res.json()).revision, 3);

    const hist = await (
      await fetch(`${ctx.baseUrl}/api/v1/vault/history`, { headers: authHeaders })
    ).json();
    assert.deepEqual(
      hist.history.map((h) => h.revision),
      [3, 2]
    );
  } finally {
    await ctx.close();
  }
});

test("multi-client refresh coordination deduplicates refreshes and serves Home Assistant API", async () => {
  const ctx = await startTestServer({ coordMinIntervalSecs: 120 });
  const writeHeaders = {
    Authorization: "Bearer test-secret-token-123",
    "Content-Type": "application/json",
  };
  const haHeaders = {
    Authorization: "Bearer readonly-ha-token-456",
  };

  try {
    // 1. Device A claims refresh lease for copilot
    const claimA = await (
      await fetch(`${ctx.baseUrl}/api/v1/coord/claim-refresh`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({
          provider: "copilot",
          scope: "all",
          deviceId: "pc-a",
          deviceName: "Work-PC",
          ttlSecs: 45,
          minIntervalSecs: 120,
        }),
      })
    ).json();
    assert.equal(claimA.granted, true);
    assert.ok(claimA.leaseId);

    // 2. Device B tries to refresh copilot simultaneously -> denied with in_flight
    const claimB = await (
      await fetch(`${ctx.baseUrl}/api/v1/coord/claim-refresh`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({
          provider: "copilot",
          scope: "all",
          deviceId: "pc-b",
          deviceName: "MacBook",
        }),
      })
    ).json();
    assert.equal(claimB.granted, false);
    assert.equal(claimB.reason, "in_flight");
    assert.equal(claimB.holder, "Work-PC");

    // 3. Device A completes refresh and uploads non-secret telemetry
    const completeA = await (
      await fetch(`${ctx.baseUrl}/api/v1/coord/complete-refresh`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({
          provider: "copilot",
          scope: "all",
          deviceId: "pc-a",
          deviceName: "Work-PC",
          leaseId: claimA.leaseId,
          snapshot: {
            accounts: [
              {
                id: "gh-1",
                name: "octocat",
                email: "octo@github.com",
                planType: "copilot_pro",
                isActive: true,
                status: "ok",
                bottleneckPct: 76,
                quotas: [
                  { id: "premium", label: "Premium", remainingPct: 76 },
                  { id: "chat", label: "Chat", remainingPct: 100 },
                ],
              },
            ],
          },
        }),
      })
    ).json();
    assert.equal(completeA.ok, true);

    // 4. Device B asks again -> denied with fresh_cache AND receives cachedProvider!
    const claimB2 = await (
      await fetch(`${ctx.baseUrl}/api/v1/coord/claim-refresh`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({
          provider: "copilot",
          scope: "all",
          deviceId: "pc-b",
          deviceName: "MacBook",
          minIntervalSecs: 120,
        }),
      })
    ).json();
    assert.equal(claimB2.granted, false);
    assert.equal(claimB2.reason, "fresh_cache");
    assert.equal(claimB2.cachedProvider.bottleneckPct, 76);

    // 5. Device B reports cursor & workbuddy telemetry
    const rep = await (
      await fetch(`${ctx.baseUrl}/api/v1/telemetry/report`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({
          deviceId: "pc-b",
          deviceName: "MacBook",
          providers: {
            cursor: {
              accounts: [
                {
                  id: "cur-1",
                  name: "dev@cursor.sh",
                  planType: "pro",
                  isActive: true,
                  status: "ok",
                  bottleneckPct: 42,
                  onDemandUsed: 1.5,
                  quotas: [{ id: "plan", label: "Plan", remainingPct: 42 }],
                },
              ],
            },
            workbuddy: {
              accounts: [
                {
                  id: "wb-1",
                  name: "wb-user",
                  isActive: true,
                  status: "ok",
                  availableCredits: 880,
                  expiring7dCredits: 120,
                },
              ],
            },
          },
        }),
      })
    ).json();
    assert.equal(rep.ok, true);

    // 6. Home Assistant reads /api/v1/ha/summary using READ_TOKEN (Bearer and ?token=)
    const haSummary = await (
      await fetch(`${ctx.baseUrl}/api/v1/ha/summary`, { headers: haHeaders })
    ).json();
    assert.equal(haSummary.ok, true);
    assert.equal(haSummary.onlineDevices, 2);
    assert.equal(haSummary.totalAccounts, 3);
    assert.equal(haSummary.lowestBottleneckPct, 42);
    assert.equal(haSummary.copilot.premiumPct, 76);
    assert.equal(haSummary.cursor.planPct, 42);
    assert.equal(haSummary.cursor.onDemandUsed, 1.5);
    assert.equal(haSummary.workbuddy.availableCredits, 880);
    assert.equal(haSummary.workbuddy.expiring7dCredits, 120);

    const reportWb = async (accounts) => {
      const response = await fetch(`${ctx.baseUrl}/api/v1/telemetry/report`, {
        method: "POST", headers: writeHeaders,
        body: JSON.stringify({ deviceId: "pc-a", providers: { workbuddy: { accounts } } }),
      });
      return (await response.json()).summary.workbuddy;
    };
    const mixed = await reportWb([{ id: "wb-1" }, { id: "wb-2", availableCredits: 12.5 }]);
    assert.equal(mixed.availableCredits, 892.5);
    assert.equal(mixed.expiring7dCredits, 120);
    const cleared = await reportWb([{ id: "wb-1", availableCredits: 0, expiring7dCredits: 0 }]);
    assert.equal(cleared.availableCredits, 12.5);

    // Query-param token auth for Home Assistant / IoT
    const haSensorsRes = await fetch(
      `${ctx.baseUrl}/api/v1/ha/sensors?token=readonly-ha-token-456`
    );
    assert.equal(haSensorsRes.status, 200);
    const haSensors = await haSensorsRes.json();
    assert.ok(haSensors.sensors.length >= 6);

    const yamlRes = await fetch(
      `${ctx.baseUrl}/api/v1/ha/config-yaml?token=readonly-ha-token-456`
    );
    assert.equal(yamlRes.status, 200);
    const yamlText = await yamlRes.text();
    assert.ok(yamlText.includes("/api/v1/ha/summary"));
    assert.ok(yamlText.includes("agent_switcher_copilot_quota"));
    assert.ok(yamlText.includes("agent_switcher_cursor_quota"));

    // 7. Remote control command queue: PC-A instructs PC-B to switch Codex account
    const cmdRes = await (
      await fetch(`${ctx.baseUrl}/api/v1/coord/command`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({
          targetDeviceId: "pc-b",
          action: "switch_account",
          provider: "codex",
          accountId: "acc-42",
          issuedBy: "Work-PC",
        }),
      })
    ).json();
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.command.status, "pending");

    const pollB = await (
      await fetch(`${ctx.baseUrl}/api/v1/coord/commands?deviceId=pc-b&deviceName=MacBook`, {
        headers: writeHeaders,
      })
    ).json();
    assert.equal(pollB.commands.length, 1);
    assert.equal(pollB.commands[0].accountId, "acc-42");

    const ackB = await (
      await fetch(`${ctx.baseUrl}/api/v1/coord/commands/${cmdRes.command.id}/ack`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({
          deviceId: "pc-b",
          status: "succeeded",
          message: "Switched Codex to acc-42",
        }),
      })
    ).json();
    assert.equal(ackB.command.status, "succeeded");

    const devicesRes = await (
      await fetch(`${ctx.baseUrl}/api/v1/coord/devices`, { headers: haHeaders })
    ).json();
    assert.equal(devicesRes.ok, true);
    assert.ok(devicesRes.devices.some((d) => d.deviceId === "pc-b" && d.online));
    assert.equal(devicesRes.recentCommands[0].status, "succeeded");
  } finally {
    await ctx.close();
  }
});

test("Codex coordination serializes same-account claims, shares samples and backs off failures", async () => {
  const ctx = await startTestServer({ coordMinIntervalSecs: 180 });
  const headers = { Authorization: "Bearer test-secret-token-123", "Content-Type": "application/json" };
  const scope = "usage-" + "a".repeat(64);
  const other = "usage-" + "b".repeat(64);
  const post = async (route, body) => {
    const res = await fetch(ctx.baseUrl + "/api/v1/" + route, {
      method: "POST", headers,
      body: JSON.stringify({ provider: "codex", deviceId: "work", scope, ...body }),
    });
    return res.json();
  };
  const claim = (extra = {}) => post("coord/claim-refresh", { force: true, minIntervalSecs: 5, ...extra });
  const complete = (extra) => post("coord/complete-refresh", extra);
  try {
    const batch = await Promise.all(Array.from({ length: 12 }, (_, i) => claim({ deviceId: "pc-" + (i % 3) })));
    assert.equal(batch.filter(x => x.granted).length, 1);
    assert.equal(batch.filter(x => x.reason === "in_flight").length, 11);
    const i = batch.findIndex(x => x.granted);
    const deviceId = "pc-" + (i % 3);
    const leaseId = batch[i].leaseId;
    assert.equal((await complete({ deviceId, leaseId: "old" })).error, "invalid_lease");
    const second = await claim({ scope: other });
    assert.equal(second.granted, true);
    await complete({ deviceId, leaseId, snapshot: { accounts: [{
      id: "acc", access_token: "never-share", bottleneckPct: 70,
      quotas: [{ id: "codex_5h", remainingPct: 70, resetAt: 12345 }],
    }] } });
    const cached = await claim();
    assert.equal(cached.reason, "fresh_cache");
    assert.ok(cached.retryAfterSecs > 170);
    assert.equal(cached.cachedProvider.quotaSample.quotas[0].remainingPct, 70);
    assert.ok(!JSON.stringify(cached).includes("never-share"));
    await complete({ scope: other, leaseId: second.leaseId, success: false });
    const retry = await claim({ scope: other });
    assert.equal(retry.reason, "retry_backoff");
    assert.equal(retry.cachedProvider.quotaSample, null);
    await post("telemetry/report", { providers: { codex: { accounts: [{ id: "acc", quotas: [] }] } } });
    const data = await (await fetch(ctx.baseUrl + "/api/v1/telemetry", { headers })).json();
    assert.equal(data.providers.codex.accounts[0].quotas[0].remainingPct, 70);
    assert.equal(data.providers.codex.accounts[0].updatedAt, cached.cachedProvider.quotaSample.updatedAt);
    assert.ok(!JSON.stringify(data).includes("never-share"));
    // Move the persisted window into the past without sleeping or changing the system clock.
    const file = path.join(ctx.tmpDir, "telemetry.json");
    const onDisk = JSON.parse(await fs.readFile(file, "utf8"));
    onDisk.lastRefreshByScope["codex:" + scope].at -= 181;
    await fs.writeFile(file, JSON.stringify(onDisk));
    const again = await claim();
    assert.equal(again.granted, true);
    const status = await (await fetch(ctx.baseUrl + "/api/v1/coord/status", { headers })).json();
    assert.equal(status.codexIntervalSecs, 180);
    assert.equal(status.activeLeases.length, 1);
    assert.equal(status.activeLeases[0].leaseId, undefined);
    await complete({leaseId: again.leaseId, success: false});
    const afterFailure = await claim({deviceId: "pc-new"});
    assert.equal(afterFailure.reason, "retry_backoff");
    assert.deepEqual(afterFailure.cachedProvider.quotaSample, cached.cachedProvider.quotaSample);
  } finally {
    await ctx.close();
  }
});

test("all-devices usage summary aggregates providers and token usage across devices", async () => {
  const ctx = await startTestServer();
  const writeHeaders = {
    Authorization: "Bearer test-secret-token-123",
    "Content-Type": "application/json",
  };
  const readHeaders = { Authorization: "Bearer readonly-ha-token-456" };
  const now = new Date();
  const dayKey = (offsetDays) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
    return [
      d.getFullYear(),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    ].join("-");
  };
  const today = dayKey(0);
  const yesterday = dayKey(-1);
  const makeTotals = (input, output, thinking = 0, cacheRead = 0, cacheWrite = 0) => ({
    inputTokens: input,
    outputTokens: output,
    thinkingTokens: thinking,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: input + output + thinking + cacheRead + cacheWrite,
  });

  try {
    // Unauthorized must fail with 401
    assert.equal((await fetch(`${ctx.baseUrl}/api/v1/usage/summary`)).status, 401);

    // Device A: Codex + Antigravity, active codex acct-1, workbuddy credits
    await fetch(`${ctx.baseUrl}/api/v1/telemetry/report`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        deviceId: "pc-a",
        deviceName: "Work-PC",
        providers: {
          codex: {
            accounts: [
              { id: "acct-1", name: "Alice", isActive: true, bottleneckPct: 40 },
              { id: "acct-2", name: "Bob", isActive: false, bottleneckPct: 80 },
            ],
          },
          workbuddy: {
            accounts: [
              { id: "wb-1", name: "WB-1", isActive: true, availableCredits: 300, expiring7dCredits: 50 },
              { id: "wb-u", name: "WB-U", isActive: false, unlimited: true },
            ],
          },
          cursor: {
            accounts: [
              { id: "cur-1", name: "Cur-1", isActive: true, bottleneckPct: 55, onDemandUsed: 2.25 },
            ],
          },
        },
        tokenUsage: {
          codex: {
            available: true,
            daily: [
              { date: yesterday, totals: makeTotals(100, 20, 5, 10, 0) },
              { date: today, totals: makeTotals(200, 40, 10, 20, 0) },
            ],
          },
          antigravity: {
            available: true,
            daily: [{ date: today, totals: makeTotals(50, 10, 0, 0, 5) }],
          },
        },
      }),
    });

    // Device B: same active codex acct-1 (must deduplicate), only Codex token usage, Antigravity unavailable
    await fetch(`${ctx.baseUrl}/api/v1/telemetry/report`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        deviceId: "pc-b",
        deviceName: "Laptop",
        providers: {
          codex: {
            accounts: [{ id: "acct-1", name: "Alice", isActive: true, bottleneckPct: 40 }],
          },
          cursor: {
            accounts: [{ id: "cur-2", name: "Cur-2", isActive: false, bottleneckPct: 90, onDemandUsed: 0.75 }],
          },
        },
        tokenUsage: {
          codex: {
            available: true,
            daily: [{ date: today, totals: makeTotals(300, 50, 0, 30, 0) }],
          },
          antigravity: {
            available: false,
            daily: [{ date: today, totals: makeTotals(999, 999) }],
          },
        },
      }),
    });

    // Device C: no tokenUsage reported at all
    await fetch(`${ctx.baseUrl}/api/v1/telemetry/report`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        deviceId: "pc-c",
        deviceName: "Mini-PC",
        providers: {},
      }),
    });

    // Read-only token can fetch /api/v1/usage/summary
    const res7 = await fetch(`${ctx.baseUrl}/api/v1/usage/summary?days=7`, { headers: readHeaders });
    assert.equal(res7.status, 200);
    const summary7 = await res7.json();

    assert.equal(summary7.ok, true);
    assert.equal(summary7.days, 7);
    assert.equal(summary7.deviceCount, 3);
    assert.equal(summary7.reportingDevices, 2);

    // Provider rollups and active-account deduplication across devices
    assert.equal(summary7.providers.codex.accountCount, 2);
    assert.equal(summary7.providers.codex.activeAccountCount, 1);
    assert.equal(summary7.providers.codex.activeDeviceCount, 2);
    assert.equal(summary7.providers.codex.lowestBottleneckPct, 40);
    assert.deepEqual(
      summary7.providers.codex.activeAccounts[0].devices.map((d) => d.deviceId).sort(),
      ["pc-a", "pc-b"]
    );
    assert.equal(summary7.providers.workbuddy.availableCredits, 300);
    assert.equal(summary7.providers.workbuddy.expiring7dCredits, 50);
    assert.equal(summary7.providers.workbuddy.unlimitedCount, 1);
    assert.equal(summary7.providers.cursor.onDemandUsed, 3);

    // Token totals exclude unavailable antigravity on pc-b (999+999)
    // Codex 7d: (135 + 270) + 380 = 785; Antigravity 7d: 65; Combined: 850
    assert.equal(summary7.tokenUsage.agents.codex.reportingDevices, 2);
    assert.equal(summary7.tokenUsage.agents.codex.totals.totalTokens, 785);
    assert.equal(summary7.tokenUsage.agents.antigravity.reportingDevices, 1);
    assert.equal(summary7.tokenUsage.agents.antigravity.totals.totalTokens, 65);
    assert.equal(summary7.tokenUsage.totals.totalTokens, 850);

    // Per-device breakdown sorted descending (pc-a: 470, pc-b: 380, pc-c: unavailable)
    assert.deepEqual(
      summary7.tokenUsage.devices.map((d) => [d.deviceId, d.available, d.totals.totalTokens]),
      [
        ["pc-a", true, 470],
        ["pc-b", true, 380],
        ["pc-c", false, 0],
      ]
    );

    // days=1 only sums today: Codex 270 + 380 = 650, Antigravity 65, Combined 715
    const res1 = await fetch(`${ctx.baseUrl}/api/v1/usage/summary?days=1`, { headers: readHeaders });
    const summary1 = await res1.json();
    assert.equal(summary1.tokenUsage.totals.totalTokens, 715);
    assert.equal(summary1.tokenUsage.agents.codex.totals.totalTokens, 650);

    // Web UI includes the all-devices summary selector
    const webHtml = await (await fetch(`${ctx.baseUrl}/`)).text();
    assert.ok(webHtml.includes("ALL_DEVICES_KEY"));
    assert.ok(webHtml.includes("全部设备"));
    assert.ok(!webHtml.includes("全部设备会话 Token 总汇总"));
    assert.ok(webHtml.includes("各设备 Token 用量明细"));
    assert.ok(webHtml.includes("模型分类汇总"));
  } finally {
    await ctx.close();
  }
});

test("model usage breakdown aggregates dailyByModel across devices and supports 30d byModel fallback", async () => {
  const ctx = await startTestServer();
  const writeHeaders = {
    Authorization: "Bearer test-secret-token-123",
    "Content-Type": "application/json",
  };
  const readHeaders = { Authorization: "Bearer readonly-ha-token-456" };
  const now = new Date();
  const dayKey = (offsetDays) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
    return [
      d.getFullYear(),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    ].join("-");
  };
  const today = dayKey(0);
  const yesterday = dayKey(-1);
  const makeTotals = (input, output, thinking = 0, cacheRead = 0, cacheWrite = 0) => ({
    inputTokens: input,
    outputTokens: output,
    thinkingTokens: thinking,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: input + output + thinking + cacheRead + cacheWrite,
  });

  try {
    // Device A: dailyByModel for both codex and antigravity
    await fetch(`${ctx.baseUrl}/api/v1/telemetry/report`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        deviceId: "pc-a",
        deviceName: "Work-PC",
        providers: {},
        tokenUsage: {
          codex: {
            available: true,
            daily: [
              { date: yesterday, totals: makeTotals(100, 20) },
              { date: today, totals: makeTotals(200, 40) },
            ],
            dailyByModel: {
              [yesterday]: { "gpt-5.4": makeTotals(100, 20) },
              [today]: { "gpt-5.4": makeTotals(150, 30), "gpt-5.4-mini": makeTotals(50, 10) },
            },
          },
          antigravity: {
            available: true,
            daily: [{ date: today, totals: makeTotals(80, 20) }],
            dailyByModel: {
              [today]: { "claude-sonnet-4": makeTotals(80, 20) },
              "bad-date": { "should-skip": makeTotals(999, 0) },
            },
          },
        },
      }),
    });

    // Device B: overlapping gpt-5.4 in dailyByModel + legacy byModel-only for antigravity
    await fetch(`${ctx.baseUrl}/api/v1/telemetry/report`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        deviceId: "pc-b",
        deviceName: "Laptop",
        providers: {},
        tokenUsage: {
          codex: {
            available: true,
            daily: [{ date: today, totals: makeTotals(300, 50) }],
            dailyByModel: {
              [today]: { "gpt-5.4": makeTotals(300, 50) },
            },
          },
          antigravity: {
            available: true,
            daily: [{ date: today, totals: makeTotals(40, 10) }],
            byModel: [{ model: "gemini-2.5-pro", turnCount: 2, sessionCount: 1, totals: makeTotals(40, 10) }],
          },
        },
      }),
    });

    // 1-day summary: only today's dailyByModel counted; legacy byModel NOT mixed into 1d
    const s1 = await (await fetch(`${ctx.baseUrl}/api/v1/usage/summary?days=1`, { headers: readHeaders })).json();
    assert.equal(s1.tokenUsage.modelFallbackDevices, 0);
    assert.deepEqual(
      s1.tokenUsage.models.map((m) => [m.model, m.totals.totalTokens, m.reportingDevices]),
      [
        ["gpt-5.4", 530, 2],
        ["claude-sonnet-4", 100, 1],
        ["gpt-5.4-mini", 60, 1],
      ]
    );
    assert.ok(!JSON.stringify(s1).includes("should-skip"));

    // 7-day summary: includes yesterday's gpt-5.4 (120) -> 650
    const s7 = await (await fetch(`${ctx.baseUrl}/api/v1/usage/summary?days=7`, { headers: readHeaders })).json();
    assert.equal(s7.tokenUsage.models.find((m) => m.model === "gpt-5.4").totals.totalTokens, 650);

    // 30-day summary: also includes legacy byModel-only gemini-2.5-pro from pc-b
    const s30 = await (await fetch(`${ctx.baseUrl}/api/v1/usage/summary?days=30`, { headers: readHeaders })).json();
    assert.equal(s30.tokenUsage.modelFallbackDevices, 1);
    assert.equal(s30.tokenUsage.models.find((m) => m.model === "gemini-2.5-pro").totals.totalTokens, 50);
    assert.equal(s30.tokenUsage.devices.find((d) => d.deviceId === "pc-a").models.length, 3);
  } finally {
    await ctx.close();
  }
});

test("LAN hot-update hosting handles auth, validation, streaming assets, and manifest URL rewriting", async () => {
  const ctx = await startTestServer();
  const writeHeaders = { Authorization: "Bearer test-secret-token-123" };
  const readHeaders = { Authorization: "Bearer readonly-ha-token-456" };
  const payloadBytes = Buffer.from("fake-signed-installer-payload-0.2.38");

  try {
    // Unauthenticated reads fail with 401
    assert.equal((await fetch(`${ctx.baseUrl}/api/v1/updates/status`)).status, 401);
    assert.equal((await fetch(`${ctx.baseUrl}/api/v1/updates/latest.json`)).status, 401);

    // READ_TOKEN cannot upload manifest or assets
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/api/v1/updates/latest.json`, {
          method: "PUT",
          headers: { ...readHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ version: "0.2.38", platforms: {} }),
        })
      ).status,
      401
    );
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/api/v1/updates/assets/app.exe`, {
          method: "PUT",
          headers: readHeaders,
          body: payloadBytes,
        })
      ).status,
      401
    );

    // Empty state returns 404 no_lan_update and status available=false
    const emptyLatest = await fetch(`${ctx.baseUrl}/api/v1/updates/latest.json`, { headers: readHeaders });
    assert.equal(emptyLatest.status, 404);
    assert.equal((await emptyLatest.json()).error, "no_lan_update");

    const emptyStatus = await (
      await fetch(`${ctx.baseUrl}/api/v1/updates/status`, { headers: readHeaders })
    ).json();
    assert.equal(emptyStatus.ok, true);
    assert.equal(emptyStatus.available, false);
    assert.deepEqual(emptyStatus.files, []);

    // Reject invalid manifest and unsafe filenames
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/api/v1/updates/latest.json`, {
          method: "PUT",
          headers: { ...writeHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ version: "", platforms: {} }),
        })
      ).status,
      400
    );
    for (const badName of [".hidden", "latest.json", "foo..bar", "a%2fb.exe", "a%5cb.exe"]) {
      const badPut = await fetch(`${ctx.baseUrl}/api/v1/updates/assets/${badName}`, {
        method: "PUT",
        headers: writeHeaders,
        body: payloadBytes,
      });
      assert.equal(badPut.status, 400, `expected 400 for bad asset name ${badName}`);
    }

    // Upload asset with SYNC_TOKEN and download with READ_TOKEN
    const assetName = "AgentSwitcher_0.2.38_x64-setup.exe";
    const uploadRes = await fetch(`${ctx.baseUrl}/api/v1/updates/assets/${assetName}`, {
      method: "PUT",
      headers: { ...writeHeaders, "Content-Type": "application/octet-stream" },
      body: payloadBytes,
    });
    assert.equal(uploadRes.status, 200);
    const uploaded = await uploadRes.json();
    assert.equal(uploaded.filename, assetName);
    assert.equal(uploaded.sizeBytes, payloadBytes.length);

    const dlRes = await fetch(`${ctx.baseUrl}/api/v1/updates/assets/${assetName}`, {
      headers: readHeaders,
    });
    assert.equal(dlRes.status, 200);
    assert.equal(Number(dlRes.headers.get("content-length")), payloadBytes.length);
    const dlBytes = Buffer.from(await dlRes.arrayBuffer());
    assert.deepEqual(dlBytes, payloadBytes);

    // Upload manifest referencing relative asset + external HTTPS fallback
    const manifestPut = await fetch(`${ctx.baseUrl}/api/v1/updates/latest.json`, {
      method: "PUT",
      headers: { ...writeHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        version: "0.2.38",
        notes: "LAN hot update test",
        pub_date: "2026-12-23T00:00:00Z",
        platforms: {
          "windows-x86_64": {
            signature: "dW50cnVzdGVkIGNvbW1lbnQ6IHRlc3Q=",
            url: assetName,
          },
          "darwin-aarch64": {
            signature: "dW50cnVzdGVkIGNvbW1lbnQ6IG1hYw==",
            url: "https://example.com/releases/app.tar.gz",
          },
        },
      }),
    });
    assert.equal(manifestPut.status, 200);

    // Bearer auth rewrites relative filename without query token
    const latestBearer = await (
      await fetch(`${ctx.baseUrl}/api/v1/updates/latest.json`, { headers: readHeaders })
    ).json();
    assert.equal(latestBearer.version, "0.2.38");
    assert.equal(
      latestBearer.platforms["windows-x86_64"].url,
      `${ctx.baseUrl}/api/v1/updates/assets/${assetName}`
    );
    assert.equal(
      latestBearer.platforms["darwin-aarch64"].url,
      "https://example.com/releases/app.tar.gz"
    );

    // Query token auth appends ?token= to rewritten URL
    const latestQuery = await (
      await fetch(`${ctx.baseUrl}/api/v1/updates/latest.json?token=readonly-ha-token-456`)
    ).json();
    assert.equal(
      latestQuery.platforms["windows-x86_64"].url,
      `${ctx.baseUrl}/api/v1/updates/assets/${assetName}?token=readonly-ha-token-456`
    );

    // X-Forwarded-* headers rewrite origin cleanly
    const latestFwd = await (
      await fetch(`${ctx.baseUrl}/api/v1/updates/latest.json`, {
        headers: {
          ...readHeaders,
          "X-Forwarded-Proto": "https",
          "X-Forwarded-Host": "updates.lan:8443",
        },
      })
    ).json();
    assert.equal(
      latestFwd.platforms["windows-x86_64"].url,
      `https://updates.lan:8443/api/v1/updates/assets/${assetName}`
    );

    // Status reflects published manifest & uploaded files
    const status = await (
      await fetch(`${ctx.baseUrl}/api/v1/updates/status`, { headers: readHeaders })
    ).json();
    assert.equal(status.available, true);
    assert.equal(status.version, "0.2.38");
    assert.deepEqual(status.platforms.sort(), ["darwin-aarch64", "windows-x86_64"]);
    assert.equal(status.files.length, 1);
    assert.equal(status.files[0].name, assetName);
    assert.equal(status.files[0].sizeBytes, payloadBytes.length);

    // Web UI documents LAN update endpoints
    const webHtml = await (await fetch(`${ctx.baseUrl}/`)).text();
    assert.ok(webHtml.includes("/api/v1/updates/latest.json"));
  } finally {
    await ctx.close();
  }
});

test("remote control warns on offline/disabled targets and completes broadcast commands", async () => {
  const ctx = await startTestServer();
  const headers = { Authorization: "Bearer test-secret-token-123", "Content-Type": "application/json" };
  const post = async (route, body) =>
    (await fetch(ctx.baseUrl + route, { method: "POST", headers, body: JSON.stringify(body) })).json();
  try {
    // Unknown target returns warning while still queueing command
    const unknown = await post("/api/v1/coord/command", {
      targetDeviceId: "ghost-pc",
      action: "switch_account",
      provider: "codex",
      accountId: "a1",
    });
    assert.equal(unknown.ok, true);
    assert.equal(unknown.warning, "target_unknown");

    // Register two online controllable devices and one disabled device
    await fetch(ctx.baseUrl + "/api/v1/coord/commands?deviceId=pc-a&deviceName=PC-A&remoteControl=true", { headers });
    await fetch(ctx.baseUrl + "/api/v1/coord/commands?deviceId=pc-b&deviceName=PC-B&remoteControl=true", { headers });
    await fetch(ctx.baseUrl + "/api/v1/coord/commands?deviceId=pc-off&deviceName=PC-Off&remoteControl=false", { headers });

    const disabled = await post("/api/v1/coord/command", {
      targetDeviceId: "pc-off",
      action: "switch_account",
      provider: "codex",
      accountId: "a1",
    });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.warning, "remote_control_disabled");

    // Broadcast command stays pending after 1/2 acks, then finishes cleanly after 2/2 acks
    const bc = await post("/api/v1/coord/command", {
      targetDeviceId: "all",
      action: "switch_account",
      provider: "codex",
      accountId: "a1",
    });
    assert.equal(bc.ok, true);

    const ack1 = await post(`/api/v1/coord/commands/${bc.command.id}/ack`, {
      deviceId: "pc-a",
      status: "succeeded",
      message: "Switched A",
    });
    assert.equal(ack1.command.status, "pending");
    assert.ok(ack1.command.resultMessage.includes("pc-a"));

    const ack2 = await post(`/api/v1/coord/commands/${bc.command.id}/ack`, {
      deviceId: "pc-b",
      status: "succeeded",
      message: "Switched B",
    });
    assert.equal(ack2.command.status, "succeeded");
    assert.ok(ack2.command.completedAt > 0);
    assert.ok(ack2.command.resultMessage.includes("pc-a"));
    assert.ok(ack2.command.resultMessage.includes("pc-b"));
  } finally {
    await ctx.close();
  }
});
