import { test } from "node:test";
import assert from "node:assert/strict";
import { _test, saveKvmBackupJob, getKvmBackupJob, deleteKvmBackupJob } from "../src/services/kvmBackupScheduler.js";

// No KVM hosts are registered in the test process, so a due job points at a
// missing host: the tick must move the schedule on and disable the job
// without trying to run anything.
const VMID = "kvm:nohost00001:11111111-2222-3333-4444-555555555555";

test("save validates schedule, mode and keepLast", () => {
  assert.throws(() => saveKvmBackupJob(VMID, { schedule: "every day", mode: "snapshot", keepLast: 3 }), /schedule/i);
  assert.throws(() => saveKvmBackupJob(VMID, { schedule: "02:00", mode: "hibernate", keepLast: 3 }), /mode/i);
  assert.throws(() => saveKvmBackupJob(VMID, { schedule: "02:00", mode: "snapshot", keepLast: 0 }), /keepLast/i);
});

test("tick skips jobs that aren't due, disables jobs whose host is gone", async () => {
  const job = saveKvmBackupJob(VMID, { enabled: true, schedule: "02:00", mode: "snapshot", keepLast: 2, actor: "test" });
  assert.ok(job.nextRunAt);
  const due = new Date(job.nextRunAt);

  await _test.tick(new Date(due.getTime() - 60_000));
  assert.equal(getKvmBackupJob(VMID).enabled, true);
  assert.equal(getKvmBackupJob(VMID).lastStatus, "");

  await _test.tick(due);
  const after = getKvmBackupJob(VMID);
  assert.equal(after.enabled, false);
  assert.equal(after.lastStatus, "failed");
  assert.match(after.lastError, /no longer registered/);
  assert.ok(new Date(after.nextRunAt) > due, "next slot is after the one that fired");

  deleteKvmBackupJob(VMID);
  assert.equal(getKvmBackupJob(VMID), null);
});
