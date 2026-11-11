// The voice pack upload (scripts/build-voice-packs.mjs) against a fake GitHub
// (scripts/fake-gh.mjs) and the real pack exporter: a run stopped halfway goes
// on where it was, nothing online is uploaded twice, and the catalog the app
// reads never lists a file GitHub doesn't have with that checksum.
//   npm run test:packs      (the first run builds the exporter: cargo, release)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const PRESET = "cinematic";
const LANG = "de";
const tmp = mkdtempSync(join(tmpdir(), "ttv-packs-test-"));
const store = join(tmp, "github");
const engine = join(tmp, "engine");
const out = join(tmp, "out");
after(() => rmSync(tmp, { recursive: true, force: true }));

/** VoiceDef::hash, as in the scripts. */
const defHash = (d) => "v" + createHash("sha256").update(Buffer.concat([Buffer.from(d.gender), Buffer.from([0, d.age]), Buffer.from(d.description.trim())])).digest("hex").slice(0, 12);
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

// the preset's 240 voices in one language, archived as a finished plan leaves them
const lines = readFileSync(join(root, "apps/app/src-tauri/presets", `${PRESET}.txt`), "utf8").split(/\r?\n/);
const defs = lines.slice(lines.indexOf("---") + 1).filter((l) => l.includes("|")).map((l) => {
  const [name, gender, age, description] = l.split("|").map((s) => s.trim());
  return { name, gender, age: Number(age), description };
});
const entry = (d, i, take = "") => {
  const h = defHash(d);
  return { key: `${h}:${LANG}`, def_hash: h, lang: LANG, preset_id: PRESET, index: i, name: d.name, voice_id: `voice_${i}${take}`, voice_name: `TTV ${PRESET} ${LANG} ${i} ${d.name}`, created: 1_793_000_000 + i, duration: 5, wer: null, gain: 1, level: -20, quality: { score: 1, issues: [], f0: 200, checked: 1_793_100_000, new_text: true, kept: false }, backup: true, ref_text: "Hallo zusammen." };
};
const sample = (i, take = "") => writeFileSync(join(engine, "samples", `${defHash(defs[i])}_${LANG}.flac`), `not really FLAC: voice ${i}${take}`);
mkdirSync(join(engine, "samples"), { recursive: true });
mkdirSync(store, { recursive: true });
writeFileSync(join(engine, "library.jsonl"), "");
writeFileSync(join(engine, "archive.jsonl"), defs.map((d, i) => `${JSON.stringify({ op: "add", entry: entry(d, i) })}\n`).join(""));
defs.forEach((_, i) => sample(i));

const read = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const events = () => read(join(store, "events.jsonl"));
const violations = () => read(join(store, "violations.jsonl"));
const catalog = () => JSON.parse(readFileSync(join(store, "releases", "voice-packs", "catalog-v2.json"), "utf8")).packs;
function run(...args) {
  const before = events().length;
  const r = spawnSync(process.execPath, [join(root, "scripts", "build-voice-packs.mjs"), ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 900_000,
    env: { ...process.env, TTV_FROM: engine, TTV_ONLY: PRESET, TTV_OUT: out, TTV_GH: JSON.stringify([process.execPath, join(root, "scripts", "fake-gh.mjs"), store]), TTV_UPLOAD_PAUSE_MS: "0", TTV_UPLOAD_TRIES: "1" },
  });
  const ev = events().slice(before).filter((e) => e.op === "upload");
  return { status: r.status, output: `${r.stdout}${r.stderr}`, packs: ev.filter((e) => e.file.endsWith(".ttvpack")).map((e) => e.file), ev };
}
const plan = () => {
  const f = join(tmp, "plan.json");
  assert.equal(run("--plan", f).status, 0);
  return JSON.parse(readFileSync(f, "utf8"));
};
/** Every catalog entry is on the fake GitHub with its checksum. */
function intact(n) {
  const c = catalog();
  assert.equal(c.length, n);
  for (const p of c) assert.equal(sha(join(store, "releases", p.tag, p.file)), p.sha256, p.file);
}

test("a run stopped by a restart after 3 packs", () => {
  writeFileSync(join(store, "config.json"), JSON.stringify({ failAfterPacks: 3 }));
  const r = run();
  assert.notEqual(r.status, 0, r.output);
  assert.equal(r.packs.length, 3);
  assert.deepEqual(violations(), []);
});

test("the next run uploads only the 5 packs GitHub doesn't have (same voices, same bytes)", () => {
  unlinkSync(join(store, "config.json"));
  const first = events().filter((e) => e.file?.endsWith(".ttvpack")).map((e) => e.file);
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.equal(r.packs.length, 5, r.output);
  assert.ok(r.packs.every((f) => !first.includes(f)));
  intact(8);
  assert.match(r.output, /checked: GitHub has all 8 packs as listed/);
  assert.deepEqual(violations(), []);
});

test("nothing to build or upload when everything is online", () => {
  assert.deepEqual(plan(), { todo: [], samples: [], online: 8 });
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.ev, [], "no pack and no catalog uploaded");
  assert.match(r.output, /0 packs built, 8 online already/);
});

test("a voice designed again: only its pack, and the catalog lets go of the old file first", () => {
  appendFileSync(join(engine, "archive.jsonl"), `${JSON.stringify({ op: "add", entry: entry(defs[40], 40, "b") })}\n`);
  sample(40, "b");
  const p = plan();
  assert.deepEqual([p.todo, p.samples.length], [[PRESET], 30]);
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.packs, [`${PRESET}-${LANG}-31-60.ttvpack`]);
  const order = r.ev.map((e) => e.file);
  assert.ok(order.indexOf("catalog-v2.json") < order.indexOf(r.packs[0]) && order.lastIndexOf("catalog-v2.json") > order.indexOf(r.packs[0]), order.join(" "));
  intact(8);
  assert.deepEqual(violations(), []);
});

test("a pack lost on GitHub is put back", () => {
  const lost = `${PRESET}-${LANG}-61-90.ttvpack`;
  unlinkSync(join(store, "releases", `voice-packs-${LANG}`, lost));
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.packs, [lost]);
  intact(8);
  assert.deepEqual(violations(), []);
});
