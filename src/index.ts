#!/usr/bin/env node
// SolveGate MCP server — three tools over stdio.
//
//   inspect_page    does this URL carry Turnstile, and what is the sitekey?   (no key needed)
//   solve_turnstile clear a Turnstile or WAF challenge and return a token     (needs a key)
//   get_solve       fetch a solve by id                                        (needs a key)
//
// Design notes worth keeping:
//
// * `inspect_page` is deliberately first and deliberately free. An agent that
//   can only solve is an agent that will solve when it should have looked — the
//   commonest wrong turn is calling a solver against a page carrying reCAPTCHA,
//   or a WAF interstitial that has no sitekey at all. Inspecting first is
//   cheaper, faster and more likely to be the actual answer.
// * Every tool declares `outputSchema` and returns `structuredContent`, so the
//   model gets typed fields rather than a JSON string it has to re-parse.
// * Errors come back as `isError` results with SolveGate's own `error.code`,
//   not as thrown exceptions. A model can act on `balance_empty`; it cannot act
//   on a transport failure.
// * The API key is read from the environment, never accepted as a tool
//   argument. A tool argument is model-visible and ends up in transcripts.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { VERSION } from "./version.js";

import {
  DEFAULT_BASE,
  DEFAULT_SITE,
  SolveGateError,
  getSolve,
  inspectPage,
  solveAndWait,
} from "./client.js";

const API_KEY = process.env.SOLVEGATE_API_KEY ?? process.env.SOLVEGATE_KEY;
const BASE_URL = process.env.SOLVEGATE_BASE_URL ?? DEFAULT_BASE;
const SITE_URL = process.env.SOLVEGATE_SITE_URL ?? DEFAULT_SITE;
const TIMEOUT_MS = Number(process.env.SOLVEGATE_TIMEOUT_MS ?? 30_000);
const MAX_WAIT_MS = Number(process.env.SOLVEGATE_MAX_WAIT_MS ?? 60_000);

const NO_KEY =
  "No API key configured. Set SOLVEGATE_API_KEY in this server's environment. " +
  "A free sk_test_ sandbox key needs no card and returns a deterministic token; " +
  "a live sk_live_ key is required to clear a real gate. Get one at https://solvegate.io. " +
  "inspect_page needs no key and works regardless.";

type Result = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const fail = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });

const ok = (text: string, structured: Record<string, unknown>): Result => ({
  content: [{ type: "text", text }],
  structuredContent: structured,
});

/** Turn any thrown value into a result a model can reason about. */
function asFailure(err: unknown): Result {
  if (err instanceof SolveGateError) {
    const billing = err.billed ? " This request WAS billed." : " Not billed.";
    return fail(`${err.code}: ${err.message}${err.status >= 400 ? billing : ""}`);
  }
  return fail(`unexpected_error: ${(err as Error).message ?? String(err)}`);
}

const server = new McpServer(
  { name: "solvegate", version: VERSION },
  {
    instructions:
      "Clears Cloudflare Turnstile and Turnstile WAF challenges. Call inspect_page FIRST when " +
      "you are not certain a page uses Turnstile — it is free, needs no API key, and will tell " +
      "you the sitekey and whether the page is a WAF interstitial instead of a widget. Only " +
      "solve against properties the user owns or is authorised to test.",
  },
);

// ── inspect_page ─────────────────────────────────────────────────────────────

