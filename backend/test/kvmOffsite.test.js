import test from "node:test";
import assert from "node:assert/strict";
import { groupObjects, planUploads, listingText, guestPrefix } from "../src/providers/kvm/kvmOffsite.js";
import { parseBackupList, mergeSets, pickPrune } from "../src/providers/kvm/kvmBackup.js";
import {
  normalizePrefix, normalizeEndpoint, validateBackupTarget, sanitizeBackupTarget, targetKey,
} from "../src/services/backupTargetStore.js";

const UUID = "6de14b5d-3700-4b29-a52e-c1061ceccd35";
const target = { id: "t1", prefix: "site-a", bucket: "b" };
const prefix = guestPrefix(target, UUID);

const obj = (id, file, Size = 10) => ({ Key: `${prefix}${id}/${file}`, Size });

test("object keys: <prefix>/kvm/<uuid>/<set>/<file>", () => {
  assert.equal(prefix, `site-a/kvm/${UUID}/`);
  assert.equal(guestPrefix({ prefix: "" }, UUID), `kvm/${UUID}/`);
  assert.equal(targetKey({ prefix: "a/b" }, ".nexus-forge-probe"), "a/b/.nexus-forge-probe");
});

test("groupObjects groups files per set, newest first, and ignores foreign keys", () => {
  const groups = groupObjects([
    obj("20261217T010000Z", "vda.qcow2", 100),
    obj("20261217T010000Z", "domain.xml", 5),
    obj("20261217T010000Z", "backup.json", 2),
    obj("20261218T010000Z", "vda.qcow2", 50), // upload still running: no manifest
    { Key: `${prefix}20261217T010000Z/notes.txt`, Size: 1 }, // not one of our files
    { Key: `${prefix}not-a-set/vda.qcow2`, Size: 1 },
    { Key: `${prefix}20261217T010000Z/sub/vda.qcow2`, Size: 1 },
    { Key: `other/kvm/${UUID}/20261217T010000Z/vda.qcow2`, Size: 1 },
  ], prefix);
  assert.deepEqual(groups.map((g) => g.id), ["20261218T010000Z", "20261217T010000Z"]);
  assert.equal(groups[1].sizeBytes, 107);
  assert.equal(groups[1].hasManifest, true);
  assert.equal(groups[0].hasManifest, false);
  assert.deepEqual(Object.keys(groups[1].files).sort(), ["backup.json", "domain.xml", "vda.qcow2"]);
});

test("listingText turns bucket contents into sets parseBackupList understands", () => {
  const manifest = { id: "20261217T010000Z", vm: { uuid: UUID }, kind: "full", disks: [{ target: "vda", file: "vda.qcow2" }] };
  const groups = groupObjects([
    obj("20261217T010000Z", "vda.qcow2", 100),
    obj("20261217T010000Z", "backup.json", 2),
    obj("20261218T010000Z", "vda.qcow2", 50),
  ], prefix);
  const text = listingText(groups, new Map([["20261217T010000Z", JSON.stringify(manifest, null, 2)]]));
  const sets = parseBackupList(text);
  const byId = Object.fromEntries(sets.map((s) => [s.id, s]));
  assert.equal(byId["20261217T010000Z"].complete, true);
  assert.equal(byId["20261217T010000Z"].sizeBytes, 102);
  assert.equal(byId["20261218T010000Z"].complete, false);
});

test("planUploads: complete local sets missing off-site, oldest first", () => {
  const local = [
    { id: "20261219T000000Z", complete: true },
    { id: "20261218T000000Z", complete: false }, // still running locally
    { id: "20261217T000000Z", complete: true },
    { id: "20261216T000000Z", complete: true },
  ];
  const remote = [
    { id: "20261216T000000Z", complete: true },
    { id: "20261217T000000Z", complete: false }, // half-uploaded earlier: upload again
  ];
  assert.deepEqual(planUploads(local, remote).map((s) => s.id), ["20261217T000000Z", "20261219T000000Z"]);
});

