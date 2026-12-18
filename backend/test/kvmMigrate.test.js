import test from "node:test";
import assert from "node:assert/strict";
import { parseDomainDisks, rewriteDomainXml, parseJobProgress } from "../src/providers/kvm/kvmMigrate.js";

const XML = `<domain type='kvm' id='3'>
  <name>lab-01</name>
  <devices>
    <emulator>/usr/bin/qemu-system-x86_64</emulator>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2' discard='unmap'/>
      <source file='/var/lib/libvirt/images/lab-01.qcow2' index='2'/>
      <backingStore type='file' index='3'><format type='qcow2'/><source file='/var/lib/libvirt/images/base.qcow2'/></backingStore>
      <target dev='vda' bus='virtio'/>
    </disk>
    <disk type='file' device='disk'>
      <driver name='qemu' type='raw'/>
      <source file='/var/lib/libvirt/images/lab-01-seed.iso'/>
      <target dev='vdz' bus='virtio'/>
      <readonly/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <target dev='sdc' bus='sata'/>
    </disk>
    <disk type='block' device='disk'>
      <source dev='/dev/vg0/data'/>
      <target dev='vdb' bus='virtio'/>
    </disk>
    <interface type='network'>
      <mac address='52:54:00:4e:4a:f3'/>
      <source network='default' portid='0b5c' bridge='virbr0'/>
      <target dev='vnet3'/>
      <model type='virtio'/>
      <address type='pci' domain='0x0000' bus='0x01' slot='0x00' function='0x0'/>
    </interface>
    <interface type='bridge'>
      <mac address='52:54:00:aa:bb:cc'/>
      <source bridge='br0'/>
      <target dev='tap0'/>
      <model type='virtio'/>
    </interface>
    <interface type='user'>
      <mac address='52:54:00:00:00:01'/>
    </interface>
  </devices>
</domain>`;

test("parseDomainDisks: file, read-only, empty CD-ROM and block disks", () => {
  assert.deepEqual(parseDomainDisks(XML), [
    { type: "file", device: "disk", target: "vda", source: "/var/lib/libvirt/images/lab-01.qcow2", format: "qcow2", readonly: false },
    { type: "file", device: "disk", target: "vdz", source: "/var/lib/libvirt/images/lab-01-seed.iso", format: "raw", readonly: true },
    { type: "file", device: "cdrom", target: "sdc", source: "", format: "raw", readonly: false },
    { type: "block", device: "disk", target: "vdb", source: "/dev/vg0/data", format: "raw", readonly: false },
  ]);
});

test("rewriteDomainXml: disk paths, NICs onto the target network, emulator, domain type", () => {
  const out = rewriteDomainXml(XML, {
    sources: { vda: "/srv/pool/lab-01.qcow2", vdz: "/srv/pool/a&b.iso" },
    network: "bridge:br1",
    emulator: "/usr/libexec/qemu-kvm",
    domainType: "qemu",
  });
  assert.match(out, /<source file="\/srv\/pool\/lab-01.qcow2" index='2'\/>/);
  assert.match(out, /<source file="\/srv\/pool\/a&amp;b.iso"\/>/);
  // The backing store of the old disk is left alone (libvirt ignores it on define/migrate).
  assert.match(out, /<source file='\/var\/lib\/libvirt\/images\/base.qcow2'\/>/);
  assert.match(out, /<emulator>\/usr\/libexec\/qemu-kvm<\/emulator>/);
  assert.match(out, /^<domain type="qemu" id='3'>/);
  const nics = [...out.matchAll(/<interface\b[^>]*>[\s\S]*?<\/interface>/g)].map((m) => m[0]);
  assert.equal(nics.length, 3);
  for (const nic of nics.slice(0, 2)) {
    assert.match(nic, /^<interface type="bridge">/);
    assert.match(nic, /<source bridge="br1"\/>/);
    assert.doesNotMatch(nic, /<target dev=|portid|virbr0/);
  }
  assert.match(nics[0], /52:54:00:4e:4a:f3[\s\S]*<model type='virtio'\/>[\s\S]*slot='0x00'/);
  assert.match(nics[2], /^<interface type='user'>/); // other NIC types untouched
});

test("rewriteDomainXml: onto a libvirt network; nothing else changes without options", () => {
  const out = rewriteDomainXml(XML, { network: "lan" });
  assert.equal((out.match(/<source network="lan"\/>/g) || []).length, 2);
  assert.equal(rewriteDomainXml(XML, {}), XML);
});

test("parseJobProgress reads domjobinfo sizes", () => {
  const text = [
    "Job type:         Unbounded",
    "Operation:        Outgoing migration",
    "Time elapsed:     2032         ms",
    "Data processed:   1.502 GiB",
    "Data remaining:   512.000 MiB",
    "Data total:       2.002 GiB",
  ].join("\n");
  const p = parseJobProgress(text);
  assert.equal(p.processed, Math.round(1.502 * 2 ** 30));
  assert.equal(p.remaining, 512 * 2 ** 20);
  assert.equal(p.total, Math.round(2.002 * 2 ** 30));
  assert.deepEqual(parseJobProgress("Job type: None"), { processed: null, total: null, remaining: null });
});
