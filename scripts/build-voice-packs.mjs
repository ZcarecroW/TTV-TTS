// Builds the ready-made voice packs from a proxy's library (and its archive)
// and publishes them: the first ones on the GitHub release "voice-packs",
// newer ones on one release per language ("voice-packs-de", … – a release
// holds at most 1000 files). "voice-packs" carries catalog-v2.json (all packs
// and their releases, TTV-TTS 2.1+) and catalog.json (only its own, 2.0).
//   TTV_PROXY=192.168.178.25:8110 TTV_TOKEN=<key or device token> node scripts/build-voice-packs.mjs [--dry]
//   TTV_VIA_APP=1 node scripts/build-voice-packs.mjs [--dry]
//   TTV_FROM=<folder> node scripts/build-voice-packs.mjs [--dry | --plan <file>]
// One pack per built-in preset, language and complete slice of 30 voices
// (1–30, 31–60, …). Needs TTV-TTS Proxy 2.0.0-alpha.10+ (pack export) and gh.
// The proxy's certificate is self-signed: run with NODE_TLS_REJECT_UNAUTHORIZED=0
// on the LAN, or pin it. TTV_VIA_APP=1 goes through a running development
// build of the app instead (remote debugging on :9333, `debug_proxy_fetch`),
// with its pairing – no key or token needed here. TTV_FROM reads a copy of an
// engine's folder (library.jsonl, archive.jsonl, samples/) and needs neither a
// proxy nor VCP: see scripts/publish-when-ready.mjs. TTV_ONLY=<id,id> builds
// only these presets; what's online of the others stays as it is.
//
// GitHub is the record of what's done: a pack is online when the catalog
// lists it with the signature of its voices and GitHub has its file with the
// catalog's checksum. Those packs aren't built or uploaded again, and a pack
// is the same bytes whenever its voices are (crates/engine/src/pack.rs), so a
// run that stopped (restart, sleep, network) goes on where it was.
// The app never sees a broken entry: the catalog is published after each
// preset and lists only files GitHub has as listed; a listed file is replaced
// only after a catalog without it is online.
//   --plan <file>  (TTV_FROM) writes what a run would have to build – the
//                  samples it needs and the presets not online yet – and stops;
//                  needs no samples
// For tests: TTV_GH (JSON command line instead of "gh"), TTV_OUT (folder for
// the packs), TTV_UPLOAD_PAUSE_MS, TTV_UPLOAD_TRIES.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const viaApp = process.env.TTV_VIA_APP === "1";
const fromDir = process.env.TTV_FROM;
const onlyPresets = process.env.TTV_ONLY?.split(",").filter(Boolean);
const proxy = process.env.TTV_PROXY;
const token = process.env.TTV_TOKEN;
if (!viaApp && !fromDir && (!proxy || !token)) throw new Error("set TTV_PROXY and TTV_TOKEN, TTV_VIA_APP=1 or TTV_FROM");
const dry = process.argv.includes("--dry");
const planOut = process.argv.includes("--plan") ? process.argv[process.argv.indexOf("--plan") + 1] : null;
if (planOut && !fromDir) throw new Error("--plan needs TTV_FROM");
const repo = "ZcarecroW/TTV-TTS";
const TAG = "voice-packs";
/** Packs go to one release per language (GitHub allows 1000 files per
 * release); the first ones stay on "voice-packs", where TTV-TTS 2.0 finds them. */
const tagFor = (lang) => `voice-packs-${lang}`;
const SLICE = 30;
const GH = process.env.TTV_GH ? JSON.parse(process.env.TTV_GH) : ["gh"];
const out = process.env.TTV_OUT ?? join(root, ".work", "voice-packs");
/** GitHub allows about 500 uploads an hour. */
const PAUSE = Number(process.env.TTV_UPLOAD_PAUSE_MS ?? 7500);
const TRIES = Number(process.env.TTV_UPLOAD_TRIES ?? 7);
mkdirSync(out, { recursive: true });

const ORDER = ["cinematic", "everyday-neighbors", "fantasy-tavern", "starship-crew", "noir-city", "saturday-cartoons", "high-seas", "royal-court", "midnight-horror", "arena-casters", "on-air", "wild-planet", "storytime", "frontier-west", "neon-streets", "olympus", "capes-and-masks", "grand-stage", "quest-givers", "calm-and-cozy"];
const H = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
let api = (path, init) => fetch(`https://${proxy}/ttv/v1${path}`, { headers: H, ...init });
if (viaApp) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => /localhost:1440|tauri\.localhost/.test(p.url()));
  process.on("exit", () => browser.close().catch(() => {}));
  // a Response-like answer from the app's passthrough
  api = async (path, init = {}) => {
    const a = await page.evaluate(([m, p, b]) => window.__TAURI_INTERNALS__.invoke("debug_proxy_fetch", { method: m, path: p, body: b }), [init.method ?? "GET", `/ttv/v1${path}`, init.body ?? null]);
    const bytes = Buffer.from(a.body, "base64");
    return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => JSON.parse(bytes.toString("utf8")), text: async () => bytes.toString("utf8"), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
  };
}

