// End-to-end over a real stdio transport: spawn the built server, speak MCP to
// it, and assert on what it actually returns. Testing the tool callbacks in
// isolation would miss the things that break an MCP server in practice — a
// schema the SDK rejects at registration, a stray write to stdout, a tool that
// throws instead of returning isError.
//
// One test does reach the network, against our own /api/inspect on a page we
// control. It is the tool's whole job, and mocking the one call the server makes
// would leave nothing being tested. It is marked so it can be skipped offline.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const OFFLINE = process.env.OFFLINE === "1";

async function connect(env = {}) {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    // Explicitly no SOLVEGATE_API_KEY unless a test asks for one: the point of
    // several assertions below is what happens without a key.
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

test("registers exactly the three tools, with schemas", async () => {
  const { client, close } = await connect();
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["get_solve", "inspect_page", "solve_turnstile"]);
    for (const t of tools) {
      assert.ok(t.description && t.description.length > 80, `${t.name} needs a real description`);
      assert.ok(t.inputSchema, `${t.name} has no inputSchema`);
      assert.ok(t.outputSchema, `${t.name} has no outputSchema`);
    }
  } finally {
    await close();
  }
});

test("inspect_page needs no API key; the other two say so plainly", async () => {
  const { client, close } = await connect();
  try {
    for (const name of ["solve_turnstile", "get_solve"]) {
      const args = name === "get_solve"
        ? { id: "slv_nope" }
        : { gate: "turnstile", sitekey: "0x4AAAAAAA_x", url: "https://example.com" };
      const res = await client.callTool({ name, arguments: args });
      assert.equal(res.isError, true, `${name} should refuse without a key`);
      const text = res.content.map((c) => c.text).join(" ");
      assert.match(text, /SOLVEGATE_API_KEY/, `${name} should name the variable to set`);
      assert.match(text, /solvegate\.io/, `${name} should say where to get a key`);
    }
  } finally {
    await close();
  }
});

test("a bad URL comes back as an error result, not a thrown exception", async () => {
  const { client, close } = await connect();
  try {
    const res = await client.callTool({ name: "inspect_page", arguments: { url: "http://127.0.0.1/" } });
    assert.equal(res.isError, true);
    // The server refuses private addresses; the message should say why rather
    // than surfacing a transport failure.
    assert.match(res.content.map((c) => c.text).join(" "), /private|reserved|bad_request/i);
  } finally {
    await close();
  }
});

test("inspect_page reports a real widget", { skip: OFFLINE }, async () => {
  const { client, close } = await connect();
  try {
    const res = await client.callTool({
      name: "inspect_page",
      arguments: { url: "https://solvegate.io/demo/managed" },
    });
    assert.notEqual(res.isError, true, JSON.stringify(res.content));
    const sc = res.structuredContent;
    assert.equal(sc.present, true);
    assert.equal(sc.wafChallenge, false);
    assert.equal(sc.sitekeys.length, 1, "the demo page carries exactly one widget by design");
    assert.match(sc.sitekeys[0], /^0x4/);
    assert.equal(sc.rendering, "implicit");
    assert.equal(sc.httpStatus, 200);
    assert.match(sc.summary, /Turnstile present/);
  } finally {
    await close();
  }
});

test("inspect_page reports a page with no Turnstile as such", { skip: OFFLINE }, async () => {
  const { client, close } = await connect();
  try {
    const res = await client.callTool({
      name: "inspect_page",
      arguments: { url: "https://example.com" },
    });
    assert.notEqual(res.isError, true);
    assert.equal(res.structuredContent.present, false);
    assert.deepEqual(res.structuredContent.sitekeys, []);
    assert.match(res.structuredContent.summary, /No Turnstile/);
  } finally {
    await close();
  }
});
