import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { shQuote, argvToCommand, fingerprintOf } from "../src/providers/kvm/sshExec.js";

// Run the quoted command through a real POSIX shell and get back what each
// argument arrived as: the quoting must survive any input unchanged.
function roundTrip(args) {
  const cmd = `${argvToCommand(["printf", "%s\\0", ...args])}`;
  const out = execFileSync("sh", ["-c", cmd]).toString();
  return out.split("\0").slice(0, -1);
}

test("argv quoting survives shell metacharacters", () => {
  const nasty = [
    "plain", "with space", "it's", "$(id)", "`id`", "a;b", "a|b", "a&&b", "$HOME",
    "\"double\"", "new\nline", "*", "--flag=1", "back\\slash", "",
  ];
  assert.deepEqual(roundTrip(nasty), nasty);
});

test("shQuote leaves safe words bare and quotes everything else", () => {
  assert.equal(shQuote("abc"), "abc");
  assert.equal(shQuote(""), "''");
  assert.equal(shQuote("a b"), "'a b'");
  assert.equal(shQuote("it's"), `'it'\\''s'`);
});

test("fingerprintOf matches the OpenSSH SHA256 format", () => {
  const fp = fingerprintOf(Buffer.from("hello"));
  assert.match(fp, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.equal(fp, "SHA256:LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ");
});

test("watchIdle does not start the flow: no data is lost before a consumer attaches", async () => {
  const { Readable } = await import("node:stream");
  const { watchIdle } = await import("../src/providers/kvm/sshExec.js");
  const src = Readable.from([Buffer.from("abc"), Buffer.from("def")], { objectMode: false });
  const stop = watchIdle(src, 10_000, "test");
  await new Promise((r) => setTimeout(r, 20)); // a consumer that is slow to attach
  const chunks = [];
  for await (const c of src) chunks.push(c);
  stop();
  assert.equal(Buffer.concat(chunks).toString(), "abcdef");
});
