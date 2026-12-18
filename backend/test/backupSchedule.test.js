import test from "node:test";
import assert from "node:assert/strict";
import { parseSchedule, nextRun } from "../src/services/backupSchedule.js";

// Dates are built in local time, so these hold in any TZ.
const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0);

test("parseSchedule accepts exactly the portal's daily and weekly forms", () => {
  assert.deepEqual(parseSchedule("02:00"), { day: null, hour: 2, minute: 0 });
  assert.deepEqual(parseSchedule("Sat 23:59"), { day: 6, hour: 23, minute: 59 });
  for (const bad of ["", "2:00", "24:00", "12:60", "*/5", "mon-fri 02:00", "daily", "mon  02:00 x"]) {
    assert.equal(parseSchedule(bad), null, bad);
  }
});

test("daily: later today, else tomorrow", () => {
  assert.deepEqual(nextRun("02:00", at(2026, 12, 17, 1, 30)), at(2026, 12, 17, 2, 0));
  assert.deepEqual(nextRun("02:00", at(2026, 12, 17, 2, 0)), at(2026, 12, 18, 2, 0));
  assert.deepEqual(nextRun("02:00", at(2026, 12, 31, 23, 0)), at(2027, 1, 1, 2, 0));
});

test("weekly: the next matching weekday", () => {
  // 2026-12-17 is a Thursday
  assert.deepEqual(nextRun("sat 03:00", at(2026, 12, 17, 12, 0)), at(2026, 12, 19, 3, 0));
  assert.deepEqual(nextRun("thu 13:00", at(2026, 12, 17, 12, 0)), at(2026, 12, 17, 13, 0));
  assert.deepEqual(nextRun("thu 11:00", at(2026, 12, 17, 12, 0)), at(2026, 12, 24, 11, 0));
  assert.equal(nextRun("nonsense"), null);
});
