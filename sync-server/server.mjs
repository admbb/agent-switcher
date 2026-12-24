import http from "node:http";
import crypto from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVICE_VERSION = "2.3.14";
const SUPPORTED_PROVIDERS = ["codex", "antigravity", "workbuddy", "copilot", "cursor"];
const SUPPORTED_ACTIONS = ["switch_account", "refresh_all", "refresh_account", "sync_now"];
const MAX_STORED_COMMANDS = 50;
const COMMAND_TTL_SECS = 300;
const PUBLIC_INDEX_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "public", "index.html");

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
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
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  });
  res.end(payload);
}

function sendText(res, status, text, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(text);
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

function validateUpdateManifest(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "manifest must be a JSON object";
  }
  if (typeof payload.version !== "string" || !payload.version.trim()) {
    return "manifest.version must be a non-empty string";
  }
  if (!payload.platforms || typeof payload.platforms !== "object" || Array.isArray(payload.platforms)) {
    return "manifest.platforms must be an object";
  }
  for (const [key, entry] of Object.entries(payload.platforms)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return `manifest.platforms.${key} must be an object`;
    }
    if (typeof entry.url !== "string" || !entry.url.trim()) {
      return `manifest.platforms.${key}.url must be a non-empty string`;
    }
    if (typeof entry.signature !== "string" || !entry.signature.trim()) {
      return `manifest.platforms.${key}.signature must be a non-empty string`;
    }
  }
  return null;
}

function isSafeUpdateAssetName(name) {
  if (typeof name !== "string") return false;
  if (!name || name.length > 180) return false;
  if (name.startsWith(".")) return false;
  if (name === "latest.json") return false;
  if (name.includes("..")) return false;
  return /^[A-Za-z0-9._-]+$/.test(name);
}

function resolveUpdateAssetNameFromUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const prefix = "/api/v1/updates/assets/";
  let candidate = null;
  if (trimmed.startsWith(prefix)) {
    const rest = trimmed.slice(prefix.length).split("?")[0].split("#")[0];
    if (rest.includes("/")) return null;
    try {
      candidate = decodeURIComponent(rest);
    } catch {
      return null;
    }
  } else if (trimmed.startsWith("./")) {
    const rest = trimmed.slice(2);
    if (!rest.includes("/")) candidate = rest;
  } else if (!trimmed.includes("://") && !trimmed.startsWith("/") && !trimmed.includes("/")) {
    candidate = trimmed;
  }
  return candidate && isSafeUpdateAssetName(candidate) ? candidate : null;
}

function rewriteManifestAssetUrls(manifest, baseOrigin, queryToken) {
  const tokenSuffix = queryToken ? `?token=${encodeURIComponent(queryToken)}` : "";
  const platforms = {};
  for (const [key, entry] of Object.entries(manifest.platforms || {})) {
    if (!entry || typeof entry !== "object") continue;
    const assetName = resolveUpdateAssetNameFromUrl(entry.url);
    platforms[key] = assetName
      ? {
          ...entry,
          url: `${baseOrigin}/api/v1/updates/assets/${encodeURIComponent(assetName)}${tokenSuffix}`,
        }
      : { ...entry };
  }
  return {
    ...manifest,
    platforms,
  };
}

function extractRequestOrigin(req, url) {
  const fwdProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const proto = fwdProto === "https" || fwdProto === "http" ? fwdProto : url.protocol.replace(/:$/, "");
  const fwdHost = String(req.headers["x-forwarded-host"] || "")
    .split(",")[0]
    .trim();
  const host = fwdHost || req.headers.host || url.host;
  return `${proto}://${host}`;
}

function guessAssetContentType(filename) {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".sig")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".gz") || lower.endsWith(".tgz")) return "application/gzip";
  return "application/octet-stream";
}

function streamRequestToFile(req, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const dir = path.dirname(destPath);
    const tmpPath = path.join(
      dir,
      `.${path.basename(destPath)}.${crypto.randomBytes(6).toString("hex")}.tmp`
    );
    const out = createWriteStream(tmpPath, { mode: 0o600 });
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      out.destroy();
      req.destroy();
      fs.unlink(tmpPath).catch(() => {});
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`Update asset exceeds limit (${maxBytes} bytes)`);
        err.statusCode = 413;
        fail(err);
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once("drain", () => {
          if (!settled) req.resume();
        });
      }
    });

    req.on("aborted", () => {
      const err = new Error("Upload aborted");
      err.statusCode = 400;
      fail(err);
    });

    req.on("error", fail);
    out.on("error", fail);

    req.on("end", () => {
      if (settled) return;
      out.end(() => {
        if (settled) return;
        fs.rename(tmpPath, destPath)
          .then(() => {
            settled = true;
            resolve(total);
          })
          .catch(fail);
      });
    });
  });
}

function parseAssetSegment(pathname) {
  const prefix = "/api/v1/updates/assets/";
  if (!pathname.startsWith(prefix)) return null;
  const rawSegment = pathname.slice(prefix.length);
  if (!rawSegment || rawSegment.includes("/") || rawSegment.includes("\\")) {
    return { error: "invalid_asset_name" };
  }
  const lowerRaw = rawSegment.toLowerCase();
  if (lowerRaw.includes("%2f") || lowerRaw.includes("%5c")) {
    return { error: "invalid_asset_name" };
  }
  let filename;
  try {
    filename = decodeURIComponent(rawSegment);
  } catch {
    return { error: "invalid_asset_name" };
  }
  if (!isSafeUpdateAssetName(filename)) {
    return { error: "invalid_asset_name" };
  }
  return { filename };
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

function emptyTelemetry() {
  return {
    version: 1,
    updatedAt: null,
    providers: {},
    devices: {},
    lastRefreshByScope: {},
  };
}

function sanitizeTelemetryAccount(acc) {
  if (!acc || typeof acc !== "object") return null;
  const id = String(acc.id ?? "").trim();
  if (!id) return null;

  const quotas = Array.isArray(acc.quotas)
    ? acc.quotas
        .filter((q) => q && typeof q === "object")
        .map((q) => ({
          id: String(q.id ?? ""),
          label: String(q.label ?? ""),
          remainingPct:
            typeof q.remainingPct === "number" && Number.isFinite(q.remainingPct)
              ? Math.max(0, Math.min(100, Math.round(q.remainingPct * 10) / 10))
              : null,
          resetAt: typeof q.resetAt === "number" ? q.resetAt : null,
        }))
    : [];

  return {
    id,
    name: String(acc.name ?? id).slice(0, 128),
    email: acc.email ? String(acc.email).slice(0, 160) : null,
    planType: acc.planType ? String(acc.planType).slice(0, 64) : null,
    isActive: Boolean(acc.isActive),
    status: String(acc.status ?? "ok").slice(0, 32),
    bottleneckPct:
      typeof acc.bottleneckPct === "number" && Number.isFinite(acc.bottleneckPct)
        ? Math.max(0, Math.min(100, Math.round(acc.bottleneckPct * 10) / 10))
        : null,
    quotas,
    unlimited: acc.unlimited === true,
    availableCredits:
      typeof acc.availableCredits === "number" && Number.isFinite(acc.availableCredits)
        ? acc.availableCredits
        : null,
    expiring7dCredits:
      typeof acc.expiring7dCredits === "number" && Number.isFinite(acc.expiring7dCredits)
        ? acc.expiring7dCredits
        : null,
    onDemandUsed:
      typeof acc.onDemandUsed === "number" && Number.isFinite(acc.onDemandUsed)
        ? acc.onDemandUsed
        : null,
    subscriptionExpiresAt: acc.subscriptionExpiresAt
      ? String(acc.subscriptionExpiresAt).slice(0, 64)
      : null,
    updatedAt:
      typeof acc.updatedAt === "number" && Number.isFinite(acc.updatedAt)
        ? acc.updatedAt
        : nowSec(),
  };
}

function sanitizeTokenTotals(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const totals = {};
  for (const key of ["inputTokens", "outputTokens", "thinkingTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"]) {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
    totals[key] = value;
  }
  return totals;
}

function sanitizeModelName(raw) {
  const name = String(raw ?? "").trim();
  if (!name) return "";
  return name.slice(0, 128);
}

function sanitizeTokenUsage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result = {};
  for (const name of ["codex", "antigravity", "workbuddy", "workbuddy-ai", "codebuddy-cli", "codebuddy-ide"]) {
    const report = raw[name];
    if (!report || typeof report !== "object") continue;
    const daily = Array.isArray(report.daily) ? report.daily.slice(-31).flatMap(point => {
      if (!point || typeof point.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(point.date)) return [];
      const totals = sanitizeTokenTotals(point.totals);
      if (!totals) return [];
      return [{ date: point.date, totals }];
    }) : [];
    const byModel = Array.isArray(report.byModel) ? report.byModel.slice(0, 64).flatMap(row => {
      if (!row || typeof row !== "object") return [];
      const model = sanitizeModelName(row.model);
      const totals = sanitizeTokenTotals(row.totals);
      if (!model || !totals) return [];
      return [{
        model,
        turnCount: Number.isSafeInteger(row.turnCount) && row.turnCount >= 0 ? row.turnCount : 0,
        sessionCount: Number.isSafeInteger(row.sessionCount) && row.sessionCount >= 0 ? row.sessionCount : 0,
        totals,
      }];
    }) : [];
    let dailyByModel = null;
    if (report.dailyByModel && typeof report.dailyByModel === "object" && !Array.isArray(report.dailyByModel)) {
      const dateEntries = Object.entries(report.dailyByModel)
        .filter(([date]) => /^\d{4}-\d{2}-\d{2}$/.test(date))
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(-31);
      const cleaned = {};
      for (const [date, modelsMap] of dateEntries) {
        if (!modelsMap || typeof modelsMap !== "object" || Array.isArray(modelsMap)) continue;
        const perDate = {};
        let count = 0;
        for (const [rawModel, rawTotals] of Object.entries(modelsMap)) {
          if (count >= 40) break;
          const model = sanitizeModelName(rawModel);
          const totals = sanitizeTokenTotals(rawTotals);
          if (!model || !totals) continue;
          perDate[model] = totals;
          count += 1;
        }
        if (count > 0) cleaned[date] = perDate;
      }
      if (Object.keys(cleaned).length > 0) dailyByModel = cleaned;
    }
    result[name] = {
      available: report.available === true,
      daily,
      ...(byModel.length > 0 ? { byModel } : {}),
      ...(dailyByModel ? { dailyByModel } : {}),
      generatedAt: Number.isFinite(report.generatedAt) ? report.generatedAt : null,
    };
  }
  return result;
}

