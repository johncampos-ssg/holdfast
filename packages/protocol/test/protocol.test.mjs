// Unit tests for the offline parts of the protocol package (zip, .pp1 checks, codes).
import test from "node:test";
import assert from "node:assert/strict";
import { makeZip, readEntry, listEntries, checkPp1Bytes, bottomCheck, previewPng, codeText, ALLOWED } from "../src/index.mjs";
import { safePp1, weakPp1 } from "../../fake-printer/src/fixtures.mjs";

test("zip: what we write we can read back", () => {
  const z = makeZip({ "a.txt": "hello", "dir/b.bin": Buffer.from([1, 2, 3]) });
  assert.deepEqual(listEntries(z).map((e) => e.name), ["a.txt", "dir/b.bin"]);
  assert.equal(readEntry(z, "a.txt").toString(), "hello");
  assert.equal(readEntry(z, "missing"), null);
});
test("pp1: a whole file passes, a cut-off one fails", () => {
  const f = safePp1();
  assert.equal(checkPp1Bytes(f).size, f.length);
  assert.throws(() => checkPp1Bytes(f.subarray(0, f.length - 10)));
  assert.throws(() => checkPp1Bytes(Buffer.from("not a zip at all, just text padding here")));
});
test("bottom check: safe file passes, factory-style file fails with both reasons", () => {
  assert.deepEqual(bottomCheck(safePp1()), []);
  const why = bottomCheck(weakPp1());
  assert.match(why.join(";"), /only 1 bottom layer/);
  assert.match(why.join(";"), /6 mm\/s/);
});
test("preview picture is found", () => { assert.ok(previewPng(safePp1())); });
test("codes have plain words; unknown codes stay a number", () => {
  assert.match(codeText(1301), /Insufficient/);
  assert.equal(codeText(4242), "");
});
test("allowlist never contains a dangerous action", () => {
  for (const bad of ["file/file/deleteLocal", "file/file/deleteUdisk", "ota/ota/start", "axis/axis/move", "releaseFilm/releaseFilm/reset", "print/print/ignore", "print/print/reDetect", "exposure/exposure/start"])
    assert.ok(!ALLOWED.has(bad), bad);
});
