// The SolveGate HTTP calls, kept apart from the MCP wiring so they can be
// tested without a transport. Zero dependencies: global fetch on Node 18+.

import { VERSION } from "./version.js";

export const DEFAULT_BASE = "https://api.solvegate.io";
export const DEFAULT_SITE = "https://solvegate.io";

export interface Solve {
  id: string;
  status: "pending" | "solved" | "failed";
  gate: "turnstile" | "waf";
  token: string | null;
  solve_ms: number | null;
  expires_at: number | null;
  mode: "live" | "sandbox";
  meter: "credits" | "pass" | "sandbox";
  billed: boolean;
  error_code: string | null;
  error_message: string | null;
}

export interface InspectReport {
  present: boolean;
  wafChallenge: boolean;
  scriptFound: boolean;
  rendering: "implicit" | "explicit" | null;
  sitekeys: string[];
  widgets: Array<{
    sitekey: string;
    source: "markup" | "script";
    action: string | null;
    cData: string | null;
    size: string | null;
    theme: string | null;
    appearance: string | null;
    responseFieldName: string;
    testKey: { behaviour: string; widgetType: string; useCase: string } | null;
  }>;
  responseFieldPresent: boolean;
  modeDetectable: false;
  otherCaptcha: string[];
  url: string;
  finalUrl: string;
  status: number;
  redirected: boolean;
  truncated: boolean;
}

/** An API error carrying SolveGate's typed `error.code`, not just a status. */
export class SolveGateError extends Error {
  readonly status: number;
  readonly code: string;
  readonly billed: boolean;
  constructor(status: number, code: string, message: string, billed = false) {
    super(message);
    this.name = "SolveGateError";
    this.status = status;
    this.code = code;
    this.billed = billed;
  }
}

interface RequestOpts {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
}

async function call<T>(
  path: string,
  init: RequestInit,
  { baseUrl, apiKey, timeoutMs }: RequestOpts,
): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(new URL(path, baseUrl), {
      ...init,
      signal: ac.signal,
      headers: {
        "content-type": "application/json",
        "user-agent": `solvegate-mcp/${VERSION}`,
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      throw new SolveGateError(0, "timeout", `No response from ${baseUrl} within ${timeoutMs}ms.`);
    }
    throw new SolveGateError(0, "network_error", `Could not reach ${baseUrl}: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new SolveGateError(res.status, "bad_response", `${baseUrl} returned ${res.status} with a non-JSON body.`);
  }

  if (!res.ok) {
    const e = (body as { error?: { code?: string; message?: string; billed?: boolean } }).error;
    throw new SolveGateError(
      res.status,
      e?.code ?? "http_error",
      e?.message ?? `Request failed with ${res.status}.`,
      e?.billed ?? false,
    );
  }
  return body as T;
}

export interface SolveInput {
  gate: "turnstile" | "waf";
  sitekey: string;
  url: string;
  action?: string;
  proxy?: string;
}

/**
 * Create a solve and wait for a terminal state.
 *
 * Always async + poll rather than a blocking POST. An agent's tool call has a
 * timeout it does not control, and a synchronous solve holds the connection open
 * for its whole duration — a slow gate then reads as a dead tool rather than a
 * slow one. Polling also means a timeout here leaves a solve id the caller can
 * pick up with `get_solve` instead of losing a solve that was already billed.
 */
export async function solveAndWait(
  input: SolveInput,
  opts: RequestOpts & { pollMs?: number; maxWaitMs?: number },
): Promise<Solve> {
  const created = await call<Solve>(
    "/v1/solve",
    { method: "POST", body: JSON.stringify({ ...input, async: true }) },
    opts,
  );
  if (created.status !== "pending") return created;

  const pollMs = opts.pollMs ?? 750;
  const deadline = Date.now() + (opts.maxWaitMs ?? 60_000);
  // First read a little sooner than the steady cadence: a typical solve lands
  // in under 1.5s, so waiting a full interval before the first look adds
  // latency to the common case for nothing.
  let wait = Math.min(500, pollMs);
  for (;;) {
    if (Date.now() + wait > deadline) {
      throw new SolveGateError(
        0,
        "client_timeout",
        `Solve ${created.id} was still pending after ${opts.maxWaitMs ?? 60_000}ms. ` +
          `It may still finish — retrieve it with get_solve and id "${created.id}".`,
      );
    }
    await new Promise((r) => setTimeout(r, wait));
    wait = pollMs;
    const solve = await getSolve(created.id, opts);
    if (solve.status !== "pending") return solve;
  }
}

export async function getSolve(id: string, opts: RequestOpts): Promise<Solve> {
  return call<Solve>(`/v1/solve/${encodeURIComponent(id)}`, { method: "GET" }, opts);
}

/**
 * Inspect a URL for Turnstile. Unauthenticated and free, so this tool works
 * before anyone has a key — which is the point of exposing it here.
 */
export async function inspectPage(
  url: string,
  opts: { siteUrl: string; timeoutMs: number },
): Promise<InspectReport> {
  return call<InspectReport>(
    "/api/inspect",
    { method: "POST", body: JSON.stringify({ url }) },
    { baseUrl: opts.siteUrl, timeoutMs: opts.timeoutMs },
  );
}