function normalizeProviderSnapshot(providerKey, raw, deviceName) {
  const ts =
    typeof raw?.updatedAt === "number" && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : nowSec();
  const accounts = Array.isArray(raw?.accounts)
    ? raw.accounts.map(sanitizeTelemetryAccount).filter(Boolean)
    : [];

  const active = accounts.find((a) => a.isActive) || accounts[0] || null;
  const healthyCount = accounts.filter(
    (a) => a.status !== "forbidden" && a.status !== "expired" && a.status !== "error"
  ).length;
  const lowQuotaCount = accounts.filter(
    (a) => typeof a.bottleneckPct === "number" && a.bottleneckPct <= 15
  ).length;

  const availableCredits =
    typeof raw?.availableCredits === "number"
      ? raw.availableCredits
      : accounts.reduce((sum, a) => sum + (a.availableCredits ?? 0), 0);
  const expiring7dCredits =
    typeof raw?.expiring7dCredits === "number"
      ? raw.expiring7dCredits
      : accounts.reduce((sum, a) => sum + (a.expiring7dCredits ?? 0), 0);

  return {
    provider: providerKey,
    updatedAt: ts,
    updatedBy: deviceName || raw?.updatedBy || "unknown",
    accountCount: accounts.length,
    healthyCount,
    lowQuotaCount,
    activeAccountId: active?.id ?? null,
    activeAccountName: active?.name ?? null,
    activeAccountEmail: active?.email ?? null,
    activePlanType: active?.planType ?? null,
    activeStatus: active?.status ?? (accounts.length > 0 ? "ok" : "empty"),
    bottleneckPct:
      typeof raw?.bottleneckPct === "number" && Number.isFinite(raw.bottleneckPct)
        ? raw.bottleneckPct
        : active?.bottleneckPct ?? null,
    availableCredits: providerKey === "workbuddy" ? availableCredits : null,
    expiring7dCredits: providerKey === "workbuddy" ? expiring7dCredits : null,
    accounts,
  };
}

function mergeProviderTelemetry(existing, incoming) {
  if (!existing) return incoming;
  const byId = new Map();
  for (const acc of existing.accounts || []) {
    byId.set(acc.id, acc);
  }
  for (const acc of incoming.accounts || []) {
    const prev = byId.get(acc.id);
    if (prev && incoming.provider === "workbuddy") {
      const hasCredits = a => a.unlimited || typeof a.availableCredits === "number";
      if (hasCredits(prev) && (!hasCredits(acc) || acc.updatedAt < prev.updatedAt)) {
        byId.set(acc.id, { ...acc, availableCredits: prev.availableCredits,
          expiring7dCredits: prev.expiring7dCredits, unlimited: prev.unlimited,
          updatedAt: prev.updatedAt, status: "cached" });
        continue;
      }
      if (hasCredits(acc)) {
        byId.set(acc.id, acc);
        continue;
      }
    }
    if (prev && incoming.provider === "codex" && prev.quotas.length &&
        (!acc.quotas.length || acc.updatedAt < prev.updatedAt)) {
      byId.set(acc.id, { ...acc, quotas: prev.quotas, bottleneckPct: prev.bottleneckPct,
        updatedAt: prev.updatedAt, status: acc.quotas.length ? prev.status : "error" });
      continue;
    }
    // Keep fresher quota readings when merging from multiple devices
    if (!prev || (acc.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
      byId.set(acc.id, acc);
    } else if (acc.quotas.length > 0 && prev.quotas.length === 0) {
      byId.set(acc.id, acc);
    }
  }
  const mergedAccounts = Array.from(byId.values());
  return normalizeProviderSnapshot(
    incoming.provider,
    {
      ...incoming,
      accounts: mergedAccounts,
      ...(incoming.provider === "workbuddy" ? { availableCredits: undefined, expiring7dCredits: undefined } : {}),
      ...(incoming.provider === "codex" ? { bottleneckPct: undefined } : {}),
      updatedAt: Math.max(existing.updatedAt || 0, incoming.updatedAt || 0),
    },
    incoming.updatedBy
  );
}

function findQuotaPct(providerSnap, patterns) {
  const active =
    providerSnap?.accounts?.find((a) => a.isActive) || providerSnap?.accounts?.[0];
  if (!active || !Array.isArray(active.quotas)) return null;
  for (const pat of patterns) {
    const hit = active.quotas.find(
      (q) =>
        String(q.id || "").toLowerCase().includes(pat) ||
        String(q.label || "").toLowerCase().includes(pat)
    );
    if (hit && typeof hit.remainingPct === "number") return hit.remainingPct;
  }
  return null;
}

const TOKEN_BUCKET_KEYS = [
  "inputTokens",
  "outputTokens",
  "thinkingTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "totalTokens",
];

function emptyTokenTotals() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
}

function addTokenTotals(target, source) {
  for (const key of TOKEN_BUCKET_KEYS) {
    const val = source?.[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      target[key] += val;
    }
  }
}

// Merge the four independently deduplicated sources at the presentation boundary.
// Keeping the stored shape allows older clients to continue reporting unchanged.
function combinedWorkbuddyUsage(raw) {
  if (!raw) return null;
  const reports = ["workbuddy", "workbuddy-ai", "codebuddy-cli", "codebuddy-ide"].map(key => raw[key]).filter(Boolean);
  if (!reports.length) return raw;
  const daily = new Map(), byModel = new Map(), dailyByModel = {};
  for (const report of reports) {
    if (!report.available) continue;
    for (const point of report.daily || []) {
      if (!daily.has(point.date)) daily.set(point.date, emptyTokenTotals());
      addTokenTotals(daily.get(point.date), point.totals);
    }
    for (const row of report.byModel || []) {
      if (!byModel.has(row.model)) byModel.set(row.model, { model: row.model, turnCount: 0, sessionCount: 0, totals: emptyTokenTotals() });
      const entry = byModel.get(row.model);
      entry.turnCount += row.turnCount || 0; entry.sessionCount += row.sessionCount || 0;
      addTokenTotals(entry.totals, row.totals);
    }
    for (const [date, models] of Object.entries(report.dailyByModel || {})) {
      dailyByModel[date] ||= {};
      for (const [model, totals] of Object.entries(models)) {
        dailyByModel[date][model] ||= emptyTokenTotals();
        addTokenTotals(dailyByModel[date][model], totals);
      }
    }
  }
  const { "workbuddy-ai": _ai, "codebuddy-cli": _cli, "codebuddy-ide": _ide, ...rest } = raw;
  return { ...rest, workbuddy: { available: reports.some(r => r.available), daily: [...daily].sort(([a], [b]) => a.localeCompare(b)).map(([date, totals]) => ({date, totals})), byModel: [...byModel.values()], ...(Object.keys(dailyByModel).length ? {dailyByModel} : {}), generatedAt: Math.max(0, ...reports.map(r => r.generatedAt || 0)) } };
}

