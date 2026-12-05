/**
 * Where the miner reads and writes SKILL.md files.
 *
 * Normally that is the agent's own skills folder. While skills are served on
 * demand it is a Hivemind-owned folder per project, seeded from the latest
 * stored rows, so a merge continues the stored version history instead of
 * restarting at v1 behind it.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { healMissingColumns, isMissingColumnError, isMissingTableError, SKILLS_COLUMNS } from "../deeplake-schema.js";
import { skillsOnDemand } from "../storage/skills-on-demand.js";
import { sqlIdent, sqlStr } from "../utils/sql.js";
import { renderSkillFile, selectLatestPerName } from "./pull.js";
import { assertValidSkillName, parseFrontmatter, resolveSkillsRoot } from "./skill-writer.js";

export interface MiningRootArgs {
  install: "project" | "global";
  cwd: string;
  projectKey: string;
  tableName: string;
  workspaceId: string;
  query: (sql: string) => Promise<Record<string, unknown>[]>;
}

export interface MiningRoot {
  root: string;
  onDemand: boolean;
}

export async function prepareMiningRoot(args: MiningRootArgs): Promise<MiningRoot> {
  if (!skillsOnDemand()) return { root: resolveSkillsRoot(args.install, args.cwd), onDemand: false };
  const local = process.env.HIVEMIND_LOCAL_ROOT ?? join(homedir(), ".local-hivemind");
  const root = join(local, "mined-skills", args.projectKey.replace(/[^A-Za-z0-9_-]/g, "_"));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  await seed(root, args);
  return { root, onDemand: true };
}

/** Write each stored skill that is missing here or older than the stored row. */
async function seed(root: string, args: MiningRootArgs): Promise<void> {
  const select = () => args.query(
      `SELECT name, project, project_key, body, version, source_agent, author, contributors, ` +
      `description, trigger_text, source_sessions, created_at, updated_at ` +
      `FROM "${sqlIdent(args.tableName)}" WHERE project_key = '${sqlStr(args.projectKey)}' ` +
      `ORDER BY project_key ASC, name ASC, version DESC, updated_at DESC`,
  );
  let rows: Record<string, unknown>[];
  try {
    rows = await select();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (isMissingTableError(message)) return;
    // Mining without history would hide the new skill behind older rows.
    if (!isMissingColumnError(message)) throw err;
    // An older table: only an insert would add the column, and mining never gets there.
    await healMissingColumns({ query: args.query, tableName: args.tableName, workspaceId: args.workspaceId, columns: SKILLS_COLUMNS });
    rows = await select();
  }
  for (const row of selectLatestPerName(rows)) {
    const name = String(row.name ?? "");
    try { assertValidSkillName(name); } catch { continue; }
    const path = join(root, name, "SKILL.md");
    if (existsSync(path)) {
      const local = Number(parseFrontmatter(readFileSync(path, "utf8"))?.fm.version ?? 0);
      if (local >= Number(row.version ?? 1)) continue;
    }
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(path, renderSkillFile(row));
  }
}
