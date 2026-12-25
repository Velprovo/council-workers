#!/usr/bin/env node
/**
 * Council Workers MCP Bridge Server (Zero external dependencies)
 *
 * Exposes:
 *   - Headless CLI coding workers (Tencent CodeBuddy, OpenAI Codex CLI, DeepSeek DSH)
 *   - Read-only cross-model council/tribunal panelist runner (run_council_panelist)
 *   - Git worktree isolation & diff inspection utilities
 *   - Persistent per-role & worker configuration (council-config.json, v2 with v1 migration)
 *   - Native Antigravity MCP App visual configuration panel (ui://council-workers/config.html)
 *
 * Protocol: newline-delimited JSON-RPC 2.0 (or Content-Length framed) over stdin/stdout.
 * Diagnostics MUST only go to stderr, never stdout.
 */

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { APP_RESOURCE, APP_URI, APP_MIME_TYPE, SERVER_INFO, TOOLS } from "./tool-definitions.mjs";
import { handleToolCall } from "./tool-handlers.mjs";
import { createMessageReader } from "./stdio.mjs";
import { withRequestSignal } from "./subprocess.mjs";

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_APP_HTML_PATH = fileURLToPath(new URL("../ui/dist/config.html", import.meta.url));
const activeRequests = new Map();
let initialized = false;
let shuttingDown = false;

function readAppHtml() {
  const htmlPath = process.env.COUNCIL_APP_HTML || DEFAULT_APP_HTML_PATH;
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`MCP App HTML bundle not found at: ${htmlPath}`);
  }
  return fs.readFileSync(htmlPath, "utf8");
}

// ---------------------------------------------------------------------------
// Stdio JSON-RPC 2.0 Loop
// ---------------------------------------------------------------------------

function sendJson(obj) {
  if (shuttingDown) return;
  if (!process.stdout.write(`${JSON.stringify(obj)}\n`)) process.stdin.pause();
}

function sendError(id, code, message, data) {
  sendJson({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === "initialize") {
      const protocolVersion = params?.protocolVersion || DEFAULT_PROTOCOL_VERSION;
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === "notifications/cancelled") {
      activeRequests.get(params?.requestId)?.abort();
      return;
    }

    if (method === "notifications/initialized") {
      initialized = true;
      return;
    }

    if (method === "ping") {
      if (!isNotification) sendJson({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendJson({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (method === "resources/list") {
      sendJson({
        jsonrpc: "2.0",
        id,
        result: { resources: [APP_RESOURCE] },
      });
      return;
    }

    if (method === "resources/read") {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        sendError(id, -32602, `Unknown resource URI: ${uri}`);
        return;
      }
      const html = readAppHtml();
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME_TYPE,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        },
      });
      return;
    }

    if (method === "prompts/list") {
      sendJson({ jsonrpc: "2.0", id, result: { prompts: [] } });
      return;
    }

    if (method === "tools/call") {
      if (isNotification) return;
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      if (activeRequests.has(id)) {
        sendError(id, -32600, "Duplicate active request id");
        return;
      }
      const controller = new AbortController();
      activeRequests.set(id, controller);
      let result;
      try {
        result = await withRequestSignal(controller.signal, () => handleToolCall(toolName, toolArgs));
      } catch (err) {
        if (!controller.signal.aborted) throw err;
      } finally {
        activeRequests.delete(id);
      }
      if (controller.signal.aborted) return;
      const rpcResult = {
        content: [{ type: "text", text: result.text }],
        isError: Boolean(result.isError),
      };
      if (result.structuredContent !== undefined) {
        rpcResult.structuredContent = result.structuredContent;
      }
      sendJson({
        jsonrpc: "2.0",
        id,
        result: rpcResult,
      });
      return;
    }

    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (!isNotification) {
      sendError(id, -32603, err?.message || "Internal error");
    }
  }
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdin.destroy();
  for (const controller of activeRequests.values()) controller.abort();
  // Let Node drain pending writes and let request finally blocks release resources.
}

function dispatchMessage(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Invalid JSON");
    return;
  }
  void handleMessage(parsed);
}

const read = createMessageReader(dispatchMessage, reason => sendError(null, -32600, reason));
process.stdin.on("data", chunk => {
  try {
    read(chunk);
  } catch (err) {
    process.stderr.write(`[council-workers-bridge] ${err.message}\n`);
    shutdown();
  }
});

process.stdout.on("drain", () => {
  if (!shuttingDown) process.stdin.resume();
});
process.stdout.on("error", shutdown);
process.stdin.on("error", shutdown);
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
process.stdin.on("end", () => {
  // One-shot pipe clients close stdin immediately and still expect a response.
  // For a connected MCP host, EOF signals that the client has gone away.
  if (initialized) shutdown();
});
