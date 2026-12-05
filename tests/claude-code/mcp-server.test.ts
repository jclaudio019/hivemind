import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tests for src/mcp/server.ts.
 *
 * The module registers three tool handlers on an McpServer instance and
 * connects via stdio. We capture the handler callbacks at registration
 * time (CLAUDE.md rule 5: mock at the boundary) by stubbing McpServer +
 * StdioServerTransport, then invoke each handler directly to drive the
 * unauthenticated, success, and error branches.
 */

const summaryEmbedMock = vi.fn();
vi.mock("../../src/embeddings/embed-summary.js", () => ({embedSummaryWithWarmup: (...args: unknown[]) => summaryEmbedMock(...args)}));
vi.mock("../../src/embeddings/disable.js", () => ({embeddingsDisabled: () => false}));
const queryEmbedMock = vi.fn();
vi.mock("../../src/docs/embed.js", () => ({ makeQueryEmbedder: () => queryEmbedMock }));
const loadCredentialsMock = vi.fn();
const loadConfigMock = vi.fn();
const queryMock = vi.fn();
const ensureTableMock = vi.fn();
const isLocalModeMock = vi.fn();
const searchDeeplakeTablesMock = vi.fn();
const searchDocsMock = vi.fn();
const buildGrepSearchOptionsMock = vi.fn();
const normalizeContentMock = vi.fn();
const getVersionMock = vi.fn();
const stderrWriteMock = vi.fn();

const registeredTools = new Map<string, { config: any; handler: (args: any) => Promise<unknown> }>();

vi.mock("../../src/commands/auth.js", () => ({
  loadCredentials: (...a: unknown[]) => loadCredentialsMock(...a),
}));
vi.mock("../../src/config.js", () => ({
  loadConfig: (...a: unknown[]) => loadConfigMock(...a),
}));
vi.mock("../../src/deeplake-api.js", () => ({
  DeeplakeApi: class {
    ensureTable() { return ensureTableMock(); }
    query(sql: string) { return queryMock(sql); }
  },
}));
vi.mock("../../src/storage/local-mode.js", () => ({ isLocalMode: () => isLocalModeMock() }));
vi.mock("../../src/utils/sql.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/sql.js")>();
  return actual; // use real sqlStr / sqlLike for fidelity
});
vi.mock("../../src/shell/grep-core.js", async (importOriginal) => ({
  serializeFloat4Array: (await importOriginal<typeof import("../../src/shell/grep-core.js")>()).serializeFloat4Array,
  memorySearchFilter: (await importOriginal<typeof import("../../src/shell/grep-core.js")>()).memorySearchFilter,
  searchDeeplakeTables: (...a: unknown[]) => searchDeeplakeTablesMock(...a),
  searchDocs: (...a: unknown[]) => searchDocsMock(...a),
  buildGrepSearchOptions: (...a: unknown[]) => buildGrepSearchOptionsMock(...a),
  normalizeContent: (...a: unknown[]) => normalizeContentMock(...a),
  TRUNCATION_NOTICE: "[hivemind: results incomplete — a per-source row cap was hit, so more matches likely exist. Narrow the path or use a more specific pattern to see them.]",
}));
vi.mock("../../src/cli/version.js", () => ({
  getVersion: (...a: unknown[]) => getVersionMock(...a),
}));
vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    constructor(_meta: unknown) {}
    registerTool(name: string, config: unknown, handler: (args: unknown) => Promise<unknown>) {
      registeredTools.set(name, { config: config as any, handler: handler as any });
    }
    async connect(_transport: unknown) {}
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {},
}));

const validConfig = {
  token: "t", apiUrl: "http://example", orgId: "o", orgName: "acme",
  workspaceId: "default", userName: "alice",
  tableName: "memory", sessionsTableName: "sessions", skillsTableName: "skills",
};

async function importServer(): Promise<void> {
  registeredTools.clear();
  vi.resetModules();
  await import("../../src/mcp/server.js");
  // settle any pending main() side effects
  await new Promise(r => setImmediate(r));
}

