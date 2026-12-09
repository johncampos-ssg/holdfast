// The 24 safety tests carried over from the original command-line tool, now against packages/fake-printer and
// the direct CLI (packages/protocol/bin/direct.mjs). No real printer is ever contacted.
// `start` was proven here first: refusals send nothing, a good start sends exactly one message with the right
// fields, and every bad reply is caught.
//
//   node packages/fake-printer/test/direct-cli.test.mjs     (needs openssl for a throwaway TLS certificate)

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakePrinter, safePp1, weakPp1 } from "../src/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI = path.join(ROOT, "packages/protocol/bin/direct.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "holdfast-test-"));
const SAMPLE = path.join(TMP, "sample.pp1");
fs.writeFileSync(SAMPLE, safePp1());
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");

const fake = await startFakePrinter({ camera: false });
const { printer, reset } = fake;
const STATE = path.join(TMP, "state");
fs.mkdirSync(STATE, { recursive: true });
fs.writeFileSync(path.join(STATE, "printer.json"), JSON.stringify({ ip: "127.0.0.1", modelId: 131 }));

// The P1 Max's real sequence, with our sent options echoed back (or changed, to test the check).
const goodStart = (echo = (d) => d.task_settings) => (data) => [
  [100, "print", { type: "print", action: "start", state: "copying", data: { taskid: "-1", progress: 50 } }],
  [300, "print", { type: "print", action: "start", state: "printing", code: 200, data: { taskid: "-1", filename: data.filename, curr_layer: 0, total_layers: 697, task_settings: echo(data) } }],
  [400, "print", { type: "print", action: "autoOperation", state: "monitoring", code: 0, data: { checkStatus: [{ name: "resin", status: 1 }] } }],
  [900, "print", { type: "print", action: "update", state: "printing", code: 200, data: { taskid: "0", filename: data.filename, curr_layer: 1, total_layers: 697 } }],
];

function run(...args) {
  return new Promise((res) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, HOLDFAST_STATE_DIR: STATE, HOLDFAST_PRINTER_HTTP_PORT: String(fake.ports.http), HOLDFAST_START_WATCH_MS: "4000" } });
    let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => res({ code, out }));
  });
}
let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`ok    ${name}`); }
  catch (e) { fail++; console.log(`FAIL  ${name}\n      ${e.message.split("\n").join("\n      ")}`); }
}
const expect = (cond, msg, r) => { if (!cond) throw new Error(`${msg}${r ? `\n--- exit ${r.code} ---\n${r.out.trim()}` : ""}`); };
const starts = () => printer.published.filter((x) => x.type === "print" && x.action === "start");

await test("status works", async () => { reset(); const r = await run("status"); expect(r.code === 0 && /printer: free/.test(r.out), "status failed", r); });

await test("upload: good file arrives intact, with a good receipt", async () => {
  reset(); printer.files.clear();
  const r = await run("upload", SAMPLE, "--as", "coupon-a.pp1");
  expect(r.code === 0 && /upload confirmed/.test(r.out), "upload not confirmed", r);
  expect(md5(printer.files.get("coupon-a.pp1")) === md5(fs.readFileSync(SAMPLE)), "bytes differ on the fake printer");
  const rc = JSON.parse(fs.readFileSync(path.join(STATE, "uploads.json"), "utf8"))["coupon-a.pp1"];
  expect(rc?.good === true, "receipt not good");
});
await test("upload: same name again is refused before any POST", async () => {
  reset(); const r = await run("upload", SAMPLE, "--as", "coupon-a.pp1");
  expect(r.code !== 0 && /already on the printer/.test(r.out) && printer.posts === 0, "duplicate not refused", r);
});
await test("upload: a failing file list never counts as 'empty' (no POST)", async () => {
  reset({ listFails: true }); const r = await run("upload", SAMPLE, "--as", "coupon-b.pp1");
  expect(r.code !== 0 && printer.posts === 0, "upload went ahead on a failed list", r);
});
await test("upload: a cut-off file is refused locally", async () => {
  reset(); const cut = path.join(TMP, "cut.pp1"); fs.writeFileSync(cut, fs.readFileSync(SAMPLE).subarray(0, 300000));
  const r = await run("upload", cut, "--as", "cut.pp1");
  expect(r.code !== 0 && printer.posts === 0, "cut file was sent", r);
});

