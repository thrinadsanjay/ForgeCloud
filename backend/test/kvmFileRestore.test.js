import test from "node:test";
import assert from "node:assert/strict";
import {
  parseInspection, planMounts, cleanPath, parseEntries, createDownloadTicket, redeemDownloadTicket,
} from "../src/providers/kvm/kvmFileRestore.js";

const UBUNTU = [
  "@@PID 10211",
  "@@MNT /run/nexus-forge/browse/u.20261218T042211Z",
  "@@ROOT /dev/sda1",
  "@@PRODUCT Ubuntu 24.04.5 LTS",
  "@@MP /boot/efi: /dev/sda15",
  "@@MP /boot: /dev/sda16",
  "@@MP /: /dev/sda1",
  "@@FS /dev/sdb1: xfs",
  "@@FS /dev/sda1: ext4",
  "@@FS /dev/sda14: unknown",
  "@@FS /dev/sda15: vfat",
  "@@FS /dev/sda16: ext4",
  "@@FS /dev/sdc1: swap",
  "noise from guestfish",
].join("\n");

test("parseInspection reads the open script's report", () => {
  const i = parseInspection(UBUNTU);
  assert.equal(i.pid, 10211);
  assert.equal(i.mnt, "/run/nexus-forge/browse/u.20261218T042211Z");
  assert.deepEqual(i.roots, ["/dev/sda1"]);
  assert.equal(i.product, "Ubuntu 24.04.5 LTS");
  assert.deepEqual(i.mountpoints[0], { mountpoint: "/boot/efi", device: "/dev/sda15" });
  assert.equal(i.filesystems.length, 6);
});

test("planMounts: the OS at /os in fstab order, other filesystems at /volN, swap skipped", () => {
  const p = planMounts(parseInspection(UBUNTU));
  assert.deepEqual(p.mkdirs, ["/os", "/vol1"]);
  assert.deepEqual(p.mounts.map((m) => [m.device, m.mp]), [
    ["/dev/sda1", "/os"], ["/dev/sda16", "/os/boot"], ["/dev/sda15", "/os/boot/efi"], ["/dev/sdb1", "/vol1"],
  ]);
  assert.deepEqual(p.volumes.map((v) => [v.id, v.label]), [["os", "Ubuntu 24.04.5 LTS"], ["vol1", "/dev/sdb1 (xfs)"]]);
});

test("planMounts: data-only disks, btrfs subvolumes, and hostile fstab entries", () => {
  const dataOnly = planMounts(parseInspection("@@FS /dev/sda: ext4\n@@FS /dev/sdb: LVM2_member\n@@FS /dev/vg0/data: xfs"));
  assert.deepEqual(dataOnly.volumes.map((v) => v.id), ["vol1", "vol2"]);
  assert.deepEqual(dataOnly.mounts.map((m) => m.device), ["/dev/sda", "/dev/vg0/data"]);

  const btrfs = planMounts(parseInspection([
    "@@ROOT btrfsvol:/dev/sda2/root",
    "@@MP /: btrfsvol:/dev/sda2/root",
    "@@MP /home: btrfsvol:/dev/sda2/home",
    "@@MP /../../etc: /dev/sda3",
    "@@MP relative: /dev/sda4",
    "@@MP /x: /dev/sda5; rm -rf /",
    "@@FS btrfsvol:/dev/sda2/root: btrfs",
    "@@FS btrfsvol:/dev/sda2/home: btrfs",
  ].join("\n")));
  assert.deepEqual(btrfs.mounts, [
    { device: "/dev/sda2", mp: "/os", options: "ro,subvol=root" },
    { device: "/dev/sda2", mp: "/os/home", options: "ro,subvol=home" },
  ]);
});

test("cleanPath keeps paths inside the volume", () => {
  assert.equal(cleanPath("/etc/ssh/"), "/etc/ssh");
  assert.equal(cleanPath("etc"), "/etc");
  assert.equal(cleanPath("/../../etc/./passwd"), "/etc/passwd");
  assert.equal(cleanPath(""), "/");
  assert.equal(cleanPath(undefined), "/");
  assert.throws(() => cleanPath("/etc\0/x"), /Invalid path/);
});

test("parseEntries splits NUL-separated find output, keeps odd names, folders first", () => {
  const rec = (y, size, t, target, name) => [y, size, t, target, name].join("\0");
  const buf = Buffer.from(`${[
    rec("f", "7", "1797538349.28", "", "hostname"),
    rec("d", "4096", "1797538000", "", "ssh"),
    rec("l", "27", "1797538000", "/usr/share/zoneinfo/Etc/UTC", "localtime"),
    rec("f", "3", "1797538000", "", "tab\tand\nnewline"),
    rec("s", "0", "1797538000", "", "sock"),
  ].join("\0")}\0`);
  const { entries, truncated } = parseEntries(buf);
  assert.equal(truncated, false);
  assert.deepEqual(entries.map((e) => [e.name, e.type]), [
    ["ssh", "dir"], ["hostname", "file"], ["localtime", "link"], ["sock", "other"], ["tab\tand\nnewline", "file"],
  ]);
  assert.equal(entries.find((e) => e.name === "hostname").size, 7);
  assert.equal(entries.find((e) => e.name === "ssh").size, null);
  assert.equal(entries.find((e) => e.name === "localtime").target, "/usr/share/zoneinfo/Etc/UTC");
  assert.equal(entries.find((e) => e.name === "hostname").mtime, "2026-12-17T20:12:29.280Z");
});

test("parseEntries caps the list and says so", () => {
  const many = Array.from({ length: 12 }, (_, i) => ["f", "1", "0", "", `f${i}`].join("\0")).join("\0");
  const { entries, truncated } = parseEntries(Buffer.from(`${many}\0`), 10);
  assert.equal(entries.length, 10);
  assert.equal(truncated, true);
});

test("download tickets work once and only for a minute", () => {
  const user = { id: "u1", username: "alice", role: "user", passwordHash: "x" };
  const t = createDownloadTicket(user, { vmid: "kvm:h:u", id: "20261218T042211Z", volume: "os", path: "/etc/hostname" });
  assert.match(t, /^[A-Za-z0-9_-]{32}$/);
  const got = redeemDownloadTicket(t);
  assert.equal(got.args.path, "/etc/hostname");
  assert.deepEqual(got.user, { id: "u1", username: "alice", role: "user" });
  assert.equal(redeemDownloadTicket(t), null);
  assert.equal(redeemDownloadTicket("nope"), null);
});