beforeEach(() => {
  summaryEmbedMock.mockReset().mockResolvedValue(null);
  queryEmbedMock.mockReset().mockResolvedValue(null);
  loadCredentialsMock.mockReset().mockReturnValue({ token: "t" });
  loadConfigMock.mockReset().mockReturnValue(validConfig);
  queryMock.mockReset().mockResolvedValue([]);
  ensureTableMock.mockReset().mockResolvedValue(undefined);
  isLocalModeMock.mockReset().mockReturnValue(false);
  searchDeeplakeTablesMock.mockReset().mockResolvedValue([]);
  searchDocsMock.mockReset().mockResolvedValue([]);
  buildGrepSearchOptionsMock.mockReset().mockReturnValue({ limit: 10 });
  normalizeContentMock.mockReset().mockImplementation((_p: string, c: string) => c);
  getVersionMock.mockReset().mockReturnValue("9.9.9");
  stderrWriteMock.mockReset();
  vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => { stderrWriteMock(s); return true; }) as any);
});

afterEach(() => { vi.restoreAllMocks(); });

describe("MCP server — registration shape", () => {
  it("registers exactly the hivemind tools, named and described", async () => {
    await importServer();
    expect(Array.from(registeredTools.keys()).sort()).toEqual([
      "hivemind_docs_search", "hivemind_index", "hivemind_read", "hivemind_save_summary", "hivemind_search",
      "hivemind_skill_read", "hivemind_skill_search",
    ]);
    for (const tool of registeredTools.values()) {
      expect(typeof tool.config.description).toBe("string");
      expect(tool.config.description.length).toBeGreaterThan(20);
    }
  });
});

describe("hivemind_docs_search", () => {
  it("scopes the docs search to the repo-derived project key (shared-table safety)", async () => {
    searchDocsMock.mockResolvedValue([{ path: "src/a.ts", content: "# a" }]);
    await importServer();
    const out = await registeredTools.get("hivemind_docs_search")!.handler({ query: "auth" }) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("src/a.ts");
    const opts = searchDocsMock.mock.calls[0][2] as { project?: string };
    expect(typeof opts.project).toBe("string");
    expect(opts.project!.length).toBeGreaterThan(0);
  });

  it("zero hits → error text naming the query", async () => {
    searchDocsMock.mockResolvedValue([]);
    await importServer();
    const out = await registeredTools.get("hivemind_docs_search")!.handler({ query: "nope" }) as { content: { text: string }[] };
    expect(out.content[0].text).toBe('No docs match "nope".');
  });
});