function buildRecentDateKeys(days, nowMs = Date.now()) {
  const count = Math.max(1, Math.min(31, Number.isFinite(days) ? Math.trunc(days) : 7));
  const now = new Date(nowMs);
  return Array.from({ length: count }, (_, index) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - count + index + 1);
    return [
      d.getFullYear(),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    ].join("-");
  });
}

function buildAllDevicesUsageSummary(telemetry, { days = 7, onlineWindowSecs = 90 } = {}) {
  const now = nowSec();
  const safeDays = Math.max(1, Math.min(31, Number.isFinite(days) ? Math.trunc(days) : 7));
  const dates = buildRecentDateKeys(safeDays);
  const dateSet = new Set(dates);

  const devicesMap = telemetry.devices || {};
  const deviceEntries = Object.entries(devicesMap).map(([deviceId, d]) => ({
    deviceId,
    deviceName: d.deviceName || deviceId,
    lastSeenAt: d.lastSeenAt || null,
    online: now - (d.lastSeenAt || 0) <= onlineWindowSecs,
    activeAccounts: d.activeAccounts || {},
    tokenUsage: combinedWorkbuddyUsage(d.tokenUsage),
  }));
  deviceEntries.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));

  const providers = {};
  for (const key of SUPPORTED_PROVIDERS) {
    const accounts = Array.isArray(telemetry.providers?.[key]?.accounts)
      ? telemetry.providers[key].accounts
      : [];
    const activeByAccountId = new Map();
    const activeDeviceIds = new Set();

    for (const dev of deviceEntries) {
      const list = dev.activeAccounts?.[key]?.accounts;
      if (!Array.isArray(list)) continue;
      for (const identity of list) {
        if (!identity?.id) continue;
        activeDeviceIds.add(dev.deviceId);
        if (!activeByAccountId.has(identity.id)) {
          activeByAccountId.set(identity.id, {
            id: identity.id,
            name: identity.name || identity.email || identity.id,
            email: identity.email || null,
            devices: [],
          });
        }
        const entry = activeByAccountId.get(identity.id);
        if (!entry.devices.some((x) => x.deviceId === dev.deviceId)) {
          entry.devices.push({
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            online: dev.online,
          });
        }
      }
    }

    let lowestBottleneckPct = null;
    let availableCredits = 0;
    let expiring7dCredits = 0;
    let unlimitedCount = 0;
    let onDemandUsed = 0;
    for (const acc of accounts) {
      if (typeof acc.bottleneckPct === "number" && Number.isFinite(acc.bottleneckPct)) {
        lowestBottleneckPct =
          lowestBottleneckPct === null
            ? acc.bottleneckPct
            : Math.min(lowestBottleneckPct, acc.bottleneckPct);
      }
      if (key === "workbuddy") {
        if (acc.unlimited) unlimitedCount += 1;
        if (typeof acc.availableCredits === "number" && Number.isFinite(acc.availableCredits)) {
          availableCredits += acc.availableCredits;
        }
        if (typeof acc.expiring7dCredits === "number" && Number.isFinite(acc.expiring7dCredits)) {
          expiring7dCredits += acc.expiring7dCredits;
        }
      }
      if (key === "cursor" && typeof acc.onDemandUsed === "number" && Number.isFinite(acc.onDemandUsed)) {
        onDemandUsed += acc.onDemandUsed;
      }
    }

    providers[key] = {
      accountCount: accounts.length,
      activeAccountCount: activeByAccountId.size,
      activeDeviceCount: activeDeviceIds.size,
      lowestBottleneckPct,
      ...(key === "workbuddy" ? { availableCredits, expiring7dCredits, unlimitedCount } : {}),
      ...(key === "cursor" ? { onDemandUsed } : {}),
      activeAccounts: Array.from(activeByAccountId.values()),
    };
  }

  const agentKeys = ["antigravity", "codex", "workbuddy"];
  const agents = {};
  for (const agentKey of agentKeys) {
    agents[agentKey] = {
      available: false,
      reportingDevices: 0,
      totals: emptyTokenTotals(),
      dailyByDate: new Map(dates.map((d) => [d, emptyTokenTotals()])),
    };
  }

  const perDevice = [];
  let reportingDeviceCount = 0;
  let modelDataDeviceCount = 0;
  let modelFallbackDevices = 0;
  const modelAgg = new Map();

  const recordModelTotals = (modelName, agentKey, deviceId, totals) => {
    const name = sanitizeModelName(modelName);
    if (!name) return;
    if (!modelAgg.has(name)) {
      modelAgg.set(name, {
        model: name,
        totals: emptyTokenTotals(),
        agents: new Set(),
        deviceIds: new Set(),
        byAgent: Object.fromEntries(agentKeys.map(key => [key, emptyTokenTotals()])),
      });
    }
    const entry = modelAgg.get(name);
    entry.agents.add(agentKey);
    entry.deviceIds.add(deviceId);
    addTokenTotals(entry.totals, totals);
    addTokenTotals(entry.byAgent[agentKey], totals);
  };

  for (const dev of deviceEntries) {
    const reports = dev.tokenUsage;
    const devAgentTotals = {};
    let devAvailable = false;
    let devHasModelData = false;
    const devTotal = emptyTokenTotals();
    const devModelMap = new Map();

    const addDevModel = (modelName, agentKey, totals) => {
      const name = sanitizeModelName(modelName);
      if (!name) return;
      if (!devModelMap.has(name)) {
        devModelMap.set(name, {
          model: name,
          totals: emptyTokenTotals(),
          agents: new Set(),
        });
      }
      const row = devModelMap.get(name);
      row.agents.add(agentKey);
      addTokenTotals(row.totals, totals);
    };

    for (const agentKey of agentKeys) {
      const report = reports?.[agentKey];
      const available = report?.available === true;
      const totals = emptyTokenTotals();
      if (available && Array.isArray(report.daily)) {
        devAvailable = true;
        agents[agentKey].available = true;
        agents[agentKey].reportingDevices += 1;
        for (const point of report.daily) {
          if (!point || !dateSet.has(point.date) || !point.totals) continue;
          addTokenTotals(totals, point.totals);
          addTokenTotals(agents[agentKey].totals, point.totals);
          addTokenTotals(agents[agentKey].dailyByDate.get(point.date), point.totals);
        }
        addTokenTotals(devTotal, totals);

        if (report.dailyByModel && typeof report.dailyByModel === "object") {
          devHasModelData = true;
          for (const date of dates) {
            const perDate = report.dailyByModel[date];
            if (!perDate || typeof perDate !== "object") continue;
            for (const [modelName, modelTotals] of Object.entries(perDate)) {
              recordModelTotals(modelName, agentKey, dev.deviceId, modelTotals);
              addDevModel(modelName, agentKey, modelTotals);
            }
          }
        } else if (safeDays >= 30 && Array.isArray(report.byModel) && report.byModel.length > 0) {
          devHasModelData = true;
          modelFallbackDevices += 1;
          for (const row of report.byModel) {
            if (!row?.model || !row?.totals) continue;
            recordModelTotals(row.model, agentKey, dev.deviceId, row.totals);
            addDevModel(row.model, agentKey, row.totals);
          }
        }
      }
      devAgentTotals[agentKey] = { available, totals };
    }

    if (devAvailable) reportingDeviceCount += 1;
    if (devHasModelData) modelDataDeviceCount += 1;
    const devModels = Array.from(devModelMap.values())
      .map((row) => ({
        model: row.model,
        agents: Array.from(row.agents).sort(),
        totals: row.totals,
      }))
      .sort((a, b) => b.totals.totalTokens - a.totals.totalTokens);

    perDevice.push({
      deviceId: dev.deviceId,
      deviceName: dev.deviceName,
      online: dev.online,
      reported: Boolean(reports),
      available: devAvailable,
      hasModelData: devHasModelData,
      totals: devTotal,
      agents: devAgentTotals,
      models: devModels,
    });
  }

  perDevice.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (b.totals.totalTokens !== a.totals.totalTokens) {
      return b.totals.totalTokens - a.totals.totalTokens;
    }
    return a.deviceName.localeCompare(b.deviceName, "zh-CN");
  });

  const combinedTotals = emptyTokenTotals();
  const formattedAgents = {};
  for (const agentKey of agentKeys) {
    const a = agents[agentKey];
    if (a.available) addTokenTotals(combinedTotals, a.totals);
    formattedAgents[agentKey] = {
      available: a.available,
      reportingDevices: a.reportingDevices,
      totals: a.totals,
      daily: dates.map((date) => ({
        date,
        totals: a.dailyByDate.get(date),
      })),
    };
  }

  const modelsTotal = Array.from(modelAgg.values()).reduce(
    (sum, item) => sum + item.totals.totalTokens,
    0
  );
  const models = Array.from(modelAgg.values())
    .map((item) => ({
      model: item.model,
      agents: Array.from(item.agents).sort(),
      reportingDevices: item.deviceIds.size,
      totals: item.totals,
      sharePct:
        modelsTotal > 0 ? Math.round((item.totals.totalTokens / modelsTotal) * 1000) / 10 : 0,
      byAgent: item.byAgent,
    }))
    .sort((a, b) => {
      if (b.totals.totalTokens !== a.totals.totalTokens) {
        return b.totals.totalTokens - a.totals.totalTokens;
      }
      return a.model.localeCompare(b.model);
    });

  return {
    ok: true,
    updatedAt: telemetry.updatedAt,
    days: safeDays,
    dates,
    deviceCount: deviceEntries.length,
    onlineDevices: deviceEntries.filter((d) => d.online).length,
    reportingDevices: reportingDeviceCount,
    providers,
    tokenUsage: {
      totals: combinedTotals,
      agents: formattedAgents,
      modelDataDevices: modelDataDeviceCount,
      modelFallbackDevices,
      models,
      devices: perDevice,
    },
  };
}

