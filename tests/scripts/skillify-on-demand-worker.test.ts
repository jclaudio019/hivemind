import { afterEach, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { LocalBackend } from "../../src/storage/local-backend.js";
import { insertSkillRow } from "../../src/skillify/skills-table.js";

// Runs the compiled worker (`tsc` output) against a throwaway home and database.
const repo = resolve(import.meta.dirname, "../..");
const worker = join(repo, "dist/src/skillify/skillify-worker.js");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const author = String.raw`dom\a`; // local SQL must not double the backslash

async function mine(onDemand: boolean) {
  const home = mkdtempSync(join(tmpdir(), "skillify-worker-")); roots.push(home);
  const local = join(home, ".local-hivemind");
  const cwd = join(home, "project");
  const work = join(home, "work");
  for (const dir of [local, cwd, work]) mkdirSync(dir, { recursive: true });
  if (onDemand) writeFileSync(join(local, "skills-on-demand"), "");
  const backend = new LocalBackend(local);
  process.env.HIVEMIND_BACKEND = "local";
  try {
    await insertSkillRow({ query: (sql) => backend.query(sql), tableName: "skills", workspaceId: "default", name: "deploy-check", project: "p", projectKey: "k1", localPath: "/gone/SKILL.md", install: "project", sourceSessions: [], sourceAgent: "claude_code", scope: "me", author, contributors: [author], description: "Verify a deployment", trigger: "Use when releasing", body: "old body", version: 9, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    await backend.query(`CREATE TABLE "sessions" (path TEXT, message JSONB, creation_date TEXT, agent TEXT, project TEXT, author TEXT) USING deeplake`);
    for (const [at, type] of [["1", "user_message"], ["2", "assistant_message"]]) {
      await backend.query(`INSERT INTO "sessions" (path, message, creation_date, agent, project, author) VALUES ('/s/abc.jsonl', '${JSON.stringify({ type, content: "deploy it" })}', '2026-02-0${at}', 'claude_code', 'p', '${author}')`);
    }
  } finally { backend.close(); delete process.env.HIVEMIND_BACKEND; }
  const gate = join(home, "gate.mjs");
  writeFileSync(gate, `#!/usr/bin/env node\nconsole.log(JSON.stringify({ verdict: "MERGE", name: "deploy-check", description: "Verify a deployment", trigger: "Use this skill when releasing", body: "new body" }));\n`);
  chmodSync(gate, 0o755);
  const config = join(home, "config.json");
  writeFileSync(config, JSON.stringify({ apiUrl: "local", token: "local", orgId: "local", workspaceId: "default", sessionsTable: "sessions", skillsTable: "skills", userName: author, cwd, projectKey: "k1", project: "p", agent: "claude_code", scope: "me", team: [], install: "project", tmpDir: work, gateBin: gate, skillifyLog: join(home, "skillify.log") }));
  const run = spawnSync(process.execPath, [worker, config], { env: { ...process.env, HOME: home, USERPROFILE: home, HIVEMIND_LOCAL_ROOT: local, HIVEMIND_BACKEND: "local", HIVEMIND_EMBEDDINGS: "false" }, encoding: "utf8", timeout: 60000 });
  const log = existsSync(join(home, "skillify.log")) ? readFileSync(join(home, "skillify.log"), "utf8") : run.stderr;
  const after = new LocalBackend(local);
  try {
    const rows = await after.query(`SELECT version, body FROM "skills" WHERE name = 'deploy-check' ORDER BY version DESC`);
    return { home, cwd, local, log, rows };
  } finally { after.close(); }
}

it.skipIf(!existsSync(worker))("merges a stored skill into a newer version without writing to agent folders", async () => {
  const { home, cwd, local, log, rows } = await mine(true);
  expect(rows[0], log).toMatchObject({ version: 10, body: "new body" });
  expect(existsSync(join(cwd, ".claude"))).toBe(false);
  expect(existsSync(join(home, ".claude", "skills"))).toBe(false);
  expect(readFileSync(join(local, "mined-skills", "k1", "deploy-check", "SKILL.md"), "utf8")).toContain("new body");
}, 90000);

it.skipIf(!existsSync(worker))("keeps writing into the project folder when the switch is off", async () => {
  const { cwd, local, log } = await mine(false);
  expect(existsSync(join(cwd, ".claude", "skills", "deploy-check", "SKILL.md")), log).toBe(true);
  expect(existsSync(join(local, "mined-skills"))).toBe(false);
}, 90000);