describe("hivemind_search", () => {
  it("passes explicit filters and applies the same scope to hybrid coverage", async () => {
    queryEmbedMock.mockResolvedValue([1, 0]);
    queryMock.mockResolvedValue([{total:2, embedded:1}]);
    await importServer();
    await registeredTools.get("hivemind_search")!.handler({query:"S12", project:"veronica-os", path_prefix:"/summaries/joseclaudio/", mode:"hybrid"});
    const opts = searchDeeplakeTablesMock.mock.calls[0][3];
    expect(opts).toMatchObject({project:"veronica-os", pathPrefix:"/summaries/joseclaudio/", retrievalHistory:true});
    for (const [sql] of queryMock.mock.calls) {
      expect(sql).toContain("project = 'veronica-os'");
      expect(sql).toContain("path LIKE '/summaries/joseclaudio/%'");
      expect(sql).not.toContain("OR project = ''");
    }
  });
  it("explicit raw prefix retains tool history", async () => {
    await importServer();
    await registeredTools.get("hivemind_search")!.handler({query:"S12", path_prefix:"/sessions/joseclaudio/"});
    expect(searchDeeplakeTablesMock.mock.calls[0][3].retrievalHistory).toBe(false);
  });
  it("hybrid explicitly falls back when query embeddings are unavailable", async () => {
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "needle", mode: "hybrid" }) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("query embeddings unavailable; exact lexical fallback");
    expect(queryMock).not.toHaveBeenCalled();
  });
  it("hybrid explicitly falls back when stored embeddings are absent", async () => {
    queryEmbedMock.mockResolvedValue([0.1, 0.2]);
    queryMock.mockResolvedValue([{ total: 10, embedded: 0 }]);
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "needle", mode: "hybrid" }) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("0/20 rows; exact lexical fallback");
    expect(searchDeeplakeTablesMock.mock.calls[0][3].queryEmbedding).toBeUndefined();
  });
  it("hybrid supplies a query vector and reports embedding coverage", async () => {
    queryEmbedMock.mockResolvedValue([0.1, 0.2]);
    queryMock.mockResolvedValue([{ total: 10, embedded: 4 }]);
    searchDeeplakeTablesMock.mockResolvedValue([{ path: "/summaries/alice/a.md", content: "related concept" }]);
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "worker routing", mode: "hybrid" }) as { content: { text: string }[] };
    expect(searchDeeplakeTablesMock.mock.calls[0][3].queryEmbedding).toEqual([0.1, 0.2]);
    expect(out.content[0].text).toContain("8/20");
  });
  it("keeps exact phrases, caps total hits, and excerpts the match", async () => {
    buildGrepSearchOptionsMock.mockReturnValue({ multiWordPatterns: ["worker", "attempt"] });
    searchDeeplakeTablesMock.mockResolvedValue(Array.from({ length: 6 }, (_, i) => ({
      path: `/summaries/alice/${i}.md`, content: "x".repeat(900) + "worker attempt" + "y".repeat(900),
    })));
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "worker attempt", limit: 3 }) as { content: { text: string }[] };
    expect(searchDeeplakeTablesMock.mock.calls[0][3].multiWordPatterns).toBeUndefined();
    expect(out.content[0].text.match(/\[\/summaries/g)).toHaveLength(3);
    expect(out.content[0].text).toContain("worker attempt");
  });
  it("not authenticated → returns the auth-error text", async () => {
    loadCredentialsMock.mockReturnValue(null);
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "x" });
    expect(JSON.stringify(out)).toContain("Not authenticated");
  });

  it("config invalid (creds present but loadConfig null) → 'config could not be loaded'", async () => {
    loadConfigMock.mockReturnValue(null);
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "x" });
    expect(JSON.stringify(out)).toContain("config could not be loaded");
  });

  it("zero rows → returns 'No matches' message", async () => {
    searchDeeplakeTablesMock.mockResolvedValue([]);
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "needle" }) as { content: { text: string }[] };
    expect(out.content[0].text).toBe('No matches for "needle".');
  });

  it("hits → returns one text block joining each row, trimmed to 600 chars per body", async () => {
    searchDeeplakeTablesMock.mockResolvedValue([
      { path: "/summaries/alice/a.md", content: "alpha " + "x".repeat(700) },
      { path: "/summaries/alice/b.md", content: "beta hit" },
    ]);
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "x", limit: 5 }) as { content: { text: string }[] };
    expect(out.content).toHaveLength(1);
    expect(out.content[0].text).toContain("/summaries/alice/a.md");
    expect(out.content[0].text).toContain("/summaries/alice/b.md");
    expect(buildGrepSearchOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ pattern: "x", ignoreCase: true, fixedString: true }),
      "/",
    );
  });

  it("limit defaults to 10 when not provided", async () => {
    await importServer();
    await registeredTools.get("hivemind_search")!.handler({ query: "x" });
    // buildGrepSearchOptions returns {} but the handler then sets opts.limit.
    expect(searchDeeplakeTablesMock).toHaveBeenCalledTimes(1);
    const opts = searchDeeplakeTablesMock.mock.calls[0][3];
    expect(opts.limit).toBe(10);
  });

  it("respects explicit limit when supplied", async () => {
    await importServer();
    await registeredTools.get("hivemind_search")!.handler({ query: "x", limit: 25 });
    const opts = searchDeeplakeTablesMock.mock.calls[0][3];
    expect(opts.limit).toBe(25);
  });

  it("search throws → returns 'Search failed: <msg>'", async () => {
    searchDeeplakeTablesMock.mockRejectedValue(new Error("api 500"));
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "x" });
    expect(JSON.stringify(out)).toContain("Search failed: api 500");
  });

  it("appends an incomplete-results notice when the search reports truncation", async () => {
    searchDeeplakeTablesMock.mockImplementation(async (_a: unknown, _m: unknown, _s: unknown, _o: unknown, meta?: { truncated: boolean }) => {
      if (meta) meta.truncated = true;
      return [{ path: "/summaries/alice/a.md", content: "hit" }];
    });
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "x" }) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("/summaries/alice/a.md");
    expect(out.content[0].text).toContain(
      "[hivemind: results incomplete — a per-source row cap was hit, so more matches likely exist. Narrow the path or use a more specific pattern to see them.]",
    );
  });
});