function buildHaSummary(telemetry, onlineWindowSecs = 900) {
  const now = nowSec();
  const devices = telemetry.devices || {};
  const onlineDevices = Object.values(devices).filter(
    (d) => now - (d.lastSeenAt || 0) <= onlineWindowSecs
  );

  const providerSummaries = {};
  let totalAccounts = 0;
  let lowQuotaAlerts = 0;
  let lowestBottleneckPct = null;

  for (const key of SUPPORTED_PROVIDERS) {
    const snap = telemetry.providers?.[key];
    if (!snap) {
      providerSummaries[key] = {
        accounts: 0,
        healthyAccounts: 0,
        lowQuotaAccounts: 0,
        active: null,
        plan: null,
        status: "empty",
        bottleneckPct: null,
        updatedAt: null,
        updatedBy: null,
      };
      continue;
    }

    totalAccounts += snap.accountCount || 0;
    lowQuotaAlerts += snap.lowQuotaCount || 0;
    if (typeof snap.bottleneckPct === "number") {
      lowestBottleneckPct =
        lowestBottleneckPct === null
          ? snap.bottleneckPct
          : Math.min(lowestBottleneckPct, snap.bottleneckPct);
    }

    const base = {
      accounts: snap.accountCount || 0,
      healthyAccounts: snap.healthyCount || 0,
      lowQuotaAccounts: snap.lowQuotaCount || 0,
      active: snap.activeAccountName || snap.activeAccountEmail || null,
      plan: snap.activePlanType || null,
      status: snap.activeStatus || "ok",
      bottleneckPct: snap.bottleneckPct,
      updatedAt: snap.updatedAt,
      updatedBy: snap.updatedBy || null,
    };

    if (key === "codex") {
      base.primary5hPct = findQuotaPct(snap, ["5h", "primary", "session"]);
      base.weeklyPct = findQuotaPct(snap, ["week", "secondary", "7d"]);
    } else if (key === "antigravity") {
      base.gemini5hPct = findQuotaPct(snap, ["gemini_5h", "gemini-5h", "gemini (5h)"]);
      base.geminiWeeklyPct = findQuotaPct(snap, ["gemini_weekly", "gemini-weekly", "gemini (week"]);
      base.claudeGptPct = findQuotaPct(snap, ["claude", "gpt"]);
    } else if (key === "workbuddy") {
      base.availableCredits = snap.availableCredits ?? 0;
      base.expiring7dCredits = snap.expiring7dCredits ?? 0;
    } else if (key === "copilot") {
      base.premiumPct = findQuotaPct(snap, ["premium"]);
      base.chatPct = findQuotaPct(snap, ["chat"]);
      base.completionsPct = findQuotaPct(snap, ["completion"]);
    } else if (key === "cursor") {
      base.planPct = findQuotaPct(snap, ["plan", "fast", "included"]);
      const activeAcc = snap.accounts?.find((a) => a.isActive) || snap.accounts?.[0];
      base.onDemandUsed = activeAcc?.onDemandUsed ?? 0;
    }

    providerSummaries[key] = base;
  }

  return {
    ok: true,
    version: SERVICE_VERSION,
    updatedAt: telemetry.updatedAt,
    onlineDevices: onlineDevices.length,
    devices: Object.entries(devices).map(([id, d]) => ({
      deviceId: id,
      deviceName: d.deviceName || id,
      lastSeenAt: d.lastSeenAt,
      online: now - (d.lastSeenAt || 0) <= onlineWindowSecs,
    })),
    totalAccounts,
    lowestBottleneckPct,
    lowQuotaAlerts,
    ...providerSummaries,
  };
}

function buildHaSensors(summary) {
  const sensors = [
    {
      entity_id: "sensor.agent_switcher_total_accounts",
      name: "Agent Switcher Total Accounts",
      state: summary.totalAccounts,
      unit_of_measurement: "accounts",
      attributes: {
        online_devices: summary.onlineDevices,
        low_quota_alerts: summary.lowQuotaAlerts,
        updated_at: summary.updatedAt,
      },
    },
    {
      entity_id: "sensor.agent_switcher_lowest_quota",
      name: "Agent Switcher Lowest Quota",
      state: summary.lowestBottleneckPct ?? "unknown",
      unit_of_measurement: "%",
      attributes: {
        low_quota_alerts: summary.lowQuotaAlerts,
        updated_at: summary.updatedAt,
      },
    },
  ];

  const labels = {
    codex: "Codex",
    antigravity: "Antigravity",
    workbuddy: "WorkBuddy",
    copilot: "GitHub Copilot",
    cursor: "Cursor",
  };

  for (const key of SUPPORTED_PROVIDERS) {
    const p = summary[key];
    if (!p) continue;
    if (key === "workbuddy") {
      sensors.push({
        entity_id: "sensor.agent_switcher_workbuddy_credits",
        name: "Agent Switcher WorkBuddy Credits",
        state: p.availableCredits ?? 0,
        unit_of_measurement: "credits",
        attributes: p,
      });
    } else {
      sensors.push({
        entity_id: `sensor.agent_switcher_${key}_quota`,
        name: `Agent Switcher ${labels[key]} Quota`,
        state: p.bottleneckPct ?? "unknown",
        unit_of_measurement: "%",
        attributes: p,
      });
    }
  }
  return sensors;
}

