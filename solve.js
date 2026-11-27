// solve.js — a fast drop-in replacement for makefun-diff 1.0.0.
//
// Given { old, new }, return make.fun's patch of the two texts, exactly as
// the reference program answers, but faster. The rule (from the bounty
// description): cut each text into lines after every "\n" (a "\r" stays part
// of its line; a last line with no "\n" is a line too), keep the common
// prefix, then the common suffix of what is left, and between them run
// Myers's greedy search — on each diagonal the path reaching furthest into
// the old text wins, and a deletion wins a tie against an insertion — then
// print the patch with up to 3 kept lines of context around each change
// run, runs at most 6 kept lines apart sharing one hunk.
//
// Why this module is fast: lines are interned once per case to small
// integers (so the search compares integers, never strings), and the search
// keeps its diagonals in flat Int32Arrays — one snapshot per edit depth,
// which the backtrack then reads to rebuild the script. Nothing is
// allocated inside the search loop except the next snapshot.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * A text's lines: the split parts, the line count, and one integer id per
 * line. An id names a line's content and whether it ends with "\n" (id =
 * contentId * 2 + hasNewline), so two lines share an id exactly when they
 * are the same code units, newline included. The intern map is fresh for
 * each case, so nothing carries from one case to the next.
 */
function tokenize(text, intern) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const n = parts[last] === '' ? last : parts.length;
  const ids = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = parts[i];
    let cid = intern.get(s);
    if (cid === undefined) {
      cid = intern.size;
      intern.set(s, cid);
    }
    ids[i] = cid * 2 + (i < last ? 1 : 0);
  }
  return { parts, n, ids };
}

/**
 * The edit script of a into b as runs [{ kind, count }] in order, kind 0
 * keep, 1 delete, 2 insert. Myers's greedy search with make.fun's
 * deletion-wins tie-break, then a backtrack over the stored diagonals.
 */
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];

  // snaps[d] holds, for edit depth d, the furthest old-line count reached
  // on each diagonal k, at index k + d + 2 (two -1 padding slots on each
  // side, so the neighbours the next depth reads are always in range).
  const snaps = [];
  const first = new Int32Array(5).fill(-1);
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  first[2] = x;
  snaps.push(first);
  if (x === n && x === m) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  let D = -1;
  let K = 0;
  const maxD = n + m;
  for (let d = 1; d <= maxD && D < 0; d++) {
    const prev = snaps[d - 1];
    // Fresh typed arrays are zero-filled; the four padding slots must read
    // as "no path", so mark them explicitly instead of filling the whole row.
    const cur = new Int32Array(2 * d + 5);
    cur[0] = -1;
    cur[1] = -1;
    cur[2 * d + 3] = -1;
    cur[2 * d + 4] = -1;
    for (let k = -d, j = 2; k <= d; k += 2, j += 2) {
      // The two candidates for this diagonal: one old line past the
      // furthest point on k - 1 (a deletion), or one new line past the
      // furthest point on k + 1 (an insertion). A move past either text's
      // end is no candidate at all.
      const vd = prev[j - 2];
      const vi = prev[j];
      const xDel = vd >= 0 && vd < n ? vd + 1 : -1;
      const xIns = vi >= 0 && vi - k <= m ? vi : -1;
      let nx;
      if (xDel >= 0 && (xIns < 0 || xDel >= xIns)) nx = xDel;
      else if (xIns >= 0) nx = xIns;
      else {
        cur[j] = -1;
        continue;
      }
      // From there, follow every line equal in both texts as far as it goes.
      let ny = nx - k;
      while (nx < n && ny < m && a[nx] === b[ny]) {
        nx++;
        ny++;
      }
      cur[j] = nx;
      if (nx === n && ny === m) {
        D = d;
        K = k;
        break;
      }
    }
    snaps.push(cur);
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk back from (n, m) at depth D. At each depth the edit is the one
  // the forward rule picked, read off the previous snapshot; the kept
  // lines are the stretch between the edit's landing point and this
  // point, so no line comparison is needed on the way back.
  const segs = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const lastSeg = segs[segs.length - 1];
    if (lastSeg !== undefined && lastSeg.kind === kind) lastSeg.count += count;
    else segs.push({ kind, count });
  };
  let cx = n;
  let cy = m;
  let ck = K;
  for (let d = D; d >= 1; d--) {
    const prev = snaps[d - 1];
    const vd = prev[ck + d];
    const vi = prev[ck + d + 2];
    const xDel = vd >= 0 && vd < n ? vd + 1 : -1;
    const xIns = vi >= 0 && vi - ck <= m ? vi : -1;
    let isDel;
    if (xDel >= 0 && (xIns < 0 || xDel >= xIns)) isDel = true;
    else if (xIns >= 0) isDel = false;
    else throw new Error('makefun-diff: the backtrack lost the path');
    const x0 = isDel ? xDel : xIns;
    push(KEEP, cx - x0);
    push(isDel ? DELETE : INSERT, 1);
    if (isDel) {
      cx = x0 - 1;
      cy = x0 - ck;
      ck = ck - 1;
    } else {
      cx = x0;
      cy = x0 - ck - 1;
      ck = ck + 1;
    }
  }
  push(KEEP, cx);
  segs.reverse();
  return segs;
}

/** A line as the patch writes it, with a "%" line when it had no newline. */
function written(op, tok, i) {
  const s = tok.parts[i];
  const line = i < tok.parts.length - 1 ? s + '\n' : s;
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's patch of oldText into newText. */
function diffPatch(oldText, newText) {
  const intern = new Map();
  const a = tokenize(oldText, intern);
  const b = tokenize(newText, intern);
  const n = a.n;
  const m = b.n;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a.ids[prefix] === b.ids[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a.ids[n - 1 - suffix] === b.ids[m - 1 - suffix]) suffix++;
  const runs = editRuns(a.ids.subarray(prefix, n - suffix), b.ids.subarray(prefix, m - suffix));
  if (prefix > 0) {
    if (runs.length > 0 && runs[0].kind === KEEP) runs[0].count += prefix;
    else runs.unshift({ kind: KEEP, count: prefix });
  }
  if (suffix > 0) {
    const lastRun = runs[runs.length - 1];
    if (lastRun !== undefined && lastRun.kind === KEEP) lastRun.count += suffix;
    else runs.push({ kind: KEEP, count: suffix });
  }

  // The change runs: each a stretch of deletions and insertions between
  // two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a, at));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a, c.o + i));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b, c.p + i));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a, at));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}