describe("hivemind_read", () => {
  it("rejects paths that don't start with '/'", async () => {
    await importServer();
    const out = await registeredTools.get("hivemind_read")!.handler({ path: "summaries/x" });
    expect(JSON.stringify(out)).toContain("Path must start with '/'");
  });

  it("/summaries/... path queries the memory table on the summary column", async () => {
    queryMock.mockResolvedValue([{ path: "/summaries/alice/a.md", content: "summary body" }]);
    await importServer();
    const out = await registeredTools.get("hivemind_read")!.handler({ path: "/summaries/alice/a.md" });
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect((queryMock.mock.calls[0][0] as string)).toContain("summary::text");
    expect(JSON.stringify(out)).toContain("summary body");
  });

  it("/sessions/... path queries the sessions table on the message column", async () => {
    queryMock.mockResolvedValue([{ path: "/sessions/alice/s.jsonl", content: "raw jsonl" }]);
    await importServer();
    const out = await registeredTools.get("hivemind_read")!.handler({ path: "/sessions/alice/s.jsonl" });
    const sql = queryMock.mock.calls[0][0] as string;
    expect(sql).toContain('FROM "sessions"');
    expect(sql).toContain("message::text");
    expect(JSON.stringify(out)).toContain("raw jsonl");
  });

  it("zero rows → returns 'No content found at <path>'", async () => {
    queryMock.mockResolvedValue([]);
    await importServer();
    const out = await registeredTools.get("hivemind_read")!.handler({ path: "/summaries/alice/none.md" });
    expect(JSON.stringify(out)).toContain("No content found at /summaries/alice/none.md");
  });

  it("query throws → returns 'Read failed: <msg>'", async () => {
    queryMock.mockRejectedValue(new Error("conn refused"));
    await importServer();
    const out = await registeredTools.get("hivemind_read")!.handler({ path: "/summaries/x.md" });
    expect(JSON.stringify(out)).toContain("Read failed: conn refused");
  });

  it("a row with SQL NULL content renders as empty, not as the string 'null'", async () => {
    // message is a nullable JSONB column, so message::text can be NULL on
    // real session rows. String(null) would hand the agent a literal "null".
    queryMock.mockResolvedValue([{ path: "/sessions/alice/s.jsonl", content: null }]);
    await importServer();
    const out = await registeredTools.get("hivemind_read")!.handler({ path: "/sessions/alice/s.jsonl" }) as { content: { text: string }[] };
    expect(out.content[0].text).toBe("");
  });

  it("not authenticated → auth-error short-circuits before any query", async () => {
    loadCredentialsMock.mockReturnValue(null);
    await importServer();
    const out = await registeredTools.get("hivemind_read")!.handler({ path: "/summaries/x.md" });
    expect(JSON.stringify(out)).toContain("Not authenticated");
    expect(queryMock).not.toHaveBeenCalled();
  });
});