function buildHaConfigYaml(baseUrl) {
  return `# Agent Switcher Home Assistant REST 传感器配置示例
# 将 <YOUR_TOKEN> 替换为你的 SYNC_TOKEN（或只读 READ_TOKEN）
rest:
  - resource: ${baseUrl}/api/v1/ha/summary
    scan_interval: 60
    headers:
      Authorization: "Bearer <YOUR_TOKEN>"
    sensor:
      - name: "AI 最低剩余额度"
        unique_id: agent_switcher_lowest_quota
        value_template: "{{ value_json.lowestBottleneckPct | default(0) }}"
        unit_of_measurement: "%"
        json_attributes:
          - totalAccounts
          - onlineDevices
          - lowQuotaAlerts
          - updatedAt
      - name: "Codex 剩余额度"
        unique_id: agent_switcher_codex_quota
        value_template: "{{ value_json.codex.bottleneckPct | default(0) }}"
        unit_of_measurement: "%"
        json_attributes_path: "$.codex"
        json_attributes:
          - active
          - plan
          - accounts
          - primary5hPct
          - weeklyPct
          - status
      - name: "Antigravity 剩余额度"
        unique_id: agent_switcher_antigravity_quota
        value_template: "{{ value_json.antigravity.bottleneckPct | default(0) }}"
        unit_of_measurement: "%"
        json_attributes_path: "$.antigravity"
        json_attributes:
          - active
          - accounts
          - gemini5hPct
          - geminiWeeklyPct
          - claudeGptPct
          - status
      - name: "GitHub Copilot 剩余额度"
        unique_id: agent_switcher_copilot_quota
        value_template: "{{ value_json.copilot.bottleneckPct | default(0) }}"
        unit_of_measurement: "%"
        json_attributes_path: "$.copilot"
        json_attributes:
          - active
          - plan
          - accounts
          - premiumPct
          - chatPct
          - status
      - name: "Cursor 剩余额度"
        unique_id: agent_switcher_cursor_quota
        value_template: "{{ value_json.cursor.bottleneckPct | default(0) }}"
        unit_of_measurement: "%"
        json_attributes_path: "$.cursor"
        json_attributes:
          - active
          - plan
          - accounts
          - planPct
          - onDemandUsed
          - status
      - name: "WorkBuddy 可用积分"
        unique_id: agent_switcher_workbuddy_credits
        value_template: "{{ value_json.workbuddy.availableCredits | default(0) }}"
        unit_of_measurement: "credits"
        json_attributes_path: "$.workbuddy"
        json_attributes:
          - active
          - accounts
          - expiring7dCredits
          - status
`;
}

