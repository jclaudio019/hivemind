import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

// Needs `npm run build`: the script loads the compiled storage layer.
const repo = resolve(import.meta.dirname, "../..");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function skill(dir: string, name: string, body: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: About ${name}\n---\n\n${body}\n`);
}

it.skipIf(!existsSync(join(repo, "dist/src/config.js")))("imports chosen winners and hand-added folders, then indexes them", () => {
  const home = mkdtempSync(join(tmpdir(), "skill-library-")); roots.push(home);
  skill(join(home, ".claude/skills/split"), "split", "old text");
  skill(join(home, ".agents/skills/split"), "split", "chosen text");
  skill(join(home, ".claude/skills/open"), "open", "a");
  skill(join(home, ".agents/skills/open"), "open", "b");
  skill(join(home, "skills-library/by-hand"), "by-hand", "written directly");
  mkdirSync(join(home, ".local-hivemind"));
  writeFileSync(join(home, ".local-hivemind/skill-library.json"), JSON.stringify({ winners: { split: ".agents/skills/split" } }));
  const run = (...args: string[]) => spawnSync(process.execPath, [join(repo, "scripts/skill-library.mjs"), ...(args.length ? args : ["import"])], {
    env: { ...process.env, HOME: home, USERPROFILE: home, HIVEMIND_LOCAL_ROOT: join(home, ".local-hivemind"), SKILL_LIBRARY_DIR: join(home, "skills-library"), HIVEMIND_EMBEDDINGS: "false" },
    encoding: "utf8", timeout: 60000,
  });
  const first = run();
  expect(first.status, first.stderr).toBe(0);
  expect(first.stdout).toContain("conflicts=1");
  expect(run().status).toBe(0);
  skill(join(home, "elsewhere/stranger"), "stranger", "not in the library");
  const audit = run("audit", join(home, "elsewhere"));
  expect(audit.status, audit.stderr).toBe(0);
  expect(audit.stdout).toContain("stranger\t");
  const db = new DatabaseSync(join(home, ".local-hivemind/hivemind.db"));
  try {
    expect(db.prepare("SELECT name, body, version FROM skill_library ORDER BY name").all()).toEqual([
      { name: "by-hand", body: "written directly", version: 1 },
      { name: "split", body: "chosen text", version: 1 },
    ]);
  } finally { db.close(); }
  const readme = readFileSync(join(home, "skills-library/README.md"), "utf8");
  expect(readme).toContain("| `by-hand` | About by-hand |");
  expect(readme).toContain("| `split` | About split |");
});
