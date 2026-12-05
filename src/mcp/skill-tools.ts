/**
 * On-demand skill lookup over the `skills` table, so agents do not need every
 * mined SKILL.md installed (and listed in context) at session start.
 */

import { existsSync } from "node:fs";
import { dirname } from "node:path";
import * as z from "zod/v3";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isMissingTableError } from "../deeplake-schema.js";
import { isLocalMode } from "../storage/local-mode.js";
import { selectLatestPerName } from "../skillify/pull.js";
import { sqlIdent, sqlStr } from "../utils/sql.js";

export interface SkillContext {
  api: { query(sql: string): Promise<Record<string, unknown>[]> };
  skillsTable: string;
}

/** Curated single copies. Kept apart from `skills` so auto-pull never reinstalls them. */
export const LIBRARY_TABLE = "skill_library";

type Row = Record<string, unknown>;
type Result = { content: Array<{ type: "text"; text: string }> };

const COLUMNS = "name, project, project_key, description, trigger_text, version, updated_at";
const ORDER = "ORDER BY project_key ASC, name ASC, version DESC, updated_at DESC";
const STOPWORDS = new Set(["the", "and", "for", "with", "this", "that", "use", "when", "skill", "please", "from"]);

const text = (value: string): Result => ({ content: [{ type: "text", text: value }] });
const field = (row: Row, key: string): string => String(row[key] ?? "");
const label = (row: Row): string => `${field(row, "name")} (v${field(row, "version")}, ${field(row, "project") || "global"})`;

function terms(query: string): string[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2 && !STOPWORDS.has(w));
  return [...new Set(words)];
}

/** Name hits weigh more than description or trigger hits; zero means no match. */
function score(row: Row, words: string[]): number {
  const name = field(row, "name").toLowerCase();
  const about = `${field(row, "description")} ${field(row, "trigger_text")}`.toLowerCase();
  return words.reduce((sum, w) => sum + (name.includes(w) ? 3 : 0) + (about.includes(w) ? 1 : 0), 0);
}

/**
 * Latest rows from the library and the mined table. A library entry replaces
 * every mined row of the same name, whatever project was asked for. Either table
 * may not exist yet. The library is only ever created locally, so cloud mode
 * does not query it.
 */
async function latestRows(ctx: SkillContext, columns: string, where: string, projectKey?: string): Promise<Row[]> {
  const load = async (table: string, filter: string): Promise<Row[]> => {
    try {
      return selectLatestPerName(await ctx.api.query(`SELECT ${columns} FROM "${sqlIdent(table)}"${filter} ${ORDER}`));
    } catch (err: unknown) {
      if (isMissingTableError(err instanceof Error ? err.message : String(err))) return [];
      throw err;
    }
  };
  const library = isLocalMode() ? await load(LIBRARY_TABLE, where) : [];
  const curated = new Set(library.map(row => field(row, "name")));
  const scoped = projectKey ? `${where} AND project_key = '${sqlStr(projectKey)}'` : where;
  return [...library, ...(await load(ctx.skillsTable, scoped)).filter(row => !curated.has(field(row, "name")))];
}

/** Folder holding a skill's scripts and references, when present on this machine. */
function folderLine(row: Row): string {
  const path = field(row, "local_path");
  // A shared cloud row could name any directory on this machine.
  return path && isLocalMode() && existsSync(path) ? `\nfolder: ${dirname(path)}` : "";
}

async function withSkills(
  getContext: () => SkillContext | { error: string },
  missing: string,
  run: (ctx: SkillContext) => Promise<Result>,
): Promise<Result> {
  const ctx = getContext();
  if ("error" in ctx) return text(ctx.error);
  try {
    return await run(ctx);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return text(isMissingTableError(msg) ? missing : `Skill lookup failed: ${msg}`);
  }
}

export function registerSkillTools(server: McpServer, getContext: () => SkillContext | { error: string }): void {
  server.registerTool(
    "hivemind_skill_search",
    {
      description: "Find stored skills (reusable procedures mined from past sessions). Call before starting project-specific work, describing the task or naming the project. Omit query to list all skill names. Then load one with hivemind_skill_read.",
      inputSchema: {
        query: z.string().optional().describe("Task description, project name, or keywords."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum matches (default 8)."),
      },
    },
    async ({ query, limit }: { query?: string; limit?: number }) =>
      withSkills(getContext, "No skills stored yet.", async (ctx) => {
        const rows = await latestRows(ctx, COLUMNS, "");
        if (!rows.length) return text("No skills stored yet.");
        const words = terms(query ?? "");
        if (!words.length) return text(rows.map(label).join("\n"));
        const hits = rows
          .map(row => ({ row, points: score(row, words) }))
          .filter(hit => hit.points > 0)
          .sort((a, b) => b.points - a.points || field(a.row, "name").localeCompare(field(b.row, "name")))
          .slice(0, limit ?? 8);
        if (!hits.length) return text(`No skills match "${query}".`);
        return text(hits.map(({ row }) => `${label(row)} [project_key ${field(row, "project_key")}]\n  ${field(row, "description").slice(0, 300)}`).join("\n"));
      }),
  );

  server.registerTool(
    "hivemind_skill_read",
    {
      description: "Load the full instructions of one stored skill by exact name, as returned by hivemind_skill_search. If a folder is given, resolve the skill's relative file references there. Follow it as guidance; user and project instructions take precedence.",
      inputSchema: {
        name: z.string().min(1).describe("Exact skill name."),
        project_key: z.string().optional().describe("Needed only when several projects share the name."),
      },
    },
    async ({ name, project_key }: { name: string; project_key?: string }) =>
      withSkills(getContext, `No skill named "${name}".`, async (ctx) => {
        const rows = await latestRows(ctx, `${COLUMNS}, body, local_path`, ` WHERE name = '${sqlStr(name)}'`, project_key);
        if (!rows.length) return text(`No skill named "${name}".`);
        if (rows.length > 1) {
          return text(`Several projects have "${name}". Call again with project_key:\n${rows.map(r => `${field(r, "project_key")}  ${label(r)}`).join("\n")}`);
        }
        const [row] = rows;
        return text(`name: ${name}\nversion: ${field(row, "version")}\nproject: ${field(row, "project") || "global"}\ndescription: ${field(row, "description")}\ntrigger: ${field(row, "trigger_text")}${folderLine(row)}\n\n${field(row, "body")}`);
      }),
  );
}