if (fromDir) {
  const entries = (file) => {
    const m = new Map();
    for (const l of readFileSync(join(fromDir, file), "utf8").split("\n")) {
      if (!l.trim()) continue;
      const o = JSON.parse(l);
      if (o.op === "add") m.set(o.entry.key, o.entry);
      else m.delete(o.key);
    }
    return { entries: [...m.values()] };
  };
  const version = /^version = "(.+)"/m.exec(readFileSync(join(root, "Cargo.toml"), "utf8"))[1];
  const answers = { "/library": () => entries("library.jsonl"), "/library/archived": () => entries("archive.jsonl"), "/info": () => ({ version }) };
  api = async (path) => ({ ok: true, json: async () => answers[path]() });
}

/** VoiceDef::hash: sha256(gender, 0, age, description) → "v" + 12 hex. */
const defHash = (d) => "v" + createHash("sha256").update(Buffer.concat([Buffer.from(d.gender), Buffer.from([0, d.age]), Buffer.from(d.description.trim())])).digest("hex").slice(0, 12);

function preset(id) {
  const text = readFileSync(join(root, "apps/app/src-tauri/presets", `${id}.txt`), "utf8");
  const lines = text.split(/\r?\n/);
  const name = (lines.find((l) => l.startsWith("name:")) || "").slice(5).trim();
  const defs = lines.slice(lines.indexOf("---") + 1).filter((l) => l.includes("|")).map((l) => {
    const [n, g, age, description] = l.split("|").map((s) => s.trim());
    return { name: n, gender: g, age: Number(age), description };
  });
  return { id, name, text, defs };
}

const gh = (...args) => execFileSync(GH[0], [...GH.slice(1), ...args], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 64 << 20 });
/** A release's files and their checksums ("sha256:…"); null: no such release.
 * The asset list is paged: a release object alone may not list every file. */
const assets = (tag) => {
  let id;
  try {
    id = JSON.parse(gh("api", `repos/${repo}/releases/tags/${tag}`)).id;
  } catch {
    return null;
  }
  const m = new Map();
  for (const l of gh("api", "--paginate", `repos/${repo}/releases/${id}/assets?per_page=100`, "--jq", ".[] | [.name, .digest] | @tsv").split("\n")) {
    const [name, digest] = l.split("\t");
    if (name) m.set(name, digest?.trim());
  }
  return m;
};
/** What GitHub has, per release (null: release missing). */
const online = new Map();
const remote = (tag) => {
  if (!online.has(tag)) online.set(tag, assets(tag));
  return online.get(tag) ?? new Map();
};
/** GitHub has this pack's file with its checksum. */
const there = (p) => remote(p.tag).get(p.file) === `sha256:${p.sha256}`;

// computed voices: in VCP (library) and the ones that only live in the
// engine's archive (ready-made packs, proxy 2.1.0+)
const lib = await (await api("/library")).json();
const archived = await api("/library/archived").then((r) => (r.ok ? r.json() : { entries: [] }), () => ({ entries: [] }));
lib.entries.push(...archived.entries);
const byKey = new Map(lib.entries.map((e) => [e.key, e]));
console.log(`${lib.entries.length} computed voices (${archived.entries.length} archived)`);
const app = (await (await api("/info")).json()).version;
const legacy = remote(TAG);
/** What the published catalogs say about each pack. A catalog GitHub lists
 * must be read: guessing "nothing online" would build and upload everything. */
const previous = new Map();
let listedBefore = [];
for (const name of ["catalog.json", "catalog-v2.json"]) {
  if (!legacy.has(name)) continue;
  const c = JSON.parse(gh("release", "download", TAG, "-R", repo, "-p", name, "-O", "-"));
  for (const e of c.packs) previous.set(e.file, { ...e, tag: e.tag ?? TAG });
  if (name === "catalog-v2.json") listedBefore = c.packs.map((e) => ({ ...e, tag: e.tag ?? TAG }));
}
/** What a slice's voices are: changes when one is designed again or improved. */
const signature = (keys) =>
  createHash("sha256")
    .update(JSON.stringify(keys.map((k) => { const e = byKey.get(k); return [k, e.voice_id, e.gain, e.level, e.duration, e.quality?.score ?? null]; })))
    .digest("hex")
    .slice(0, 16);
