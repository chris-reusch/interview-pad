// Interview Pad, the page. "/" shows the start form; "/r/<room>" joins that room; "/t/new" and
// "/t/<template>" edit a template (template-page.js).
//
// Everything about a room lives in one Yjs document that the browsers in it keep in sync through the
// relay (provider.js): the language, the code (one buffer per language, langs.js), the stdin box,
// the run requests and the console output. Whoever presses Run runs the code in their own browser
// (runner.js; all three languages) and the output goes into the document, so everyone sees it. The
// server saves the code (saving.js), and each browser keeps a copy of the whole document in
// localStorage, so a refresh, or everyone leaving, loses nothing. Whoever made a room has its key (ui.js)
// and can name it, for everyone in it to see, and close it for good after the interview (relay.mjs); a room made
// from a template closes by itself when its time is up. Nobody can open a closed room again, and only the key
// reads its code.

import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { RelayProvider } from './provider.js';
import { Runner, TIME_LIMIT_MS } from './runner.js';
import { createEditor } from './editor.js';
import { LANGS, isLang, langOf, seed } from './langs.js';
import { MAX_CODE_CHARS, ROOM_KEY_RE, ADD_TIME_MIN, cleanTitle, roomOfKey, restoreUpdate, codeHash } from './schema.js';
import { RoomSaving, parseCopy, formatCopy, codeState } from './saving.js';
import { RUSTC_VERSION, CLANG_LABEL } from './versions.js';
import { RUST_BUILD_NOTE } from './rust-util.js';
import { CPP_BUILD_NOTE } from './cpp-util.js';
import { addItem, sectionState } from './history.js';
import { $, MOD, store, cleanName, randomId, el, toast, hideToast, recentRooms, remember, noteTitle, titleError, ago, clockTime, keyOf, keepKey, forgetRoom } from './ui.js';
import { TEMPLATE_PATH, templatePage, recentTemplates } from './template-page.js';

const ROOM_PATH = /^\/r\/([A-Za-z0-9_-]{6,64})\/?$/;
const COLORS = ['#3e63dd', '#e5484d', '#30a46c', '#f76b15', '#8e4ec6', '#0d9488', '#d6409f', '#a16207'];
const HEX = /^#[0-9a-fA-F]{6}$/;
const wantedTitle = (roomId) => `ip:title:${roomId}`; // sessionStorage: a room's name from the start page (syncTitle)

/**
 * Ask for a name in the modal dialog. With `optional`, Esc cancels and this resolves to null; so does
 * `signal` aborting (the room turned out to be closed).
 */
function askName(initial = '', optional = false, signal = null) {
  const dlg = $('name-dialog');
  const form = $('name-form');
  const input = $('name-input');
  $('name-title').textContent = optional ? 'Change your name' : 'Join the interview';
  $('name-submit').textContent = optional ? 'Save' : 'Join';
  input.value = initial;
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    let done = false;
    const finish = (value) => {
      done = true;
      form.removeEventListener('submit', onSubmit);
      dlg.removeEventListener('cancel', onCancel);
      dlg.removeEventListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      if (dlg.open) dlg.close();
      resolve(value);
    };
    const onAbort = () => finish(null);
    const onSubmit = (e) => {
      e.preventDefault();
      const name = cleanName(input.value);
      if (name) finish(name);
      else input.focus();
    };
    const onCancel = (e) => {
      if (optional) finish(null);
      else e.preventDefault();
    };
    const onClose = () => {
      if (!done) dlg.showModal(); // a name is required to join
    };
    form.addEventListener('submit', onSubmit);
    dlg.addEventListener('cancel', onCancel);
    dlg.addEventListener('close', onClose);
    signal?.addEventListener('abort', onAbort);
    dlg.showModal();
    input.focus();
    input.select();
  });
}

// ---------------------------------------------------------------- landing

function landing() {
  $('landing').hidden = false;
  const input = $('start-name');
  input.value = store.get('ip:name') || '';
  $('start-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = cleanName(input.value);
    if (!name) return input.focus();
    store.set('ip:name', name);
    // The room's id comes from a key that only this browser keeps: the key closes the room later.
    const key = randomId(24);
    const room = roomOfKey(key);
    const title = cleanTitle($('start-title').value);
    keepKey(room, key);
    store.set(`ip:host:${room}`, '1');
    remember(room, title);
    try {
      if (title) sessionStorage.setItem(wantedTitle(room), title);
    } catch {}
    location.assign(`/r/${room}`);
  });

  const items = [];
  for (const { r, t, c, n } of recentRooms()) {
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(r)) continue;
    const copy = parseCopy(store.get(`ip:doc:${r}`));
    if (!copy) continue;
    let preview = '';
    let label = '';
    try {
      const d = new Y.Doc();
      Y.applyUpdate(d, copy.update);
      const L = LANGS[langOf(d.getMap('pad'))];
      label = L.label;
      const lines = d.getText(L.key).toString().split('\n');
      const decl = /^\s*(pub(\(\w+\))?\s+)?(async\s+)?(def|class|fn|function|struct|enum|impl|trait)\b/;
      const comment = /^\s*(#|\/\/|\/\*|\*)/;
      preview = (lines.find((l) => decl.test(l)) || lines.find((l) => l.trim() && !comment.test(l)) || '').trim();
      d.destroy();
    } catch {}
    const started = store.get(`ip:host:${r}`) === '1';
    items.push(
      el('li', {},
        el('a', { href: `/r/${r}` },
          n ? el('span', { class: 'tname' }, cleanTitle(n)) : null,
          el('code', { class: 'preview' }, preview.slice(0, 60) || '(empty)'),
          el('span', { class: 'meta' }, `${label ? `${label} · ` : ''}${started ? 'started' : 'joined'} · ${ago(t)}${c ? ' · closed' : ''}`),
        ),
      ),
    );
  }
  if (items.length) {
    $('recent').hidden = false;
    $('recent-list').replaceChildren(...items);
  }

  const tpls = recentTemplates().map(({ id, name, t }) =>
    el('li', {},
      el('a', { href: `/t/${id}` },
        el('span', { class: 'tname' }, name || 'Untitled template'),
        el('span', { class: 'meta' }, `opened ${ago(t)}`),
      ),
    ),
  );
  if (tpls.length) {
    $('recent-tpls').hidden = false;
    $('recent-tpls-list').replaceChildren(...tpls);
  }

  // A note from the page before (a template's, after deleting it).
  try {
    const flash = sessionStorage.getItem('ip:flash');
    sessionStorage.removeItem('ip:flash');
    if (flash) toast(flash);
  } catch {}
}