await test("start: without --confirmed sends nothing", async () => {
  reset({ onStart: goodStart() }); const r = await run("start", "coupon-a.pp1", "--local");
  expect(r.code !== 0 && starts().length === 0, "start went out without --confirmed", r);
});
await test("start: a typo'd flag sends nothing", async () => {
  reset({ onStart: goodStart() }); const r = await run("start", "coupon-a.pp1", "--local", "--confimed");
  expect(r.code === 2 && starts().length === 0, "typo not refused", r);
});
await test("start: a file with no upload receipt is refused", async () => {
  reset({ onStart: goodStart() }); printer.files.set("someone-else.pp1", Buffer.alloc(10));
  const r = await run("start", "someone-else.pp1", "--local", "--confirmed");
  expect(r.code !== 0 && /no confirmed upload receipt/.test(r.out) && starts().length === 0, "started an unreceipted file", r);
  printer.files.delete("someone-else.pp1");
});
await test("start: a busy printer is refused", async () => {
  reset({ state: "busy", onStart: goodStart() }); const r = await run("start", "coupon-a.pp1", "--local", "--confirmed");
  expect(r.code !== 0 && starts().length === 0, "started on a busy printer", r);
});
await test("start: a missing part (no build plate) is refused", async () => {
  reset({ parts: { tension_sensor: 1, screen: 1, print_platform: 0, resin_tank: 1 }, onStart: goodStart() });
  const r = await run("start", "coupon-a.pp1", "--local", "--confirmed");
  expect(r.code !== 0 && /print_platform/.test(r.out) && starts().length === 0, "started with a part missing", r);
});
await test("start: good local start sends ONE message with the right fields and reaches layer 1", async () => {
  reset({ onStart: goodStart() }); const r = await run("start", "coupon-a.pp1", "--local", "--confirmed");
  expect(r.code === 0 && /layer 1/.test(r.out), "good start not reported", r);
  expect(starts().length === 1, `sent ${starts().length} start messages`);
  const d = starts()[0].data, ts = d.task_settings;
  expect(d.taskid === "-1" && d.filetype === 1 && d.filepath === "/" && d.filename === "coupon-a.pp1" && d.filesize === fs.statSync(SAMPLE).size, `wrong fields: ${JSON.stringify(d)}`);
  expect(ts.dynamicRelease === 0 && ts.offLightCompensation === 0 && ts.failDetection === 1 && ts.resinHeat === 1 && ts.camera_timelapse === 1, `wrong options: ${JSON.stringify(ts)}`);
  expect(ts.autoTop === 1 && ts.platformOffsetComp === 0 && !("smartSpeed" in ts) && !("FileVerification" in ts), `wrong printer-owned options: ${JSON.stringify(ts)}`);
});
await test("start --smart: asks for Intelligent Release and Off Compensation ON, everything else as before", async () => {
  reset({ onStart: goodStart() }); const r = await run("start", "coupon-a.pp1", "--local", "--confirmed", "--smart");
  expect(r.code === 0 && /layer 1/.test(r.out) && starts().length === 1, "smart start not reported", r);
  const ts = starts()[0].data.task_settings;
  expect(ts.dynamicRelease === 1 && ts.offLightCompensation === 1 && ts.failDetection === 1 && ts.platformOffsetComp === 0, `wrong options: ${JSON.stringify(ts)}`);
});
await test("start --smart --minimal is refused", async () => {
  reset({ onStart: goodStart() }); const r = await run("start", "coupon-a.pp1", "--local", "--confirmed", "--smart", "--minimal");
  expect(r.code !== 0 && starts().length === 0, "combo not refused", r);
});
await test("start: a file with a weak bottom (factory TEST style) is refused before connecting", async () => {
  const weak = path.join(TMP, "weak.pp1"); fs.writeFileSync(weak, weakPp1());
  reset(); expect((await run("upload", weak, "--as", "weak.pp1")).code === 0, "weak upload failed");
  reset({ onStart: goodStart() }); const r = await run("start", "weak.pp1", "--local", "--confirmed");
  expect(r.code !== 0 && /only 1 bottom layer/.test(r.out) && /6 mm\/s/.test(r.out) && starts().length === 0, "weak bottom not refused", r);
  reset({ onStart: goodStart() }); const r2 = await run("start", "weak.pp1", "--local", "--confirmed", "--weak-bottom-ok");
  expect(r2.code === 0 && /WARNING/.test(r2.out) && starts().length === 1, "override did not start", r2);
});
await test("start: USB start uses filetype 2", async () => {
  reset({ onStart: goodStart() }); const r = await run("start", "TEST.pp1", "--usb", "--confirmed");
  expect(r.code === 0 && starts().length === 1 && starts()[0].data.filetype === 2, "USB start wrong", r);
});
await test("start: printer keeps Intelligent release ON -> loud failure, nothing resent", async () => {
  reset({ onStart: goodStart((d) => ({ ...d.task_settings, dynamicRelease: 1 })) });
  const r = await run("start", "coupon-a.pp1", "--local", "--confirmed");
  expect(r.code !== 0 && /dynamicRelease/.test(r.out) && /[Pp]ause now/.test(r.out) && starts().length === 1, "ignored setting not caught", r);
});
await test("start: --minimal still checks the must-off options", async () => {
  reset({ onStart: goodStart(() => ({ offLightCompensation: 1, dynamicRelease: 0 })) });
  const r = await run("start", "coupon-a.pp1", "--local", "--confirmed", "--minimal");
  expect(r.code !== 0 && /offLightCompensation/.test(r.out), "--minimal blind spot", r);
});
await test("start: empty vat (1301) is caught with its plain-English meaning", async () => {
  reset({ onStart: (data) => [
    [100, "print", { type: "print", action: "start", state: "printing", code: 200, data: { taskid: "-1", filename: data.filename, task_settings: data.task_settings } }],
    [600, "print", { type: "print", action: "start", state: "waiting", code: 1301, data: { taskid: "0" } }]] });
  const r = await run("start", "coupon-a.pp1", "--local", "--confirmed");
  expect(r.code !== 0 && /1301/.test(r.out) && /[Ii]nsufficient/.test(r.out), "1301 not caught", r);
});
await test("start: stopped on the touchscreen (status back to free) is caught", async () => {
  reset({ onStart: (data) => { setTimeout(() => (printer.state = "free"), 50); return [
    [100, "print", { type: "print", action: "start", state: "copying", data: { taskid: "-1", progress: 10 } }],
    [700, "status", { type: "status", action: "workReport", state: "free", code: 200 }]]; } });
  const r = await run("start", "coupon-a.pp1", "--local", "--confirmed");
  expect(r.code !== 0 && /back to free/.test(r.out), "touchscreen stop not caught", r);
});
await test("start: total silence ends as a failure, not a success", async () => {
  reset({ onStart: () => [] }); const r = await run("start", "coupon-a.pp1", "--local", "--confirmed");
  expect(r.code !== 0 && /No 'printing' report/.test(r.out) && starts().length === 1, "silence treated as success", r);
});