describe("hivemind_index", () => {
  it("with no prefix: uses the default '/summaries/' filter, default limit=50", async () => {
    queryMock.mockResolvedValue([
      { path: "/summaries/alice/a.md", description: "x", project: "p", last_update_date: "2026-01-01" },
    ]);
    await importServer();
    const out = await registeredTools.get("hivemind_index")!.handler({}) as { content: { text: string }[] };
    const sql = queryMock.mock.calls[0][0] as string;
    expect(sql).toContain("WHERE path LIKE '/summaries/%'");
    expect(sql).toContain("LIMIT 50");
    expect(out.content[0].text.startsWith("path\tlast_updated\tproject\tdescription\n")).toBe(true);
  });

  it("with prefix: uses LIKE '<prefix>%' ESCAPE — wildcard injection guard", async () => {
    // The user-supplied prefix '%' would match every row without ESCAPE +
    // sqlLike escaping the wildcard — assert both protections are present.
    queryMock.mockResolvedValue([]);
    await importServer();
    await registeredTools.get("hivemind_index")!.handler({ prefix: "/summaries/alice/" });
    const sql = queryMock.mock.calls[0][0] as string;
    // Single-backslash ESCAPE clause: SQL string `ESCAPE '\'` is one backslash
    // inside the single-quoted token. Regex needs two backslashes to match it.
    expect(sql).toMatch(/WHERE path LIKE '\/summaries\/alice\/.*%' ESCAPE '\\'/);
  });

  it("respects explicit limit", async () => {
    await importServer();
    await registeredTools.get("hivemind_index")!.handler({ limit: 7 });
    expect((queryMock.mock.calls[0][0] as string)).toContain("LIMIT 7");
  });

  it("zero rows → returns 'No summaries found.'", async () => {
    queryMock.mockResolvedValue([]);
    await importServer();
    const out = await registeredTools.get("hivemind_index")!.handler({});
    expect(JSON.stringify(out)).toContain("No summaries found.");
  });

  it("query throws → returns 'Index failed: <msg>'", async () => {
    queryMock.mockRejectedValue(new Error("schema migration in progress"));
    await importServer();
    const out = await registeredTools.get("hivemind_index")!.handler({});
    expect(JSON.stringify(out)).toContain("Index failed: schema migration in progress");
  });

  it("renders each row as tab-separated path / date / project / description", async () => {
    queryMock.mockResolvedValue([
      { path: "/summaries/alice/a.md", description: "Alice's first session", project: "ml", last_update_date: "2026-04-01" },
    ]);
    await importServer();
    const out = await registeredTools.get("hivemind_index")!.handler({}) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("/summaries/alice/a.md\t2026-04-01\tml\tAlice's first session");
  });

  it("incomplete legacy rows render placeholders, never the strings 'null'/'undefined'", async () => {
    // Rows from orgs predating a schema-heal can come back with missing
    // keys or SQL NULLs. The agent reads this output verbatim — feeding it
    // "undefined\tnull\t..." would poison the recall context.
    queryMock.mockResolvedValue([
      { description: null, project: null, last_update_date: null },
    ]);
    await importServer();
    const out = await registeredTools.get("hivemind_index")!.handler({}) as { content: { text: string }[] };
    expect(out.content[0].text).toBe("path\tlast_updated\tproject\tdescription\n?\t\t\t");
  });
});

