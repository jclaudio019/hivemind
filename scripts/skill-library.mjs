#!/usr/bin/env node
// Collect installed skills into one library folder and register them in the
// local Hivemind `skill_library` table. Requires `npm run build` first.
//   plan    [report.json] list new, conflicting, and already-registered skills (changes no skill;
//           opening the store may create it)
//   retire  <name>... remove entries from the library table (folders are kept)
//   audit   <dir>... list copies under <dir> that differ from the library
//   import  [report.json] copy and register every non-conflicting new skill, and register a
//           new version for any library folder whose text changed
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import yaml from "js-yaml";

process.env.HIVEMIND_BACKEND = "local";
process.env.HIVEMIND_LOCAL_ROOT ??= join(homedir(), ".local-hivemind");
const { loadConfig } = await import("../dist/src/config.js");
const { DeeplakeApi } = await import("../dist/src/deeplake-api.js");
const { insertSkillRow } = await import("../dist/src/skillify/skills-table.js");
const { isMissingTableError } = await import("../dist/src/deeplake-schema.js");
const { sqlStr } = await import("../dist/src/utils/sql.js");

const COMMANDS = ["plan", "import", "retire", "audit"];
if (!COMMANDS.includes(process.argv[2] ?? "plan")) {
  console.error(`unknown command: ${process.argv[2]} (expected ${COMMANDS.join(", ")})`);
  process.exit(1);
}
const REPORT = ["plan", "import"].includes(process.argv[2] ?? "plan") ? process.argv[3] : undefined;
if (REPORT && existsSync(REPORT)) {
  console.error(`not overwriting ${REPORT}: the report path must not exist yet`);
  process.exit(1);
}
const TABLE = "skill_library";
const HOME = homedir();
const LIBRARY = process.env.SKILL_LIBRARY_DIR ?? join(HOME, "skills-library");
// Machine-specific additions: {"roots": ["work/.claude/skills"], "keep": ["name"],
// "winners": {"name": ".agents/skills/name"}, "retired": ["name"]}. Paths are
// relative to the home folder; "keep" names stay installed; "winners" settle
// differing copies; "retired" lists names that import must not bring back.
const SETTINGS = join(process.env.HIVEMIND_LOCAL_ROOT, "skill-library.json");
const local = existsSync(SETTINGS) ? JSON.parse(readFileSync(SETTINGS, "utf8")) : {};
const ROOTS = [".claude/skills", ".agents/skills", ".codex/skills", ".hermes/skills", ".local-hivemind/skills",
  ".gemini/config/skills", ".junie/skills", ".jcode/skills", ".cursor/skills", ...(local.roots ?? [])];
// Needed from session start, so never moved into the library.
const KEEP_INSTALLED = new Set(["skill-library", ...(local.keep ?? [])]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".system", ".archive", "synced"]);
const SKIP_FILES = new Set([".DS_Store", "SKILL.md.bak"]);
const retired = new Set(local.retired ?? []);

function findSkills(dir, depth, found) {
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  if (entries.includes("SKILL.md")) { found.add(realpathSync(dir)); return; }
  if (depth >= 3) return;
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const child = join(dir, name);
    try { if (statSync(child).isDirectory()) findSkills(child, depth + 1, found); } catch { /* dangling link */ }
  }
}

function files(dir, base = dir) {
  return readdirSync(dir).sort().flatMap((name) => {
    if (SKIP_DIRS.has(name) || SKIP_FILES.has(name)) return [];
    const path = join(dir, name);
    let info;
    try { info = statSync(path); } catch { return []; }
    return info.isDirectory() ? files(path, base) : [relative(base, path)];
  });
}

/** Pulled copies are installed as <name>--<author>. */
function unsuffixed(name) {
  const suffix = `--${config.userName}`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}

/** Content an import leaves behind, so a copy holding it is not safe to discard. */
function leftBehind(dir) {
  return readdirSync(dir).filter((name) => name === ".archive" || name === "synced" || name === "SKILL.md.bak");
}

