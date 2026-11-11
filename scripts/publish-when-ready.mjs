// Uploads a preset's voice packs as soon as that preset is 100 % finished on
// the voice host PC: all its voices in all languages of the plan, checked, and
// nothing left to improve. Presets that are only partly finished stay back.
//
// The plan runs on the VCP PC, the GitHub login is here: a scheduled task runs
// this every hour. It looks over SSH (host "vcp-pc"), asks
// scripts/build-voice-packs.mjs which packs of the finished presets GitHub
// doesn't have yet, copies only those voices over, builds and uploads them,
// and removes the task when every preset is online. GitHub is the record: a
// run that stopped (restart, sleep) goes on where it was, nothing is uploaded
// twice.
//   node scripts/publish-when-ready.mjs --install      sets up the hourly task
//                                                      (after starting a plan)
//   node scripts/publish-when-ready.mjs                what the task runs
//   node scripts/publish-when-ready.mjs --status       only says what's online
//   node scripts/publish-when-ready.mjs --dry --preset <id>
//                                                      builds one preset's packs,
//                                                      however far it is, no upload
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const dry = process.argv.includes("--dry");
const statusOnly = process.argv.includes("--status");
const forced = process.argv.includes("--preset") ? process.argv[process.argv.indexOf("--preset") + 1] : null;
const work = join(root, ".work", "publish");
// --status has its own folder: a run may be at work in "src"
const src = join(work, statusOnly ? "status" : "src");
mkdirSync(work, { recursive: true });
// Git's OpenSSH: that's the one the firewall of this PC lets out
const SSH = "C:/Program Files/Git/usr/bin/ssh.exe";
const SCP = "C:/Program Files/Git/usr/bin/scp.exe";
const TASK = "TTV-TTS\\Publish voice packs";
const ENGINE_REMOTE = "C:/Users/zcrow/AppData/Roaming/io.github.zcarecrow.ttvtts.proxy/engine";
const REMOTE_TAR = "C:/TTV-dev/packs-src.tar";
const REMOTE_LIST = "C:/TTV-dev/packs-list.txt";
/** What crates/engine/src/quality.rs and plan.rs use. */
const FLAG = 0.75;
const MAX_IMPROVES = 2;

