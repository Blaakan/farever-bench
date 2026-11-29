// ---------------------------------------------------------------------------
// codefacts.mjs - rules an install's COMPILED code decides and its data does
// not.
//
// Some rules sit in the data on every build and are read by the code on only
// some of them. GearStats_BiAptitudesScale is authored at 0.75 on build
// 26297974 (the live branch of November 2026) and on 26954612 (its test
// branch) alike, and only 26954612's $HItem.computeAtbScaling loads it
// (HItem.hx L497-503: an item naming exactly two aptitudes scales a primary
// line by it); 26297974's divides every line by the aptitude count, the
// primary included (HItem.hx L486-487). Emsey's snapshot on 26297974 says the
// same: every two-aptitude piece she wore paid half a primary, never three
// quarters. So whether the bake scales by it is read here, off the install's
// hlboot.dat - the function found by its NAME, the fact by the field it loads
// - and never off a list of builds.
//
// One parse per hlboot.dat in a process (keyed by its path, size and
// modification time), and only the facts are kept: an engine built a hundred
// times in one run reads the file once.
// ---------------------------------------------------------------------------

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readHlb, fieldsRead } from './lib/hl.mjs';

const cache = new Map();

/**
 * What the gear bake's compiled code does on this install.
 *
 * @param game  the install directory (cdb.meta.game), or null
 * @returns {read: true, biAptitudes: boolean, at: string}
 *        | {read: false, why: string}
 *   biAptitudes  computeAtbScaling loads GearStats_BiAptitudesScale
 *   at           the function it was read in, name@findex on this build
 */
export function gearCodeFacts(game) {
  const none = (why) => ({ read: false, why });
  if (!game) return none('no install directory is known for this data');
  const boot = join(game, 'hlboot.dat');
  if (!existsSync(boot)) return none(`hlboot.dat is not in ${game}`);
  const st = statSync(boot);
  const key = `${boot}:${st.size}:${st.mtimeMs}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let out;
  try {
    const code = readHlb(boot);
    const fn = code.functions.find((f) => code.nameOf(f.findex) === '$HItem.computeAtbScaling');
    out = fn
      ? { read: true, biAptitudes: fieldsRead(code, fn.findex).has('GearStats_BiAptitudesScale'), at: `$HItem.computeAtbScaling@${fn.findex}` }
      : none('the compiled code holds no function named $HItem.computeAtbScaling');
  } catch (e) {
    out = none(`hlboot.dat could not be parsed (${e.message})`);
  }
  cache.set(key, out);
  return out;
}
