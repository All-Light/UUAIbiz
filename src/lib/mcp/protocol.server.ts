// Minimal Model Context Protocol server over Streamable HTTP.
//
// Deliberately dependency-free: a stateless MCP server is a small JSON-RPC 2.0
// surface (initialize / tools/list / tools/call / ping), and the spec allows an
// `application/json` reply instead of an SSE stream when the server has nothing
// to stream. Pulling in the full MCP SDK would drag a Node-transport shim into
// a Nitro/edge build for no gain.
//
// Spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
import { ALL_TOOLS, ToolError, visibleTools, writesEnabled } from "./tools.server";

const SERVER_INFO = { name: "uuais-business-hub", version: "0.1.0" };

// Newest first — we echo back the client's version when we know it, which is
// what the spec asks for, and otherwise negotiate down to our newest.
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** A batch is dispatched in parallel, each message hitting Supabase; keep it
 *  small so one request cannot fan out into hundreds of queries. */
const MAX_BATCH = 20;

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
};

const enum RpcCode {
  ParseError = -32700,
  InvalidRequest = -32600,
  MethodNotFound = -32601,
  InvalidParams = -32602,
  InternalError = -32603,
}

function result(id: JsonRpcId, value: unknown) {
  return { jsonrpc: "2.0", id, result: value };
}

function failure(id: JsonRpcId, code: RpcCode, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** MCP wraps tool output in content blocks; tool-level failures are reported
 *  with isError rather than a JSON-RPC error, so the model can read and retry. */
function toolContent(value: unknown, isError = false) {
  return {
    content: [
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

async function dispatch(req: JsonRpcRequest): Promise<unknown | null> {
  const id = req.id ?? null;
  const isNotification = req.id === undefined || req.id === null;

  switch (req.method) {
    case "initialize": {
      const asked = String(req.params?.protocolVersion ?? "");
      return result(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "UUAIS Business Hub — the society's internal CRM. Read tools cover team, " +
          "tasks, events, meetings, companies and contacts. Prefer `upcoming` for " +
          '"what is happening soon". Company contact details belong to real people ' +
          "at partner organisations: use them to answer questions internally, never " +
          "repeat them into public channels.",
      });
    }

    // Fire-and-forget lifecycle notifications: acknowledged by returning nothing.
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;

    case "ping":
      return isNotification ? null : result(id, {});

    case "tools/list":
      return result(id, {
        tools: visibleTools().map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });

    case "tools/call": {
      const name = String(req.params?.name ?? "");
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const tool = ALL_TOOLS.find((t) => t.name === name);

      if (!tool) return failure(id, RpcCode.InvalidParams, `Unknown tool: ${name}`);
      if (tool.write && !writesEnabled()) {
        // Not a transport error — tell the model plainly so it can explain the
        // refusal instead of retrying a call that will never succeed.
        return result(
          id,
          toolContent(
            `Tool "${name}" writes to the CRM and this deployment is read-only ` +
              "(MCP_ALLOW_WRITES is not enabled). Ask a Business Hub admin to enable it.",
            true,
          ),
        );
      }

      try {
        return result(id, toolContent(await tool.handler(args)));
      } catch (err) {
        // A bad argument is the model's problem to fix, so it goes back as tool
        // content. Anything else is ours: log it and keep the detail server-side.
        if (err instanceof ToolError) return result(id, toolContent(err.message, true));
        console.error(`[mcp] ${name} failed:`, err);
        return result(id, toolContent("Internal error running this tool.", true));
      }
    }

    // Advertised as unsupported in `capabilities`, but clients still probe them.
    case "resources/list":
      return result(id, { resources: [] });
    case "prompts/list":
      return result(id, { prompts: [] });

    default:
      if (isNotification) return null;
      return failure(id, RpcCode.MethodNotFound, `Unknown method: ${req.method}`);
  }
}

/** Handle one parsed JSON-RPC message or batch. Returns null when every message
 *  was a notification, in which case the caller must reply 202 with no body. */
export async function handleRpc(payload: unknown): Promise<unknown | null> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return failure(null, RpcCode.InvalidRequest, "Empty batch");
    }
    if (payload.length > MAX_BATCH) {
      return failure(null, RpcCode.InvalidRequest, `Batch too large (max ${MAX_BATCH})`);
    }
    const replies = (await Promise.all(payload.map((m) => dispatch(m as JsonRpcRequest)))).filter(
      (r): r is object => r !== null,
    );
    return replies.length ? replies : null;
  }

  if (!payload || typeof payload !== "object") {
    return failure(null, RpcCode.InvalidRequest, "Expected a JSON-RPC object");
  }
  return dispatch(payload as JsonRpcRequest);
}

/** Constant-time compare so the token cannot be recovered byte-by-byte from
 *  response timing. Length is compared first and leaks only the length. */
export function tokenMatches(presented: string, expected: string): boolean {
  if (presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < presented.length; i++) {
    diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/** Returns null when authorised, or the Response to send back when not. */
export function authorise(request: Request): Response | null {
  const expected = process.env.MCP_API_TOKEN;

  if (!expected) {
    console.error("[mcp] MCP_API_TOKEN is not set — refusing every request.");
    return json({ error: "MCP endpoint is not configured" }, 503);
  }
  if (expected.length < 32) {
    console.error("[mcp] MCP_API_TOKEN is shorter than 32 characters — refusing every request.");
    return json({ error: "MCP endpoint is not configured" }, 503);
  }

  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";

  if (!presented || !tokenMatches(presented, expected)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: {
        "content-type": "application/json",
        // Tells a spec-compliant MCP client this is an auth failure, not a bug.
        "www-authenticate": 'Bearer realm="uuais-business-hub"',
      },
    });
  }
  return null;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export { SERVER_INFO, SUPPORTED_PROTOCOLS };
