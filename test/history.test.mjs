// The console's run history (web/src/history.js): how the shared output splits into one section per
// run, which state each section's header shows, and how much a new run keeps.
//   node --test test/history.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { KEEP_RUNS, KEEP_CHARS, trimPoint, sections, sectionState } from '../web/src/history.js';

/** A run's items as the runner writes them: header, output, end. */
function runItems(id, out = [], status = 'ok') {
  const items = [{ r: id, s: 'run', st: { id, n: 1, lang: 'python', by: 'Ann', runner: 7, at: 1_765_000_000_000 } }];
  for (const t of out) items.push({ r: id, s: 'out', t });
  if (status) items.push({ r: id, s: 'end', st: { id, status, ms: 12 } });
  return items;
}

test('trimPoint keeps the newest runs and drops whole runs from the front', () => {
  assert.equal(trimPoint([]), 0);
  const three = [...runItems('a', ['1\n']), ...runItems('b', ['2\n']), ...runItems('c', ['3\n'])];
  assert.equal(trimPoint(three), 0, 'under the limits: nothing goes');
  assert.equal(trimPoint(three, 2), 3, 'two kept: run a (3 items) goes');
  assert.equal(trimPoint(three, 1), 6, 'one kept: a and b go');
  assert.equal(trimPoint(three, 0), 9, 'none kept: everything goes');

  // Characters: a run that doesn't fit goes, and so does everything older, even if small.
  const big = [...runItems('old', ['x']), ...runItems('huge', ['y'.repeat(60)]), ...runItems('new', ['z'.repeat(50)])];
  assert.equal(trimPoint(big, 10, 100), 6, '50 + 60 > 100: huge and old go');
  assert.equal(trimPoint(big, 10, 111), 0, '1 + 60 + 50 fits in 111');
  assert.equal(trimPoint(big, 10, 40), big.length, 'even the newest is too big: all go');

  // The defaults: a new run keeps KEEP_RUNS - 1 earlier ones.
  const many = Array.from({ length: KEEP_RUNS + 5 }, (_, i) => runItems(`r${i}`, ['.'])).flat();
  const cut = trimPoint(many);
  assert.equal(cut, 6 * 3);
  assert.equal(many[cut].r, 'r6');
  assert.equal(sections(many.slice(cut)).length, KEEP_RUNS - 1);
  const flood = Array.from({ length: 3 }, (_, i) => runItems(`f${i}`, ['#'.repeat(KEEP_CHARS / 2 + 1)])).flat();
  assert.equal(flood[trimPoint(flood)].r, 'f2', 'two half-limit floods don’t fit together');
});

test('sections: one per run, in order, with header, end and output; junk is skipped', () => {
  const items = [
    ...runItems('a', ['hello\n', 'world\n']),
    null,
    42,
    { s: 'out', t: 'no run id' },
    { r: 'a', s: 'out', t: '' },
    { r: 'a', s: 'run', st: 'not an object' },
    { r: 'b', s: 'err', t: 'boom\n' }, // Clear removed its header mid-run
    { r: 'b', s: 'weird', t: 'shown as out\n' },
    ...runItems('c', [], 'stopped'),
  ];
  const secs = sections(items);
  assert.deepEqual(secs.map((s) => s.id), ['a', 'b', 'c']);
  assert.equal(secs[0].head.by, 'Ann');
  assert.deepEqual(secs[0].out, [{ s: 'out', t: 'hello\n' }, { s: 'out', t: 'world\n' }]);
  assert.equal(secs[0].end.status, 'ok');
  assert.equal(secs[1].head, null);
  assert.equal(secs[1].end, null);
  assert.deepEqual(secs[1].out, [{ s: 'err', t: 'boom\n' }, { s: 'out', t: 'shown as out\n' }]);
  assert.deepEqual(secs[2].out, []);
});

test('sectionState: the current run speaks for itself, earlier ones by how they ended', () => {
  const [a, b, c] = sections([...runItems('a', ['1\n']), ...runItems('b', ['2\n'], null), ...runItems('c', [], 'abandoned')]);
  // Ended: its end, with the header's start time and name.
  assert.deepEqual(sectionState(a, null), { id: 'a', n: 1, lang: 'python', by: 'Ann', runner: 7, at: 1_765_000_000_000, status: 'ok', ms: 12 });
  // Current: the room's run.state wins, the header still gives the start time.
  const cur = { id: 'b', n: 2, lang: 'rust', status: 'running', phase: 'compiling', by: 'Bo', runner: 9 };
  assert.deepEqual(sectionState(b, cur), { ...cur, at: 1_765_000_000_000 });
  // Never ended and no longer current: cut off (reads as interrupted).
  assert.equal(sectionState(b, { id: 'z', status: 'ok' }).status, 'running');
  // Lost a simultaneous start: hidden.
  assert.equal(sectionState(c, null), null);
  // No header (Clear removed it) and not current: still a section, with what's known.
  assert.deepEqual(sectionState({ id: 'x', head: null, end: null, out: [] }, null), { id: 'x', status: 'running' });
});

test('two runs started at the same moment in two browsers: after the merge, only the winner shows', async () => {
  const Y = await import('yjs');
  const [a, b] = [new Y.Doc(), new Y.Doc()];
  const sync = () => {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  };
  // An earlier run both have.
  a.getArray('output').push(runItems('old', ['1\n']));
  a.getMap('run').set('state', { id: 'old', n: 1, status: 'ok' });
  sync();
  // Both start a run before hearing of the other's (what runner.js openRun + start do).
  for (const [doc, id] of [[a, 'ra'], [b, 'rb']]) {
    doc.transact(() => {
      doc.getArray('output').push([{ r: id, s: 'run', st: { id, n: 2, by: id } }]);
      doc.getMap('run').set('state', { id, n: 2, status: 'running', by: id });
    });
    doc.getArray('output').push([{ r: id, s: 'out', t: `${id} says hi\n` }]);
  }
  sync();
  const winner = a.getMap('run').get('state').id;
  assert.equal(b.getMap('run').get('state').id, winner, 'the state settles on one run');
  const loser = winner === 'ra' ? 'rb' : 'ra';
  // The loser's runner sees another run in the state and abandons its own (runner.js abandon).
  (loser === 'ra' ? a : b).getArray('output').push([{ r: loser, s: 'end', st: { id: loser, status: 'abandoned' } }]);
  sync();
  for (const doc of [a, b]) {
    const cur = doc.getMap('run').get('state');
    const shown = sections(doc.getArray('output').toArray()).filter((sec) => sectionState(sec, cur));
    assert.deepEqual(shown.map((sec) => sec.id), ['old', winner]);
    assert.deepEqual(shown[1].out, [{ s: 'out', t: `${winner} says hi\n` }]);
  }
});