const packs = [];
/** TTV_FROM: packs to build in one go. */
const waiting = [];
let reused = 0;
for (const id of ORDER) {
  if (onlyPresets && !onlyPresets.includes(id)) {
    // not built now: what's online of it stays listed (a broken file can't be fixed without its voices)
    for (const e of previous.values()) {
      if (e.preset === id && there(e)) {
        packs.push(e);
        reused++;
      }
    }
    continue;
  }
  const p = preset(id);
  const langs = [...new Set(lib.entries.map((e) => e.lang))].sort();
  for (const lang of langs) {
    for (let from = 0; from + SLICE <= p.defs.length; from += SLICE) {
      const slice = p.defs.slice(from, from + SLICE);
      const keys = slice.map((d) => `${defHash(d)}:${lang}`);
      // a voice that failed only holds back its own slice
      if (!keys.every((k) => byKey.has(k))) continue;
      const file = `${id}-${lang}-${from + 1}-${from + SLICE}.ttvpack`;
      const sig = signature(keys);
      const old = previous.get(file);
      // online with these voices (packs from before signatures: as published)
      if (old && (!old.sig || old.sig === sig) && there(old)) {
        packs.push({ ...old, sig });
        reused++;
        continue;
      }
      const body = {
        title: `${p.name} – voices ${from + 1}–${from + SLICE} (${lang})`,
        presets: [{ id, name: p.name, builtin: true, text: p.text }],
        voices: slice.map((d, i) => ({ key: `${defHash(d)}:${lang}`, preset_id: id, index: from + i, name: d.name, description: d.description })),
      };
      if (fromDir) {
        waiting.push({ file, request: body, pack: { file, preset: id, lang, from: from + 1, to: from + SLICE, voices: SLICE, sig } });
        continue;
      }
      const t = Date.now();
      const r = await api("/packs/export", { method: "POST", body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`${file}: ${r.status} ${await r.text()}`);
      const bytes = Buffer.from(await r.arrayBuffer());
      writeFileSync(join(out, file), bytes);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      packs.push({ file, preset: id, lang, from: from + 1, to: from + SLICE, voices: SLICE, bytes: bytes.length, sha256, sig });
      console.log(`${file}: ${(bytes.length / 1048576).toFixed(1)} MB in ${((Date.now() - t) / 1000).toFixed(1)} s`);
    }
  }
}
if (planOut) {
  const samples = waiting.flatMap((w) => w.request.voices.map((v) => `samples/${v.key.replace(":", "_")}.flac`));
  const todo = [...new Set(waiting.map((w) => w.pack.preset))];
  writeFileSync(planOut, JSON.stringify({ todo, samples, online: reused }));
  console.log(`${waiting.length} packs to build (${samples.length} voices), ${reused} online already`);
  process.exit(0);
}
if (waiting.length) {
  const requests = join(out, "requests.json");
  writeFileSync(requests, JSON.stringify(waiting.map(({ file, request }) => ({ file, request }))));
  execFileSync("cargo", ["run", "--release", "-q", "-p", "ttv-engine", "--example", "export_packs", "--", fromDir, requests, out, app], { cwd: root, stdio: "inherit" });
  for (const w of waiting) {
    const bytes = readFileSync(join(out, w.file));
    packs.push({ ...w.pack, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
}
console.log(`${packs.length - reused} packs built, ${reused} online already`);
for (const p of packs) p.tag ??= legacy.has(p.file) ? TAG : tagFor(p.lang);
const updated = new Date().toISOString().slice(0, 10);
const writeCatalogs = (list) => {
  writeFileSync(join(out, "catalog-v2.json"), JSON.stringify({ version: 2, updated, app, packs: list }, null, 1));
  // TTV-TTS 2.0 reads catalog.json and downloads from "voice-packs" only
  writeFileSync(join(out, "catalog.json"), JSON.stringify({ version: 1, updated, app, packs: list.filter((p) => p.tag === TAG).map(({ tag, ...p }) => p) }, null, 1));
};
const total = packs.reduce((n, p) => n + p.bytes, 0);
console.log(`${packs.length} packs, ${packs.reduce((n, p) => n + p.voices, 0)} voices, ${(total / 1048576).toFixed(0)} MB`);
if (dry) {
  writeCatalogs(packs);
  console.log(`dry run: ${packs.filter((p) => !there(p)).length} packs would be uploaded`);
  process.exit(0);
}

/** A release to upload to (made when it's missing). */
const release = (tag) => {
  if (!online.get(tag)) {
    online.set(tag, assets(tag));
    if (!online.get(tag)) {
      const lang = tag.slice(TAG.length + 1);
      if (tag === TAG) gh("release", "create", TAG, "-R", repo, "--prerelease", "--title", "Ready-made voices", "--notes", "Voice packs for the built-in presets, made with Voice Creator Pro and checked by TTV-TTS's quality check. TTV-TTS downloads them from here and from the releases voice-packs-<language>; you can also import a .ttvpack by hand.");
      else gh("release", "create", tag, "-R", repo, "--prerelease", "--title", `Ready-made voices (${lang})`, "--notes", `Voice packs of the built-in presets in the language "${lang}", made with Voice Creator Pro and checked by TTV-TTS's quality check. TTV-TTS downloads them (Presets → Ready-made voices); you can also import a .ttvpack by hand. The list of all packs is on the release "voice-packs".`);
      online.set(tag, new Map());
    }
  }
  return online.get(tag);
};
const sleep = (ms) => ms > 0 && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Waits and tries again when GitHub says no (rate limit, network). */
const upload = (...args) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return gh("release", "upload", ...args);
    } catch (e) {
      if (attempt + 1 >= TRIES) throw e;
      const minutes = 2 ** attempt;
      console.log(`upload failed (${String(e.message).split("\n")[0]}), trying again in ${minutes} min`);
      sleep(minutes * 60_000);
    }
  }
};
const uploadPack = (p) => {
  if (!existsSync(join(out, p.file))) throw new Error(`${p.file} isn't on GitHub as listed and wasn't built now: the next run builds it`);
  const files = release(p.tag);
  upload(p.tag, "-R", repo, "--clobber", join(out, p.file));
  files.set(p.file, `sha256:${p.sha256}`);
  sleep(PAUSE);
};

/** What the app may see: each pack whose file GitHub has as built, else what
 * was listed of it before, as long as that file is still the same. */
const live = (skip = new Set()) =>
  packs.flatMap((p) => {
    if (skip.has(p.file)) return [];
    if (there(p)) return [p];
    const o = previous.get(p.file);
    return o && there(o) ? [o] : [];
  });
const canon = (list) => list.map((p) => [p.tag ?? TAG, p.file, p.sha256, p.sig ?? "", p.bytes].join("|")).sort().join("\n");
let listed = canon(listedBefore);
let catalogs = 0;
const publish = (list) => {
  if (canon(list) === listed) return;
  writeCatalogs(list);
  release(TAG);
  // one at a time, the one TTV-TTS 2.1+ reads first (gh may upload several at once, in any order)
  upload(TAG, "-R", repo, "--clobber", join(out, "catalog-v2.json"));
  upload(TAG, "-R", repo, "--clobber", join(out, "catalog.json"));
  listed = canon(list);
  catalogs++;
};

let uploaded = 0;
for (const id of ORDER) {
  const group = packs.filter((p) => p.preset === id && !there(p));
  if (!group.length) continue;
  // the catalog lets go of the files about to be replaced first
  publish(live(new Set(group.map((p) => p.file))));
  for (const p of group) uploadPack(p);
  uploaded += group.length;
  // this preset is online for the app
  publish(live());
  console.log(`${id}: ${group.length} packs uploaded (${uploaded} in this run)`);
}
// a fresh look at GitHub, not what the uploads said: every pack as built?
for (let round = 0; ; round++) {
  for (const tag of new Set(packs.map((p) => p.tag))) online.set(tag, assets(tag));
  const wrong = packs.filter((p) => !there(p));
  if (!wrong.length) break;
  if (round >= 2) throw new Error(`GitHub doesn't have ${wrong.length} packs as built (${wrong.slice(0, 5).map((p) => p.file).join(", ")})`);
  console.log(`${wrong.length} packs aren't on GitHub as built: uploading them again`);
  publish(live(new Set(wrong.map((p) => p.file))));
  for (const p of wrong) uploadPack(p);
  uploaded += wrong.length;
}
publish(packs);
// and the catalogs the app downloads list exactly these packs
for (const [name, want] of [["catalog-v2.json", packs], ["catalog.json", packs.filter((p) => p.tag === TAG)]]) {
  const got = JSON.parse(gh("release", "download", TAG, "-R", repo, "-p", name, "-O", "-")).packs;
  if (canon(got) !== canon(want)) throw new Error(`${name} on GitHub doesn't list the packs as built`);
}
writeCatalogs(packs);
console.log(`${uploaded} packs uploaded, ${packs.length - uploaded} unchanged; ${catalogs} catalog updates; checked: GitHub has all ${packs.length} packs as listed`);
// the debugging connection to the app (TTV_VIA_APP) would keep Node running
process.exit(0);
