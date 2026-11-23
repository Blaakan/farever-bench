// ---------------------------------------------------------------------------
// files.mjs - what tools/custody.mjs and tools/capture-archive.mjs share:
// copying a file without ever writing over one, hashing as it goes; reading
// a file back to check it; walking a folder; and the checks on where a copy
// may go (not inside the source, not inside a git work tree).
//
// Nothing here deletes, moves or renames anything. A copy opens its target
// with 'wx', so a file that is already there is an error, never overwritten.
// ---------------------------------------------------------------------------

import {
  openSync, readSync, writeSync, closeSync, statSync, lstatSync, readdirSync, existsSync, utimesSync,
  linkSync,
} from 'node:fs';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, resolve, relative, isAbsolute, parse as parsePath } from 'node:path';

const CHUNK = 8 * 1024 * 1024;

/** The sha256 of a file, read in chunks. */
export function hashFile(path) {
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(CHUNK);
  const fd = openSync(path, 'r');
  try {
    let pos = 0;
    for (let n; (n = readSync(fd, buf, 0, buf.length, pos)) > 0; pos += n) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest('hex');
}

/**
 * Copies `src` to `dst` - which must not exist - hashing the bytes as they
 * go, and gives the copy the source's times. Returns {size, sha256} of what
 * was written.
 */
export function copyHashed(src, dst) {
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(CHUNK);
  const st = statSync(src);
  const fi = openSync(src, 'r');
  let fo = null;
  let size = 0;
  try {
    fo = openSync(dst, 'wx');
    for (let n; (n = readSync(fi, buf, 0, buf.length, size)) > 0; size += n) {
      h.update(buf.subarray(0, n));
      for (let w = 0; w < n;) w += writeSync(fo, buf, w, n - w);
    }
  } finally {
    closeSync(fi);
    if (fo !== null) closeSync(fo);
  }
  utimesSync(dst, st.atime, st.mtime);
  return { size, sha256: h.digest('hex') };
}

/** A hard link at `dst` to `src` (same volume), or false where one cannot be made. */
export function tryLink(src, dst) {
  try {
    linkSync(src, dst);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every file under `root`, depth first, sorted by path: [{rel, abs, size,
 * mtimeMs}] with `rel` in forward slashes. `skip(rel, isDir)` leaves an
 * entry (and a folder's whole content) out; what it leaves out is listed in
 * `left` with its size. Symbolic links are neither followed nor copied: they
 * are listed in `links`.
 */
export function walkFiles(root, skip = () => null) {
  const files = [];
  const left = [];
  const links = [];
  const sizeOf = (abs) => {
    let total = 0;
    for (const f of walkFiles(abs).files) total += f.size;
    return total;
  };
  const walk = (rel) => {
    const abs = rel ? join(root, rel) : root;
    const names = readdirSync(abs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const r = rel ? `${rel}/${name}` : name;
      const a = join(abs, name);
      const st = lstatSync(a);
      if (st.isSymbolicLink()) {
        links.push(r);
        continue;
      }
      const isDir = st.isDirectory();
      const why = skip(r, isDir);
      if (why) {
        left.push({ rel: isDir ? `${r}/` : r, why, size: isDir ? sizeOf(a) : st.size });
        continue;
      }
      if (isDir) walk(r);
      else if (st.isFile()) files.push({ rel: r, abs: a, size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  walk('');
  return { files, left, links };
}

/** Whether `child` is `parent` or inside it (case-insensitive where the platform is). */
export function isInside(child, parent) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * The git work tree a path is in - the nearest folder at or above it that
 * holds a .git (a folder, or the file a worktree or submodule has) - or null.
 * The path itself need not exist yet.
 */
export function gitWorkTreeOf(path) {
  let dir = resolve(path);
  const top = parsePath(dir).root;
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dir === top) return null;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** Free bytes on the volume that holds `path` (or its nearest existing parent), or null where Node cannot say. */
export function freeBytes(path) {
  if (typeof fs.statfsSync !== 'function') return null;
  let dir = resolve(path);
  while (!existsSync(dir)) {
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/** 7948873204 -> "7.4 GB". */
export function human(bytes) {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(bytes);
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return u === 0 ? `${v} bytes` : `${v.toFixed(1)} ${units[u]}`;
}

/** The local calendar date of an instant, YYYY-MM-DD. */
export function localDate(ms = Date.now()) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
