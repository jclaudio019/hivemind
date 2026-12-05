import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareMiningRoot } from "../../src/skillify/mining-root.js";

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function onDemandRoot() {
  const local = mkdtempSync(join(tmpdir(), "mining-root-")); roots.push(local);
  writeFileSync(join(local, "skills-on-demand"), "");
  vi.stubEnv("HIVEMIND_LOCAL_ROOT", local);
}
const args = { install: "project" as const, cwd: "/unused", projectKey: "k1", tableName: "skills", workspaceId: "default" };
const row = { name: "deploy-check", version: 3, project_key: "k1", description: "d", body: "b", source_sessions: "[]" };

it("adds a missing column to an older table, then seeds from it", async () => {
  onDemandRoot();
  const calls: string[] = [];
  let healed = false;
  const { root } = await prepareMiningRoot({ ...args, query: async (sql) => {
    calls.push(sql);
    if (sql.startsWith("ALTER")) { healed = true; return []; }
    if (sql.includes("information_schema")) return [{ column_name: "name" }];
    if (!healed) throw new Error('column "contributors" does not exist');
    return [row];
  } });
  expect(calls.some((sql) => sql.startsWith("ALTER"))).toBe(true);
  expect(existsSync(join(root, "deploy-check", "SKILL.md"))).toBe(true);
});

it("stops when the stored history cannot be read", async () => {
  onDemandRoot();
  await expect(prepareMiningRoot({ ...args, query: async () => { throw new Error("connection reset"); } })).rejects.toThrow("connection reset");
});
