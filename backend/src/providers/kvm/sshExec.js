import { PassThrough } from "node:stream";
import crypto from "crypto";
import { Client } from "ssh2";

// One pooled SSH connection per KVM host. Every command is built from an argv
// array and single-quoted, so nothing a user typed is ever interpreted by the
// remote shell. Host keys are pinned: the first successful "Test connection"
// records the fingerprint, and every later connection must present the same one.

const IDLE_MS = 60_000;
const pool = new Map(); // hostId -> { conn, ready: Promise, timer, fingerprint }

export function fingerprintOf(keyBuffer) {
  return `SHA256:${crypto.createHash("sha256").update(keyBuffer).digest("base64").replace(/=+$/, "")}`;
}

/** Quote one argument for a POSIX shell. */
export function shQuote(arg) {
  const s = String(arg);
  if (s === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function argvToCommand(argv) {
  if (!Array.isArray(argv) || !argv.length) throw new Error("empty command");
  return argv.map(shQuote).join(" ");
}

export class HostKeyMismatchError extends Error {
  constructor(expected, got) {
    super(`Host key changed: expected ${expected}, got ${got}. If the host was reinstalled, clear the pinned key in Admin → KVM hosts.`);
    this.code = "HOST_KEY_MISMATCH";
    this.status = 409;
  }
}

// Remove a host's pooled connection. With `only`, remove it only if it is still
// that entry: a stale connection's late "close" must not evict its successor.
function drop(hostId, only = null) {
  const entry = pool.get(hostId);
  if (!entry || (only && entry !== only)) return;
  pool.delete(hostId);
  clearTimeout(entry.timer);
  try { entry.conn.end(); } catch (_) { /* already closed */ }
}

// An idle connection is closed after IDLE_MS, but never while a command,
// transfer or forwarded stream is still open on it: that would cut it off.
function touch(hostId) {
  const entry = pool.get(hostId);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => (entry.active > 0 ? touch(hostId) : drop(hostId, entry)), IDLE_MS);
  entry.timer.unref?.();
}

/** Count a channel as in use until the returned function is called. */
function hold(hostId, entry) {
  entry.active = (entry.active || 0) + 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    entry.active -= 1;
    touch(hostId);
  };
}

/**
 * Connect (or reuse a connection) to a KVM host.
 * @param host       KvmHost record (with sshPrivateKey)
 * @param allowTofu  accept an unpinned host key (Test connection only)
 */
export function connect(host, { allowTofu = false, fresh = false } = {}) {
  if (fresh) drop(host.id);
  const existing = pool.get(host.id);
  if (existing) {
    touch(host.id);
    return existing.ready.then(() => existing);
  }
  if (!host.hostKeySha256 && !allowTofu) {
    return Promise.reject(Object.assign(
      new Error(`KVM host "${host.name}" has no pinned host key yet. Run Test connection in Admin → KVM hosts first.`),
      { status: 409, code: "HOST_KEY_UNPINNED" },
    ));
  }
  const conn = new Client();
  const entry = { conn, timer: null, fingerprint: null, ready: null, active: 0 };
  entry.ready = new Promise((resolve, reject) => {
    let mismatch = null;
    let settled = false;
    conn.on("ready", () => { settled = true; resolve(); });
    conn.on("error", (err) => {
      drop(host.id, entry);
      if (!settled) { settled = true; reject(mismatch || err); }
    });
    conn.on("close", () => {
      drop(host.id, entry);
      if (!settled) { settled = true; reject(mismatch || new Error(`SSH connection to ${host.name} closed`)); }
    });
    conn.connect({
      host: host.address,
      port: host.port || 22,
      username: host.sshUser || "root",
      privateKey: host.sshPrivateKey,
      readyTimeout: 15000,
      keepaliveInterval: 15000,
      hostVerifier: (key) => {
        const fp = fingerprintOf(key);
        entry.fingerprint = fp;
        if (host.hostKeySha256 && host.hostKeySha256 !== fp) {
          mismatch = new HostKeyMismatchError(host.hostKeySha256, fp);
          return false;
        }
        return true;
      },
    });
  });
  pool.set(host.id, entry);
  touch(host.id);
  return entry.ready.then(() => entry);
}

export function disconnect(hostId) {
  drop(hostId);
}

/**
 * Run argv on the host. Resolves { code, stdout, stderr }; with check (default)
 * a non-zero exit rejects with the trimmed stderr as the message.
 */
