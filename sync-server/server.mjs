import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVICE_VERSION = "1.0.1";

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function timingSafeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash("sha256").update(String(provided)).digest();
  const b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

async function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  const text = JSON.stringify(data, null, 2);
  await fs.writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, filePath);
}

async function readJsonIfExists(filePath) {
  try {
    const text = await fs.readFile(filePath, "utf8");
    return JSON.parse(text);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
  });
  res.end(payload);
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error(`Request body exceeds limit (${maxBytes} bytes)`);
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (!aborted) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });

    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

function validateEnvelope(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "payload must be an encrypted envelope object";
  }
  if (typeof payload.v !== "number" || payload.v < 1) {
    return "payload.v must be a positive number";
  }
  if (typeof payload.alg !== "string" || !payload.alg.trim()) {
    return "payload.alg is required";
  }
  if (typeof payload.salt !== "string" || !payload.salt.trim()) {
    return "payload.salt is required";
  }
  if (typeof payload.nonce !== "string" || !payload.nonce.trim()) {
    return "payload.nonce is required";
  }
  if (typeof payload.ciphertext !== "string" || !payload.ciphertext.trim()) {
    return "payload.ciphertext is required";
  }
  return null;
}

export function createSyncServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || "/data");
  const syncToken = String(options.syncToken ?? process.env.SYNC_TOKEN ?? "").trim();
  const maxHistory = parsePositiveInt(options.maxHistory ?? process.env.MAX_HISTORY, 20);
  const maxBodyBytes =
    parsePositiveInt(options.maxBodyMb ?? process.env.MAX_BODY_MB, 32) * 1024 * 1024;

  const vaultFile = path.join(dataDir, "vault.json");
  const historyDir = path.join(dataDir, "history");

  // Serialize writes in-process to prevent revision races.
  let writeChain = Promise.resolve();
  const runSerialized = (fn) => {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  };

  async function pruneHistory() {
    try {
      const entries = await fs.readdir(historyDir);
      const revFiles = entries
        .map((name) => {
          const match = /^rev-(\d+)\.json$/.exec(name);
          return match ? { name, rev: Number.parseInt(match[1], 10) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.rev - a.rev);

      for (const stale of revFiles.slice(maxHistory)) {
        await fs.unlink(path.join(historyDir, stale.name)).catch(() => {});
      }
    } catch (err) {
      if (err && err.code !== "ENOENT") {
        console.error("[sync-server] pruneHistory failed:", err);
      }
    }
  }

  async function listHistory() {
    try {
      const entries = await fs.readdir(historyDir);
      const items = [];
      for (const name of entries) {
        const match = /^rev-(\d+)\.json$/.exec(name);
        if (!match) continue;
        const doc = await readJsonIfExists(path.join(historyDir, name));
        if (doc) {
          items.push({
            revision: doc.revision,
            updatedAt: doc.updatedAt,
            updatedBy: doc.updatedBy || "unknown",
            sizeBytes: doc.sizeBytes || 0,
            sha256: doc.sha256 || "",
          });
        }
      }
      items.sort((a, b) => b.revision - a.revision);
      return items;
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
  }

  function isAuthorized(req) {
    if (!syncToken) return false;
    const header = String(req.headers.authorization || "");
    if (!header.startsWith("Bearer ")) return false;
    const provided = header.slice("Bearer ".length).trim();
    return timingSafeTokenMatch(provided, syncToken);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
        });
        res.end();
        return;
      }

      const url = new URL(req.url || "/", "http://localhost");
      const pathname = url.pathname.replace(/\/+$/, "") || "/";

      if (req.method === "GET" && pathname === "/health") {
        const vault = await readJsonIfExists(vaultFile);
        sendJson(res, 200, {
          ok: true,
          service: "agent-switcher-sync",
          version: SERVICE_VERSION,
          hasVault: Boolean(vault),
          revision: vault?.revision ?? 0,
          updatedAt: vault?.updatedAt ?? null,
          time: Math.floor(Date.now() / 1000),
        });
        return;
      }

      if (!pathname.startsWith("/api/v1/")) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }

      if (!syncToken) {
        sendJson(res, 503, {
          error: "server_not_configured",
          message: "SYNC_TOKEN environment variable is not set on sync server",
        });
        return;
      }

      if (!isAuthorized(req)) {
        sendJson(res, 401, {
          error: "unauthorized",
          message: "Invalid or missing Bearer token",
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/v1/vault/meta") {
        const vault = await readJsonIfExists(vaultFile);
        if (!vault) {
          sendJson(res, 200, {
            exists: false,
            revision: 0,
            updatedAt: null,
            updatedBy: null,
            sizeBytes: 0,
            sha256: null,
          });
          return;
        }
        sendJson(res, 200, {
          exists: true,
          revision: vault.revision,
          updatedAt: vault.updatedAt,
          updatedBy: vault.updatedBy || "unknown",
          sizeBytes: vault.sizeBytes || 0,
          sha256: vault.sha256 || null,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/v1/vault/history") {
        const vault = await readJsonIfExists(vaultFile);
        const history = await listHistory();
        sendJson(res, 200, {
          currentRevision: vault?.revision ?? 0,
          history,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/v1/vault") {
        const vault = await readJsonIfExists(vaultFile);
        if (!vault) {
          sendJson(res, 404, {
            error: "vault_empty",
            message: "No sync snapshot uploaded yet",
          });
          return;
        }
        sendJson(res, 200, vault);
        return;
      }

      if (req.method === "PUT" && pathname === "/api/v1/vault") {
        const rawBody = await readRequestBody(req, maxBodyBytes);
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: "invalid_json", message: "Request body is not valid JSON" });
          return;
        }

        const envelopeError = validateEnvelope(parsed?.payload);
        if (envelopeError) {
          sendJson(res, 400, { error: "invalid_payload", message: envelopeError });
          return;
        }

        const force = Boolean(parsed.force);
        const expectedRevision =
          typeof parsed.expectedRevision === "number" && Number.isInteger(parsed.expectedRevision)
            ? parsed.expectedRevision
            : undefined;
        const updatedBy =
          typeof parsed.updatedBy === "string" && parsed.updatedBy.trim()
            ? parsed.updatedBy.trim().slice(0, 128)
            : "unknown";

        const result = await runSerialized(async () => {
          const current = await readJsonIfExists(vaultFile);
          const currentRevision = current?.revision ?? 0;

          if (!force && expectedRevision !== undefined && expectedRevision !== currentRevision) {
            return {
              conflict: true,
              currentRevision,
              updatedAt: current?.updatedAt ?? null,
              updatedBy: current?.updatedBy ?? null,
            };
          }

          const nextRevision = currentRevision + 1;
          const updatedAt = Math.floor(Date.now() / 1000);
          const payloadBytes = Buffer.byteLength(JSON.stringify(parsed.payload), "utf8");
          const sha256 = sha256Hex(parsed.payload.ciphertext);

          const record = {
            revision: nextRevision,
            updatedAt,
            updatedBy,
            sizeBytes: payloadBytes,
            sha256,
            payload: parsed.payload,
          };

          await fs.mkdir(historyDir, { recursive: true });
          await atomicWriteJson(path.join(historyDir, `rev-${nextRevision}.json`), record);
          await atomicWriteJson(vaultFile, record);
          await pruneHistory();

          return {
            conflict: false,
            record,
          };
        });

        if (result.conflict) {
          sendJson(res, 409, {
            error: "revision_conflict",
            message: "Remote vault revision changed; pull and merge before pushing",
            currentRevision: result.currentRevision,
            updatedAt: result.updatedAt,
            updatedBy: result.updatedBy,
          });
          return;
        }

        sendJson(res, 200, {
          ok: true,
          revision: result.record.revision,
          updatedAt: result.record.updatedAt,
          updatedBy: result.record.updatedBy,
          sizeBytes: result.record.sizeBytes,
          sha256: result.record.sha256,
        });
        return;
      }

      sendJson(res, 405, { error: "method_not_allowed" });
    } catch (err) {
      const status = err && typeof err.statusCode === "number" ? err.statusCode : 500;
      sendJson(res, status, {
        error: status === 413 ? "payload_too_large" : "internal_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return server;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const port = parsePositiveInt(process.env.PORT, 8787);
  const host = process.env.HOST || "0.0.0.0";
  const dataDir = path.resolve(process.env.DATA_DIR || "/data");
  const syncToken = String(process.env.SYNC_TOKEN || "").trim();

  if (!syncToken || syncToken === "change-me-please") {
    console.warn(
      "[sync-server] WARNING: SYNC_TOKEN is empty or uses the placeholder value. Please set a strong SYNC_TOKEN in docker-compose.yml!"
    );
  }

  await fs.mkdir(path.join(dataDir, "history"), { recursive: true });

  // Drop root privileges to uid/gid 1000 (node) only after entrypoint verified real write access
  if (
    process.env.CAN_DROP_TO_NODE === "1" &&
    typeof process.getuid === "function" &&
    process.getuid() === 0 &&
    typeof process.setgid === "function" &&
    typeof process.setuid === "function"
  ) {
    try {
      process.setgid(1000);
      process.setuid(1000);
    } catch (err) {
      console.warn("[sync-server] could not drop root privileges:", err instanceof Error ? err.message : err);
    }
  }

  const server = createSyncServer({ dataDir, syncToken });

  server.listen(port, host, () => {
    console.log(
      `[sync-server] listening on http://${host}:${port} (dataDir=${dataDir}, v${SERVICE_VERSION})`
    );
  });

  const shutdown = (signal) => {
    console.log(`[sync-server] received ${signal}, shutting down...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
