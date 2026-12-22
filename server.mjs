// Forma Studio Standalone MCP Server (zero external dependencies)
// Drop-in replacement for forma-mcp Cloudflare Worker + Supabase bb-endpoint.
// Supports: Termux, PC, VPS, Railway, Render, Fly.io (Node.js 18+).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createBlankScene, runTool, toolsList, isScreenshotTool } from "./engine.mjs";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const DATA_FILE = path.join(DATA_DIR, "scenes.json");
const DISABLE_PERSIST = process.env.DISABLE_PERSIST === "1";
const SERVER_VERSION = "1.26.0-standalone";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers":
    "content-type, authorization, apikey, x-client-info, mcp-session-id, mcp-protocol-version, accept",
};

const INSTRUCTIONS =
  "FORMA is a Blender-style 3D builder with a universal modeling engine. For ANY object: call engine_guide once, then build_model (components placed relative to each other, never by guessed coordinates; the engine validates and auto-fixes floating parts, ground contact and symmetry), read the health report, fix what remains, then apply_material, unwrap_uv, auto_rig, take_screenshot. Do NOT place parts one by one. Call blender_help once, then build whole models with batch, add_sculpt, add_shape/add_loft/add_sweep and modify_mesh. Keep the whole scene under 10000 triangles.";

// Upgrade run_code schema to match v1.26 (supports javascript + python)
const TOOLS = toolsList.map((t) =>
  t.name === "run_code"
    ? {
        ...t,
        description:
          'WRITE YOUR OWN CODE AND RUN IT in the user\'s FORMA app (JavaScript default, or language:"python"). Needs FORMA open with Connect AI > Live on. Returns {ok, result, logs, error}.',
        inputSchema: {
          type: "object",
          properties: {
            code: { type: "string" },
            language: { type: "string", enum: ["javascript", "python"], description: "default javascript" },
            timeout_ms: { type: "integer", description: "default 15000, max 60000" },
          },
          required: ["code"],
        },
      }
    : t
);

// Per-key in-memory store
// Map<key, { v, by, scene, shot, shotWaiters, code, codeWaiters }>
const store = new Map();
let saveTimer = null;

function loadStore() {
  if (DISABLE_PERSIST) return;
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    for (const [k, row] of Object.entries(raw || {})) {
      if (row && typeof row.scene === "object") {
        store.set(k, {
          v: Number(row.v) || 1,
          by: row.by || "app",
          scene: row.scene,
          shot: null,
          shotWaiters: new Map(),
          code: null,
          codeWaiters: new Map(),
        });
      }
    }
    console.log(`[forma-mcp] Loaded ${store.size} saved scene(s) from ${DATA_FILE}`);
  } catch (err) {
    console.warn("[forma-mcp] Could not load saved scenes:", err.message);
  }
}

function scheduleSave() {
  if (DISABLE_PERSIST) return;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const out = {};
      for (const [k, entry] of store.entries()) {
        out[k] = { v: entry.v, by: entry.by, scene: entry.scene };
      }
      const tmp = DATA_FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(out));
      fs.renameSync(tmp, DATA_FILE);
    } catch (err) {
      console.warn("[forma-mcp] Failed to persist scenes:", err.message);
    }
  }, 500);
}

function getEntry(key) {
  let entry = store.get(key);
  if (!entry) {
    entry = {
      v: 0,
      by: "init",
      scene: createBlankScene(),
      shot: null,
      shotWaiters: new Map(),
      code: null,
      codeWaiters: new Map(),
    };
    store.set(key, entry);
  }
  return entry;
}

function validKey(key) {
  return /^[A-Za-z0-9_-]{16,64}$/.test(key) && !key.endsWith("_shot") && !key.endsWith("_code");
}

function sendJson(res, body, status = 200, extraHeaders = {}) {
  const data = body === null ? "" : JSON.stringify(body);
  res.writeHead(status, {
    ...CORS,
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(data);
}

function sendEmpty(res, status = 204) {
  res.writeHead(status, CORS);
  res.end();
}

function readBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function runCodeRelay(entry, args) {
  const id = crypto.randomUUID();
  const lang = String(args.language || "javascript").toLowerCase().startsWith("py") ? "python" : "javascript";
  const src = String(args.code || "").slice(0, 100000);
  const timeout = Math.max(1000, Math.min(60000, Math.round(+args.timeout_ms || 15000)));
  if (!src.trim()) return Promise.reject(new Error("code is empty"));

  const job = { id, src, lang, timeout, status: "pending", t: Date.now() };
  entry.code = job;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.codeWaiters.delete(id);
      if (job.status === "pending") job.status = "expired";
      reject(new Error("No answer from the FORMA app. Open FORMA with Connect AI > Live turned on and try again."));
    }, Math.min(48000, timeout + 15000));

    entry.codeWaiters.set(id, (result) => {
      clearTimeout(timer);
      entry.codeWaiters.delete(id);
      resolve(result);
    });
  });
}

