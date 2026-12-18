import test from "node:test";
import assert from "node:assert/strict";
import { _test } from "../src/services/kvmEvacuation.js";

const { pickTarget } = _test;
const GiB = 2 ** 30;
const hosts = [{ id: "a", name: "a" }, { id: "b", name: "b" }, { id: "c", name: "c" }];

test("pickTarget: the host with the most free memory that fits the guest", () => {
  const free = new Map([["a", 4 * GiB], ["b", 16 * GiB], ["c", 8 * GiB]]);
  assert.equal(pickTarget({ maxmem: 2 * GiB }, hosts, free, "").id, "b");
  assert.equal(pickTarget({ maxmem: 12 * GiB }, hosts, free, "").id, "b");
  assert.equal(pickTarget({ maxmem: 32 * GiB }, hosts, free, ""), null);
});

test("pickTarget: hosts whose memory could not be read are skipped", () => {
  const free = new Map([["c", 1 * GiB]]);
  assert.equal(pickTarget({ maxmem: 512 * 2 ** 20 }, hosts, free, "").id, "c");
  assert.equal(pickTarget({ maxmem: null }, hosts, new Map(), ""), null);
});

test("pickTarget: a chosen host wins, whatever its free memory", () => {
  assert.equal(pickTarget({ maxmem: 64 * GiB }, hosts, new Map(), "a").id, "a");
  assert.equal(pickTarget({ maxmem: 1 }, hosts, new Map(), "zzz"), null);
});
