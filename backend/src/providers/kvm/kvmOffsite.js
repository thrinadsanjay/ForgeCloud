import {
  ListObjectsV2Command, GetObjectCommand, DeleteObjectsCommand, HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getBackupTarget, s3ClientFor, targetKey } from "../../services/backupTargetStore.js";
import { openReadStream, writeStream, watchIdle, exec } from "./sshExec.js";

// Off-site copies of KVM backup sets in S3-compatible object storage.
//
//   <prefix>/kvm/<guest uuid>/<set id>/vda.qcow2, vdb.qcow2, domain.xml, backup.json
//
// Keyed by the guest's UUID, not the host, so a set can be brought back to
// any host. Files stream host -> Nexus Forge -> bucket over SFTP: the KVM host
// needs no S3 tools or credentials. backup.json is uploaded last and marks a
// complete copy, as it does on the host. Incremental sets keep their relative
// backing paths (../<parent>/vda.qcow2), so a downloaded chain works as is.

const ID_RE = /^\d{8}T\d{6}Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE_RE = /^(?:[a-z]{2,4}\.qcow2|domain\.xml|backup\.json)$/;
const LIST_TTL_MS = 30_000;
const IDLE_MS = 120_000; // a transfer that moves no data for this long fails

export function offsiteTargetFor(host) {
  const t = getBackupTarget(host?.offsiteTargetId);
  return t && t.enabled ? t : null;
}

export function guestPrefix(target, uuid) {
  return `${targetKey(target, "kvm", uuid)}/`;
}

/**
 * Group listed objects into sets: [{ id, files: { name: size }, sizeBytes, hasManifest }].
 * Objects that do not look like ours are ignored.
 */
export function groupObjects(objects, prefix) {
  const sets = new Map();
  for (const o of objects || []) {
    if (!o?.Key?.startsWith(prefix)) continue;
    const [id, file, ...rest] = o.Key.slice(prefix.length).split("/");
    if (rest.length || !ID_RE.test(id) || !FILE_RE.test(file || "")) continue;
    const s = sets.get(id) || { id, files: {}, sizeBytes: 0, hasManifest: false };
    s.files[file] = Number(o.Size) || 0;
    s.sizeBytes += Number(o.Size) || 0;
    if (file === "backup.json") s.hasManifest = true;
    sets.set(id, s);
  }
  return [...sets.values()].sort((a, b) => (a.id < b.id ? 1 : -1));
}

/**
 * Local sets to upload: complete here, not complete there. Oldest first, so a
 * parent is always uploaded before the incremental sets that build on it.
 */
export function planUploads(localSets, remoteSets) {
  const done = new Set(remoteSets.filter((s) => s.complete).map((s) => s.id));
  return localSets.filter((s) => s.complete && !done.has(s.id)).sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Text in the host listing format, so parseBackupList reads remote sets too. */
export function listingText(groups, manifests) {
  const lines = [];
  for (const g of groups) {
    lines.push(`@@SET ${g.id}`, `@@SIZE ${g.sizeBytes}`);
    const m = manifests.get(g.id);
    if (g.hasManifest && m) lines.push(`@@MANIFEST ${m.replace(/\n/g, "")}`);
  }
  return lines.join("\n");
}

async function bodyText(body) {
  if (typeof body?.transformToString === "function") return body.transformToString();
  const chunks = [];
  for await (const c of body) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8");
}

async function listAll(s3, Bucket, Prefix) {
  const out = [];
  let ContinuationToken;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken }));
    out.push(...(r.Contents || []));
    ContinuationToken = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return out;
}

const cache = new Map(); // `${targetId}/${uuid}` -> { at, text }

export function forgetRemoteListing(target, uuid) {
  cache.delete(`${target.id}/${uuid}`);
}

/**
 * Remote sets of a guest in host-listing text form (see listingText). Cached
 * for a short while: the backup dialog asks on every refresh.
 */
export async function remoteListing(target, uuid, { fresh = false } = {}) {
  const key = `${target.id}/${uuid}`;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < LIST_TTL_MS) return hit.text;
  const s3 = s3ClientFor(target);
  const prefix = guestPrefix(target, uuid);
  try {
    const groups = groupObjects(await listAll(s3, target.bucket, prefix), prefix);
    const manifests = new Map();
    await Promise.all(groups.filter((g) => g.hasManifest).map(async (g) => {
      const r = await s3.send(new GetObjectCommand({ Bucket: target.bucket, Key: `${prefix}${g.id}/backup.json` }));
      manifests.set(g.id, await bodyText(r.Body));
    }));
    const text = listingText(groups, manifests);
    cache.set(key, { at: Date.now(), text });
    return text;
  } catch (err) {
    // Don't keep showing a stale listing once the bucket stops answering.
    cache.delete(key);
    throw err;
  }
}