server.registerTool(
  "inspect_page",
  {
    title: "Inspect a page for Cloudflare Turnstile",
    description:
      "Fetch a URL and report what its HTML says about Cloudflare Turnstile: whether a widget " +
      "is present, its sitekey, whether it renders implicitly or via turnstile.render(), the " +
      "widget's data-* configuration, whether the sitekey is one of Cloudflare's documented " +
      "test keys, and whether the page is a full-page WAF challenge rather than a widget. " +
      "Free, no API key required. Use this before solving when the sitekey is unknown. " +
      "It CANNOT determine the widget's mode (managed / non-interactive / invisible) — that is " +
      "stored in the Cloudflare account that owns the sitekey and is not in the page at all.",
    inputSchema: {
      url: z.string().describe("The page URL to inspect, e.g. https://example.com/login"),
    },
    outputSchema: {
      present: z.boolean().describe("Turnstile was found on the page"),
      wafChallenge: z.boolean().describe("The response is a Cloudflare WAF challenge interstitial"),
      sitekeys: z.array(z.string()).describe("Sitekeys found, in document order"),
      rendering: z.enum(["implicit", "explicit"]).nullable(),
      responseFieldPresent: z.boolean(),
      otherCaptcha: z.array(z.string()).describe("Other CAPTCHA products on the page — we do not solve these"),
      finalUrl: z.string(),
      httpStatus: z.number(),
      summary: z.string().describe("One line a human can read"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ url }) => {
    try {
      const r = await inspectPage(url, { siteUrl: SITE_URL, timeoutMs: TIMEOUT_MS });
      const summary = r.wafChallenge && !r.present
        ? "A Cloudflare WAF challenge page, not a Turnstile widget — there is no sitekey to find. Solve it with gate \"waf\"."
        : r.present
          ? r.sitekeys.length
            ? `Turnstile present. Sitekey ${r.sitekeys[0]}${r.sitekeys.length > 1 ? ` (+${r.sitekeys.length - 1} more)` : ""}, ${r.rendering ?? "unknown"} rendering.`
            : "Turnstile's api.js is loaded but no sitekey is in the served HTML — the widget is rendered from script after load."
          : r.otherCaptcha.length
            ? `No Turnstile. This page carries ${r.otherCaptcha.join(" and ")}, which SolveGate does not solve.`
            : "No Turnstile on this page.";
      return ok(summary, {
        present: r.present,
        wafChallenge: r.wafChallenge,
        sitekeys: r.sitekeys,
        rendering: r.rendering,
        responseFieldPresent: r.responseFieldPresent,
        otherCaptcha: r.otherCaptcha,
        finalUrl: r.finalUrl,
        httpStatus: r.status,
        summary,
      });
    } catch (err) {
      return asFailure(err);
    }
  },
);

// ── solve_turnstile ──────────────────────────────────────────────────────────

server.registerTool(
  "solve_turnstile",
  {
    title: "Solve a Cloudflare Turnstile or WAF challenge",
    description:
      "Clear a Cloudflare challenge and return a token. `gate` is \"turnstile\" for an embedded " +
      "widget (there is a data-sitekey in the page) or \"waf\" for a full-page Cloudflare " +
      "interstitial. `sitekey` and `url` are both required; the url must be the page the " +
      "challenge actually renders on, because a sitekey is bound to its configured hostnames. " +
      "Tokens are single-use and expire in minutes — request one at the moment you submit. " +
      "Failed solves are never billed. Requires SOLVEGATE_API_KEY.",
    inputSchema: {
      gate: z.enum(["turnstile", "waf"]).describe("Which challenge type to clear"),
      sitekey: z.string().describe("The target's sitekey, e.g. 0x4AAAAAAA…"),
      url: z.string().describe("The page URL the challenge renders on"),
      action: z.string().optional().describe("Optional Turnstile action label, if the widget sets one"),
      proxy: z.string().optional().describe("Optional egress proxy URL to solve through"),
    },
    outputSchema: {
      id: z.string(),
      status: z.enum(["pending", "solved", "failed"]),
      token: z.string().nullable().describe("Submit this as the cf-turnstile-response field"),
      solveMs: z.number().nullable(),
      expiresAt: z.number().nullable().describe("Unix seconds after which the token is worthless"),
      mode: z.enum(["live", "sandbox"]).describe("sandbox tokens NEVER clear a real gate"),
      billed: z.boolean(),
      errorCode: z.string().nullable(),
      summary: z.string(),
    },
    annotations: { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
  },
  async ({ gate, sitekey, url, action, proxy }) => {
    if (!API_KEY) return fail(NO_KEY);
    try {
      const s = await solveAndWait(
        { gate, sitekey, url, ...(action ? { action } : {}), ...(proxy ? { proxy } : {}) },
        { baseUrl: BASE_URL, apiKey: API_KEY, timeoutMs: TIMEOUT_MS, maxWaitMs: MAX_WAIT_MS },
      );
      const summary =
        s.status === "solved"
          ? `Solved in ${s.solve_ms ?? "?"}ms.` +
            (s.mode === "sandbox"
              ? " NOTE: this is a SANDBOX token from an sk_test_ key. It will not clear a real gate."
              : "")
          : `Solve ${s.status}: ${s.error_code ?? "no error code"}. ${s.error_message ?? ""}`.trim();
      return ok(summary, {
        id: s.id,
        status: s.status,
        token: s.token,
        solveMs: s.solve_ms,
        expiresAt: s.expires_at,
        mode: s.mode,
        billed: s.billed,
        errorCode: s.error_code,
        summary,
      });
    } catch (err) {
      return asFailure(err);
    }
  },
);

// ── get_solve ────────────────────────────────────────────────────────────────

server.registerTool(
  "get_solve",
  {
    title: "Retrieve a solve by id",
    description:
      "Fetch a solve created earlier. Free — reading never re-bills. Use this when solve_turnstile " +
      "timed out while still pending: the solve may have finished after the tool gave up, and the " +
      "id is in that error message. A 404 means no such solve for this API key's workspace.",
    inputSchema: { id: z.string().describe("The solve id, e.g. slv_8Kd2aF9") },
    outputSchema: {
      id: z.string(),
      status: z.enum(["pending", "solved", "failed"]),
      token: z.string().nullable(),
      expiresAt: z.number().nullable(),
      mode: z.enum(["live", "sandbox"]),
      billed: z.boolean(),
      errorCode: z.string().nullable(),
      summary: z.string(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ id }) => {
    if (!API_KEY) return fail(NO_KEY);
    try {
      const s = await getSolve(id, { baseUrl: BASE_URL, apiKey: API_KEY, timeoutMs: TIMEOUT_MS });
      const expired = s.expires_at != null && s.expires_at * 1000 < Date.now();
      const summary =
        s.status === "solved"
          ? expired
            ? "Solved, but the token has expired and will no longer be accepted. Create a new solve."
            : "Solved. Token is ready."
          : s.status === "pending"
            ? "Still pending — poll again in a second or so."
            : `Failed: ${s.error_code ?? "no error code"}.`;
      return ok(summary, {
        id: s.id,
        status: s.status,
        token: s.token,
        expiresAt: s.expires_at,
        mode: s.mode,
        billed: s.billed,
        errorCode: s.error_code,
        summary,
      });
    } catch (err) {
      return asFailure(err);
    }
  },
);

async function main() {
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  // stderr, never stdout: stdout is the MCP transport and anything written
  // there that is not a framed message corrupts the session.
  process.stderr.write(`solvegate-mcp failed to start: ${(err as Error).message}\n`);
  process.exit(1);
});