const log = (m) => {
  const line = `${new Date().toISOString().slice(0, 19)} ${m}`;
  console.log(line);
  appendFileSync(join(work, "publish.log"), `${line}\n`);
};
const ssh = (cmd, timeout = 120_000) => execFileSync(SSH, ["vcp-pc", cmd], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] }).trim();
const unixPath = (p) => p.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "/$1");
const scp = (from, to, timeout = 7_200_000) => execFileSync(SCP, ["-q", from, to], { stdio: "inherit", timeout });
const winPath = (p) => p.replaceAll("/", "\\").replace(/\\$/, "");
const taskExists = () => {
  try {
    execFileSync("schtasks", ["/Query", "/TN", TASK], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

if (process.argv.includes("--install")) {
  // nvm for Windows' stable path survives Node updates; else this Node
  const node = [join(process.env.LOCALAPPDATA ?? "", "Author Software", "nvm", ".nodejs", "node.exe")].find((p) => existsSync(p)) ?? process.execPath;
  const vbs = join(work, "run.vbs");
  // waits for the run (True): the task counts as running, so the hourly start skips while one is at work
  writeFileSync(vbs, `' Runs the voice pack upload without a window (scheduled task, see scripts/publish-when-ready.mjs).\r\nSet s = CreateObject("WScript.Shell")\r\ns.CurrentDirectory = "${winPath(root)}"\r\ns.Run "cmd /c """"${winPath(node)}"" scripts\\publish-when-ready.mjs >> .work\\publish\\task.log 2>&1""", 0, True\r\n`);
  execFileSync("schtasks", ["/Create", "/TN", TASK, "/SC", "HOURLY", "/TR", `wscript.exe "${winPath(vbs)}"`, "/F"], { stdio: "inherit" });
  log("hourly task installed");
  process.exit(0);
}

/** VoiceDef::hash: sha256(gender, 0, age, description) → "v" + 12 hex. */
const defHash = (d) => "v" + createHash("sha256").update(Buffer.concat([Buffer.from(d.gender), Buffer.from([0, d.age]), Buffer.from(d.description.trim())])).digest("hex").slice(0, 12);

const entries = (file) => {
  const m = new Map();
  for (const l of readFileSync(file, "utf8").split("\n")) {
    if (!l.trim()) continue;
    const o = JSON.parse(l);
    if (o.op === "add") m.set(o.entry.key, o.entry);
    else m.delete(o.key);
  }
  return m;
};

/** What's still missing for a preset to be 100 % finished. */
function missing(preset, plan, voices, library) {
  const left = { voices: 0, unchecked: 0, odd: 0 };
  for (const lang of plan.request.languages) {
    for (const d of preset.defs) {
      const key = `${defHash(d.def)}:${lang}`;
      const e = voices.get(key);
      if (!e) left.voices++;
      else if (!e.quality) left.unchecked++;
      else if (e.quality.score < FLAG && !e.quality.kept) {
        // only what the plan will still improve (plan.rs): voices in VCP get
        // two rounds, archived ones come back only if they never had one
        const rounds = plan.improves[key] ?? 0;
        if (library.has(key) ? rounds < MAX_IMPROVES : rounds === 0) left.odd++;
      }
    }
  }
  return left;
}

/** Done: the task isn't needed any more. Tried on every run until it's gone. */
function removeTask() {
  if (!taskExists()) return;
  try {
    execFileSync("schtasks", ["/Delete", "/TN", TASK, "/F"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    log("every preset is online: the scheduled task removed itself");
  } catch (e) {
    log(`every preset is online, but the scheduled task couldn't remove itself (next run tries again): ${String(e.stderr || e.message).trim().split("\n")[0]}`);
  }
}

// one run at a time (a manual run beside the task's would pull the voices away under it)
const lock = join(work, "run.lock");
if (!statusOnly) {
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch {
    const pid = Number(readFileSync(lock, "utf8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    // after a restart the number may belong to another program: a lock this old is stale
    if (alive && Date.now() - statSync(lock).mtimeMs < 12 * 3600_000) {
      log(`another run (process ${pid}) is still at work`);
      process.exit(0);
    }
    writeFileSync(lock, String(process.pid));
  }
  process.on("exit", () => {
    try {
      if (readFileSync(lock, "utf8") === String(process.pid)) rmSync(lock);
    } catch {}
  });
}

// what the build script answers; TTV_ONLY: the presets it looks at
const build = (args, only) => execFileSync(process.execPath, [join(root, "scripts", "build-voice-packs.mjs"), ...args], { cwd: root, stdio: "inherit", env: { ...process.env, TTV_FROM: src, TTV_ONLY: only.join(",") } });

try {
  // a small look first: what's finished?
  const meta = join(work, "meta");
  mkdirSync(meta, { recursive: true });
  try {
    for (const f of ["plan.json", "library.jsonl", "archive.jsonl"]) scp(`vcp-pc:${ENGINE_REMOTE}/${f}`, unixPath(join(meta, f)), 300_000);
  } catch (e) {
    // the VCP PC is off or asleep, or there's no plan: next hour
    log(`nothing to read from the VCP PC: ${String(e.message).split("\n")[0]}`);
    process.exit(0);
  }
  const plan = JSON.parse(readFileSync(join(meta, "plan.json"), "utf8"));
  const library = entries(join(meta, "library.jsonl"));
  const voices = new Map([...entries(join(meta, "archive.jsonl")), ...library]);
  const report = plan.request.presets.map((p) => ({ id: p.id, left: missing(p, plan, voices, library) }));
  const finished = report.filter((r) => !r.left.voices && !r.left.unchecked && !r.left.odd).map((r) => r.id);
  const want = forced ? [forced] : finished;

  // which packs of these presets GitHub doesn't have yet (needs no voices)
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  for (const f of ["library.jsonl", "archive.jsonl"]) writeFileSync(join(src, f), readFileSync(join(meta, f)));
  let todo = [];
  let samples = [];
  if (want.length) {
    const planFile = join(src, "build-plan.json");
    build(["--plan", planFile], want);
    ({ todo, samples } = JSON.parse(readFileSync(planFile, "utf8")));
  }
  const isOnline = (id) => finished.includes(id) && !todo.includes(id);
  if (statusOnly) {
    for (const r of report) console.log(`${r.id.padEnd(22)} ${isOnline(r.id) ? "online" : finished.includes(r.id) ? "finished, not online yet" : `${r.left.voices} voices missing, ${r.left.unchecked} unchecked, ${r.left.odd} to improve`}`);
    rmSync(src, { recursive: true, force: true });
    process.exit(0);
  }
  if (!todo.length && !forced) {
    rmSync(src, { recursive: true, force: true });
    log(finished.length ? `${finished.length} of ${report.length} presets finished, all of them online` : `none of the ${report.length} presets is finished yet`);
    if (finished.length === report.length) removeTask();
    process.exit(0);
  }

  log(`not online yet: ${todo.join(", ") || "-"}; copying ${samples.length} voices`);
  if (samples.length) {
    const local = join(work, "list.txt");
    writeFileSync(local, `${samples.join("\n")}\n`);
    scp(unixPath(local), `vcp-pc:${REMOTE_LIST}`, 120_000);
    ssh(`icacls ${REMOTE_LIST} /reset /Q | Out-Null; tar.exe -cf ${REMOTE_TAR} -C $(Join-Path $env:APPDATA "io.github.zcarecrow.ttvtts.proxy\\engine") -T ${REMOTE_LIST}; icacls ${REMOTE_TAR} /reset /Q | Out-Null`, 3_600_000);
    scp(`vcp-pc:${REMOTE_TAR}`, unixPath(join(work, "src.tar")));
    ssh(`Remove-Item ${REMOTE_TAR}, ${REMOTE_LIST} -Force`);
    execFileSync("tar", ["-xf", "src.tar", "-C", "src"], { cwd: work, stdio: "inherit", timeout: 3_600_000 });
    rmSync(join(work, "src.tar"), { force: true });
  }

  log("building and uploading the packs");
  build(dry ? ["--dry"] : [], want);
  rmSync(src, { recursive: true, force: true });
  if (dry) {
    log("dry run finished: nothing uploaded");
    process.exit(0);
  }
  rmSync(join(root, ".work", "voice-packs"), { recursive: true, force: true });
  log(`online: ${want.join(", ")} (${finished.length} of ${report.length} presets)`);
  if (finished.length === report.length) removeTask();
} catch (e) {
  // the next run goes on where this one stopped
  log(`stopped: ${String(e.message).split("\n")[0]}`);
  process.exit(1);
}