/**
 * Every guest the target holds: Map uuid -> [{ id, sizeBytes, complete }],
 * newest first. One listing for the whole target; no manifests are read.
 */
export async function targetCatalog(target) {
  const s3 = s3ClientFor(target);
  const base = `${targetKey(target, "kvm")}/`;
  const objects = await listAll(s3, target.bucket, base);
  const byGuest = new Map();
  for (const o of objects) {
    const uuid = o.Key.slice(base.length).split("/")[0];
    if (!UUID_RE.test(uuid)) continue;
    if (!byGuest.has(uuid)) byGuest.set(uuid, []);
    byGuest.get(uuid).push(o);
  }
  const out = new Map();
  for (const [uuid, objs] of byGuest) {
    const groups = groupObjects(objs, `${base}${uuid}/`);
    out.set(uuid, groups.map((g) => ({ id: g.id, sizeBytes: g.sizeBytes, complete: g.hasManifest })));
  }
  return out;
}

/** The manifest of one off-site set (parsed), or null. */
export async function remoteManifest(target, uuid, id) {
  try {
    const r = await s3ClientFor(target).send(new GetObjectCommand({ Bucket: target.bucket, Key: `${guestPrefix(target, uuid)}${id}/backup.json` }));
    return JSON.parse(await bodyText(r.Body));
  } catch {
    return null;
  }
}

function setFiles(set) {
  const disks = (set.disks || []).map((d) => d.file).filter((f) => FILE_RE.test(f));
  return [...disks, "domain.xml"];
}

/** Upload one complete local set; backup.json goes last. */
export async function uploadSet(target, host, uuid, localDir, set, { onProgress } = {}) {
  const s3 = s3ClientFor(target);
  const prefix = `${guestPrefix(target, uuid)}${set.id}/`;
  for (const file of [...setFiles(set), "backup.json"]) {
    const { stream, size } = await openReadStream(host, `${localDir}/${file}`);
    watchIdle(stream, IDLE_MS, `${localDir}/${file}`);
    const up = new Upload({
      client: s3,
      params: { Bucket: target.bucket, Key: `${prefix}${file}`, Body: stream, ContentLength: size },
      queueSize: 4,
      partSize: 16 * 1024 * 1024,
      leavePartsOnError: false,
    });
    if (onProgress) up.on("httpUploadProgress", (p) => onProgress({ file, loaded: p.loaded, total: size }));
    try {
      await up.done();
    } catch (err) {
      stream.destroy();
      throw err;
    }
    // A short upload must not pass for a complete copy (backup.json comes last).
    const head = await s3.send(new HeadObjectCommand({ Bucket: target.bucket, Key: `${prefix}${file}` }));
    if (Number(head.ContentLength) !== size) {
      throw new Error(`Upload of ${file} is incomplete: ${head.ContentLength} of ${size} bytes`);
    }
  }
}

/** Download one remote set into localDir (created); backup.json goes last. */
export async function downloadSet(target, host, uuid, localDir, set) {
  const s3 = s3ClientFor(target);
  const prefix = `${guestPrefix(target, uuid)}${set.id}/`;
  await exec(host, ["mkdir", "-p", localDir]);
  try {
    for (const file of [...setFiles(set), "backup.json"]) {
      const r = await s3.send(new GetObjectCommand({ Bucket: target.bucket, Key: `${prefix}${file}` }));
      const written = await writeStream(host, `${localDir}/${file}`, r.Body, { idleMs: IDLE_MS });
      if (r.ContentLength != null && written !== Number(r.ContentLength)) {
        throw new Error(`Download of ${file} is incomplete: ${written} of ${r.ContentLength} bytes`);
      }
    }
  } catch (err) {
    await exec(host, ["rm", "-rf", "--", localDir], { check: false }).catch(() => {});
    throw err;
  }
}

/** Delete every object of a remote set (backup.json first, so a half-deleted set reads as incomplete). */
export async function deleteRemoteSet(target, uuid, id) {
  if (!ID_RE.test(id)) throw new Error("Invalid backup id");
  const s3 = s3ClientFor(target);
  const prefix = `${guestPrefix(target, uuid)}${id}/`;
  const keys = (await listAll(s3, target.bucket, prefix)).map((o) => o.Key)
    .sort((a, b) => (a.endsWith("/backup.json") ? -1 : b.endsWith("/backup.json") ? 1 : 0));
  if (keys[0]?.endsWith("/backup.json")) {
    await s3.send(new DeleteObjectsCommand({ Bucket: target.bucket, Delete: { Objects: [{ Key: keys.shift() }], Quiet: true } }));
  }
  for (let i = 0; i < keys.length; i += 1000) {
    const Objects = keys.slice(i, i + 1000).map((Key) => ({ Key }));
    await s3.send(new DeleteObjectsCommand({ Bucket: target.bucket, Delete: { Objects, Quiet: true } }));
  }
  forgetRemoteListing(target, uuid);
}
