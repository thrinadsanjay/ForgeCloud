import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBackupXml, buildCheckpointXml, checkpointName, planBackup, ancestors, dependents,
  parseBackupList, pickPrune,
} from "../src/providers/kvm/kvmBackup.js";
import { parseNameList } from "../src/providers/kvm/kvmDriver.js";

const set = (id, extra = {}) => ({ id, complete: true, disks: [{ target: "vda" }], depth: 0, parent: null, kind: "full", ...extra });
const inc = (id, parent, depth) => set(id, { kind: "incremental", parent, depth, checkpoint: checkpointName(id) });

test("incremental backup XML names the checkpoint; the checkpoint XML marks backed-up disks only", () => {
  const disks = [{ target: "vda" }];
  const xml = buildBackupXml("/b/u/X", disks, ["vda", "vdz"], { incremental: "nf-20261217T000000Z" });
  assert.match(xml, /<incremental>nf-20261217T000000Z<\/incremental>/);
  assert.doesNotMatch(buildBackupXml("/b/u/X", disks, ["vda"]), /incremental/);
  const cp = buildCheckpointXml("nf-X", disks, ["vda", "vdz"]);
  assert.match(cp, /<name>nf-X<\/name>/);
  assert.match(cp, /<disk name='vda' checkpoint='bitmap'\/>/);
  assert.match(cp, /<disk name='vdz' checkpoint='no'\/>/);
});

test("planBackup: incremental only from the newest checkpoint's complete set, with the same disks, inside the chain limit", () => {
  const A = set("20261201T000000Z", { checkpoint: "nf-20261201T000000Z" });
  const B = inc("20261202T000000Z", A.id, 1);
  const sets = [B, A];
  assert.equal(planBackup({ sets, checkpoints: [], targets: ["vda"] }).kind, "full");
  assert.equal(planBackup({ sets, checkpoints: ["other-tool"], targets: ["vda"] }).kind, "full");
  // unrelated checkpoints come in any order: the newest by name wins
  assert.equal(planBackup({ sets, checkpoints: ["nf-20261202T000000Z", "nf-20261101T000000Z"], targets: ["vda"] }).parent, B.id);
  assert.deepEqual(
    planBackup({ sets, checkpoints: ["nf-20261202T000000Z"], targets: ["vda"] }),
    { kind: "incremental", parent: B.id, checkpoint: "nf-20261202T000000Z", depth: 2 },
  );
  // checkpoint whose set was deleted
  assert.equal(planBackup({ sets: [A], checkpoints: ["nf-20261202T000000Z"], targets: ["vda"] }).kind, "full");
  // a disk was attached since
  assert.equal(planBackup({ sets, checkpoints: ["nf-20261202T000000Z"], targets: ["vda", "vdb"] }).kind, "full");
  // chain limit: fullEvery 3 allows full + 2 incrementals
  assert.equal(planBackup({ sets, checkpoints: ["nf-20261202T000000Z"], targets: ["vda"], fullEvery: 3 }).kind, "incremental");
  assert.equal(planBackup({ sets, checkpoints: ["nf-20261202T000000Z"], targets: ["vda"], fullEvery: 2 }).kind, "full");
  assert.equal(planBackup({ sets, checkpoints: ["nf-20261201T000000Z"], targets: ["vda"], fullEvery: 1 }).kind, "full");
});

test("chains: ancestors and dependents", () => {
  // 1 (full) <- 2 <- 4, 1 <- 2b, and 3 is a separate full set
  const sets = [inc("4", "2", 2), set("3"), inc("2b", "1", 1), inc("2", "1", 1), set("1")];
  assert.deepEqual(ancestors(sets, "4"), ["2", "1"]);
  assert.deepEqual(ancestors(sets, "1"), []);
  assert.deepEqual(dependents(sets, "1").sort(), ["2", "2b", "4"]);
  assert.deepEqual(dependents(sets, "3"), []);
});

test("retention keeps every set the kept ones build on", () => {
  const ids = ["20261201T000000Z", "20261202T000000Z", "20261203T000000Z", "20261204T000000Z", "20261205T000000Z", "20261206T000000Z"];
  // full, inc, inc, full, inc, inc
  const sets = [
    set(ids[0]), inc(ids[1], ids[0], 1), inc(ids[2], ids[1], 2),
    set(ids[3]), inc(ids[4], ids[3], 1), inc(ids[5], ids[4], 2),
  ];
  const now = Date.parse("2026-12-07T00:00:00Z");
  assert.deepEqual(pickPrune(sets, 2, { now }).map((s) => s.id).sort(), ids.slice(0, 3));
  assert.deepEqual(pickPrune(sets, 4, { now }).map((s) => s.id), []); // keeps 6..3 and 2's chain: 2, 1
  assert.deepEqual(pickPrune(sets, 1, { now }).map((s) => s.id).sort(), ids.slice(0, 3));
});

test("listing reads chain fields; old manifests are full sets", () => {
  const out = parseBackupList([
    "@@SET 20261202T000000Z",
    '@@MANIFEST {"format":1,"kind":"incremental","parent":"20261201T000000Z","depth":1,"checkpoint":"nf-20261202T000000Z","disks":[]}',
    "@@SET 20261201T000000Z",
    '@@MANIFEST {"format":1,"disks":[]}',
  ].join("\n"));
  assert.equal(out[0].kind, "incremental");
  assert.equal(out[0].parent, "20261201T000000Z");
  assert.equal(out[0].depth, 1);
  assert.equal(out[1].kind, "full");
  assert.equal(out[1].parent, null);
});

test("checkpoint-list --name parsing", () => {
  assert.deepEqual(parseNameList("nf-1\n nf-2 \n\n"), ["nf-1", "nf-2"]);
});