function takeScreenshotRelay(entry, args) {
  const id = crypto.randomUUID();
  const clamp = (val, def) => Math.max(64, Math.min(1920, Math.round(+val || def)));
  const hasTarget =
    Array.isArray(args.target) &&
    args.target.length === 3 &&
    args.target.every((n) => typeof n === "number" && Number.isFinite(n));

  const req = {
    view: args.view ?? (hasTarget ? undefined : "iso"),
    target: hasTarget ? args.target : undefined,
    fit: typeof args.fit === "boolean" ? args.fit : !hasTarget,
    width: clamp(args.width, 960),
    height: clamp(args.height, 540),
    hide_ui: args.hide_ui !== false,
    anim: args.animation,
    time: typeof args.time === "number" ? args.time : undefined,
  };

  const job = { id, req, status: "pending", t: Date.now() };
  entry.shot = job;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.shotWaiters.delete(id);
      if (job.status === "pending") job.status = "expired";
      reject(new Error("No answer from the FORMA app. Open FORMA with Connect AI > Live turned on and try again."));
    }, 35000);

    entry.shotWaiters.set(id, ({ image, error }) => {
      clearTimeout(timer);
      entry.shotWaiters.delete(id);
      if (!image) {
        reject(new Error("The app could not render the screenshot" + (error ? ": " + error : "")));
        return;
      }
      resolve({
        data: String(image).split(",")[1] || "",
        mime: String(image).startsWith("data:image/png") ? "image/png" : "image/jpeg",
        w: req.width,
        h: req.height,
      });
    });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") return sendEmpty(res, 204);

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const key = url.searchParams.get("key") || "";

    // Health check endpoint (also handles root GET without key so you don't get 404)
    if (!key && (url.pathname === "/" || url.pathname === "/health")) {
      return sendJson(res, {
        ok: true,
        service: "forma-mcp",
        mode: "standalone",
        version: SERVER_VERSION,
        scenes: store.size,
        tools: TOOLS.length,
      });
    }

    if (!validKey(key)) {
      return sendJson(res, { error: "Missing or invalid ?key= in the endpoint URL (16-64 chars)." }, 401);
    }

    const entry = getEntry(key);

    // GET polling (app live sync)
    if (req.method === "GET") {
      if (url.searchParams.get("code")) {
        const c = entry.code;
        return sendJson(res, {
          code:
            c && c.status === "pending" && Date.now() - c.t < 60000
              ? { id: c.id, src: c.src, lang: c.lang, timeout: c.timeout }
              : undefined,
        });
      }

      const since = Number(url.searchParams.get("since") ?? -1);
      const s = entry.shot;
      const shot =
        s && s.status === "pending" && Date.now() - s.t < 45000 ? { id: s.id, req: s.req } : undefined;

      if (entry.v <= since || entry.v === 0) {
        return sendJson(res, { v: entry.v, unchanged: true, shot });
      }
      return sendJson(res, { v: entry.v, by: entry.by, scene: entry.scene, shot });
    }

    if (req.method !== "POST") {
      return sendJson(res, { error: "Use GET or POST" }, 405);
    }

    let body;
    try {
      const text = await readBody(req);
      body = JSON.parse(text);
    } catch {
      return sendJson(res, { error: "Body must be valid JSON" }, 400);
    }

    // App scene push
    if (body && body.type === "scene") {
      if (!body.scene || typeof body.scene !== "object" || !Array.isArray(body.scene.parts) || body.scene.parts.length > 2000) {
        return sendJson(res, { error: "scene.parts must be an array (max 2000)" }, 400);
      }
      entry.scene = body.scene;
      entry.by = body.by === "mcp" ? "mcp" : "app";
      entry.v += 1;
      scheduleSave();
      return sendJson(res, { ok: true, v: entry.v });
    }

    // App run_code response
    if (body && body.type === "code") {
      const c = entry.code;
      if (!c || c.id !== body.id || c.status !== "pending") {
        return sendJson(res, { ok: false, error: "no pending code" }, 409);
      }
      let result = body.result || {};
      try {
        if (JSON.stringify(result).length > 2e5) {
          result = { ok: false, error: "result too large (over 200 KB), return less data" };
        }
      } catch {
        result = { ok: false, error: "result not serialisable" };
      }
      c.status = "done";
      c.result = result;
      const waiter = entry.codeWaiters.get(c.id);
      if (waiter) waiter(result);
      return sendJson(res, { ok: true });
    }

    // App screenshot response
    if (body && body.type === "shot") {
      const s = entry.shot;
      if (!s || s.id !== body.id || s.status !== "pending") {
        return sendJson(res, { ok: false, error: "no pending screenshot" }, 409);
      }
      const image = typeof body.image === "string" ? body.image : "";
      if (image && (!/^data:image\/(jpeg|png);base64,/.test(image) || image.length > 6e6)) {
        return sendJson(res, { error: "bad image" }, 400);
      }
      s.status = "done";
      const waiter = entry.shotWaiters.get(s.id);
      if (waiter) waiter({ image, error: String(body.error || "").slice(0, 300) });
      return sendJson(res, { ok: true });
    }

    // MCP JSON-RPC 2.0
    if (body && body.jsonrpc === "2.0") {
      const id = body.id ?? null;
      const method = body.method;
      const rpcOk = (result) => sendJson(res, { jsonrpc: "2.0", id, result });
      const rpcErr = (code, message) => sendJson(res, { jsonrpc: "2.0", id, error: { code, message } });

      if (method === "initialize") {
        return rpcOk({
          protocolVersion: body.params?.protocolVersion || "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "forma-mcp", version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        });
      }

      if (typeof method === "string" && method.startsWith("notifications/")) {
        return sendEmpty(res, 202);
      }

      if (method === "ping") return rpcOk({});
      if (method === "tools/list") return rpcOk({ tools: TOOLS });

      if (method === "tools/call") {
        try {
          const name = body.params?.name;
          const args = body.params?.arguments || {};

          if (name === "run_code") {
            const result = await runCodeRelay(entry, args);
            return rpcOk({
              isError: Boolean(result && result.ok === false),
              content: [{ type: "text", text: JSON.stringify(result) }],
            });
          }

          if (isScreenshotTool(name)) {
            const shot = await takeScreenshotRelay(entry, args);
            return rpcOk({
              content: [
                { type: "image", data: shot.data, mimeType: shot.mime },
                { type: "text", text: JSON.stringify({ screenshot: { width: shot.w, height: shot.h } }) },
              ],
            });
          }

          if (name === "add_vehicle") {
            return rpcOk({
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Vehicle presets were removed. Model the vehicle yourself with add_loft, add_sweep, add_lathe, add_extrude, add_sculpt or run_code.",
                },
              ],
            });
          }

          const working = { ...createBlankScene(), ...(entry.scene || {}) };
          const outcome = runTool(name, args, working);
          if (outcome.dirty) {
            entry.scene = working;
            entry.by = "mcp";
            entry.v += 1;
            scheduleSave();
          }
          return rpcOk({
            content: [{ type: "text", text: JSON.stringify(outcome.scene) }],
          });
        } catch (err) {
          return rpcOk({
            isError: true,
            content: [{ type: "text", text: String((err && err.message) || err) }],
          });
        }
      }

      return rpcErr(-32601, `Method not found: ${method}`);
    }

    return sendJson(res, { error: "Unrecognised request" }, 400);
  } catch (err) {
    console.error("[forma-mcp] Unhandled error:", err);
    return sendJson(res, { error: "internal", message: String((err && err.message) || err) }, 500);
  }
});

loadStore();

server.listen(PORT, HOST, () => {
  console.log(`\n🚀 Forma Studio Standalone MCP Server v${SERVER_VERSION}`);
  console.log(`   Listening : http://${HOST}:${PORT}`);
  console.log(`   Health    : http://localhost:${PORT}/health`);
  console.log(`   MCP URL   : http://localhost:${PORT}/?key=<16-64_char_key>`);
  console.log(`   Tools     : ${TOOLS.length} tools loaded (zero database needed!)\n`);
});
