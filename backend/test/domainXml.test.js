import test from "node:test";
import assert from "node:assert/strict";
import { buildDomainXml, buildVolumeXml, metadataXml, parseMetadata, xmlEscape, META_NS } from "../src/providers/kvm/domainXml.js";

const base = {
  name: "web01-a11b948f",
  uuid: "a11b948f-5240-4001-bc52-319d5bbc5d3b",
  title: "web01",
  cpu: 2,
  memoryMB: 2048,
  diskPath: "/var/lib/libvirt/images/web01.qcow2",
  network: "default",
  meta: { hostname: "web01", tags: "user-alice;env-dev" },
};

test("hardware-accelerated domain uses host-passthrough and binds VNC to loopback", () => {
  const xml = buildDomainXml({ ...base, accel: "kvm" });
  assert.match(xml, /<domain type="kvm">/);
  assert.match(xml, /host-passthrough/);
  assert.match(xml, /<vcpu placement="static">2<\/vcpu>/);
  assert.match(xml, /<memory unit="MiB">2048<\/memory>/);
  assert.match(xml, /<source network="default"\/>/);
  assert.match(xml, /listen="127\.0\.0\.1"/);
  assert.doesNotMatch(xml, /0\.0\.0\.0/);
  assert.match(xml, /org\.qemu\.guest_agent\.0/);
  assert.ok(xml.includes(`xmlns:nf="${META_NS}"`));
});

test("TCG domain omits the host CPU model and clamps silly sizes", () => {
  const xml = buildDomainXml({ ...base, accel: "qemu", cpu: 0, memoryMB: 1 });
  assert.match(xml, /<domain type="qemu">/);
  assert.doesNotMatch(xml, /host-passthrough/);
  assert.match(xml, /<vcpu placement="static">1<\/vcpu>/);
  assert.match(xml, /<memory unit="MiB">256<\/memory>/);
});

test("bridge networks and escaping", () => {
  const xml = buildDomainXml({ ...base, network: "bridge:br0", title: `a<b>&"c"` });
  assert.match(xml, /<interface type="bridge"><source bridge="br0"\/>/);
  assert.match(xml, /<title>a&lt;b&gt;&amp;&quot;c&quot;<\/title>/);
});

test("metadata survives a write/read round trip", () => {
  const meta = { hostname: "web01", tags: "a;b", note: `x<"y">&'z'`, empty: "" };
  const xml = metadataXml(meta);
  assert.equal(xml.includes("empty="), false);
  // virsh hands it back with a namespace prefix and xmlns attribute
  const back = parseMetadata(xml.replace("<guest", `<nf:guest xmlns:nf="${META_NS}"`));
  assert.deepEqual(back, { hostname: "web01", tags: "a;b", note: `x<"y">&'z'` });
  assert.deepEqual(parseMetadata(""), {});
  assert.equal(xmlEscape(null), "");
});

test("volume XML pins qcow2 compat 1.1 and links the backing file", () => {
  const linked = buildVolumeXml({ name: "a.qcow2", capacityBytes: 3758096384, backingPath: "/t/b&c.img", backingFormat: "qcow2" });
  assert.match(linked, /<compat>1\.1<\/compat>/);
  assert.match(linked, /<capacity unit="bytes">3758096384<\/capacity>/);
  assert.match(linked, /<backingStore><path>\/t\/b&amp;c\.img<\/path><format type="qcow2"\/><\/backingStore>/);
  const blank = buildVolumeXml({ name: "d.qcow2", capacityBytes: 1024 ** 3 });
  assert.doesNotMatch(blank, /backingStore/);
});
