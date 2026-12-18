// Backup schedules in the two forms the portal offers (the same strings it
// sends to Proxmox): "HH:MM" every day, or "mon HH:MM" once a week. Times are
// in the server's local time zone (the TZ environment variable).

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** { day: 0-6 | null, hour, minute }, or null if the string is not one we run. */
export function parseSchedule(schedule) {
  const s = String(schedule || "").trim().toLowerCase();
  let day = null;
  let time = s;
  const weekly = /^(sun|mon|tue|wed|thu|fri|sat)\s+(\S+)$/.exec(s);
  if (weekly) {
    day = DAYS.indexOf(weekly[1]);
    time = weekly[2];
  }
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!m) return null;
  return { day, hour: Number(m[1]), minute: Number(m[2]) };
}

/** First time strictly after `from` that matches the schedule. */
export function nextRun(schedule, from = new Date()) {
  const p = parseSchedule(schedule);
  if (!p) return null;
  const t = new Date(from.getTime());
  t.setSeconds(0, 0);
  t.setHours(p.hour, p.minute);
  if (p.day == null) {
    if (t <= from) t.setDate(t.getDate() + 1);
    return t;
  }
  let add = (p.day - t.getDay() + 7) % 7;
  if (add === 0 && t <= from) add = 7;
  t.setDate(t.getDate() + add);
  return t;
}

export function serverTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || process.env.TZ || "UTC";
}