export function createSyncServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || "/data");
  const syncToken = String(options.syncToken ?? process.env.SYNC_TOKEN ?? "").trim();
  const readToken = String(options.readToken ?? process.env.READ_TOKEN ?? "").trim();
  const maxHistory = parsePositiveInt(options.maxHistory ?? process.env.MAX_HISTORY, 20);
  const maxBodyBytes =
    parsePositiveInt(options.maxBodyMb ?? process.env.MAX_BODY_MB, 32) * 1024 * 1024;
  const maxUpdateAssetBytes =
    parsePositiveInt(options.maxUpdateAssetMb ?? process.env.MAX_UPDATE_ASSET_MB, 512) * 1024 * 1024;
  const defaultMinRefreshInterval = parsePositiveInt(
    options.coordMinIntervalSecs ?? process.env.COORD_MIN_INTERVAL_SECS,
    55
  );

  const vaultFile = path.join(dataDir, "vault.json");
  const telemetryFile = path.join(dataDir, "telemetry.json");
  const commandsFile = path.join(dataDir, "commands.json");
  const workbuddyTasksFile = path.join(dataDir, "workbuddy-tasks.json");
  const historyDir = path.join(dataDir, "history");
  const updatesDir = path.join(dataDir, "updates");
  const updatesManifestFile = path.join(updatesDir, "latest.json");

  // In-memory active refresh leases: Map<scopeKey, { leaseId, deviceId, deviceName, provider, scope, acquiredAt, expiresAt }>
  const activeLeases = new Map();

  // Serialize writes in-process to prevent revision/telemetry races.
  let writeChain = Promise.resolve();
  const runSerialized = (fn) => {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  };

  async function loadCommands() {
    const doc = await readJsonIfExists(commandsFile);
    if (!Array.isArray(doc)) return [];
    const now = nowSec();
    return doc.map((cmd) => {
      if (cmd && cmd.status === "pending" && typeof cmd.expiresAt === "number" && cmd.expiresAt <= now) {
        return { ...cmd, status: "expired" };
      }
      return cmd;
    });
  }

  async function loadTelemetry() {
    const doc = await readJsonIfExists(telemetryFile);
    if (!doc || typeof doc !== "object") return emptyTelemetry();
    return {
      version: doc.version || 1,
      quotaSamples: doc.quotaSamples ?? {},
      updatedAt: doc.updatedAt ?? null,
      providers: doc.providers && typeof doc.providers === "object" ? doc.providers : {},
      devices: doc.devices && typeof doc.devices === "object" ? doc.devices : {},
      lastRefreshByScope:
        doc.lastRefreshByScope && typeof doc.lastRefreshByScope === "object"
          ? doc.lastRefreshByScope
          : {},
    };
  }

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

  function extractToken(req, url) {
    const header = String(req.headers.authorization || "");
    if (header.startsWith("Bearer ")) {
      return header.slice("Bearer ".length).trim();
    }
    const qToken = url.searchParams.get("token");
    return qToken ? qToken.trim() : "";
  }

  function isWriteAuthorized(req, url) {
    if (!syncToken) return false;
    const provided = extractToken(req, url);
    return timingSafeTokenMatch(provided, syncToken);
  }

  function isReadAuthorized(req, url) {
    if (isWriteAuthorized(req, url)) return true;
    if (!readToken) return false;
    const provided = extractToken(req, url);
    return timingSafeTokenMatch(provided, readToken);
  }

  function pruneExpiredLeases() {
    const now = nowSec();
    for (const [key, lease] of activeLeases.entries()) {
      if (lease.expiresAt <= now) {
        activeLeases.delete(key);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
        });
        res.end();
        return;
      }

      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";

      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        try {
          const html = await fs.readFile(PUBLIC_INDEX_FILE, "utf8");
          sendText(res, 200, html, "text/html; charset=utf-8");
        } catch {
          sendJson(res, 404, { error: "web_ui_missing" });
        }
        return;
      }

      if (req.method === "GET" && pathname === "/health") {
        const [vault, telemetry] = await Promise.all([
          readJsonIfExists(vaultFile),
          loadTelemetry(),
        ]);
        pruneExpiredLeases();
        sendJson(res, 200, {
          ok: true,
          service: "agent-switcher-sync",
          version: SERVICE_VERSION,
          hasVault: Boolean(vault),
          revision: vault?.revision ?? 0,
          updatedAt: vault?.updatedAt ?? null,
          telemetryUpdatedAt: telemetry.updatedAt,
          activeLeases: activeLeases.size,
          time: nowSec(),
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

      // ---- Read-Only External / Home Assistant / Telemetry APIs ----
      const isReadOnlyExternalEndpoint =
        req.method === "GET" &&
        (pathname === "/api/v1/telemetry" ||
          pathname === "/api/v1/usage/summary" ||
          pathname === "/api/v1/ha/summary" ||
          pathname === "/api/v1/ha/sensors" ||
          pathname === "/api/v1/ha/config-yaml" ||
          pathname === "/api/v1/coord/status" ||
          pathname === "/api/v1/coord/devices" ||
          pathname === "/api/v1/updates/status" ||
          pathname === "/api/v1/updates/latest.json" ||
          pathname.startsWith("/api/v1/updates/assets/") ||
          pathname.startsWith("/api/v1/providers/"));

      if (isReadOnlyExternalEndpoint) {
        if (!isReadAuthorized(req, url)) {
          sendJson(res, 401, {
            error: "unauthorized",
            message: "Invalid or missing Bearer token (or ?token=)",
          });
          return;
        }

        const telemetry = await loadTelemetry();
        pruneExpiredLeases();

        if (pathname === "/api/v1/telemetry") {
          sendJson(res, 200, telemetry);
          return;
        }

        if (pathname === "/api/v1/usage/summary") {
          const days = parsePositiveInt(url.searchParams.get("days"), 7);
          sendJson(res, 200, buildAllDevicesUsageSummary(telemetry, { days }));
          return;
        }

        if (pathname === "/api/v1/ha/summary") {
          sendJson(res, 200, buildHaSummary(telemetry));
          return;
        }

        if (pathname === "/api/v1/ha/sensors") {
          const summary = buildHaSummary(telemetry);
          sendJson(res, 200, {
            ok: true,
            updatedAt: summary.updatedAt,
            sensors: buildHaSensors(summary),
          });
          return;
        }

        if (pathname === "/api/v1/ha/config-yaml") {
          const baseUrl = `${url.protocol}//${url.host}`;
          sendText(res, 200, buildHaConfigYaml(baseUrl), "text/yaml; charset=utf-8");
          return;
        }

        if (pathname === "/api/v1/coord/status") {
          sendJson(res, 200, {
            ok: true,
            now: nowSec(),
            defaultMinRefreshInterval,
            codexIntervalSecs: Math.max(60, defaultMinRefreshInterval),
            activeLeases: Array.from(activeLeases.values(), ({ leaseId, ...info }) => info),
            lastRefreshByScope: telemetry.lastRefreshByScope,
            devices: telemetry.devices,
          });
          return;
        }

        if (pathname === "/api/v1/coord/devices") {
          const now = nowSec();
          const commands = await loadCommands();
          const devices = Object.entries(telemetry.devices || {}).map(([id, d]) => ({
            deviceId: id,
            deviceName: d.deviceName || id,
            lastSeenAt: d.lastSeenAt || null,
            online: now - (d.lastSeenAt || 0) <= 90,
            remoteControl: typeof d.remoteControl === "boolean" && now - (d.remoteControlUpdatedAt || 0) <= 90 ? d.remoteControl : null,
            providers: Array.isArray(d.providers) ? d.providers : [],
            activeAccounts: d.activeAccounts || {},
            tokenUsage: combinedWorkbuddyUsage(d.tokenUsage),
          }));
          devices.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));

          const accountsByProvider = {};
          for (const key of SUPPORTED_PROVIDERS) {
            const snap = telemetry.providers?.[key];
            accountsByProvider[key] = Array.isArray(snap?.accounts)
              ? snap.accounts.map((a) => ({
                  id: a.id,
                  name: a.name,
                  email: a.email,
                  planType: a.planType,
                  isActive: a.isActive,
                  status: a.status,
                  bottleneckPct: a.bottleneckPct,
                }))
              : [];
          }

          sendJson(res, 200, {
            ok: true,
            now,
            devices,
            accountsByProvider,
            recentCommands: commands.slice(-20).reverse(),
          });
          return;
        }

        if (pathname === "/api/v1/updates/status") {
          const manifest = await readJsonIfExists(updatesManifestFile);
          let files = [];
          try {
            const entries = await fs.readdir(updatesDir, { withFileTypes: true });
            const stats = await Promise.all(
              entries
                .filter((e) => e.isFile() && isSafeUpdateAssetName(e.name))
                .map(async (e) => {
                  const st = await fs.stat(path.join(updatesDir, e.name));
                  return {
                    name: e.name,
                    sizeBytes: st.size,
                    mtime: Math.floor(st.mtimeMs / 1000),
                  };
                })
            );
            files = stats.sort((a, b) => a.name.localeCompare(b.name));
          } catch (err) {
            if (!err || err.code !== "ENOENT") throw err;
          }
          sendJson(res, 200, {
            ok: true,
            available: Boolean(manifest && typeof manifest === "object"),
            version: manifest?.version ?? null,
            pub_date: manifest?.pub_date ?? null,
            notes: manifest?.notes ?? null,
            platforms: manifest?.platforms && typeof manifest.platforms === "object"
              ? Object.keys(manifest.platforms)
              : [],
            files,
          });
          return;
        }

        if (pathname === "/api/v1/updates/latest.json") {
          const manifest = await readJsonIfExists(updatesManifestFile);
          if (!manifest) {
            sendJson(res, 404, {
              error: "no_lan_update",
              message: "No LAN update manifest uploaded yet",
            });
            return;
          }
          const hasBearer = String(req.headers.authorization || "").startsWith("Bearer ");
          const queryToken = !hasBearer ? (url.searchParams.get("token") || "").trim() : "";
          const origin = extractRequestOrigin(req, url);
          sendJson(res, 200, rewriteManifestAssetUrls(manifest, origin, queryToken));
          return;
        }

        if (pathname.startsWith("/api/v1/updates/assets/")) {
          const parsed = parseAssetSegment(pathname);
          if (!parsed || parsed.error) {
            sendJson(res, 400, {
              error: "invalid_asset_name",
              message: "Invalid update asset filename",
            });
            return;
          }
          const assetPath = path.join(updatesDir, parsed.filename);
          let st;
          try {
            st = await fs.stat(assetPath);
          } catch (err) {
            if (err && err.code === "ENOENT") {
              sendJson(res, 404, { error: "asset_not_found" });
              return;
            }
            throw err;
          }
          if (!st.isFile()) {
            sendJson(res, 404, { error: "asset_not_found" });
            return;
          }
          res.writeHead(200, {
            "Content-Type": guessAssetContentType(parsed.filename),
            "Content-Length": st.size,
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
            "Content-Disposition": `attachment; filename="${parsed.filename}"`,
          });
          const stream = createReadStream(assetPath);
          stream.on("error", () => {
            if (!res.headersSent) {
              sendJson(res, 500, { error: "asset_read_failed" });
            } else {
              res.destroy();
            }
          });
          stream.pipe(res);
          return;
        }

        if (pathname.startsWith("/api/v1/providers/")) {
          const provider = pathname.slice("/api/v1/providers/".length).toLowerCase();
          if (!SUPPORTED_PROVIDERS.includes(provider)) {
            sendJson(res, 404, {
              error: "unknown_provider",
              supported: SUPPORTED_PROVIDERS,
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            provider,
            data: telemetry.providers[provider] || null,
          });
          return;
        }
      }

      // ---- Write / Vault / Coordinator APIs (require SYNC_TOKEN) ----
      if (!isWriteAuthorized(req, url)) {
        sendJson(res, 401, {
          error: "unauthorized",
          message: "Invalid or missing Bearer token",
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/v1/coord/workbuddy-task") {
        let input;
        try { input = JSON.parse(await readRequestBody(req, maxBodyBytes)); }
        catch { sendJson(res, 400, { error: "invalid_json" }); return; }
        const key = String(input.accountKey || "");
        const task = String(input.task || "");
        const device = String(input.deviceId || "").trim().slice(0, 128);
        if (!/^[a-f0-9]{64}$/.test(key) || !["checkin", "travel", "growth"].includes(task) || !device) {
          sendJson(res, 400, { error: "invalid_task_identity" }); return;
        }
        const result = await runSerialized(async () => {
          const saved = await readJsonIfExists(workbuddyTasksFile);
          const doc = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
          const scope = key + ":" + task;
          const now = nowSec();
          const current = doc[scope];
          if (input.operation === "claim") {
            if (current?.status === "running" || current?.status === "unknown") {
              return { granted: false, reason: "in_flight_or_unknown", updatedAt: current.updatedAt };
            }
            const day = new Date((now + 8 * 3600) * 1000).toISOString().slice(0, 10);
            if (task === "checkin" && current?.status === "success" && current.day === day) {
              return { granted: false, reason: "already_completed", updatedAt: current.updatedAt };
            }
            const leaseId = crypto.randomBytes(24).toString("hex");
            doc[scope] = { status: "running", deviceId: device, leaseId, updatedAt: now, day };
            await atomicWriteJson(workbuddyTasksFile, doc);
            return { granted: true, leaseId };
          }
          if (input.operation === "complete") {
            if (!current || current.status !== "running" || current.deviceId !== device ||
                current.leaseId !== input.leaseId) return { error: "invalid_lease" };
            if (!["success", "failed", "unknown"].includes(input.status)) return { error: "invalid_status" };
            doc[scope] = { status: input.status, deviceId: device, updatedAt: now, day: current.day };
            await atomicWriteJson(workbuddyTasksFile, doc);
            return { ok: true };
          }
          return { error: "invalid_operation" };
        });
        sendJson(res, result.error ? 400 : 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/v1/telemetry/report") {
        const rawBody = await readRequestBody(req, maxBodyBytes);
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }

        const deviceId = String(parsed.deviceId || parsed.deviceName || "unknown").trim().slice(0, 128);
        const deviceName = String(parsed.deviceName || deviceId).trim().slice(0, 128);
        const providersIn = parsed.providers && typeof parsed.providers === "object" ? parsed.providers : {};

        const updated = await runSerialized(async () => {
          const telemetry = await loadTelemetry();
          const ts = nowSec();
          telemetry.devices[deviceId] = {
            ...(telemetry.devices[deviceId] || {}),
            deviceName,
            lastSeenAt: ts,
            providers: Object.keys(providersIn).filter((k) => SUPPORTED_PROVIDERS.includes(k)),
          };
          if (parsed.tokenUsage && typeof parsed.tokenUsage === "object") {
            telemetry.devices[deviceId].tokenUsage = sanitizeTokenUsage(parsed.tokenUsage);
          }

          for (const key of SUPPORTED_PROVIDERS) {
            if (providersIn[key] && typeof providersIn[key] === "object") {
              const incoming = normalizeProviderSnapshot(key, providersIn[key], deviceName);
              if (Array.isArray(providersIn[key].accounts)) {
                const active = incoming.accounts.filter(a => a.isActive).map(a => ({
                  id: a.id, name: a.name, email: a.email, planType: a.planType,
                }));
                telemetry.devices[deviceId].activeAccounts = {
                  ...(telemetry.devices[deviceId].activeAccounts || {}),
                  [key]: { accounts: active, updatedAt: ts },
                };
              }
              telemetry.providers[key] = mergeProviderTelemetry(telemetry.providers[key], incoming);
            }
          }
          telemetry.updatedAt = ts;
          await atomicWriteJson(telemetryFile, telemetry);
          return telemetry;
        });

        sendJson(res, 200, {
          ok: true,
          updatedAt: updated.updatedAt,
          summary: buildHaSummary(updated),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/v1/coord/claim-refresh") {
        const rawBody = await readRequestBody(req, maxBodyBytes);
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }

        const provider = String(parsed.provider || "").toLowerCase().trim();
        if (!SUPPORTED_PROVIDERS.includes(provider)) {
          sendJson(res, 400, { error: "invalid_provider", supported: SUPPORTED_PROVIDERS });
          return;
        }
        const scope = String(parsed.scope || "all").trim().slice(0, 128) || "all";
        const deviceId = String(parsed.deviceId || parsed.deviceName || "unknown").trim().slice(0, 128);
        const deviceName = String(parsed.deviceName || deviceId).trim().slice(0, 128);
        const ttlSecs = Math.min(300, Math.max(10, parsePositiveInt(parsed.ttlSecs, 60)));
        const isQuota = provider === "codex" && /^usage-[a-f0-9]{64}$/.test(scope);
        const minIntervalSecs = isQuota ? Math.max(60, defaultMinRefreshInterval) : Math.min(
          3600,
          Math.max(5, parsePositiveInt(parsed.minIntervalSecs, defaultMinRefreshInterval))
        );
        const force = !isQuota && Boolean(parsed.force);
        const scopeKey = `${provider}:${scope}`;

        const decision = await runSerialized(async () => {
          pruneExpiredLeases();
          const telemetry = await loadTelemetry();
          const now = nowSec();

          const heartbeatDue = now - (telemetry.devices[deviceId]?.lastSeenAt || 0) >= 15;
          telemetry.devices[deviceId] = {
            ...(telemetry.devices[deviceId] || {}),
            deviceName,
            lastSeenAt: now,
          };

          const cachedProvider = isQuota
            ? { quotaSample: telemetry.quotaSamples?.[scopeKey] ?? null }
            : telemetry.providers[provider] || null;
          const lastRefresh = telemetry.lastRefreshByScope[scopeKey];
          if (!force && lastRefresh && now - (lastRefresh.at || 0) < minIntervalSecs) {
            if (heartbeatDue) await atomicWriteJson(telemetryFile, telemetry);
            return {
              granted: false,
              reason: lastRefresh.failed ? "retry_backoff" : "fresh_cache",
              nextAllowedAt: (lastRefresh.at || now) + minIntervalSecs,
              retryAfterSecs: Math.max(1, (lastRefresh.at || now) + minIntervalSecs - now),
              lastRefreshedAt: lastRefresh.at,
              lastRefreshedBy: lastRefresh.by || "unknown",
              cachedProvider,
            };
          }

          const existingLease = activeLeases.get(scopeKey);
          if (!force && existingLease && (isQuota || existingLease.deviceId !== deviceId) && existingLease.expiresAt > now) {
            if (heartbeatDue) await atomicWriteJson(telemetryFile, telemetry);
            return {
              granted: false,
              reason: "in_flight",
              holder: existingLease.deviceName || existingLease.deviceId,
              retryAfterSecs: Math.max(1, existingLease.expiresAt - now),
              expiresAt: existingLease.expiresAt,
              cachedProvider,
            };
          }

          const leaseId = crypto.randomBytes(12).toString("hex");
          const lease = {
            leaseId,
            provider,
            scope,
            deviceId,
            deviceName,
            acquiredAt: now,
            expiresAt: now + ttlSecs,
          };
          if (heartbeatDue) await atomicWriteJson(telemetryFile, telemetry);
          activeLeases.set(scopeKey, lease);
          return {
            granted: true,
            leaseId,
            expiresAt: lease.expiresAt,
            cachedProvider,
          };
        });

        sendJson(res, 200, { ok: true, provider, scope, ...decision });
        return;
      }

      if (req.method === "POST" && pathname === "/api/v1/coord/complete-refresh") {
        const rawBody = await readRequestBody(req, maxBodyBytes);
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }

        const provider = String(parsed.provider || "").toLowerCase().trim();
        if (!SUPPORTED_PROVIDERS.includes(provider)) {
          sendJson(res, 400, { error: "invalid_provider", supported: SUPPORTED_PROVIDERS });
          return;
        }
        const scope = String(parsed.scope || "all").trim().slice(0, 128) || "all";
        const deviceId = String(parsed.deviceId || parsed.deviceName || "unknown").trim().slice(0, 128);
        const deviceName = String(parsed.deviceName || deviceId).trim().slice(0, 128);
        const leaseId = parsed.leaseId ? String(parsed.leaseId) : null;
        const success = parsed.success !== false;
        const scopeKey = `${provider}:${scope}`;

        const result = await runSerialized(async () => {
          const isQuota = provider === "codex" && /^usage-[a-f0-9]{64}$/.test(scope);
          const lease = activeLeases.get(scopeKey);
          if (isQuota && (!lease || lease.expiresAt <= nowSec() || lease.leaseId !== leaseId || lease.deviceId !== deviceId)) {
            return { error: "invalid_lease" };
          }
          if (lease && (!leaseId || lease.leaseId === leaseId || lease.deviceId === deviceId)) {
            activeLeases.delete(scopeKey);
          }

          const telemetry = await loadTelemetry();
          const now = nowSec();
          telemetry.devices[deviceId] = {
            ...(telemetry.devices[deviceId] || {}),
            deviceName,
            lastSeenAt: now,
          };

          const sample = isQuota && success ? sanitizeTelemetryAccount(parsed.snapshot?.accounts?.[0]) : null;
          const usable = sample && sample.quotas.some(q =>
            ["codex_5h", "codex_weekly"].includes(q.id) && q.remainingPct !== null);
          if (isQuota && usable) {
            telemetry.quotaSamples ??= {};
            telemetry.quotaSamples[scopeKey] = { id: sample.id, quotas: sample.quotas, updatedAt: now };
          }
          if (isQuota && !usable) {
            const previous = telemetry.quotaSamples?.[scopeKey];
            const row = telemetry.providers.codex?.accounts?.find(a => a.id === previous?.id);
            if (row) {
              row.status = "error";
              telemetry.providers.codex = normalizeProviderSnapshot("codex", telemetry.providers.codex, deviceName);
            }
          }
          if (success || isQuota) {
            telemetry.lastRefreshByScope[scopeKey] = {
              at: now,
              by: deviceName,
              ...(isQuota ? {failed: !usable} : {}),
              deviceId,
            };
          }

          if (isQuota ? usable : parsed.snapshot && typeof parsed.snapshot === "object") {
            if (isQuota) {
              const previous = telemetry.providers.codex?.accounts?.find(a => a.id === sample.id);
              sample.updatedAt = now;
              sample.isActive = previous?.isActive ?? false;
              sample.subscriptionExpiresAt = previous?.subscriptionExpiresAt ?? null;
            }
            const incoming = normalizeProviderSnapshot(provider, isQuota ? { accounts: [sample] } : parsed.snapshot, deviceName);
            telemetry.providers[provider] = mergeProviderTelemetry(
              telemetry.providers[provider],
              incoming
            );
            telemetry.updatedAt = now;
          }

          await atomicWriteJson(telemetryFile, telemetry);
          return {
            completedAt: now,
            providerData: telemetry.providers[provider] || null,
          };
        });

        if (result.error) return sendJson(res, 409, result);
        sendJson(res, 200, { ok: true, provider, scope, ...result });
        return;
      }

      // ---- LAN Remote Control Command Queue ----
      if (req.method === "POST" && pathname === "/api/v1/coord/command") {
        const rawBody = await readRequestBody(req, maxBodyBytes);
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }

        const targetDeviceId = String(parsed.targetDeviceId || "").trim().slice(0, 128);
        const action = String(parsed.action || "").trim();
        const provider = parsed.provider ? String(parsed.provider).toLowerCase().trim() : null;
        if (!targetDeviceId) {
          sendJson(res, 400, { error: "missing_target_device", message: "targetDeviceId is required" });
          return;
        }
        if (!SUPPORTED_ACTIONS.includes(action)) {
          sendJson(res, 400, { error: "invalid_action", supported: SUPPORTED_ACTIONS });
          return;
        }
        if (action === "switch_account" || action === "refresh_account") {
          if (!provider || !SUPPORTED_PROVIDERS.includes(provider)) {
            sendJson(res, 400, { error: "invalid_provider", supported: SUPPORTED_PROVIDERS });
            return;
          }
          if (!parsed.accountId || !String(parsed.accountId).trim()) {
            sendJson(res, 400, { error: "missing_account_id", message: "accountId is required for switch_account" });
            return;
          }
        }

        const command = await runSerialized(async () => {
          const [commands, telemetry] = await Promise.all([loadCommands(), loadTelemetry()]);
          const now = nowSec();
          let warning = null;
          let warningMessage = null;
          if (targetDeviceId !== "all") {
            const dev = telemetry.devices?.[targetDeviceId];
            if (!dev) {
              warning = "target_unknown";
              warningMessage = "目标设备尚未上报状态，指令已入队等待其上线";
            } else if (now - (dev.lastSeenAt || 0) > 90) {
              warning = "target_offline";
              warningMessage = "目标设备当前离线，上线前指令将在 5 分钟后过期";
            } else if (dev.remoteControl === false) {
              warning = "remote_control_disabled";
              warningMessage = "目标设备已关闭远程控制，请先在该设备开启";
            }
          }
          const cmd = {
            id: `cmd_${crypto.randomBytes(8).toString("hex")}`,
            targetDeviceId,
            action,
            provider,
            accountId: parsed.accountId ? String(parsed.accountId).trim().slice(0, 160) : null,
            target: parsed.target ? String(parsed.target).trim().slice(0, 64) : null,
            force: Boolean(parsed.force),
            issuedBy: String(parsed.issuedBy || "remote").trim().slice(0, 128),
            status: "pending",
            createdAt: now,
            expiresAt: now + COMMAND_TTL_SECS,
            ackedBy: {},
            resultMessage: null,
            completedAt: null,
          };
          commands.push(cmd);
          const trimmed = commands.slice(-MAX_STORED_COMMANDS);
          await atomicWriteJson(commandsFile, trimmed);
          return { cmd, warning, warningMessage };
        });

        sendJson(res, 200, {
          ok: true,
          command: command.cmd,
          ...(command.warning ? { warning: command.warning, warningMessage: command.warningMessage } : {}),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/v1/coord/commands") {
        const deviceId = String(url.searchParams.get("deviceId") || "").trim().slice(0, 128);
        const deviceName = String(url.searchParams.get("deviceName") || deviceId).trim().slice(0, 128);
        const remoteControl = url.searchParams.get("remoteControl");
        if (!deviceId) {
          sendJson(res, 400, { error: "missing_device_id" });
          return;
        }

        const pending = await runSerialized(async () => {
          const now = nowSec();
          const telemetry = await loadTelemetry();
          telemetry.devices[deviceId] = {
            ...(telemetry.devices[deviceId] || {}),
            deviceName,
            lastSeenAt: now,
            ...(remoteControl === "true" || remoteControl === "false"
              ? { remoteControl: remoteControl === "true", remoteControlUpdatedAt: now } : {}),
          };
          await atomicWriteJson(telemetryFile, telemetry);

          const commands = await loadCommands();
          if (remoteControl === "false") return [];
          return commands.filter((cmd) => {
            if (!cmd || cmd.status !== "pending" || cmd.expiresAt <= now) return false;
            if (cmd.targetDeviceId === deviceId) return true;
            if (cmd.targetDeviceId === "all") {
              return !(cmd.ackedBy && cmd.ackedBy[deviceId]);
            }
            return false;
          });
        });

        sendJson(res, 200, { ok: true, commands: pending });
        return;
      }

      if (
        req.method === "POST" &&
        pathname.startsWith("/api/v1/coord/commands/") &&
        pathname.endsWith("/ack")
      ) {
        const cmdId = pathname
          .slice("/api/v1/coord/commands/".length, -"/ack".length)
          .trim();
        const rawBody = await readRequestBody(req, maxBodyBytes);
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }

        const deviceId = String(parsed.deviceId || "unknown").trim().slice(0, 128);
        const status = parsed.status === "failed" ? "failed" : "succeeded";
        const message = parsed.message ? String(parsed.message).slice(0, 500) : "";

        const updatedCmd = await runSerialized(async () => {
          const [commands, telemetry] = await Promise.all([loadCommands(), loadTelemetry()]);
          const idx = commands.findIndex((c) => c && c.id === cmdId);
          if (idx === -1) return null;
          const now = nowSec();
          const cmd = { ...commands[idx] };
          cmd.ackedBy = { ...(cmd.ackedBy || {}), [deviceId]: { status, message, at: now } };
          if (cmd.targetDeviceId !== "all") {
            cmd.status = status;
            cmd.resultMessage = message;
            cmd.completedAt = now;
          } else {
            const ackEntries = Object.entries(cmd.ackedBy);
            cmd.resultMessage = ackEntries
              .map(([dev, info]) => `${dev}: ${info.status === "failed" ? "失败" : "已执行"}${info.message ? ` (${info.message})` : ""}`)
              .join("；");
            const onlineTargets = Object.entries(telemetry.devices || {})
              .filter(([, d]) => d && now - (d.lastSeenAt || 0) <= 90 && d.remoteControl !== false)
              .map(([id]) => id);
            if (onlineTargets.length > 0 && onlineTargets.every((id) => Boolean(cmd.ackedBy[id]))) {
              cmd.status = ackEntries.every(([, info]) => info.status === "succeeded") ? "succeeded" : "failed";
              cmd.completedAt = now;
            }
          }
          commands[idx] = cmd;
          await atomicWriteJson(commandsFile, commands);
          return cmd;
        });

        if (!updatedCmd) {
          sendJson(res, 404, { error: "command_not_found" });
          return;
        }
        sendJson(res, 200, { ok: true, command: updatedCmd });
        return;
      }

      // ---- LAN Hot-Update Hosting (write requires SYNC_TOKEN) ----
      if (req.method === "PUT" && pathname === "/api/v1/updates/latest.json") {
        const rawBody = await readRequestBody(req, Math.min(maxBodyBytes, 2 * 1024 * 1024));
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: "invalid_json", message: "Request body is not valid JSON" });
          return;
        }
        const manifestError = validateUpdateManifest(parsed);
        if (manifestError) {
          sendJson(res, 400, { error: "invalid_manifest", message: manifestError });
          return;
        }
        const saved = await runSerialized(async () => {
          await fs.mkdir(updatesDir, { recursive: true });
          const doc = {
            version: parsed.version.trim(),
            ...(typeof parsed.notes === "string" ? { notes: parsed.notes } : {}),
            ...(typeof parsed.pub_date === "string" ? { pub_date: parsed.pub_date } : {}),
            platforms: parsed.platforms,
          };
          await atomicWriteJson(updatesManifestFile, doc);
          return doc;
        });
        sendJson(res, 200, {
          ok: true,
          version: saved.version,
          platforms: Object.keys(saved.platforms),
        });
        return;
      }

      if (req.method === "PUT" && pathname.startsWith("/api/v1/updates/assets/")) {
        const parsed = parseAssetSegment(pathname);
        if (!parsed || parsed.error) {
          sendJson(res, 400, {
            error: "invalid_asset_name",
            message: "Invalid update asset filename",
          });
          return;
        }
        await fs.mkdir(updatesDir, { recursive: true });
        const destPath = path.join(updatesDir, parsed.filename);
        const sizeBytes = await streamRequestToFile(req, destPath, maxUpdateAssetBytes);
        sendJson(res, 200, {
          ok: true,
          filename: parsed.filename,
          sizeBytes,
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
          const updatedAt = nowSec();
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
  const readToken = String(process.env.READ_TOKEN || "").trim();

  if (!syncToken || syncToken === "change-me-please") {
    console.warn(
      "[sync-server] WARNING: SYNC_TOKEN is empty or uses the placeholder value. Please set a strong SYNC_TOKEN in docker-compose.yml!"
    );
  }

  await fs.mkdir(path.join(dataDir, "history"), { recursive: true });
  await fs.mkdir(path.join(dataDir, "updates"), { recursive: true });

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
      console.warn(
        "[sync-server] could not drop root privileges:",
        err instanceof Error ? err.message : err
      );
    }
  }

  const server = createSyncServer({ dataDir, syncToken, readToken });

  server.listen(port, host, () => {
    console.log(
      `[sync-server] listening on http://${host}:${port} (dataDir=${dataDir}, v${SERVICE_VERSION}, readToken=${readToken ? "enabled" : "off"})`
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
