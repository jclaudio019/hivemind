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
  skill(join(home, ".claude/skills/split"), "split", "chosen text");
  skill(join(home, ".agents/skills/split"), "split", "old text");
  skill(join(home, ".claude/skills/open"), "open", "a");
  skill(join(home, ".agents/skills/open"), "open", "b");
  skill(join(home, "skills-library/by-hand"), "by-hand", "written directly");
  mkdirSync(join(home, ".local-hivemind"));
  writeFileSync(join(home, ".local-hivemind/skill-library.json"), JSON.stringify({ winners: { split: ".claude/skills/split" } }));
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

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), "skill-library-")); roots.push(home);
  mkdirSync(join(home, ".local-hivemind"));
  const library = join(home, "skills-library");
  const run = (...args: string[]) => spawnSync(process.execPath, [join(repo, "scripts/skill-library.mjs"), ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, HIVEMIND_LOCAL_ROOT: join(home, ".local-hivemind"), SKILL_LIBRARY_DIR: library, HIVEMIND_EMBEDDINGS: "false" },
    encoding: "utf8", timeout: 60000,
  });
  const ok = (...args: string[]) => { const result = run(...args); expect(result.status, result.stderr).toBe(0); return result.stdout; };
  const rows = () => {
    const db = new DatabaseSync(join(home, ".local-hivemind/hivemind.db"));
    try { return db.prepare("SELECT name, version, body, trigger_text FROM skill_library ORDER BY name, version").all() as Array<Record<string, unknown>>; }
    finally { db.close(); }
  };
  const settings = (value: unknown) => writeFileSync(join(home, ".local-hivemind/skill-library.json"), JSON.stringify(value));
  return { home, library, run, ok, rows, settings };
}
const built = existsSync(join(repo, "dist/src/config.js"));

it.skipIf(!built)("keeps working when a registered skill's library folder is gone", () => {
  const { home, library, ok, rows } = sandbox();
  skill(join(home, ".claude/skills/gone"), "gone", "text");
  ok("import");
  rmSync(join(library, "gone"), { recursive: true });
  expect(ok("plan")).toContain("strays=1");
  ok("import");
  ok("retire", "gone");
  expect(rows()).toEqual([]);
});

it.skipIf(!built)("keeps a retired skill retired across imports", () => {
  const { home, library, ok, rows } = sandbox();
  skill(join(home, ".claude/skills/old"), "old", "text");
  ok("import");
  ok("retire", "old");
  ok("import");
  expect(rows()).toEqual([]);
  rmSync(join(library, "old"), { recursive: true });
  ok("import");
  expect(rows()).toEqual([]);
  expect(existsSync(join(library, "old"))).toBe(false);
});

it.skipIf(!built)("adds a version only when the stored text really changes", () => {
  const { library, ok, rows } = sandbox();
  skill(join(library, "ansi"), "ansi", "colour \u001b[31m red");
  ok("import"); ok("import");
  expect(rows().map((r) => r.version)).toEqual([1]);
  skill(join(library, "ansi"), "ansi", "edited");
  ok("import"); ok("import");
  expect(rows().map((r) => r.version)).toEqual([1, 2]);
  writeFileSync(join(library, "ansi/SKILL.md"), "---\nname: ansi\ndescription: About ansi\ntrigger: new trigger\n---\n\nedited\n");
  ok("import");
  expect(rows().at(-1)).toMatchObject({ version: 3, trigger_text: "new trigger" });
});

it.skipIf(!built)("reports copies that differ in frontmatter or hold files the library lacks", () => {
  const { home, ok } = sandbox();
  skill(join(home, ".claude/skills/same"), "same", "text");
  skill(join(home, ".claude/skills/tools"), "tools", "text");
  skill(join(home, ".claude/skills/extra"), "extra", "text");
  ok("import");
  skill(join(home, "check/same"), "same", "text");
  mkdirSync(join(home, "check/tools"), { recursive: true });
  writeFileSync(join(home, "check/tools/SKILL.md"), "---\nname: tools\ndescription: About tools\nallowed-tools: Bash\n---\n\ntext\n");
  skill(join(home, "check/extra"), "extra", "text");
  mkdirSync(join(home, "check/extra/.archive"));
  const out = ok("audit", join(home, "check"));
  expect(out).toContain("tools\t");
  expect(out).toContain("extra\t");
  expect(out).not.toContain("same\t");
});

it.skipIf(!built)("leaves kept, broken, mined and edited-library skills alone", () => {
  const { home, library, ok, rows, settings } = sandbox();
  settings({ keep: ["pinned"] });
  skill(join(home, ".claude/skills/pinned"), "pinned", "text");
  skill(join(home, ".claude/skills/torn"), "torn", "text");
  mkdirSync(join(home, ".agents/skills/torn"), { recursive: true });
  writeFileSync(join(home, ".agents/skills/torn/SKILL.md"), "---\ndescription: [unclosed\n---\nx\n");
  expect(ok("plan")).toMatch(/new=0 conflicts=1 .*kept-installed=1 .*unreadable=1/);
  skill(join(library, "clash"), "clash", "library text");
  const db = join(home, ".local-hivemind/hivemind.db");
  ok("import");
  const mined = new DatabaseSync(db);
  try {
    mined.exec("CREATE TABLE IF NOT EXISTS skills (name TEXT)");
    mined.prepare("INSERT INTO skills (name) VALUES (?)").run("learned");
  } finally { mined.close(); }
  skill(join(home, ".claude/skills/learned"), "learned", "text");
  expect(ok("plan")).toContain("mined-only=1");
  expect(rows().map((r) => r.name)).toEqual(["clash"]);
});

it.skipIf(!built)("never overwrites a library folder that differs from the installed copy", () => {
  const { home, library, run } = sandbox();
  skill(join(home, ".claude/skills/edited"), "edited", "installed text");
  mkdirSync(join(library, "edited"), { recursive: true });
  writeFileSync(join(library, "edited/SKILL.md"), "---\nname: edited\n---\nhand edit in progress\n");
  const result = run("import");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("not overwriting");
  expect(readFileSync(join(library, "edited/SKILL.md"), "utf8")).toContain("hand edit in progress");
});

it.skipIf(!built)("rejects an unknown command without writing to the path given", () => {
  const { home, run } = sandbox();
  const victim = join(home, "victim.txt");
  writeFileSync(victim, "keep me");
  expect(run("imprt", victim).status).not.toBe(0);
  expect(readFileSync(victim, "utf8")).toBe("keep me");
});

it.skipIf(!built)("imports cleanly when there is nothing yet", () => {
  const { library, ok } = sandbox();
  ok("import");
  expect(readFileSync(join(library, "README.md"), "utf8")).toContain("## Index (0)");
});

it.skipIf(!built)("refuses to write its report over an existing file", () => {
  const { home, run } = sandbox();
  const target = join(home, "notes.md");
  writeFileSync(target, "keep me");
  expect(run("import", target).status).not.toBe(0);
  expect(readFileSync(target, "utf8")).toBe("keep me");
});