/** Null when the folder has no readable skill. */
function read(dir) {
  if (!existsSync(join(dir, "SKILL.md"))) return null;
  const raw = readFileSync(join(dir, "SKILL.md"), "utf8");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  let meta = {};
  try { meta = (match && yaml.load(match[1])) || {}; } catch { return null; }
  if (!meta.description) return null;
  const name = unsuffixed(String(meta.name ?? basename(dir)).trim());
  if (!match || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ) return null;
  // All frontmatter counts: a copy with other tools or triggers is a different skill.
  const front = Object.keys(meta).sort().map((key) => [key, key === "name" ? name : key === "description" ? String(meta[key]).trim() : meta[key]]);
  const hash = createHash("sha256").update(JSON.stringify(front)).update("\0").update(match[2].trim());
  for (const file of files(dir)) if (file !== "SKILL.md") hash.update(file).update(readFileSync(join(dir, file)));
  return { name, dir, meta, body: match[2].trim(), digest: hash.digest("hex") };
}

const config = loadConfig();
const api = new DeeplakeApi(config.token, config.apiUrl, config.orgId, config.workspaceId, config.tableName);
const query = (sql) => api.query(sql);
async function names(table) {
  try { return new Set((await query(`SELECT name FROM "${table}"`)).map((row) => String(row.name))); }
  catch (error) { if (isMissingTableError(error.message)) return new Set(); throw error; }
}

const found = new Set();
for (const root of ROOTS) findSkills(join(HOME, root), 0, found);
const groups = new Map();
const unreadable = [];
const broken = new Set();
const libraryRoot = existsSync(LIBRARY) ? realpathSync(LIBRARY) : LIBRARY;
for (const dir of [...found].sort()) {
  if (dir.startsWith(libraryRoot + sep)) continue;
  const skill = read(dir);
  if (!skill) { unreadable.push(dir); broken.add(unsuffixed(basename(dir))); continue; }
  if (!groups.has(skill.name)) groups.set(skill.name, []);
  groups.get(skill.name).push(skill);
}

const registered = await names(TABLE);
const mined = await names(config.skillsTableName);
const plan = { fresh: [], conflicts: [], registered: [], mined: [], kept: [], strays: [], retired: [] };
for (const [name, copies] of [...groups].sort()) {
  const variants = new Set(copies.map((c) => c.digest));
  if (KEEP_INSTALLED.has(name)) plan.kept.push(name);
  else if (retired.has(name)) plan.retired.push(name);
  else if (registered.has(name)) {
    plan.registered.push(name);
    const stored = read(join(LIBRARY, name))?.digest;
    if (copies.some((c) => c.digest !== stored)) plan.strays.push(name);
  } else if (local.winners?.[name]) {
    const dir = realpathSync(join(HOME, local.winners[name]));
    const winner = copies.find((c) => c.dir === dir);
    if (!winner) throw new Error(`winner for ${name} is not a readable copy: ${dir}`);
    plan.fresh.push(winner);
  } else if (variants.size > 1 || broken.has(name)) plan.conflicts.push({ name, copies });
  else if (mined.has(name)) plan.mined.push(name);
  else plan.fresh.push(copies[0]);
}

async function register(name, version) {
  const target = join(LIBRARY, name);
  const skill = read(target);
  const now = new Date().toISOString();
  await insertSkillRow({ query, tableName: TABLE, workspaceId: config.workspaceId, name,
    project: "library", projectKey: "library", localPath: join(target, "SKILL.md"), install: "global",
    sourceSessions: [], sourceAgent: "library", scope: "me", author: config.userName,
    contributors: [config.userName], description: String(skill.meta.description).trim(),
    trigger: String(skill.meta.trigger ?? ""), body: skill.body, version, createdAt: now, updatedAt: now });
}

function libraryFolders() {
  if (!existsSync(LIBRARY)) return [];
  return readdirSync(LIBRARY).filter((name) => existsSync(join(LIBRARY, name, "SKILL.md"))).sort();
}

