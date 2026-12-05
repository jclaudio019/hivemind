import { describe, expect, it, afterEach, vi } from "vitest";
import { insertSkillRow } from "../../src/skillify/skills-table.js";
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBackend } from "../../src/storage/local-backend.js";
import { DeeplakeApi } from "../../src/deeplake-api.js";
import { searchDeeplakeTables } from "../../src/shell/grep-core.js";
import { buildDirectSessionInsertSql } from "../../src/hooks/shared/session-insert-sql.js";

describe("LocalBackend", () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  it("creates SQLite tables from Hivemind schema SQL and executes parameter-free SQL", async () => {
    const root = mkdtempSync(join(tmpdir(), "hivemind-local-")); roots.push(root);
    const backend = new LocalBackend(root);
    await backend.query(`CREATE TABLE IF NOT EXISTS "sessions" (id TEXT NOT NULL DEFAULT '', message JSONB, message_embedding FLOAT4[]) USING deeplake`);
    await backend.query(`INSERT INTO "sessions" (id, message) VALUES ('s1', E'{"type":"user_message"}')`);
    await expect(backend.query(`SELECT id, message FROM "sessions" WHERE id = 's1'`)).resolves.toEqual([
      { id: "s1", message: '{"type":"user_message"}' },
    ]);
    backend.close();
  });

  it("preserves capture JSON containing E' through the local SQL boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "hivemind-local-")); roots.push(root);
    const backend = new LocalBackend(root);
    await backend.query(`CREATE TABLE "sessions" (id TEXT, path TEXT, filename TEXT, message JSONB, message_embedding FLOAT4[], author TEXT, size_bytes INTEGER, project TEXT, description TEXT, agent TEXT, plugin_version TEXT, creation_date TEXT, last_update_date TEXT) USING deeplake`);
    const message = JSON.stringify({ type: "user_message", content: "E'foo \\\\ and 'quoted'" });
    const insertSql = buildDirectSessionInsertSql("sessions", {
      id: "session-json-test", sessionPath: "/sessions/test.jsonl", filename: "test.jsonl",
      jsonForSql: message.replace(/'/g, "''"), embeddingSql: "NULL", userName: "tester", sizeBytes: message.length,
      projectName: "test", description: "", agent: "test", pluginVersion: "test", timestamp: "2026-01-01T00:00:00Z",
    });
    await backend.query(insertSql);
    await expect(backend.query(`SELECT message FROM "sessions" WHERE id = 'session-json-test'`))
      .resolves.toEqual([{ message }]);
    backend.close();
  });

  it.each(["E'foo", "ILIKE ::text JSONB", "literal USING deeplake", "ARRAY[1,2]::float4[]"])("preserves SQL-looking text: %s", async (message) => {
    const root = mkdtempSync(join(tmpdir(), "hivemind-local-")); roots.push(root);
    const backend = new LocalBackend(root);
    try {
      await backend.query("CREATE TABLE literal_test (message TEXT)");
      await backend.query(`INSERT INTO literal_test VALUES ('${message.replace(/'/g, "''")}')`);
      expect(await backend.query("SELECT message FROM literal_test")).toEqual([{ message }]);
    } finally { backend.close(); }
  });

  it("provides Deeplake-style information_schema columns locally", async () => {
    const root = mkdtempSync(join(tmpdir(), "hivemind-local-")); roots.push(root);
    const backend = new LocalBackend(root);
    await backend.query(`CREATE TABLE IF NOT EXISTS "memory" (id TEXT, summary TEXT)`);
    await expect(backend.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'memory' AND table_schema = 'default'`))
      .resolves.toEqual([{ column_name: "id" }, { column_name: "summary" }]);
    backend.close();
  });

  it("supports Hivemind vector literals and cosine ordering", async () => {
    const root = mkdtempSync(join(tmpdir(), "hivemind-local-")); roots.push(root);
    const backend = new LocalBackend(root);
    await backend.query(`CREATE TABLE "memory" (path TEXT, summary_embedding FLOAT4[])`);
    await backend.query(`INSERT INTO "memory" (path, summary_embedding) VALUES ('/a', ARRAY[1,0]::float4[]), ('/b', ARRAY[0,1]::float4[])`);
    const rows = await backend.query(`SELECT path, (summary_embedding <#> ARRAY[0.9,0.1]::float4[]) AS score FROM "memory" WHERE ARRAY_LENGTH(summary_embedding, 1) > 0 ORDER BY score DESC`);
    expect(rows[0].path).toBe("/a");
    expect(Number(rows[0].score)).toBeGreaterThan(Number(rows[1].score));
    backend.close();
  });

  it("runs Hivemind lexical search over memory and sessions", async () => {
    const root = mkdtempSync(join(tmpdir(), "hivemind-local-")); roots.push(root);
    process.env.HIVEMIND_BACKEND = "local";
    process.env.HIVEMIND_LOCAL_ROOT = root;
    const api = new DeeplakeApi("local", "local", "local", "default", "memory");
    await api.query(`CREATE TABLE "memory" (path TEXT, summary TEXT)`);
    await api.query(`CREATE TABLE "sessions" (path TEXT, message TEXT, creation_date TEXT)`);
    await api.query(`INSERT INTO "memory" (path, summary) VALUES ('/summaries/a.md', 'SQLite architecture')`);
    await api.query(`INSERT INTO "sessions" (path, message, creation_date) VALUES ('/sessions/a.jsonl', 'SQLite event', '2026')`);
    const rows = await searchDeeplakeTables(api, "memory", "sessions", { pathFilter: "", contentScanOnly: false, likeOp: "LIKE", escapedPattern: "%SQLite%" });
    expect(rows.map(row => row.path)).toEqual(expect.arrayContaining(["/summaries/a.md", "/sessions/a.jsonl"]));
    delete process.env.HIVEMIND_BACKEND;
    delete process.env.HIVEMIND_LOCAL_ROOT;
    api["local"]?.close?.();
  });

  it("preserves each source limit in local UNION searches", async () => {
    const root = mkdtempSync(join(tmpdir(), "hivemind-local-")); roots.push(root);
    process.env.HIVEMIND_BACKEND = "local";
    process.env.HIVEMIND_LOCAL_ROOT = root;
    const api = new DeeplakeApi("local", "local", "local", "default", "memory");
    await api.query(`CREATE TABLE "memory" (path TEXT, summary TEXT)`);
    await api.query(`CREATE TABLE "sessions" (path TEXT, message TEXT, creation_date TEXT)`);
    for (let i = 0; i < 3; i++) {
      await api.query(`INSERT INTO "memory" (path, summary) VALUES ('/summaries/${i}.md', 'needle')`);
      await api.query(`INSERT INTO "sessions" (path, message, creation_date) VALUES ('/sessions/${i}.jsonl', 'needle', '2026')`);
    }
    const rows = await searchDeeplakeTables(api, "memory", "sessions", {
      pathFilter: "", contentScanOnly: false, likeOp: "LIKE", escapedPattern: "needle", limit: 1,
    });
    expect(rows).toHaveLength(2);
    delete process.env.HIVEMIND_BACKEND;
    delete process.env.HIVEMIND_LOCAL_ROOT;
    api["local"]?.close?.();
  });

  it("shares committed rows across backend instances and restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "hivemind-local-")); roots.push(root);
    const first = new LocalBackend(root);
    await first.query(`CREATE TABLE "memory" (path TEXT, summary TEXT)`);
    await first.query(`INSERT INTO "memory" (path, summary) VALUES ('/shared.md', 'shared instruction')`);
    first.close();

    const second = new LocalBackend(root);
    await expect(second.query(`SELECT summary FROM "memory" WHERE path = '/shared.md'`)).resolves.toEqual([
      { summary: "shared instruction" },
    ]);
    second.close();
  });
});

