import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Marker file, so the choice holds for every launcher (no shell environment
 * needed). When present, agents look skills up through the MCP tools, and
 * Hivemind stops auto-pulling skills and copying or linking them into other
 * agents' folders. The miner still writes the SKILL.md it creates.
 */
export function skillsOnDemand(): boolean {
  const root = process.env.HIVEMIND_LOCAL_ROOT ?? join(homedir(), ".local-hivemind");
  return existsSync(join(root, "skills-on-demand"));
}