describe("fresh org — missing memory/sessions tables (issue #252)", () => {
  // Exact error shape captured from a live repro against api.deeplake.ai
  // (MCP server pointed at a nonexistent table). The backend 400 must be
  // classified as "memory is empty", not surfaced raw.
  const missingTableErr = new Error(
    'Query failed: 400: {"error":"Table does not exist: relation \\"memory\\" does not exist","code":"INVALID_REQUEST","request_id":"fb0c2da8-d02c-4670-8ecd-c232d59b59da"}',
  );
  const freshOrgHint =
    "Hivemind memory is empty — tables are created when the first agent session starts, and entries appear after it ends.";

  it("hivemind_index: missing table → 'No summaries found.' + fresh-org hint, no raw 400", async () => {
    queryMock.mockRejectedValue(missingTableErr);
    await importServer();
    const out = await registeredTools.get("hivemind_index")!.handler({}) as { content: { text: string }[] };
    expect(out.content[0].text).toBe(`No summaries found. ${freshOrgHint}`);
  });

  it("hivemind_search: missing table → 'No matches' + fresh-org hint, no raw 400", async () => {
    searchDeeplakeTablesMock.mockRejectedValue(missingTableErr);
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "needle" }) as { content: { text: string }[] };
    expect(out.content[0].text).toBe(`No matches for "needle". ${freshOrgHint}`);
  });

  it("hivemind_read: missing table → 'No content found' + fresh-org hint, no raw 400", async () => {
    queryMock.mockRejectedValue(missingTableErr);
    await importServer();
    const out = await registeredTools.get("hivemind_read")!.handler({ path: "/summaries/alice/a.md" }) as { content: { text: string }[] };
    expect(out.content[0].text).toBe(`No content found at /summaries/alice/a.md. ${freshOrgHint}`);
  });

  it("bare postgres wording (relation ... does not exist) is also classified", async () => {
    queryMock.mockRejectedValue(new Error('relation "sessions" does not exist'));
    await importServer();
    const out = await registeredTools.get("hivemind_index")!.handler({}) as { content: { text: string }[] };
    expect(out.content[0].text).toBe(`No summaries found. ${freshOrgHint}`);
  });

  it("missing COLUMN is NOT treated as fresh org — raw error still surfaces", async () => {
    queryMock.mockRejectedValue(new Error('column "description" of relation "memory" does not exist'));
    await importServer();
    const out = await registeredTools.get("hivemind_index")!.handler({}) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("Index failed:");
    expect(out.content[0].text).not.toContain("No summaries found.");
  });
});

describe("error-message coercion (non-Error rejections)", () => {
  // Source uses `err instanceof Error ? err.message : String(err)` — exercise
  // the String(err) branch by rejecting with a non-Error value.

  it("hivemind_search: a string-rejection becomes 'Search failed: <string>'", async () => {
    searchDeeplakeTablesMock.mockRejectedValue("string-rejection");
    await importServer();
    const out = await registeredTools.get("hivemind_search")!.handler({ query: "x" }) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("Search failed: string-rejection");
  });

  it("hivemind_read: a string-rejection becomes 'Read failed: <string>'", async () => {
    queryMock.mockRejectedValue("read-string-rejection");
    await importServer();
    const out = await registeredTools.get("hivemind_read")!.handler({ path: "/summaries/x.md" }) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("Read failed: read-string-rejection");
  });

  it("hivemind_index: a string-rejection becomes 'Index failed: <string>'", async () => {
    queryMock.mockRejectedValue("index-string-rejection");
    await importServer();
    const out = await registeredTools.get("hivemind_index")!.handler({}) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("Index failed: index-string-rejection");
  });
});

describe("hivemind_save_summary", () => {
  it("embeds newly saved local checkpoints through the existing summary helper", async () => {
    isLocalModeMock.mockReturnValue(true);
    summaryEmbedMock.mockResolvedValue([1,0]);
    await importServer();
    await registeredTools.get("hivemind_save_summary")!.handler({summary:"Real checkpoint",session_id:"existing-session"});
    expect(summaryEmbedMock).toHaveBeenCalledWith("Real checkpoint", "document");
    expect(queryMock.mock.calls[0][0]).toContain("summary_embedding");
    expect(queryMock.mock.calls[0][0]).toContain("ARRAY[1,0]::float4[]");
  });

  it("writes escaped Markdown only in local mode", async () => {
    isLocalModeMock.mockReturnValue(true);
    await importServer();
    const out = await registeredTools.get("hivemind_save_summary")!.handler({
      session_id: "chat-1",
      project: "Lumina",
      summary: "# Checkpoint\nO'Brien's decision",
    }) as { content: { text: string }[] };
    expect(out.content[0].text).toContain("Saved local Hivemind checkpoint at /summaries/alice/chatgpt/chat-1-");
    expect(ensureTableMock).toHaveBeenCalledOnce();
    expect(queryMock).toHaveBeenCalledOnce();
    expect(queryMock.mock.calls[0][0]).toContain("O''Brien''s decision");
    expect(queryMock.mock.calls[0][0]).toContain("'Lumina'");
  });

  it("refuses cloud-mode writes and path-like session IDs", async () => {
    await importServer();
    const handler = registeredTools.get("hivemind_save_summary")!.handler;
    const cloud = await handler({ summary: "checkpoint", session_id: "chat-1" }) as { content: { text: string }[] };
    expect(cloud.content[0].text).toContain("disabled unless Hivemind local mode is enabled");
    isLocalModeMock.mockReturnValue(true);
    const unsafe = await handler({ summary: "checkpoint", session_id: "../outside" }) as { content: { text: string }[] };
    expect(unsafe.content[0].text).toContain("session_id may contain only");
    expect(queryMock).not.toHaveBeenCalled();
  });
});

