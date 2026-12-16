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
    maxHistory: opts.maxHistory ?? 3,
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

test("sync-server health, auth, push/pull, conflict 409, force overwrite, and history pruning", async () => {
  const ctx = await startTestServer({ maxHistory: 2 });
  const authHeaders = {
    Authorization: "Bearer test-secret-token-123",
    "Content-Type": "application/json",
  };

  try {
    // 1. Health endpoint works without auth
    const healthRes = await fetch(`${ctx.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.hasVault, false);
    assert.equal(health.revision, 0);

    // 2. Unauthorized requests are rejected
    const unauthRes = await fetch(`${ctx.baseUrl}/api/v1/vault/meta`);
    assert.equal(unauthRes.status, 401);

    const wrongTokenRes = await fetch(`${ctx.baseUrl}/api/v1/vault/meta`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(wrongTokenRes.status, 401);

    // 3. Empty vault returns exists=false on meta and 404 on GET vault
    const meta0 = await (await fetch(`${ctx.baseUrl}/api/v1/vault/meta`, { headers: authHeaders })).json();
    assert.equal(meta0.exists, false);
    assert.equal(meta0.revision, 0);

    const get0 = await fetch(`${ctx.baseUrl}/api/v1/vault`, { headers: authHeaders });
    assert.equal(get0.status, 404);

    // 4. First PUT succeeds with revision 1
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
    const put1 = await put1Res.json();
    assert.equal(put1.revision, 1);
    assert.equal(put1.updatedBy, "pc-alpha");

    // 5. GET vault returns uploaded encrypted payload
    const get1Res = await fetch(`${ctx.baseUrl}/api/v1/vault`, { headers: authHeaders });
    assert.equal(get1Res.status, 200);
    const get1 = await get1Res.json();
    assert.equal(get1.revision, 1);
    assert.equal(get1.payload.ciphertext, makeEnvelope("rev1").ciphertext);

    // 6. Stale expectedRevision returns 409 Conflict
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
    const conflict = await conflictRes.json();
    assert.equal(conflict.error, "revision_conflict");
    assert.equal(conflict.currentRevision, 1);

    // 7. Force PUT bypasses expectedRevision and advances revision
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

    // 8. Push rev 3 and verify maxHistory=2 prunes rev 1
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
    assert.equal(hist.currentRevision, 3);
    assert.deepEqual(
      hist.history.map((h) => h.revision),
      [3, 2]
    );
  } finally {
    await ctx.close();
  }
});
