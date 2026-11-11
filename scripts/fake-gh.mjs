// A stand-in for the GitHub CLI, for scripts/voice-packs.test.mjs: releases are
// folders in <store>. After every uploaded file it checks what the app relies
// on – each catalog entry's file is there with the listed checksum – and
// writes what isn't to <store>/violations.jsonl. <store>/config.json
// {"failAfterPacks": n} makes pack uploads fail after n (a restart).
//   node scripts/fake-gh.mjs <store> <gh arguments…>
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";

const [store, ...args] = process.argv.slice(2);
const rel = join(store, "releases");
mkdirSync(rel, { recursive: true });
const idsFile = join(store, "ids.json");
const ids = existsSync(idsFile) ? JSON.parse(readFileSync(idsFile, "utf8")) : {};
const configFile = join(store, "config.json");
const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};
const eventsFile = join(store, "events.jsonl");
const events = () => (existsSync(eventsFile) ? readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const fail = (m) => {
  process.stderr.write(`gh: ${m}\n`);
  process.exit(1);
};
const opt = (name) => args[args.indexOf(name) + 1];

/** Every entry of both catalogs: its file is there with its checksum. */
function check(after) {
  for (const [name, tagOf] of [["catalog-v2.json", (p) => p.tag ?? "voice-packs"], ["catalog.json", () => "voice-packs"]]) {
    const f = join(rel, "voice-packs", name);
    if (!existsSync(f)) continue;
    for (const p of JSON.parse(readFileSync(f, "utf8")).packs) {
      const file = join(rel, tagOf(p), p.file);
      if (!existsSync(file) || sha(file) !== p.sha256) appendFileSync(join(store, "violations.jsonl"), `${JSON.stringify({ after, catalog: name, file: p.file })}\n`);
    }
  }
}

const [cmd, sub] = args;
if (cmd === "api") {
  const path = args.find((a) => a.startsWith("repos/"));
  let m;
  if ((m = /releases\/tags\/(.+)$/.exec(path))) {
    if (!existsSync(join(rel, m[1]))) fail("Not Found (HTTP 404)");
    writeSync(1, JSON.stringify({ id: ids[m[1]], tag_name: m[1] }));
  } else if ((m = /releases\/(\d+)\/assets/.exec(path))) {
    const tag = Object.keys(ids).find((t) => String(ids[t]) === m[1]);
    // what `--jq '.[] | [.name, .digest] | @tsv'` gives
    for (const n of readdirSync(join(rel, tag))) writeSync(1, `${n}\tsha256:${sha(join(rel, tag, n))}\n`);
  } else fail(`fake gh: unknown api call ${path}`);
} else if (cmd === "release" && sub === "create") {
  mkdirSync(join(rel, args[2]), { recursive: true });
  ids[args[2]] = Object.keys(ids).length + 1;
  writeFileSync(idsFile, JSON.stringify(ids));
  appendFileSync(eventsFile, `${JSON.stringify({ op: "create", tag: args[2] })}\n`);
} else if (cmd === "release" && sub === "download") {
  const f = join(rel, args[2], opt("-p"));
  if (!existsSync(f)) fail("no assets match the file pattern");
  writeSync(1, readFileSync(f));
} else if (cmd === "release" && sub === "upload") {
  const tag = args[2];
  if (!existsSync(join(rel, tag))) fail("release not found");
  const files = [];
  for (let i = 3; i < args.length; i++) {
    if (args[i] === "-R") i++;
    else if (!args[i].startsWith("--")) files.push(args[i]);
  }
  for (const f of files) {
    if (f.endsWith(".ttvpack") && config.failAfterPacks !== undefined && events().filter((e) => e.op === "upload" && e.file.endsWith(".ttvpack")).length >= config.failAfterPacks) fail("HTTP 502: Bad Gateway (fake restart)");
    copyFileSync(f, join(rel, tag, basename(f)));
    appendFileSync(eventsFile, `${JSON.stringify({ op: "upload", tag, file: basename(f) })}\n`);
    check(basename(f));
  }
} else fail(`fake gh: unknown command ${args.join(" ")}`);