// ---------------------------------------------------------------- room

async function room(roomId) {
  $('room').hidden = false;
  // The interviewer's own link from the private page carries the room's key after #: keep the key,
  // and take it out of the address bar (and out of anything copied from there).
  const given = /^#key=(.*)$/.exec(location.hash)?.[1];
  if (given !== undefined) {
    if (ROOM_KEY_RE.test(given) && roomOfKey(given) === roomId) {
      keepKey(roomId, given);
      store.set(`ip:host:${roomId}`, '1');
    }
    history.replaceState(null, '', location.pathname + location.search);
  }
  const starter = store.get(`ip:host:${roomId}`) === '1'; // this browser started the room

  // The document starts empty. Which copy of the room goes into it, this browser's, the others' or the
  // saved code, waits for the server's word (saving.js); until it's here nobody can type.
  const doc = new Y.Doc();
  const pad = doc.getMap('pad');
  const stdin = doc.getText('stdin');
  const output = doc.getArray('output');
  const run = doc.getMap('run');
  const saving = new RoomSaving(doc, {
    copy: parseCopy(store.get(`ip:doc:${roomId}`)),
    lang: store.get('ip:lang'), // a room this page starts begins in the language this browser used last
    onState: (state) => showSaveState(state),
    onSettled: () => render(),
    reload: () => location.reload(),
  });
  let closed = false; // the room was closed for good (roomClosed below)
  let viewing = false; // closed, and this page shows its code to the room's maker (read-only, only here)
  let keptThere = false; // ...and the server keeps that code for them
  const ready = () => saving.settled && !closed;

  let saveTimer = null;
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!saving.settled || closed) return; // nothing of the room here yet (keep the copy there is), or nothing to keep
    if (store.set(`ip:doc:${roomId}`, formatCopy(saving.gen, doc))) remember(roomId, title);
  };
  doc.on('update', () => (saveTimer ??= setTimeout(save, 1000)));
  addEventListener('pagehide', save);
  addEventListener('pageshow', (e) => e.persisted && location.reload()); // back/forward cache

  let name = store.get('ip:name') || '';

  // Presence. Other people's states arrive from their browsers, so clean them up before the editor
  // (which puts colours into style attributes) sees them. This listener must be registered first.
  const awareness = new Awareness(doc);
  awareness.on('change', ({ added, updated }) => {
    for (const id of added.concat(updated)) {
      if (id === doc.clientID) continue;
      const s = awareness.getStates().get(id);
      if (!s || typeof s !== 'object') continue;
      if (!s.user || typeof s.user !== 'object') s.user = {};
      s.user.name = cleanName(s.user.name) || 'Someone';
      if (!HEX.test(s.user.color)) s.user.color = '#8b8d98';
      s.user.colorLight = s.user.color + '33';
    }
  });
  const color = starter ? COLORS[0] : COLORS[1 + (doc.clientID % (COLORS.length - 1))];
  awareness.setLocalState({ user: { name, color, colorLight: color + '33' }, py: null });

  // The name is asked for while the page connects, so a closed room says so straight away. Until it's
  // given, the others don't see this browser (present, below), and it shows no code. But it's in the
  // room all the same: the first one in has the document for whoever comes next, named or not.
  const naming = new AbortController();
  if (!name) {
    $('room').classList.add('nameless');
    askName('', false, naming.signal).then((n) => {
      $('room').classList.remove('nameless');
      if (!n) return; // the room is closed
      name = n;
      store.set('ip:name', n);
      const s = awareness.getLocalState();
      if (s) awareness.setLocalState({ ...s, user: { ...s.user, name: n } });
    });
  }

  // Two people with one colour: the lower client id keeps it (arbitrary, but everyone agrees).
  awareness.on('change', () => {
    const me = awareness.getLocalState();
    if (!me) return;
    const states = [...awareness.getStates()].filter(([id, s]) => id !== doc.clientID && s?.user);
    if (!states.some(([id, s]) => s.user.color === me.user.color && id < doc.clientID)) return;
    const taken = new Set(states.map(([, s]) => s.user.color));
    const free = COLORS.find((c) => !taken.has(c));
    if (free) awareness.setLocalState({ ...me, user: { ...me.user, color: free, colorLight: free + '33' } });
  });

  const provider = new RelayProvider(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/${roomId}`, doc, awareness, {
    params: () => saving.params(),
    present: () => !!name,
    yields: () => !saving.whole(),
    onHello: (hello) => {
      if (closed) return false;
      const go = saving.onHello(hello);
      setCloses(hello.closes);
      syncTitle(cleanTitle(hello.title));
      render();
      return go;
    },
    onControl: (msg) => {
      if (msg.t === 'closes') setCloses(msg.at);
      if (msg.t === 'title') setTitle(cleanTitle(msg.title));
      saving.onControl(msg);
    },
  });
  saving.attach(provider);
  // The server is newer than this page and turned it away: reload, once a minute at most.
  provider.on('status', (status) => {
    if (status !== 'outdated') return;
    let last = 0;
    try {
      last = Number(sessionStorage.getItem('ip:outdated')) || 0;
      if (Date.now() - last > 60_000) sessionStorage.setItem('ip:outdated', String(Date.now()));
    } catch {}
    if (Date.now() - last > 60_000) location.reload();
  });
  const runner = new Runner(doc, awareness);

  const myName = () => awareness.getLocalState()?.user?.name || name;
  const here = (id) => awareness.getStates().has(id);
  /** A run is in progress while its state says so and the person running it is still here. */
  const inProgress = (st) => !!st && (st.status === 'running' || st.status === 'starting') && here(st.runner);

  const requestRun = () => {
    if (!ready() || inProgress(run.get('state'))) return;
    run.set('request', { id: randomId(10), by: myName(), runner: doc.clientID, lang: langOf(pad), at: Date.now() });
  };
  const requestStop = () => {
    const st = run.get('state');
    if (inProgress(st)) run.set('stop', { run: st.id, by: myName(), at: Date.now() });
  };

  const stdinView = createEditor($('stdin'), stdin, null, {
    onRun: requestRun,
    label: 'Program input (stdin)',
    kind: 'stdin',
    hint: LANGS[langOf(pad)].stdinHint,
    ready,
  });

  // ---- the Input box folds away; each browser remembers its own choice. Folded, its header still
  // says whether there is input, so nobody runs with stdin they forgot about.
  const sidePane = document.querySelector('.side-pane');
  const foldBtn = $('stdin-toggle');
  const showStdinNote = () => {
    const folded = sidePane.classList.contains('stdin-folded');
    const text = stdin.toString();
    const lines = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
    $('stdin-note').textContent = !folded ? '' : lines ? `${lines} line${lines === 1 ? '' : 's'}` : 'empty';
  };
  const setFolded = (folded) => {
    sidePane.classList.toggle('stdin-folded', folded);
    foldBtn.setAttribute('aria-expanded', String(!folded));
    foldBtn.title = folded ? 'Show the Input box' : 'Hide the Input box';
    showStdinNote();
  };
  foldBtn.addEventListener('click', () => {
    const folded = !sidePane.classList.contains('stdin-folded');
    store.set('ip:stdin-folded', folded ? '1' : '0');
    setFolded(folded);
    if (!folded) stdinView.focus();
  });
  stdin.observe(showStdinNote);
  setFolded(store.get('ip:stdin-folded') === '1');

  // ---- the code editor shows the room's language; everyone switches together
  const langSelect = $('lang');
  langSelect.replaceChildren(...Object.entries(LANGS).map(([id, L]) => el('option', { value: id }, L.label)));
  const undo = new Map(); // undo history per language, kept across switches
  let codeView = null;
  let shownLang = null;
  const showLang = () => {
    const id = langOf(pad);
    if (id === shownLang) return;
    shownLang = id;
    const L = LANGS[id];
    if (!undo.has(id)) undo.set(id, new Y.UndoManager(doc.getText(L.key)));
    const focused = codeView?.hasFocus;
    codeView?.destroy();
    codeView = createEditor($('editor'), doc.getText(L.key), awareness, {
      onRun: requestRun,
      label: `Code (${L.file})`,
      language: L.support(),
      indent: L.indent,
      undoManager: undo.get(id),
      maxChars: MAX_CODE_CHARS,
      ready,
    });
    if (focused) codeView.focus();
    langSelect.value = id;
    $('filename').textContent = L.file;
    $('download').title = `Download the code as ${L.file}`;
    stdinView.setHint(L.stdinHint);
  };
  const switchLang = (id) => {
    if (!viewing) store.set('ip:lang', id);
    // Starter code for a language nobody has used in this room yet. Not in a transaction with the
    // switch: the seed must stay out of the undo history.
    if (doc.getText(LANGS[id].key).length === 0) seed(doc, id);
    pad.set('lang', id);
  };
  // A language picked in a room's first moments, before the room is here: a room this page starts
  // begins in it, and any other room switches to it once its code has arrived from the others
  // (seeding before that could put starter code next to theirs).
  let pendingLang = null;
  const switchWhenHere = () => {
    if (!pendingLang || closed) return void (pendingLang = null);
    if (!ready()) return void setTimeout(switchWhenHere, 200);
    const id = pendingLang;
    pendingLang = null;
    if (langOf(pad) !== id) switchLang(id);
  };
  langSelect.addEventListener('change', () => {
    const id = langSelect.value;
    if (!isLang(id) || (closed && !viewing)) {
      langSelect.value = langOf(pad);
      return;
    }
    if (!(ready() || viewing)) {
      if (!pendingLang) setTimeout(switchWhenHere, 200);
      pendingLang = saving.lang = id;
      store.set('ip:lang', id);
      $('filename').textContent = LANGS[id].file;
      return;
    }
    switchLang(id);
    codeView.focus();
  });
  showLang();

  // ---- whether the code is saved on the server (saving.js)
  const SAVE_STATES = {
    '': ['', ''],
    saved: ['Saved', 'The code is saved on the server: this room’s link opens it again later.'],
    saving: ['Saving…', ''],
    offline: ['Not saved', 'Not connected. The changes are saved once the connection is back.'],
    'too-big': ['Not saved', `Code longer than ${MAX_CODE_CHARS.toLocaleString()} characters isn’t saved.`],
    full: ['Not saved', 'The server has no room left for saved code just now. It tries again in a minute.'],
    quota: ['Not saved', 'Too many new rooms from your network in the last hour. It tries again in a few minutes.'],
  };
  function showSaveState(state) {
    const [text, title] = SAVE_STATES[state] ?? SAVE_STATES[''];
    const e = $('save-state');
    e.textContent = text;
    e.title = title;
    e.dataset.state = state;
  }

  // ---- console: one section per run, oldest first, each with a header saying who ran it and how
  // it went; a section folds away when its header is clicked (each browser decides for itself). The
  // items carry their run id (runner.js); history.js splits them up.
  const fmt = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`);
  let runningSince = null;
  let runningId = null;
  /** How long the run in progress has been going, as far as this browser has seen it. */
  const sinceRunning = (st) => {
    if (runningId !== st.id) {
      runningId = st.id;
      runningSince = performance.now();
    }
    return performance.now() - runningSince;
  };

  /**
   * What to say about a run, in the line above the console and in the run's header: `tag` names it
   * ("Run 3 by Bob"), `detail` says how it is going or how it went, `kind` colours it. `live`: it is
   * in progress and the person running it is still here; `elapsed`: for how long, if it's running.
   */
  function describeRun(st, { live, lang, elapsed = null }) {
    // Name the language when the run was in another one than the editor now shows.
    const other = isLang(st.lang) && st.lang !== lang ? ` (${LANGS[st.lang].label})` : '';
    const tag = `Run ${st.n || ''}${st.by ? ` by ${st.by}` : ''}${other}`;
    const whose = st.runner === doc.clientID ? 'your' : `${st.by || 'their'}’s`;
    const note = typeof st.note === 'string' && st.note ? st.note.slice(0, 80) : '';
    const said = (detail, kind) => ({ tag, detail, kind });
    if ((st.status === 'running' || st.status === 'starting') && !live) {
      return said(`interrupted: ${st.by || 'they'} left during the run`, 'warn');
    }
    switch (st.status) {
      case 'starting':
        return said(`waiting for Python to load in ${whose} browser…`, 'busy');
      case 'running': {
        const compiled = st.lang === 'rust' || st.lang === 'cpp';
        const doing =
          !compiled ? 'running…'
          : st.phase === 'loading' ? `loading the ${LANGS[st.lang].label} compiler in ${whose} browser…`
          : st.phase === 'compiling' ? 'compiling…'
          : 'running…';
        return said(elapsed == null ? doing : `${doing} ${fmt(elapsed)}`, 'busy');
      }
      case 'ok': {
        const compiled = Number(st.compileMs) > 0 ? ` (compiled in ${fmt(st.compileMs)})` : '';
        return said(`finished in ${fmt(st.ms)}${compiled}`, 'ok');
      }
      case 'error':
        return said(note || `exited with code ${st.exit} after ${fmt(st.ms)}`, 'err');
      case 'stopped':
        return said(`stopped by ${st.stoppedBy || 'someone'}${typeof st.ms === 'number' ? ` after ${fmt(st.ms)}` : ''}`, 'warn');
      case 'timeout':
        return said(note || `stopped at the ${TIME_LIMIT_MS / 1000} s time limit`, 'err');
      case 'crashed':
        return said(note || 'Python crashed and was restarted', 'err');
    }
    return said('', '');
  }

  const con = $('output');
  const secs = new Map(); // run id -> {sec, el, tag, detail, time, pre}
  const foldedRuns = new Set(); // run ids whose section this browser folded
  let shown = 0; // output items drawn so far
  let lastDrawn = null; // the newest section on screen, to notice a new run
  const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

  const sectionEl = (sec) => {
    const tag = el('span', { class: 'run-tag' });
    const detail = el('span', { class: 'run-detail' });
    const time = el('time', { class: 'run-time' });
    const pre = el('pre', { class: 'run-out' });
    const node = el('details', { class: 'run', open: !foldedRuns.has(sec.id) }, el('summary', { class: 'run-head' }, tag, detail, time), pre);
    node.addEventListener('toggle', () => (node.open ? foldedRuns.delete(sec.id) : foldedRuns.add(sec.id)));
    const s = { sec, el: node, tag, detail, time, pre, key: '' };
    secs.set(sec.id, s);
    con.append(node);
    return s;
  };
  const addItems = (items) => {
    for (const it of items) {
      const id = it && typeof it === 'object' && typeof it.r === 'string' ? it.r : '';
      if (!id) continue;
      const s = secs.get(id) ?? sectionEl({ id, head: null, end: null, out: [] });
      if (addItem(s.sec, it) !== 'out') continue;
      const o = s.sec.out[s.sec.out.length - 1];
      s.pre.append(el('span', { class: `o-${o.s}` }, o.t));
    }
  };
  /** (Re)write the headers: the current run's changes as it goes, and an earlier one's can't. */
  const drawHeads = () => {
    const cur = run.get('state');
    const lang = langOf(pad);
    let newest = null;
    for (const s of secs.values()) {
      const st = sectionState(s.sec, cur);
      s.el.hidden = !st;
      if (!st) continue;
      newest = s;
      const live = st.id === cur?.id && inProgress(cur);
      const { tag, detail, kind } = describeRun(st, { live, lang, elapsed: live && st.status === 'running' ? sinceRunning(st) : null });
      const at = Number(st.at);
      const key = JSON.stringify([tag, detail, kind, live, at]);
      if (key === s.key) continue;
      s.key = key;
      s.tag.textContent = tag;
      s.detail.textContent = detail;
      s.el.dataset.kind = kind;
      s.el.toggleAttribute('data-live', live);
      s.time.textContent = at > 0 ? timeFmt.format(at) : '';
      if (at > 0) s.time.dateTime = new Date(at).toISOString();
    }
    for (const s of secs.values()) s.el.classList.toggle('newest', s === newest);
    con.classList.toggle('empty', !newest);
    return newest;
  };
  const drawOutput = (full) => {
    const atBottom = con.scrollHeight - con.scrollTop - con.clientHeight < 40;
    const top = con.scrollTop;
    if (full) {
      con.replaceChildren();
      secs.clear();
      shown = 0;
    }
    addItems(output.slice(shown));
    shown = output.length;
    const newest = drawHeads()?.sec.id ?? null;
    // Follow the output while you're at the bottom, and jump there when a new run starts.
    if (atBottom || newest !== lastDrawn) con.scrollTop = con.scrollHeight;
    else if (full) con.scrollTop = top;
    lastDrawn = newest;
  };
  output.observe((ev) => {
    // Usually a runner added to the end: draw just that. Anything else (a new run dropping the
    // oldest, Clear, another browser's copy merged in): draw everything again.
    const d = ev.changes.delta;
    const appended = (d.length === 1 && d[0].insert && shown === 0) || (d.length === 2 && d[0].retain === shown && d[1].insert);
    drawOutput(!appended);
  });
  drawOutput(true);

  // ---- everything else
  const people = $('people');
  const runBtn = $('run');
  const stopBtn = $('stop');
  $('run-key').textContent = `${MOD} ↵`;
  runBtn.title = `Run (${MOD}+Enter)`;
  let ticker = null;
  let peopleKey = '';

  function render() {
    const st = run.get('state');
    const busy = inProgress(st);
    const list = [...awareness.getStates()]
      .filter(([, s]) => s?.user)
      .map(([id, s]) => ({
        me: id === doc.clientID,
        name: s.user.name,
        color: HEX.test(s.user.color) ? s.user.color : '#8b8d98',
        running: busy && id === st.runner,
      }))
      .sort((a, b) => b.me - a.me || a.name.localeCompare(b.name));
    // Redraw the chips only when they change: render() also runs on a timer during a run, and a
    // chip replaced under the pointer would swallow a click.
    const key = JSON.stringify(list);
    if (key !== peopleKey) {
      peopleKey = key;
      people.replaceChildren(
        ...list.map((p) =>
          el('li', { class: 'person', style: { '--c': p.color } },
            el(p.me ? 'button' : 'span', p.me ? { class: 'pbtn', type: 'button', title: 'Change your name', onclick: rename } : { class: 'pbtn' },
              el('span', { class: 'dot', 'aria-hidden': 'true' }),
              el('span', { class: 'pname' }, p.name),
              p.me ? el('span', { class: 'you' }, '(you)') : null,
              p.running ? el('span', { class: 'tag' }, 'running') : null,
            ),
          ),
        ),
      );
    }

    const status = closed ? 'room-closed' : provider.status;
    const conn = $('conn');
    conn.dataset.state = status;
    conn.textContent =
      status === 'room-closed' ? (keptThere ? 'Room closed · only you can see this' : 'Room closed')
      : status === 'connected' && !ready() ? 'Opening the room…'
      : status === 'connected' ? (list.length > 1 ? 'Live' : 'Live · nobody else here yet')
      : status === 'full' ? 'Room is full'
      : status === 'outdated' ? 'This page is out of date: reload it'
      : status === 'connecting' ? 'Connecting…'
      : 'Reconnecting…';

    // where my Run would run
    const lang = langOf(pad);
    const mine = awareness.getLocalState();
    const hintEl = $('run-hint');
    hintEl.title = '';
    if (lang === 'javascript') hintEl.textContent = 'JavaScript · runs in your browser';
    else if (lang === 'rust') {
      if (mine?.rs === 'loading') hintEl.textContent = 'Loading the Rust compiler (about 40 MB the first time)…';
      else if (mine?.rs === 'unsupported') {
        hintEl.textContent = 'This browser can’t compile Rust; an up-to-date Chrome, Edge, Safari or Firefox can.';
        hintEl.title = String(mine.rsError || '');
      } else if (mine?.rs === 'error') {
        hintEl.textContent = 'The Rust compiler didn’t load here. Press Run to try again.';
        hintEl.title = String(mine.rsError || '');
      } else {
        hintEl.textContent = `Rust ${RUSTC_VERSION} · compiles and runs in your browser`;
        hintEl.title = RUST_BUILD_NOTE;
      }
    } else if (lang === 'cpp') {
      if (mine?.cc === 'loading') hintEl.textContent = 'Loading the C++ compiler (about 35 MB the first time)…';
      else if (mine?.cc === 'unsupported') {
        hintEl.textContent = 'This browser can’t compile C++.';
        hintEl.title = String(mine.ccError || '');
      } else if (mine?.cc === 'error') {
        hintEl.textContent = 'The C++ compiler didn’t load here. Press Run to try again.';
        hintEl.title = String(mine.ccError || '');
      } else {
        hintEl.textContent = `C++20 (${CLANG_LABEL}) · compiles and runs in your browser`;
        hintEl.title = CPP_BUILD_NOTE;
      }
    } else if (mine?.py === 'ready' || mine?.py === 'busy') {
      hintEl.textContent = `Python ${mine.pyVersion || ''} · runs in your browser`;
      if (mine.pyFrom === 'local') hintEl.title = 'Pyodide came from this server’s copy (jsDelivr didn’t answer)';
    } else if (mine?.py === 'error') {
      hintEl.textContent = 'Python didn’t load here. Press Run to try again.';
      hintEl.title = String(mine.pyError || '');
    } else hintEl.textContent = 'Loading Python (about 6 MB the first time)…';
    runBtn.disabled = busy || closed;
    runBtn.hidden = closed; // nothing runs in a closed room
    hintEl.hidden = closed;
    $('save-state').hidden = closed;
    runBtn.classList.toggle('busy', busy);
    $('run-label').textContent = busy ? 'Running…' : 'Run';
    stopBtn.hidden = !busy;

    // the line above the console, and the run's header in it
    const line = $('run-status');
    const d = st ? describeRun(st, { live: busy, lang, elapsed: busy && st.status === 'running' ? sinceRunning(st) : null }) : null;
    line.textContent = !d ? '' : d.detail ? `${d.tag} · ${d.detail}` : d.tag;
    line.dataset.kind = d?.kind || '';
    drawHeads();

    const ticking = busy && st.status === 'running';
    if (ticking && !ticker) ticker = setInterval(render, 200);
    if (!ticking && ticker) {
      clearInterval(ticker);
      ticker = null;
    }
  }

  async function rename() {
    const n = await askName(myName(), true);
    if (!n) return;
    store.set('ip:name', n);
    const s = awareness.getLocalState();
    if (s) awareness.setLocalState({ ...s, user: { ...s.user, name: n } });
  }

  provider.on('status', render);
  awareness.on('change', render);
  run.observe(render);
  // The language's editor is switched once the whole transaction is through, never from inside its
  // observers. A transaction can bring the language and that language's code together (this
  // browser's copy, or everything from the others when joining). If the language's observer ran
  // first, the new editor would start from the text with the code already in it, and then get the
  // code's own insert event too, later in the same round: the code would show twice (only on
  // screen, since the document has it once).
  doc.on('afterTransaction', (tr) => {
    if (!tr.changed.has(pad)) return;
    showLang();
    render();
  });
  runBtn.addEventListener('click', requestRun);
  stopBtn.addEventListener('click', requestStop);
  $('clear').addEventListener('click', () => output.delete(0, output.length));
  $('copy-link').addEventListener('click', async () => {
    const url = `${location.origin}/r/${roomId}`;
    try {
      await navigator.clipboard.writeText(url);
      toast('Invite link copied. Send it to the other person.');
    } catch {
      window.prompt('Copy this link and send it to the other person:', url);
    }
  });
  function download() {
    const L = LANGS[langOf(pad)];
    const blob = new Blob([doc.getText(L.key).toString()], { type: `${L.mime};charset=utf-8` });
    const ext = L.file.slice(L.file.lastIndexOf('.'));
    const a = el('a', { href: URL.createObjectURL(blob), download: `interview-${new Date().toISOString().slice(0, 10)}${ext}` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  $('download').addEventListener('click', download);

  // ---- closing the room for good: only a browser with the room's key (the one that made it) can
  let closing = false; // this browser asked the server to close the room
  const closeBtn = $('close-room');
  const closeDlg = $('close-dialog');
  closeBtn.hidden = !keyOf(roomId);
  closeBtn.addEventListener('click', () => closeDlg.showModal());
  $('close-cancel').addEventListener('click', () => closeDlg.close());
  $('close-download').addEventListener('click', download);
  $('close-confirm').addEventListener('click', async () => {
    const btn = $('close-confirm');
    btn.disabled = true;
    closing = true;
    await savedNow(); // the code kept is then the code on screen
    const r = await roomApi('close');
    btn.disabled = false;
    if (r?.ok) return roomClosed(true);
    if (closed) return; // the server said so on the connection meanwhile
    closing = false;
    toast(
      !r ? 'Can’t reach the server. Try again in a moment.'
      : r.body?.error === 'quota' ? 'Too many rooms closed from your network in the last hour. Try again later.'
      : 'Couldn’t close the room. Try again in a moment.',
    );
  });

  /** POST /api/rooms/<action> with this room's key (and `more`): { ok, status, body }, or null when the server can't be reached. */
  async function roomApi(action, more = {}) {
    try {
      const res = await fetch(`/api/rooms/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomId, key: keyOf(roomId), ...more }),
        cache: 'no-store',
      });
      return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
    } catch {
      return null;
    }
  }

  /** Send what isn't saved yet, and wait (a few seconds at most) until the server says it has this very code. */
  async function savedNow() {
    saving.flush();
    const st = codeState(doc);
    const has = () => (saving.saved ? saving.saved.h === codeHash(st) : Object.values(st.code).every((c) => c === null));
    for (let waited = 0; waited < 3000 && !has() && saving.online; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // ---- the room's name (relay.mjs, "Its title"): everyone sees it; whoever has the key gives it
  let title = recentRooms().find((x) => x.r === roomId)?.n ?? ''; // as this browser last saw it, until the server says
  let titleDrawn = null;
  const renameDlg = $('rename-dialog');
  // A name from the start page, which the server hasn't taken yet (it takes one only for a room that has someone in it).
  let wanted = '';
  try {
    wanted = cleanTitle(sessionStorage.getItem(wantedTitle(roomId)));
  } catch {}
  function setTitle(now) {
    title = now;
    noteTitle(roomId, title);
    showTitle();
  }
  function showTitle() {
    const mine = !closed && !!keyOf(roomId);
    const key = JSON.stringify([title, mine]);
    if (key === titleDrawn) return; // nothing new: a button replaced under the pointer would swallow a click
    titleDrawn = key;
    const e = $('room-name');
    e.hidden = !title && !mine;
    $('room').classList.toggle('named', !e.hidden);
    e.title = title;
    e.replaceChildren(
      !mine ? title
      : el('button', { class: title ? null : 'unnamed', type: 'button', title: `${title ? `Rename “${title}”` : 'Name this room'}. Everyone in the room sees its name; only you can change it.`, onclick: openRename },
          el('span', {}, title || 'Name this room')),
    );
    document.title = title ? `${title} · Interview Pad` : 'Interview Pad';
    if (!name) $('name-title').textContent = title ? `Join “${title}”` : 'Join the interview';
  }
  function doneWanting() {
    wanted = '';
    try {
      sessionStorage.removeItem(wantedTitle(roomId));
    } catch {}
  }
  /** On each connection: the name the server has for the room (`theirs`), or else the start page's, which it gets now. */
  async function syncTitle(theirs) {
    setTitle(theirs || wanted);
    if (!wanted) return;
    if (theirs) return doneWanting();
    const r = await roomApi('title', { title: wanted });
    if (!r) return; // can't be reached: the next connection tries again
    if (!r.ok) {
      setTitle('');
      toast(titleError(r));
    }
    doneWanting();
  }
  function openRename() {
    $('rename-title').textContent = title ? 'Rename this room' : 'Name this room';
    $('rename-input').value = title;
    $('rename-error').hidden = true;
    renameDlg.showModal();
    $('rename-input').select();
  }
  $('rename-cancel').addEventListener('click', () => renameDlg.close());
  $('rename-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const next = cleanTitle($('rename-input').value);
    if (next === title && !wanted) return renameDlg.close();
    const btn = $('rename-submit');
    btn.disabled = true;
    const r = await roomApi('title', { title: next });
    btn.disabled = false;
    if (!r?.ok) {
      // "gone" isn't "closed" here, which this page would have heard: the server has no such room because nobody is
      // connected to it just now, this page included, and nothing in it was ever saved.
      $('rename-error').textContent = r?.body?.error === 'gone' ? 'Not connected to the room just now. Try again in a moment.' : titleError(r);
      return void ($('rename-error').hidden = false);
    }
    doneWanting();
    setTitle(cleanTitle(r.body?.title));
    renameDlg.close();
  });
  title = wanted || cleanTitle(title);
  showTitle();

  // ---- closing by itself (relay.mjs): everyone sees when; whoever has the key can add time
  let closesAt = null;
  let closesTimer = null;
  const warned = new Set(); // minutes-left marks already announced
  const closesEl = $('closes');
  const addTimeBtn = $('add-time');
  addTimeBtn.textContent = `+${ADD_TIME_MIN} min`;
  addTimeBtn.title = `Keep the room open ${ADD_TIME_MIN} minutes longer`;
  function setCloses(at) {
    closesAt = Number.isFinite(at) ? at : null;
    showCloses();
  }
  function showCloses() {
    clearTimeout(closesTimer);
    closesTimer = null;
    const on = closesAt != null && !closed;
    const mine = !!keyOf(roomId);
    closesEl.hidden = !on;
    addTimeBtn.hidden = !on || !mine;
    if (!on) return;
    const left = closesAt - Date.now();
    const min = Math.ceil(left / 60_000);
    closesEl.dataset.soon = left <= 10 * 60_000 ? 'true' : 'false';
    closesEl.textContent =
      left <= 0 ? 'Closing…' : left < 60_000 ? 'Closes in under a minute' : min <= 15 ? `Closes in ${min} min` : `Closes at ${clockTime(closesAt)}`;
    closesEl.title =
      `The room closes by itself at ${clockTime(closesAt)}: everyone is sent out, and its link stops working.` +
      (mine ? ` Only you can still see its code then. “+${ADD_TIME_MIN} min” keeps it open longer.` : '');
    for (const m of [...warned]) if (left > m * 60_000) warned.delete(m); // time was added
    const mark = [10, 2].find((m) => left > 0 && left <= m * 60_000 && !warned.has(m));
    if (mark) {
      for (const m of [10, 2]) if (m >= mark) warned.add(m);
      toast(`This room closes in ${min} minute${min === 1 ? '' : 's'}${mine ? `: “+${ADD_TIME_MIN} min” at the top keeps it open longer.` : '.'}`);
    }
    closesTimer = setTimeout(showCloses, left > 16 * 60_000 ? 30_000 : 5000);
  }
  addTimeBtn.addEventListener('click', async () => {
    addTimeBtn.disabled = true;
    const r = await roomApi('time');
    addTimeBtn.disabled = false;
    if (r?.ok && Number.isFinite(r.body?.closes)) {
      setCloses(r.body.closes);
      return toast(`The room now closes at ${clockTime(r.body.closes)}.`);
    }
    toast(r ? 'Couldn’t add time. Try again in a moment.' : 'Can’t reach the server. Try again in a moment.');
  });

  /**
   * The room is closed for good (by this browser, by its time running out, or on the private page).
   * A browser without the room's key forgets the room and gets a note in place of it. The room's maker
   * (this browser has the key) keeps the room in its lists, and sees its code, read-only: the code on
   * screen if this page was in the room, or else the code the server kept for the key.
   */
  async function roomClosed(byMe) {
    if (closed) return;
    closed = true;
    hideToast(); // a "closes in 2 minutes" note is old news now
    clearTimeout(saveTimer);
    naming.abort();
    provider.destroy();
    saving.stop();
    for (const dlg of [closeDlg, renameDlg]) if (dlg.open) dlg.close();
    closeBtn.hidden = true;
    $('copy-link').hidden = true;
    showCloses();
    showTitle();
    runner.stop(); // nothing runs in a closed room, so nothing needs loading
    for (const um of undo.values()) um.clear(); // undo would change the code here, and nowhere else now
    if (!keyOf(roomId)) {
      forgetRoom(roomId);
      return showClosedPage();
    }
    forgetRoom(roomId, { keep: true });
    const timeUp = !byMe && closesAt != null && Date.now() > closesAt - 60_000;
    const here = saving.settled; // this page was in the room: what it shows is the room's code
    if (here) {
      viewing = true;
      render();
    }
    let r = await roomApi('code');
    if (!r) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      r = await roomApi('code');
    }
    if (!here) {
      if (r?.ok && r.body && typeof r.body.code === 'object') {
        // The code as the server kept it, in this page's document only (nothing here reaches anyone).
        const lang = isLang(r.body.lang) ? r.body.lang : 'python';
        Y.applyUpdate(doc, restoreUpdate('closedroom00', { lang, code: r.body.code }).update, 'kept');
        if (doc.getText(LANGS[lang].key).length === 0) seed(doc, lang);
        setTitle(cleanTitle(r.body.title));
        viewing = true;
        $('room').classList.add('archived');
        render();
      } else {
        if (r?.status === 404) forgetRoom(roomId); // its code wasn't kept, or was deleted: nothing left of it
        return showClosedPage(
          r?.status === 404 ? 'It’s closed, and its code wasn’t kept: it was deleted.'
          : 'It’s closed. Its code is kept for you, but it didn’t load just now: reload the page to try again.',
        );
      }
    }
    const kept = (keptThere = !!r?.ok);
    render();
    $('room').classList.add('kept');
    $('kept').hidden = false;
    $('kept-forget').hidden = !kept;
    $('kept-title').textContent = timeUp ? 'Time’s up: this room is closed' : 'This room is closed';
    $('kept-text').textContent = !kept
      ? r?.status === 404
        ? 'Its link doesn’t open it anymore, and its code wasn’t kept on the server: this tab has the only copy now. Download keeps it.'
        : 'Its link doesn’t open it anymore. Its code is kept on the server for you, but it didn’t load just now: Download keeps what this tab shows.'
      : `${here ? '' : `Closed ${clockTime(r.body.closed)}. `}Nobody can open it anymore, and only you can see its code: this browser has the room’s key${here ? ', so this room’s link shows the code here again later' : ''}. The server keeps the code sealed with that key for a year, or until you delete it.`;
    if (byMe) toast(kept ? 'Room closed. Its code is kept for you only.' : 'Room closed.');
  }
  provider.on('status', (status) => status === 'room-closed' && roomClosed(closing));

  let closedPage = false;
  /** In place of the room: a note that it's closed (`text`: something other than the usual). */
  function showClosedPage(text) {
    if (!closedPage) {
      closedPage = true;
      codeView?.destroy();
      stdinView.destroy();
    }
    $('output').replaceChildren();
    $('room').hidden = true;
    $('closed').hidden = false;
    if (text) $('closed-text').textContent = text;
    document.title = 'Room closed · Interview Pad';
  }

  $('kept-forget').addEventListener('click', async () => {
    if (!confirm('Delete this room’s code from the server for good? Nobody can get it back, you included.')) return;
    const btn = $('kept-forget');
    btn.disabled = true;
    const r = await roomApi('forget');
    btn.disabled = false;
    if (r?.ok || r?.status === 404) {
      forgetRoom(roomId);
      return showClosedPage('It’s closed, and you deleted its code for good.');
    }
    toast(r ? 'Couldn’t delete it. Try again in a moment.' : 'Can’t reach the server. Try again in a moment.');
  });
  // Ctrl/Cmd+Enter anywhere on the page (the editors handle it themselves when focused).
  addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.target.closest?.('.cm-editor, dialog')) {
      e.preventDefault();
      requestRun();
    }
  });
  render();
}

const m = ROOM_PATH.exec(location.pathname);
const t = TEMPLATE_PATH.exec(location.pathname);
if (m) room(m[1]);
else if (t) templatePage(t[1]);
else landing();