await test("stop: the printer's real 'stoped / 601' answer counts as success", async () => {
  reset({ state: "busy" }); const r = await run("stop", "--confirmed");
  expect(r.code === 0 && /stoped/.test(r.out), "good stop reported as failure", r);
  const s = printer.published.find((x) => x.action === "stop"); expect(s?.data?.taskid === "0", `stop sent no taskid: ${JSON.stringify(s)}`);
});
await test("pause: works and carries the task id", async () => {
  reset({ state: "busy" }); const r = await run("pause");
  expect(r.code === 0 && printer.published.find((x) => x.action === "pause")?.data?.taskid === "0", "pause failed", r);
});
await test("lock: a junk lock file ('0') doesn't block pause", async () => {
  reset({ state: "busy" }); fs.writeFileSync(path.join(STATE, "holdfast.lock"), "0");
  const r = await run("pause"); expect(r.code === 0, "junk lock blocked pause", r);
});
await test("lock: a live process's lock is respected", async () => {
  reset(); fs.writeFileSync(path.join(STATE, "holdfast.lock"), String(process.pid));
  const r = await run("status"); fs.rmSync(path.join(STATE, "holdfast.lock"), { force: true });
  expect(r.code !== 0 && /Another holdfast command/.test(r.out), "live lock ignored", r);
});

await fake.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
