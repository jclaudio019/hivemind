import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Marker file, so the choice holds for every launcher (no shell environment
 * needed). When present, agents look skills up through the MCP tools: Hivemind
 * stops auto-pulling, creates no copies or links in other agents' folders, and
 * the background miner writes under the local root. The explicit `skillify
 * pull` and `mine-local` commands still write into `.claude/skills`.
 */
export function skillsOnDemand(): boolean {
  const root = process.env.HIVEMIND_LOCAL_ROOT ?? join(homedir(), ".local-hivemind");
  return existsSync(join(root, "skills-on-demand"));
}