const skillRow = (over: Record<string, unknown> = {}) => ({
  name: "deploy-check", project: "app", project_key: "k1", description: "Verify a deployment",
  trigger_text: "Use when checking a release", body: "## Workflow\n1. Check it", version: 2, updated_at: "2026-02-01", ...over,
});
type Out = { content: { text: string }[] };
const call = async (name: string, args: Record<string, unknown>) =>
  (await registeredTools.get(name)!.handler(args) as Out).content[0].text;

describe("hivemind_skill_search", () => {
  it("ranks task-description matches and shows only the latest version without bodies", async () => {
    queryMock.mockResolvedValue([
      skillRow({ name: "unrelated", description: "Paint a fence", trigger_text: "" }),
      skillRow({ version: 2 }),
      skillRow({ version: 1, description: "stale text" }),
    ]);
    await importServer();
    const text = await call("hivemind_skill_search", { query: "please verify my deployment release" });
    expect(text).toContain("deploy-check (v2, app)");
    expect(text).not.toContain("unrelated");
    expect(text).not.toContain("stale text");
    expect(queryMock.mock.calls[0][0]).not.toMatch(/\bbody\b/);
    expect(queryMock.mock.calls[0][0]).toContain("version DESC, updated_at DESC");
  });
  it("lists every skill when no query is given", async () => {
    queryMock.mockResolvedValue([skillRow(), skillRow({ name: "unrelated" })]);
    await importServer();
    const text = await call("hivemind_skill_search", {});
    expect(text).toContain("deploy-check");
    expect(text).toContain("unrelated");
  });
  it("reports no match and a missing table plainly", async () => {
    queryMock.mockResolvedValue([skillRow()]);
    await importServer();
    expect(await call("hivemind_skill_search", { query: "zebra" })).toBe('No skills match "zebra".');
    queryMock.mockRejectedValue(new Error('relation "skills" does not exist'));
    expect(await call("hivemind_skill_search", {})).toBe("No skills stored yet.");
  });
});