/** One guide plus an index; each skill's own guide is its SKILL.md. */
function writeReadme() {
  mkdirSync(LIBRARY, { recursive: true });
  const rows = libraryFolders().map((name) => {
    const about = String(read(join(LIBRARY, name))?.meta.description ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
    return `| \`${name}\` | ${about.length > 160 ? `${about.slice(0, 159)}…` : about} |`;
  });
  writeFileSync(join(LIBRARY, "README.md"), [
    "# Skill library",
    "",
    "One folder per skill. `SKILL.md` is that skill's guide; scripts and references sit beside it.",
    "This file is generated by `scripts/skill-library.mjs import`; edits here are overwritten.",
    "",
    "## Use",
    "",
    "Agents call `hivemind_skill_search`, then `hivemind_skill_read` (Hivemind MCP server).",
    "Skills mined from past sessions are served the same way but are not folders here.",
    "",
    "## Maintain",
    "",
    "- Add or edit: change `<name>/SKILL.md`, then run `npm run build && node scripts/skill-library.mjs import`.",
    "- Remove: `node scripts/skill-library.mjs retire <name>`. Import will not bring it back",
    "  until the name is taken out of `retired` in the settings file.",
    `- Machine settings (extra roots, kept skills, chosen winners): \`${SETTINGS}\``,
    `- On-demand switch (no auto-pull, no linking): \`${join(process.env.HIVEMIND_LOCAL_ROOT, "skills-on-demand")}\``,
    "",
    `## Index (${rows.length})`,
    "",
    "| Skill | When to use |",
    "|---|---|",
    ...rows,
    "",
  ].join("\n"));
}

const command = process.argv[2] ?? "plan";
if (command === "retire") {
  for (const name of process.argv.slice(3)) {
    if (registered.has(name)) await query(`DELETE FROM "${TABLE}" WHERE name = '${sqlStr(name)}'`);
    retired.add(name);
    writeFileSync(SETTINGS, `${JSON.stringify({ ...local, retired: [...retired].sort() }, null, 2)}\n`);
    console.log(`retired ${name}`);
  }
  process.exit(0);
}
if (command === "audit") {
  for (const root of process.argv.slice(3)) {
    const copies = new Set();
    findSkills(root, 0, copies);
    for (const dir of copies) {
      const copy = read(dir);
      const name = copy?.name ?? basename(dir);
      if (!copy || read(join(LIBRARY, name))?.digest !== copy.digest || leftBehind(dir).length) console.log(`${name}\t${dir}`);
    }
  }
  process.exit(0);
}
if (command === "import") {
  for (const skill of plan.fresh) {
    const target = join(LIBRARY, skill.name);
    if (!existsSync(target)) {
      cpSync(skill.dir, target, { recursive: true, dereference: true,
        filter: (src) => !SKIP_FILES.has(basename(src)) && !SKIP_DIRS.has(basename(src)) });
    } else if (read(target)?.digest !== skill.digest) {
      throw new Error(`library folder differs from source, not overwriting: ${target}`);
    }
    await register(skill.name, 1);
  }
  for (const name of libraryFolders()) {
    if (!registered.has(name) && !retired.has(name) && !plan.fresh.some((s) => s.name === name) && read(join(LIBRARY, name))) await register(name, 1);
  }
  for (const name of registered) {
    const skill = read(join(LIBRARY, name));
    if (!skill) continue;
    const [row] = await query(`SELECT description, trigger_text, body, version FROM "${TABLE}" WHERE name = '${sqlStr(name)}' ORDER BY version DESC LIMIT 1`);
    // Compare as stored: the SQL layer drops control characters.
    const stored = (value) => sqlStr(String(value)).replaceAll("''", "'");
    if (row && (row.body !== stored(skill.body) || row.description !== stored(String(skill.meta.description).trim())
      || row.trigger_text !== stored(skill.meta.trigger ?? ""))) await register(name, Number(row.version) + 1);
  }
  writeReadme();
}

if (REPORT) {
  writeFileSync(REPORT, JSON.stringify({
    fresh: plan.fresh.map((s) => ({ name: s.name, source: s.dir })),
    conflicts: plan.conflicts.map(({ name, copies }) => ({ name, copies: copies.map((c) => ({
      dir: c.dir, digest: c.digest.slice(0, 8), files: files(c.dir).length, bytes: c.body.length,
      modified: statSync(join(c.dir, "SKILL.md")).mtime.toISOString().slice(0, 10) })) })),
    mined: plan.mined, kept: plan.kept, strays: plan.strays, unreadable,
  }, null, 1));
}
console.log(`${command}: new=${plan.fresh.length} conflicts=${plan.conflicts.length} registered=${plan.registered.length} mined-only=${plan.mined.length} kept-installed=${plan.kept.length} strays=${plan.strays.length} unreadable=${unreadable.length}`);
