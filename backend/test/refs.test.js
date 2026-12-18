import test from "node:test";
import assert from "node:assert/strict";
import {
  isKvmRef, isKvmTemplateRef, kvmRef, parseKvmRef, kvmTemplateRef, parseKvmTemplateRef,
  toResourceId, resourceLabel,
} from "../src/providers/refs.js";

const UUID = "A11B948F-5240-4001-BC52-319D5BBC5D3B";

test("kvm refs round-trip and normalize the UUID to lower case", () => {
  const ref = kvmRef("cR57hGm66M", UUID);
  assert.equal(ref, `kvm:cR57hGm66M:${UUID.toLowerCase()}`);
  assert.ok(isKvmRef(ref));
  assert.deepEqual(parseKvmRef(ref), { hostId: "cR57hGm66M", uuid: UUID.toLowerCase() });
});

test("kvm refs reject bad parts", () => {
  assert.throws(() => kvmRef("bad host", UUID));
  assert.throws(() => kvmRef("h1", "not-a-uuid"));
  assert.throws(() => parseKvmRef("kvm:h1:../../etc"), { status: 400 });
  assert.throws(() => parseKvmRef("kvm:h1:" + UUID + ":extra"));
});

test("template refs round-trip and refuse path tricks", () => {
  const ref = kvmTemplateRef("h1", "ubuntu-24.04.qcow2");
  assert.ok(isKvmTemplateRef(ref));
  assert.ok(!isKvmRef(ref));
  assert.deepEqual(parseKvmTemplateRef(ref), { hostId: "h1", volume: "ubuntu-24.04.qcow2" });
  assert.throws(() => kvmTemplateRef("h1", "../x"));
  assert.throws(() => parseKvmTemplateRef("kvmtpl:h1:/etc/passwd"));
  assert.throws(() => parseKvmTemplateRef("kvmtpl:h1:a b"));
});

test("toResourceId keeps Proxmox VMIDs numeric and KVM refs as strings", () => {
  assert.equal(toResourceId(101), 101);
  assert.equal(toResourceId("101"), 101);
  assert.equal(toResourceId(" 7 "), 7);
  assert.equal(toResourceId(0), null);
  assert.equal(toResourceId("0"), null);
  assert.equal(toResourceId(1.5), null);
  assert.equal(toResourceId("abc"), null);
  assert.equal(toResourceId(null), null);
  const ref = `kvm:h1:${UUID.toLowerCase()}`;
  assert.equal(toResourceId(ref), ref);
  assert.equal(toResourceId("kvm:h1:nope"), null);
  assert.equal(toResourceId(`kvmtpl:h1:x.img`), null);
});

test("resourceLabel", () => {
  assert.equal(resourceLabel(101), "VMID 101");
  assert.equal(resourceLabel(`kvm:h1:${UUID.toLowerCase()}`), "KVM a11b948f");
});