describe("skill rows in local mode", () => {
  const roots: string[] = [];
  afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  it("does not double backslashes in pull filters", async () => {
    vi.stubEnv("HIVEMIND_BACKEND", "local");
    const { buildPullSql } = await import("../../src/skillify/pull.js");
    expect(buildPullSql({ tableName: "skills", users: [String.raw`dom\a`], skillName: "x" })).toContain(String.raw`'dom\a'`);
  });

  it("stores backslashes and quotes in a skill body unchanged", async () => {
    vi.stubEnv("HIVEMIND_BACKEND", "local");
    const root = mkdtempSync(join(tmpdir(), "hivemind-local-")); roots.push(root);
    const backend = new LocalBackend(root);
    const body = String.raw`curl \
  -H 'x' C:\Users\n \\double`;
    await insertSkillRow({ query: (sql) => backend.query(sql), tableName: "skills", workspaceId: "default", name: "s", project: "p", projectKey: "k", localPath: "/x", install: "global", sourceSessions: [], sourceAgent: "t", scope: "me", author: "a", contributors: [], description: body, body, version: 1, createdAt: "t", updatedAt: "t" });
    await expect(backend.query(`SELECT body, description FROM "skills"`)).resolves.toEqual([{ body, description: body }]);
    backend.close();
  });
});