export async function exec(host, argv, { input = null, timeoutMs = 120_000, check = true, allowTofu = false } = {}) {
  const command = argvToCommand(argv);
  const entry = await connect(host, { allowTofu });
  const { conn } = entry;
  touch(host.id);
  const release = hold(host.id, entry);
  const result = await new Promise((resolve, reject) => {
    conn.exec(command, (err, stream) => {
      if (err) return reject(err);
      // Collect bytes and decode once: a chunk can end inside a multi-byte character.
      const out = [];
      const errOut = [];
      stream.on("error", reject);
      const timer = setTimeout(() => {
        try { stream.close(); } catch (_) { /* ignore */ }
        reject(new Error(`Command timed out on ${host.name}: ${argv[0]} ${argv[1] || ""}`));
      }, timeoutMs);
      stream.on("data", (d) => out.push(Buffer.from(d)));
      stream.stderr.on("data", (d) => errOut.push(Buffer.from(d)));
      let exit = null;
      stream.on("exit", (code, signal) => { exit = { code, signal }; });
      stream.on("close", () => {
        clearTimeout(timer);
        // No exit status: the connection dropped or the command was killed.
        // Never report that as success with whatever output arrived so far.
        if (!exit) reject(new Error(`SSH connection to ${host.name} closed before ${argv[0]} finished`));
        else if (exit.code == null) reject(new Error(`${argv[0]} on ${host.name} was killed${exit.signal ? ` by ${exit.signal}` : ""}`));
        else resolve({ code: exit.code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(errOut).toString("utf8") });
      });
      if (input != null) stream.end(input);
      else stream.end();
    });
  }).finally(release);
  if (check && result.code !== 0) {
    const msg = (result.stderr || result.stdout || `exit ${result.code}`).trim().split("\n").slice(-3).join(" ");
    throw Object.assign(new Error(msg.replace(/^error:\s*/i, "")), { code: result.code, stderr: result.stderr });
  }
  return result;
}

/**
 * Run argv on the host and return its stdout as a readable stream. The stream
 * fails if the command exits non-zero (with the end of stderr as the message);
 * destroying it closes the channel.
 */
export async function execStream(host, argv) {
  const entry = await connect(host);
  touch(host.id);
  const release = hold(host.id, entry);
  const command = argvToCommand(argv);
  return new Promise((resolve, reject) => {
    entry.conn.exec(command, (err, ch) => {
      if (err) {
        release();
        return reject(err);
      }
      const out = new PassThrough();
      let stderr = "";
      let exit = null;
      ch.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-2000); });
      ch.on("exit", (code, signal) => { exit = { code, signal }; });
      ch.on("close", () => {
        release();
        if (exit?.code === 0) out.end();
        else if (!exit) out.destroy(new Error(`SSH connection to ${host.name} closed before ${argv[0]} finished`));
        else out.destroy(new Error(stderr.trim().split("\n").slice(-2).join(" ") || (exit.code == null ? `killed by ${exit.signal}` : `exit ${exit.code}`)));
      });
      ch.on("data", (d) => { if (!out.write(d)) { ch.pause(); out.once("drain", () => ch.resume()); } });
      out.on("close", () => { try { ch.close(); } catch (_) { /* gone */ } });
      ch.end();
      resolve(out);
    });
  });
}

/** Write a file on the host over SFTP (mode 0600). */
export async function writeFile(host, remotePath, content) {
  const entry = await connect(host);
  const { conn } = entry;
  const release = hold(host.id, entry);
  await new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) return reject(err);
      sftp.writeFile(remotePath, content, { mode: 0o600 }, (e) => {
        sftp.end();
        if (e) reject(e);
        else resolve();
      });
    });
  }).finally(release);
}

function sftpOf(conn) {
  return new Promise((resolve, reject) => conn.sftp((err, sftp) => (err ? reject(err) : resolve(sftp))));
}

/**
 * Stream a file from the host over SFTP: { stream, size }. The SFTP session
 * closes when the stream ends or fails.
 */
export async function openReadStream(host, remotePath) {
  const entry = await connect(host);
  touch(host.id);
  const release = hold(host.id, entry);
  const sftp = await sftpOf(entry.conn).catch((err) => { release(); throw err; });
  const size = await new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, st) => (err ? reject(Object.assign(err, { message: `${remotePath}: ${err.message}` })) : resolve(st.size)));
  }).catch((err) => { sftp.end(); release(); throw err; });
  const stream = sftp.createReadStream(remotePath, { highWaterMark: 256 * 1024 });
  const end = () => { sftp.end(); release(); };
  stream.once("close", end);
  stream.once("error", end);
  return { stream, size };
}

/**
 * Write a readable stream to a file on the host (mode 0600). Streams into
 * `cat` over an SSH exec channel: ssh2's SFTP write stream stalls after
 * ~125 MiB. Fails if no data moves for `idleMs`. Resolves with the byte count.
 */