describe("hivemind_skill_read", () => {
  beforeEach(() => { isLocalModeMock.mockReturnValue(false); });
  it("returns the latest body for an exact, quote-escaped name", async () => {
    queryMock.mockResolvedValue([skillRow(), skillRow({ version: 1, body: "old" })]);
    await importServer();
    const text = await call("hivemind_skill_read", { name: "deploy-check" });
    expect(text).toContain("## Workflow");
    expect(text).toContain("version: 2");
    expect(text).toContain("trigger: Use when checking a release");
    expect(text).not.toContain("old");
    await call("hivemind_skill_read", { name: "x' OR '1'='1" });
    expect(queryMock.mock.calls.at(-1)![0]).toContain("name = 'x'' OR ''1''=''1'");
  });
  it("asks for project_key when two projects share a name", async () => {
    queryMock.mockResolvedValue([skillRow(), skillRow({ project_key: "k2", project: "other" })]);
    await importServer();
    const text = await call("hivemind_skill_read", { name: "deploy-check" });
    expect(text).toContain("k1");
    expect(text).toContain("k2");
    expect(text).not.toContain("## Workflow");
  });
  it("narrows the query to the requested project_key", async () => {
    queryMock.mockResolvedValue([skillRow()]);
    await importServer();
    await call("hivemind_skill_read", { name: "deploy-check", project_key: "k'2" });
    expect(queryMock.mock.calls.at(-1)![0]).toContain("project_key = 'k''2'");
  });
  it("returns no more matches than the limit", async () => {
    queryMock.mockResolvedValue([skillRow(), skillRow({ name: "second" }), skillRow({ name: "third" })]);
    await importServer();
    const text = await call("hivemind_skill_search", { query: "deployment", limit: 2 });
    expect(text.match(/\[project_key/g)).toHaveLength(2);
  });
  it("reports an unknown name", async () => {
    await importServer();
    expect(await call("hivemind_skill_read", { name: "nope" })).toBe('No skill named "nope".');
  });
});

describe("skill library table", () => {
  beforeEach(() => { isLocalModeMock.mockReturnValue(true); });
  const byTable = (library: unknown, mined: unknown) => (sql: string) => {
    const value = sql.includes('"skill_library"') ? library : mined;
    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  };
  it("search merges both tables and a library entry supersedes a mined one", async () => {
    queryMock.mockImplementation(byTable(
      [skillRow({ project: "library", project_key: "library", version: 1, description: "Curated deployment check" })],
      [skillRow({ version: 9 }), skillRow({ name: "release-notes" })],
    ));
    await importServer();
    const text = await call("hivemind_skill_search", { query: "deployment release" });
    expect(text).toContain("deploy-check (v1, library)");
    expect(text).not.toContain("deploy-check (v9");
    expect(text).toContain("release-notes");
  });
  it("read prefers the library and reports its folder when it exists on disk", async () => {
    queryMock.mockImplementation(byTable(
      [skillRow({ project: "library", body: "library body", local_path: import.meta.filename })],
      [skillRow({ body: "mined body" })],
    ));
    await importServer();
    const text = await call("hivemind_skill_read", { name: "deploy-check" });
    expect(text).toContain("library body");
    expect(text).not.toContain("mined body");
    expect(text).toContain(`folder: ${import.meta.dirname}`);
  });
  it("omits a folder that is not on this machine", async () => {
    queryMock.mockImplementation(byTable([], [skillRow({ local_path: "/nowhere/SKILL.md" })]));
    await importServer();
    expect(await call("hivemind_skill_read", { name: "deploy-check" })).not.toContain("folder:");
  });
  it("serves the library entry even when a mined project_key is named", async () => {
    queryMock.mockImplementation((sql: string) => Promise.resolve(sql.includes('"skill_library"')
      ? (sql.includes("project_key =") ? [] : [skillRow({ project: "library", project_key: "library", body: "library body" })])
      : [skillRow({ body: "mined body" })]));
    await importServer();
    const text = await call("hivemind_skill_read", { name: "deploy-check", project_key: "k1" });
    expect(text).toContain("library body");
    expect(text).not.toContain("mined body");
  });
  it("reports a failing library query locally instead of serving replaced text", async () => {
    queryMock.mockImplementation(byTable(new Error("database is locked"), [skillRow()]));
    await importServer();
    expect(await call("hivemind_skill_read", { name: "deploy-check" })).toContain("Skill lookup failed: database is locked");
  });
  it("never queries the library or trusts folder paths in cloud mode", async () => {
    isLocalModeMock.mockReturnValue(false);
    queryMock.mockImplementation(byTable(new Error("fetch failed"), [skillRow({ local_path: import.meta.filename })]));
    await importServer();
    const text = await call("hivemind_skill_read", { name: "deploy-check" });
    expect(text).toContain("## Workflow");
    expect(text).not.toContain("folder:");
    expect(queryMock.mock.calls.some(([sql]) => String(sql).includes("skill_library"))).toBe(false);
  });
  it("still serves mined skills before any library exists", async () => {
    queryMock.mockImplementation(byTable(new Error("no such table: skill_library"), [skillRow()]));
    await importServer();
    expect(await call("hivemind_skill_search", {})).toContain("deploy-check");
    expect(await call("hivemind_skill_read", { name: "deploy-check" })).toContain("## Workflow");
  });
});
