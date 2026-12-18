import test from "node:test";
import assert from "node:assert/strict";
import { parseHostCatalog } from "../src/providers/kvm/kvmBackup.js";
import { classifyKvm, classifyPve } from "../src/services/backupOverview.js";
import { vmidFromArchive } from "../src/providers/proxmox/proxmoxService.js";

const A = "6de14b5d-3700-4b29-a52e-c1061ceccd35";
const B = "846a2602-bf58-488d-937c-c492f335e1df";
const C = "0b7c3a6e-1f0e-4c55-9a1b-2b8f1d1e9a10";

const manifest = (o = {}) => JSON.stringify({ createdAt: "2026-12-18T05:01:48Z", kind: "full", disks: [], ...o });

const catalog = (domainLines, guests) => [
  "@@DOMAINS", ...domainLines, "@@ENDDOMAINS",
  ...Object.entries(guests).flatMap(([u, sets]) => [`@@GUEST ${u}`, ...sets.flatMap(([id, done]) => [
    `@@SET ${id}`, "@@SIZE 1024", ...(done ? [`@@MANIFEST ${manifest()}`] : []),
  ])]),
].join("\n");

test("host catalog: domains and backup sets per guest", () => {
  const c = parseHostCatalog(catalog([A.toUpperCase(), "", "not-a-uuid"], {
    [A]: [["20261218T050148Z", true]],
    [B]: [["20261218T042404Z", true], ["20261218T043000Z", false]],
    "../etc": [["20261218T042404Z", true]],
  }));
  assert.deepEqual([...c.domains], [A]);
  assert.deepEqual([...c.guests.keys()], [A, B]);
  assert.equal(c.guests.get(B).length, 2);
  const byId = Object.fromEntries(c.guests.get(B).map((s) => [s.id, s]));
  assert.equal(byId["20261218T042404Z"].complete, true);
  assert.equal(byId["20261218T043000Z"].complete, false);
  assert.equal(byId["20261218T042404Z"].sizeBytes, 1024);
});

test("host catalog: a failed domain listing is unknown, not empty", () => {
  assert.equal(parseHostCatalog(catalog(["@@DOMERR"], {})).domains, null);
  assert.equal(parseHostCatalog("@@DOMAINS\n" + A).domains, null); // cut short
  const empty = parseHostCatalog(catalog([], {}));
  assert.equal(empty.domains.size, 0);
  assert.equal(empty.guests.size, 0);
});

const set = (id) => ({ id, complete: true, sizeBytes: 1 });
const host = (id, domains, guests) => ({ host: { id, name: id }, domains: domains && new Set(domains), guests: new Map(guests) });

test("classifyKvm: a guest on any host is known; the rest are orphans per source", () => {
  const { known, orphans } = classifyKvm({
    hostCatalogs: [
      host("h1", [A], [[A, [set("1")]], [B, [set("2")]]]),
      host("h2", [B], [[C, [set("3")]], [A, []]]),
    ],
    targetCatalogs: [{ target: { id: "t1", name: "s3" }, guests: new Map([[A, [set("1")]], [C, [set("4")]]]) }],
  });
  assert.deepEqual([...known].sort(), [A, B].sort());
  assert.deepEqual(orphans.map((o) => [o.uuid, o.source.kind, o.source.hostId || o.source.targetId, o.uncertain]), [
    [C, "host", "h2", false],
    [C, "offsite", "t1", false],
  ]);
});

test("classifyKvm: orphans are uncertain while a host did not answer", () => {
  const { orphans } = classifyKvm({
    hostCatalogs: [host("h1", null, []), host("h2", [], [[C, [set("3")]]])],
    targetCatalogs: [{ target: { id: "t1", name: "s3" }, guests: null }],
  });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].uncertain, true);
});

test("classifyPve: archives grouped by vmid, newest first; missing guests are orphans", () => {
  const { byVmid, orphans } = classifyPve([
    { volid: "a", vmid: 101, ctime: 1 },
    { volid: "b", vmid: 101, ctime: 3 },
    { volid: "c", vmid: 205, ctime: 2 },
    { volid: "d", vmid: null, ctime: 2 },
  ], new Set([101]));
  assert.deepEqual(byVmid.get(101).map((a) => a.volid), ["b", "a"]);
  assert.deepEqual(orphans.map((o) => [o.vmid, o.archives.length]), [[205, 1]]);
});

test("vmidFromArchive: vzdump names and PBS volids", () => {
  assert.equal(vmidFromArchive("local:backup/vzdump-qemu-101-2026_12_18-03_00_02.vma.zst"), 101);
  assert.equal(vmidFromArchive("local:backup/vzdump-lxc-2001-2026_12_18-03_00_02.tar.zst"), 2001);
  assert.equal(vmidFromArchive("pbs:backup/vm/105/2026-12-18T03:00:02Z"), 105);
  assert.equal(vmidFromArchive("pbs:backup/ct/300/2026-12-18T03:00:02Z"), 300);
  assert.equal(vmidFromArchive("local:iso/debian.iso"), null);
  assert.equal(vmidFromArchive(null), null);
});
