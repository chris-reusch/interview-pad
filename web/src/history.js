// The console's run history: how the shared `output` array (see runner.js) splits into one section
// per run, and how much of it a new run keeps. Plain functions, so the tests can run them in Node.

// The console keeps the last runs, so their outputs can be compared. When a run starts, the oldest
// runs go until at most KEEP_RUNS - 1 earlier ones and KEEP_CHARS of their output are left: every
// browser in the room keeps the document (and a copy in localStorage), so it mustn't grow forever.
export const KEEP_RUNS = 20;
export const KEEP_CHARS = 100_000;

const runOf = (it) => (it && typeof it === 'object' && typeof it.r === 'string' ? it.r : '');

/**
 * Where to cut the items so that only the newest runs are left: at most `runs` of them, with at most
 * `chars` characters of output between them (a run that doesn't fit goes whole, and so does everything
 * before it). Returns how many items to delete from the front.
 */
export function trimPoint(items, runs = KEEP_RUNS - 1, chars = KEEP_CHARS) {
  const groups = []; // runs in the order they start, with the index of their first item
  const byRun = new Map();
  items.forEach((it, i) => {
    const r = runOf(it);
    let g = byRun.get(r);
    if (!g) {
      byRun.set(r, (g = { first: i, chars: 0 }));
      groups.push(g);
    }
    if (typeof it?.t === 'string') g.chars += it.t.length;
  });
  let keep = 0;
  let total = 0;
  while (keep < groups.length && keep < runs) {
    const g = groups[groups.length - 1 - keep];
    if (total + g.chars > chars) break;
    total += g.chars;
    keep++;
  }
  return keep === groups.length ? 0 : keep === 0 ? items.length : groups[groups.length - keep].first;
}

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/**
 * Split items into sections, one per run, in the order the runs started:
 *   {id, head: its 'run' item's st or null, end: its 'end' item's st or null, out: [{s, t}]}
 * The items come from other people's browsers, so anything odd is skipped.
 */
export function sections(items) {
  const list = [];
  const byRun = new Map();
  for (const it of items) {
    const id = runOf(it);
    if (!id) continue;
    let sec = byRun.get(id);
    if (!sec) {
      byRun.set(id, (sec = { id, head: null, end: null, out: [] }));
      list.push(sec);
    }
    addItem(sec, it);
  }
  return list;
}

/** Put one item into its run's section. Returns 'head', 'end', 'out' or null (ignored). */
export function addItem(sec, it) {
  if (it.s === 'run' || it.s === 'end') {
    const st = obj(it.st);
    if (!st) return null;
    if (it.s === 'run') sec.head = st;
    else sec.end = st;
    return it.s === 'run' ? 'head' : 'end';
  }
  if (typeof it.t !== 'string' || !it.t) return null;
  sec.out.push({ s: it.s === 'err' || it.s === 'sys' ? it.s : 'out', t: it.t });
  return 'out';
}

/**
 * The run state a section's header describes. The room's current run speaks for itself (run.state);
 * an earlier one by how it ended. One that never said how it ended was cut off: its runner left (or
 * the browser crashed) mid-run, so it reads as interrupted. Null for a run nobody should see.
 */
export function sectionState(sec, current) {
  const last = current && current.id === sec.id ? current : sec.end || { status: 'running' };
  const st = { ...sec.head, ...last }; // the header has the start time; the state, the rest
  if (st.status === 'abandoned') return null; // lost a simultaneous start to another run
  return { ...st, id: sec.id };
}
