import test from "node:test";
import assert from "node:assert/strict";
import { redact, addSecret, clearSecrets } from "../src/index.mjs";

test("redaction hides registered secrets, home and Tailscale addresses, and MACs", () => {
  clearSecrets();
  addSecret("FAKE-SERIAL-0000"); addSecret("fake-password");
  const line = "printer FAKE-SERIAL-0000 at 192.168.7.20 via 100.101.1.2 mac aa:bb:cc:dd:ee:ff pw fake-password";
  const out = redact(line);
  for (const leaked of ["FAKE-SERIAL-0000", "192.168.7.20", "100.101.1.2", "aa:bb:cc:dd:ee:ff", "fake-password"]) assert.ok(!out.includes(leaked), leaked);
  assert.match(out, /127\.0\.0\.1|printer \[hidden\]/);
});
test("loopback stays visible", () => { assert.equal(redact("http://127.0.0.1:8080"), "http://127.0.0.1:8080"); });
