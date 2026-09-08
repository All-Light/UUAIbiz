// POST /api/mcp — Model Context Protocol endpoint for the UUAIS AI agent.
//
// Bearer-token protected and stateless: every request carries its own auth and
// nothing is remembered between calls. The heavy lifting lives in
// src/lib/mcp/*.server.ts, imported lazily so none of it — and in particular no
// service-role Supabase client — can be reached from the client bundle.
import { createFileRoute } from "@tanstack/react-router";

/** Requests are small JSON-RPC envelopes; anything larger is not one of ours. */
const MAX_BODY_BYTES = 256 * 1024;

export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { authorise, handleRpc, json } = await import("@/lib/mcp/protocol.server");

        const denied = authorise(request);
        if (denied) return denied;

        const declared = Number(request.headers.get("content-length") ?? 0);
        if (declared > MAX_BODY_BYTES) {
          return json({ error: "Payload too large" }, 413);
        }

        let payload: unknown;
        try {
          const raw = await request.text();
          if (raw.length > MAX_BODY_BYTES) return json({ error: "Payload too large" }, 413);
          payload = JSON.parse(raw);
        } catch {
          return json(
            { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
            400,
          );
        }

        const reply = await handleRpc(payload);

        // Every message was a notification — the spec wants 202 and no body.
        if (reply === null) return new Response(null, { status: 202 });

        return json(reply);
      },

      // The spec allows a server with no server-initiated messages to refuse the
      // SSE channel outright; clients fall back to plain request/response.
      GET: async () =>
        new Response(
          JSON.stringify({ error: "Method Not Allowed", hint: "POST JSON-RPC to this endpoint" }),
          {
            status: 405,
            headers: { "content-type": "application/json", allow: "POST" },
          },
        ),

      // Stateless: there is no session to terminate.
      DELETE: async () => new Response(null, { status: 405, headers: { allow: "POST" } }),
    },
  },
});
