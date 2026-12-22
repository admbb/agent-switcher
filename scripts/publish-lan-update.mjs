#!/usr/bin/env node
/**
 * Upload signed Tauri updater artifacts (latest.json + installer bundles) to
 * the Agent Switcher LAN Docker sync-server for LAN hot-update distribution.
 *
 * Usage:
 *   node scripts/publish-lan-update.mjs \
 *     --server http://192.168.100.159:8787 \
 *     --token <SYNC_TOKEN> \
 *     --manifest path/to/latest.json \
 *     [--dir path/to/assets] \
 *     [--dry-run]
 *
 * SYNC_TOKEN can also be provided via the SYNC_TOKEN environment variable.
 * Platform URLs whose matching file exists inside --dir are uploaded first
 * and rewritten to relative filenames in latest.json so sync-server serves
 * them dynamically under the caller's server origin.
 */

import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";

function parseArgs(argv) {
  const opts = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--server" && argv[i + 1]) {
      opts.server = argv[++i];
    } else if (arg === "--token" && argv[i + 1]) {
      opts.token = argv[++i];
    } else if (arg === "--manifest" && argv[i + 1]) {
      opts.manifest = argv[++i];
    } else if (arg === "--dir" && argv[i + 1]) {
      opts.dir = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function isSafeAssetName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 180 &&
    !name.startsWith(".") &&
    name !== "latest.json" &&
    !name.includes("..") &&
    /^[A-Za-z0-9._-]+$/.test(name)
  );
}

function extractFilenameFromUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    const u = new URL(trimmed);
    const base = path.posix.basename(u.pathname);
    return base ? decodeURIComponent(base) : null;
  }
  const base = path.basename(trimmed.replace(/\\/g, "/"));
  return base || null;
}

function putFileStreaming(urlStr, filePath, token) {
  return new Promise((resolve, reject) => {
    fs.stat(filePath)
      .then((stat) => {
        const target = new URL(urlStr);
        const transport = target.protocol === "https:" ? https : http;
        const req = transport.request(
          target,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/octet-stream",
              "Content-Length": stat.size,
            },
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              const body = Buffer.concat(chunks).toString("utf8");
              if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                resolve({ status: res.statusCode, body });
              } else {
                reject(new Error(`PUT ${urlStr} failed (${res.statusCode}): ${body}`));
              }
            });
          }
        );
        req.on("error", reject);
        const stream = createReadStream(filePath);
        stream.on("error", (err) => {
          req.destroy(err);
          reject(err);
        });
        stream.pipe(req);
      })
      .catch(reject);
  });
}

function putJson(urlStr, data, token) {
  const payload = Buffer.from(JSON.stringify(data, null, 2), "utf8");
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const transport = target.protocol === "https:" ? https : http;
    const req = transport.request(
      target,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": payload.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode, body });
          } else {
            reject(new Error(`PUT ${urlStr} failed (${res.statusCode}): ${body}`));
          }
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function fileExists(p) {
  try {
    const st = await fs.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.server || !opts.manifest) {
    console.log(
      "Usage: node scripts/publish-lan-update.mjs --server <URL> --token <SYNC_TOKEN> --manifest <latest.json> [--dir <assetsDir>] [--dry-run]"
    );
    process.exit(opts.help ? 0 : 1);
  }

  const token = String(opts.token || process.env.SYNC_TOKEN || "").trim();
  if (!token && !opts.dryRun) {
    throw new Error("Missing SYNC_TOKEN (pass --token or set SYNC_TOKEN env var)");
  }

  const serverBase = opts.server.trim().replace(/\/+$/, "");
  const manifestPath = path.resolve(opts.manifest);
  const assetsDir = path.resolve(opts.dir || path.dirname(manifestPath));
  const rawManifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));

  if (typeof rawManifest.version !== "string" || !rawManifest.version.trim()) {
    throw new Error("Manifest is missing a valid version string");
  }
  if (!rawManifest.platforms || typeof rawManifest.platforms !== "object") {
    throw new Error("Manifest is missing a platforms object");
  }

  const rewrittenPlatforms = {};
  const uploads = [];
  const seenAssets = new Set();

  for (const [platform, entry] of Object.entries(rawManifest.platforms)) {
    if (!entry || typeof entry !== "object") continue;
    const candidateName = extractFilenameFromUrl(entry.url);
    const localPath = candidateName ? path.join(assetsDir, candidateName) : null;
    if (candidateName && localPath && (await fileExists(localPath))) {
      if (!isSafeAssetName(candidateName)) {
        throw new Error(`Unsafe asset filename for ${platform}: ${candidateName}`);
      }
      if (!seenAssets.has(candidateName)) {
        seenAssets.add(candidateName);
        uploads.push({ filename: candidateName, localPath });
      }
      rewrittenPlatforms[platform] = { ...entry, url: candidateName };
    } else {
      console.warn(
        `[publish-lan-update] local file not found for ${platform} (${entry.url}); keeping original URL`
      );
      rewrittenPlatforms[platform] = { ...entry };
    }
  }

  const manifestPayload = {
    version: rawManifest.version.trim(),
    ...(typeof rawManifest.notes === "string" ? { notes: rawManifest.notes } : {}),
    ...(typeof rawManifest.pub_date === "string" ? { pub_date: rawManifest.pub_date } : {}),
    platforms: rewrittenPlatforms,
  };

  console.log(`[publish-lan-update] version=${manifestPayload.version} server=${serverBase}`);
  for (const item of uploads) {
    const destUrl = `${serverBase}/api/v1/updates/assets/${encodeURIComponent(item.filename)}`;
    if (opts.dryRun) {
      console.log(`[dry-run] would upload ${item.localPath} -> ${destUrl}`);
    } else {
      console.log(`[upload] ${item.filename} ...`);
      await putFileStreaming(destUrl, item.localPath, token);
      console.log(`[upload] ${item.filename} done`);
    }
  }

  const manifestUrl = `${serverBase}/api/v1/updates/latest.json`;
  if (opts.dryRun) {
    console.log(`[dry-run] would upload manifest -> ${manifestUrl}`);
    console.log(JSON.stringify(manifestPayload, null, 2));
  } else {
    console.log(`[upload] latest.json ...`);
    await putJson(manifestUrl, manifestPayload, token);
    console.log(`[publish-lan-update] published v${manifestPayload.version} successfully`);
  }
}

main().catch((err) => {
  console.error("[publish-lan-update] ERROR:", err instanceof Error ? err.message : err);
  process.exit(1);
});
