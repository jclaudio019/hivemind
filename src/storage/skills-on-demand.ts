import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Marker file, so the choice holds for every launcher (no shell environment
 * needed). When present, agents look skills up through the MCP tools, and
 * Hivemind must not install, copy, or link them into agent folders on its own.
 */
export function skillsOnDemand(): boolean {
  return existsSync(join(homedir(), ".local-hivemind", "skills-on-demand"));
}
