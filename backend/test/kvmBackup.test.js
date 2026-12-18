import test from "node:test";
import assert from "node:assert/strict";
import {
  backupStamp, isBackupId, parseBlockList, backupDisks, buildBackupXml, parseJobInfo,
  parseBackupList, pickPrune, replaceDiskSources,
} from "../src/providers/kvm/kvmBackup.js";
import { DEFAULT_NETWORK_CONFIG, minimalUserData } from "../src/providers/kvm/seedIso.js";

const BLK = ` Type   Device   Target   Source
----------------------------------------------------------------
 file   disk     vda      /var/lib/libvirt/images/web-1.qcow2
 file   disk     vdb      /var/lib/libvirt/images/web-1-vdb.qcow2
 file   disk     vdz      /var/lib/libvirt/images/web-1-seed.iso
 file   cdrom    sda      -
 block  disk     vdc      /dev/sdb
`;

test("backup ids are UTC stamps and nothing else", () => {
  assert.equal(backupStamp(new Date("2026-12-17T19:00:15.303Z")), "20261217T190015Z");
  assert.ok(isBackupId("20261217T190015Z"));
  for (const bad of ["", "../x", "20261217T190015", "20261217T190015Z/..", "latest"]) assert.ok(!isBackupId(bad), bad);
});

test("only file-backed data disks are backed up (not the seed, CD-ROMs or block devices)", () => {
  const blocks = parseBlockList(BLK);
  assert.equal(blocks.length, 5);
  assert.deepEqual(backupDisks(blocks).map((d) => d.target), ["vda", "vdb"]);
});

test("backup XML copies the chosen disks and skips every other one", () => {
  const disks = backupDisks(parseBlockList(BLK));
  const xml = buildBackupXml("/b/u/20261217T190015Z", disks, ["vda", "vdb", "vdz", "sda", "vdc"]);
  assert.match(xml, /<domainbackup mode='push'>/);
  assert.match(xml, /<disk name='vda' backup='yes' type='file'><target file='\/b\/u\/20261217T190015Z\/vda\.qcow2'\/><driver type='qcow2'\/><\/disk>/);
  for (const t of ["vdz", "sda", "vdc"]) assert.match(xml, new RegExp(`<disk name='${t}' backup='no'/>`));
});

test("domjobinfo parsing", () => {
  assert.deepEqual(parseJobInfo("Job type:         Completed   \nOperation:        Backup      \nTime elapsed:     2751 ms\n"),
    { type: "Completed", operation: "Backup", error: "" });
  assert.equal(parseJobInfo("Job type:         None\n").type, "None");
  assert.equal(parseJobInfo("Job type: Failed\nOperation: Backup\nError message: No space left on device\n").error, "No space left on device");
});

test("backup listing: newest first, incomplete sets flagged, junk ignored", () => {
  const text = [
    "@@SET 20261217T190015Z",
    "@@SIZE 929437797",
    '@@MANIFEST {"format":1,"id":"20261217T190015Z","mode":"snapshot","method":"backup-begin","wasRunning":true,"durationSec":4,"disks":[{"target":"vda"}]}',
    "@@SET 20261217T190300Z",
    "@@SIZE 1024",
    "@@SET lost+found",
    "@@SIZE 1",
    "@@SET 20261216T020000Z",
    "@@SIZE 5",
    "@@MANIFEST {not json",
  ].join("\n");
  const sets = parseBackupList(text);
  assert.deepEqual(sets.map((s) => [s.id, s.complete]), [
    ["20261217T190300Z", false], ["20261217T190015Z", true], ["20261216T020000Z", false],
  ]);
  assert.equal(sets[1].sizeBytes, 929437797);
  assert.equal(sets[1].method, "backup-begin");
});

test("retention keeps the newest N complete sets and clears stale incomplete ones", () => {
  const sets = [
    { id: "20261217T020000Z", complete: true },
    { id: "20261216T020000Z", complete: true },
    { id: "20261215T020000Z", complete: true },
    { id: "20261217T030000Z", complete: false }, // maybe running: recent, kept
    { id: "20261210T020000Z", complete: false }, // interrupted long ago
  ];
  const now = Date.parse("2026-12-17T04:00:00Z");
  assert.deepEqual(pickPrune(sets, 2, { now }).map((s) => s.id).sort(), ["20261210T020000Z", "20261215T020000Z"]);
  // keep-last never drops the only complete backup
  assert.deepEqual(pickPrune([{ id: "20261217T020000Z", complete: true }], 0, { now }), []);
});

test("replaceDiskSources rewrites only the named disks and drops their backing chain", () => {
  const xml = `<domain><devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='/img/a.qcow2'/>
      <backingStore type='file'><format type='qcow2'/><source file='/tpl/base.img'/></backingStore>
      <target dev='vda' bus='virtio'/>
    </disk>
    <disk type='file' device='disk'>
      <source file="/img/b.qcow2"/>
      <target dev="vdb" bus="virtio"/>
    </disk>
    <disk type='file' device='disk'>
      <source file='/img/seed.iso'/>
      <target dev='vdz' bus='virtio'/>
    </disk>
  </devices></domain>`;
  const out = replaceDiskSources(xml, { vda: "/img/a-restored.qcow2", vdb: "/img/b&c.qcow2" });
  assert.match(out, /<source file='\/img\/a-restored\.qcow2'\/>/);
  assert.match(out, /<source file="\/img\/b&amp;c\.qcow2"\/>/);
  assert.match(out, /<source file='\/img\/seed\.iso'\/>/);
  assert.doesNotMatch(out, /backingStore|base\.img/);
});

test("guests get their DHCP identity from the MAC; restored copies a new machine-id", () => {
  assert.match(DEFAULT_NETWORK_CONFIG, /^ {4}dhcp-identifier: mac$/m);
  assert.doesNotMatch(minimalUserData({ hostname: "a" }), /machine-id/);
  assert.match(minimalUserData({ hostname: "a", freshMachineId: true }), /systemd-machine-id-setup/);
});