test("mergeSets marks where each set lives and fills gaps from the other copy", () => {
  const merged = mergeSets(
    [
      { id: "20261218T000000Z", complete: true, sizeBytes: 5 },
      { id: "20261217T000000Z", complete: false },
    ],
    [
      { id: "20261217T000000Z", complete: true, sizeBytes: 9, kind: "full" },
      { id: "20261216T000000Z", complete: true, sizeBytes: 7 },
      { id: "20261215T000000Z", complete: false },
    ],
  );
  const by = Object.fromEntries(merged.map((s) => [s.id, s]));
  assert.deepEqual(merged.map((s) => s.id), ["20261218T000000Z", "20261217T000000Z", "20261216T000000Z", "20261215T000000Z"]);
  assert.deepEqual([by["20261218T000000Z"].local, by["20261218T000000Z"].offsite], [true, false]);
  // Broken locally, complete off-site: shown as the off-site copy.
  assert.deepEqual([by["20261217T000000Z"].local, by["20261217T000000Z"].offsite, by["20261217T000000Z"].complete], [false, true, true]);
  assert.equal(by["20261217T000000Z"].sizeBytes, 9);
  assert.deepEqual([by["20261216T000000Z"].local, by["20261216T000000Z"].offsite], [false, true]);
  assert.deepEqual([by["20261215T000000Z"].local, by["20261215T000000Z"].offsite], [false, false]);
});

test("off-site retention keeps whole incremental chains", () => {
  const full = (id) => ({ id, complete: true, kind: "full", parent: null, depth: 0 });
  const inc = (id, parent, depth) => ({ id, complete: true, kind: "incremental", parent, depth });
  const remote = [
    full("20261210T000000Z"), inc("20261211T000000Z", "20261210T000000Z", 1),
    full("20261212T000000Z"), inc("20261213T000000Z", "20261212T000000Z", 1), inc("20261214T000000Z", "20261213T000000Z", 2),
  ];
  // Keep 2: the newest two need their whole chain back to 20261212.
  assert.deepEqual(pickPrune(remote, 2).map((s) => s.id).sort(), ["20261210T000000Z", "20261211T000000Z"]);
});

test("normalizePrefix and normalizeEndpoint", () => {
  assert.equal(normalizePrefix("/site-a//nightly/"), "site-a/nightly");
  assert.equal(normalizePrefix(""), "");
  assert.throws(() => normalizePrefix("a/../b"), /Prefix/);
  assert.throws(() => normalizePrefix("a b"), /Prefix/);
  assert.equal(normalizeEndpoint(""), "");
  assert.equal(normalizeEndpoint(" https://s3.example.com/ "), "https://s3.example.com");
  assert.equal(normalizeEndpoint("http://127.0.0.1:9000"), "http://127.0.0.1:9000");
  assert.throws(() => normalizeEndpoint("ftp://x"), /http/);
  assert.throws(() => normalizeEndpoint("https://user:pw@s3.example.com"), /credentials/);
  assert.throws(() => normalizeEndpoint("not a url"), /URL/);
});

test("validateBackupTarget checks names, buckets and retention", () => {
  const ok = validateBackupTarget({
    name: "offsite b2", bucket: "nexus-backups", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "s3cr3t",
    endpoint: "https://s3.example.com/", prefix: "/a/", keepLast: "30",
  });
  assert.equal(ok.endpoint, "https://s3.example.com");
  assert.equal(ok.prefix, "a");
  assert.equal(ok.keepLast, 30);
  assert.throws(() => validateBackupTarget({ name: "x", bucket: "Bad_Bucket", accessKeyId: "AKIAEXAMPLE" }), /Bucket/);
  assert.throws(() => validateBackupTarget({ name: "x", bucket: "a..b", accessKeyId: "AKIAEXAMPLE" }), /Bucket/);
  assert.throws(() => validateBackupTarget({ name: "x", bucket: "good", accessKeyId: "AKIAEXAMPLE", keepLast: 0 }), /keep/i);
  // Partial updates only check what they change.
  assert.deepEqual(validateBackupTarget({ keepLast: 5 }, { partial: true }), { keepLast: 5 });
});

test("sanitizeBackupTarget never returns the secret", () => {
  const s = sanitizeBackupTarget({ id: "t", name: "n", secretAccessKey: "s3cr3t" });
  assert.equal(s.secretAccessKey, undefined);
  assert.equal(s.hasSecret, true);
  assert.equal(JSON.stringify(s).includes("s3cr3t"), false);
});