export async function writeStream(host, remotePath, readable, { idleMs = 120_000 } = {}) {
  const entry = await connect(host);
  const { conn } = entry;
  touch(host.id);
  const release = hold(host.id, entry);
  const command = argvToCommand(["sh", "-c", 'umask 077 && cat > "$1"', "sh", remotePath]);
  return new Promise((resolve, reject) => {
    conn.exec(command, (err, ch) => {
      if (err) return reject(err);
      let bytes = 0;
      let stderr = "";
      let done = false;
      let idle = null;
      const finish = (e, value) => {
        if (done) return;
        done = true;
        clearTimeout(idle);
        if (e) {
          readable.unpipe?.(ch);
          readable.destroy?.();
          try { ch.close(); } catch (_) { /* ignore */ }
          reject(e);
        } else resolve(value);
      };
      const bump = () => {
        clearTimeout(idle);
        idle = setTimeout(() => finish(new Error(`Stalled: no data for ${idleMs / 1000}s while writing ${remotePath}`)), idleMs);
      };
      bump();
      let exitCode = null;
      ch.stderr.on("data", (d) => { stderr += d.toString(); });
      ch.resume(); // cat prints nothing, but an unread channel never emits "close"
      ch.on("exit", (code) => { exitCode = code; });
      ch.on("error", (e) => finish(e));
      ch.on("close", (code) => {
        const c = exitCode ?? code;
        if (c === 0) finish(null, bytes);
        else if (c == null) finish(new Error(`SSH connection to ${host.name} closed while writing ${remotePath}`));
        else finish(new Error((stderr.trim() || `exit ${c}`).replace(/^cat:\s*/, "")));
      });
      readable.on("data", (d) => { bytes += d.length; bump(); });
      readable.once("error", (e) => finish(e));
      readable.pipe(ch); // ends the channel (EOF to cat) when the source ends
    });
  }).finally(release);
}

/** Destroy `stream` if it moves no data for `idleMs`; returns a stop function. */
export function watchIdle(stream, idleMs, label) {
  let t = null;
  const arm = () => {
    clearTimeout(t);
    t = setTimeout(() => stream.destroy(new Error(`Stalled: no data for ${idleMs / 1000}s while reading ${label}`)), idleMs);
  };
  arm();
  // Watching must not start the flow: data read before the consumer attaches
  // (it may still be opening a channel) would be lost.
  const wasFlowing = stream.readableFlowing === true;
  stream.on("data", arm);
  if (!wasFlowing) stream.pause();
  const stop = () => clearTimeout(t);
  stream.once("close", stop);
  stream.once("end", stop);
  return stop;
}

/** Open a TCP stream from the host to 127.0.0.1:port on the host (VNC console). */
export async function forwardLocal(host, port) {
  const entry = await connect(host);
  const release = hold(host.id, entry);
  return new Promise((resolve, reject) => {
    entry.conn.forwardOut("127.0.0.1", 0, "127.0.0.1", Number(port), (err, stream) => {
      if (err) {
        release();
        reject(err);
      } else {
        stream.once("close", release);
        resolve(stream);
      }
    });
  });
}

/**
 * Listen on unix socket `listenPath` on host `from`, and pipe every connection
 * to it through Nexus Forge to unix socket `targetPath` on host `to`. The two
 * hosts need no credentials for each other: each only trusts Nexus Forge.
 * Put `listenPath` in a private (0700) directory: anyone who can connect to it
 * reaches `targetPath` as `to`'s SSH user. Resolves { close() }.
 */
export async function forwardUnixSocket(from, listenPath, to, targetPath) {
  const src = await connect(from);
  const releaseSrc = hold(from.id, src);
  let dst;
  try {
    dst = await connect(to);
  } catch (err) {
    releaseSrc();
    throw err;
  }
  const releaseDst = hold(to.id, dst);
  const channels = new Set();
  const closeChannel = (ch) => { try { ch.close?.(); } catch (_) { /* gone */ } try { ch.destroy?.(); } catch (_) { /* gone */ } };
  if (!src.unixForwards) {
    src.unixForwards = new Map();
    src.conn.on("unix connection", (info, accept, reject) => {
      const handler = src.unixForwards.get(info.socketPath);
      if (handler) handler(accept);
      else reject();
    });
  }
  src.unixForwards.set(listenPath, (accept) => {
    const local = accept();
    channels.add(local);
    dst.conn.openssh_forwardOutStreamLocal(targetPath, (err, remote) => {
      if (err) {
        closeChannel(local);
        return;
      }
      channels.add(remote);
      const done = () => {
        closeChannel(local);
        closeChannel(remote);
        channels.delete(local);
        channels.delete(remote);
      };
      local.once("close", done);
      remote.once("close", done);
      local.on("error", done);
      remote.on("error", done);
      local.pipe(remote).pipe(local);
    });
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    src.unixForwards.delete(listenPath);
    await new Promise((resolve) => {
      try {
        src.conn.openssh_unforwardInStreamLocal(listenPath, () => resolve());
      } catch (_) {
        resolve();
      }
    });
    for (const ch of channels) closeChannel(ch);
    channels.clear();
    releaseSrc();
    releaseDst();
  };
  try {
    await new Promise((resolve, reject) => {
      src.conn.openssh_forwardInStreamLocal(listenPath, (err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    closed = true;
    src.unixForwards.delete(listenPath);
    releaseSrc();
    releaseDst();
    throw Object.assign(new Error(`Cannot listen on ${listenPath} on ${from.name}: ${err.message}. Is AllowStreamLocalForwarding disabled in its sshd_config?`), { status: 502 });
  }
  return { close };
}

/** Connect without a pinned key and report the presented fingerprint. */
export async function probeFingerprint(host) {
  const entry = await connect({ ...host, hostKeySha256: host.hostKeySha256 || "" }, { allowTofu: true, fresh: true });
  return entry.fingerprint;
}
