import test from "node:test";
import assert from "node:assert/strict";
import {
  stateName, osDisk, sizingOf, parseDomstats, parseInventory, parseDomifaddr, parseSnapshotList, parseNodeinfo, capabilities,
} from "../src/providers/kvm/kvmDriver.js";
import { capabilitiesFor, providerName, PROXMOX_CAPABILITIES } from "../src/providers/index.js";
import { ensureGuestAgent } from "../src/providers/kvm/seedIso.js";

const UUID = "a11b948f-5240-4001-bc52-319d5bbc5d3b";

const DOMSTATS = `Domain: 'web01-a11b948f'
  state.state=1
  state.reason=1
  balloon.current=1048576
  balloon.maximum=2097152
  vcpu.current=2
  vcpu.maximum=2
  block.count=3
  block.0.name=vda
  block.0.capacity=10737418240
  block.1.name=vdz
  block.1.capacity=374784
  block.2.name=sda
  block.2.capacity=374784
`;

test("stateName maps libvirt states", () => {
  assert.equal(stateName(1), "running");
  assert.equal(stateName("4"), "running");
  assert.equal(stateName(3), "paused");
  assert.equal(stateName(5), "stopped");
  assert.equal(stateName(undefined), "stopped");
});

test("parseDomstats", () => {
  const p = parseDomstats(DOMSTATS);
  assert.equal(p.name, "web01-a11b948f");
  assert.equal(p.stats["vcpu.current"], "2");
  assert.equal(p.stats["block.1.name"], "vdz");
});

test("osDisk finds vda wherever it sits", () => {
  const { stats } = parseDomstats("block.count=2\nblock.0.name=vdz\nblock.0.capacity=1\nblock.1.name=vda\nblock.1.capacity=99\nblock.1.path=/x.qcow2\n");
  assert.deepEqual(osDisk(stats), { capacity: 99, path: "/x.qcow2" });
});

test("parseInventory builds guests, skips templates and the cloud-init seed disk", () => {
  const text = [
    `@@DOM ${UUID}`,
    DOMSTATS.trimEnd(),
    `@@META <nf:guest xmlns:nf="x" hostname="web01" tags="user-alice"/>`,
    "@@DOM 00000000-0000-4000-8000-000000000000",
    "Domain: 'golden'",
    "  state.state=5",
    `@@META <nf:guest template="1"/>`,
    "@@DOM garbage",
    "",
  ].join("\n");
  const guests = parseInventory("h1", text);
  assert.equal(guests.length, 1);
  const g = guests[0];
  assert.equal(g.vmid, `kvm:h1:${UUID}`);
  assert.equal(g.name, "web01");
  assert.equal(g.status, "running");
  assert.equal(g.cpus, 2);
  assert.equal(g.maxmem, 2097152 * 1024);
  assert.equal(g.maxdisk, 10737418240);
  assert.equal(g.tags, "user-alice");
  assert.equal(g.provider, "kvm");
});

test("parseDomifaddr picks the first routable IPv4", () => {
  const agent = ` Name       MAC address          Protocol     Address
-------------------------------------------------------------------------------
 lo         00:00:00:00:00:00    ipv4         127.0.0.1/8
 -          -                    ipv6         ::1/128
 enp1s0     52:54:00:aa:bb:cc    ipv4         192.168.122.57/24
`;
  assert.equal(parseDomifaddr(agent), "192.168.122.57");
  assert.equal(parseDomifaddr(" eth0 x ipv4 169.254.1.1/16\n"), null);
  assert.equal(parseDomifaddr(""), null);
});

test("parseSnapshotList reads names, times and parents", () => {
  const text = ` Name     Creation Time               State     Parent
--------------------------------------------------------------
 base     2026-12-17 18:04:12 +0000   shutoff
 after    2026-12-17 18:10:00 +0000   running   base
`;
  const snaps = parseSnapshotList(text);
  assert.equal(snaps.length, 2);
  assert.deepEqual(snaps.map((s) => [s.name, s.parent]), [["base", null], ["after", "base"]]);
  assert.equal(snaps[0].snaptime, Date.UTC(2026, 11, 17, 18, 4, 12) / 1000);
});

test("parseNodeinfo", () => {
  const n = parseNodeinfo("CPU model:           x86_64\nCPU(s):              8\nMemory size:         16310936 KiB\n");
  assert.deepEqual(n, { cpuModel: "x86_64", cpus: 8, memoryKiB: 16310936 });
});

test("capabilities gate what the UI offers", () => {
  assert.equal(providerName(101), "proxmox");
  assert.equal(providerName(`kvm:h1:${UUID}`), "kvm");
  // An unknown host has no backup directory, so no backups.
  assert.deepEqual(capabilitiesFor(`kvm:h1:${UUID}`), { ...capabilities, backups: false });
  assert.equal(capabilitiesFor(101), PROXMOX_CAPABILITIES);
  assert.equal(capabilities.backups, false);
  assert.equal(capabilities.containers, false);
  assert.equal(capabilities.console, "vnc");
});

test("ensureGuestAgent appends once and merges into an existing runcmd", () => {
  const plain = ensureGuestAgent("#cloud-config\nhostname: a\n");
  assert.equal(plain.match(/^runcmd:/gm).length, 1);
  assert.equal(ensureGuestAgent(plain), plain);
  const merged = ensureGuestAgent("#cloud-config\nruncmd:\n  - echo hi\n");
  assert.equal(merged.match(/^runcmd:/gm).length, 1);
  assert.doesNotMatch(merged, /^bootcmd:/m);
  assert.match(merged, /echo hi/);
  assert.match(merged, /qemu-guest-agent/);
  assert.equal(ensureGuestAgent("not cloud-config"), "not cloud-config");
});

test("sizingOf spots CPU and memory changes waiting for a cold reboot", () => {
  const live = "<domain><memory unit='KiB'>1048576</memory>\n<currentMemory unit='KiB'>1048576</currentMemory>\n<vcpu placement='static'>1</vcpu></domain>";
  const saved = live.replace(">1</vcpu>", ">2</vcpu>");
  assert.notEqual(sizingOf(live), sizingOf(saved));
  assert.equal(sizingOf(live), sizingOf(live.replace("<domain>", "<domain id='4'>")));
});
