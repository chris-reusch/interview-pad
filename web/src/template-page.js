// A template made on the site (/t/new, /t/<id>; server/templates.mjs): starter code in Python,
// JavaScript, Rust and C++, and the language rooms made from it start in. There are no accounts, so the
// template lives at its own secret link, which this page shows and asks to be bookmarked. Edits save
// on their own a moment after typing stops: the whole template each time, with the number of the save
// they follow, so two tabs (or two people with the link) can't overwrite each other unnoticed.
//
// "Make a room for a candidate" saves the template, then asks the server for a new room holding a copy
// of its code, and shows that room's link to send. The room doesn't lead back to the template, and
// later changes to the template don't change rooms already made. The room closes by itself after the
// time picked next to the button (two hours unless picked otherwise); this browser keeps the room's
// key, which names it, closes it sooner, adds time, and reads its code once it's closed.

import * as Y from 'yjs';
import { createEditor } from './editor.js';
import { LANGS, isLang, DEFAULT_LANG } from './langs.js';
import { LANG_IDS, MAX_CODE_CHARS, ROOM_KEY_RE, CLOSE_AFTER_MIN, DEFAULT_CLOSE_AFTER_MIN, cleanTitle, roomOfKey } from './schema.js';
import { $, MOD, store, el, toast, remember, noteTitle, titleError, ago, clockTime, minutesLabel, keepKey } from './ui.js';

export const TEMPLATE_PATH = /^\/t\/(new|[a-km-np-z2-9]{16})\/?$/;
const ID_RE = /^[a-km-np-z2-9]{16}$/;
const ROOM_RE = /^[A-Za-z0-9_-]{6,64}$/;
const KEEP_TEMPLATES = 20; // templates this browser lists on the start page
const KEEP_TEMPLATE_ROOMS = 12; // rooms made from one template that its page lists
const SAVE_AFTER_MS = 1200; // after the last change

/** Templates this browser made or opened, most recent first: [{ id, name, t }]. */
export function recentTemplates() {
  try {
    const list = JSON.parse(store.get('ip:tpls') || '[]');
    return Array.isArray(list) ? list.filter((x) => x && ID_RE.test(x.id)) : [];
  } catch {
    return [];
  }
}

function rememberTemplate(id, name) {
  const list = [{ id, name: String(name ?? '').slice(0, 100), t: Date.now() }, ...recentTemplates().filter((x) => x.id !== id)];
  for (const old of list.slice(KEEP_TEMPLATES)) store.del(`ip:tplrooms:${old.id}`);
  store.set('ip:tpls', JSON.stringify(list.slice(0, KEEP_TEMPLATES)));
}

function forgetTemplate(id) {
  store.set('ip:tpls', JSON.stringify(recentTemplates().filter((x) => x.id !== id)));
  store.del(`ip:tplrooms:${id}`);
}

/** Rooms this browser made from template `id`, most recent first: [{ r, t, c: when it closes, n: its name }]. */
function templateRooms(id) {
  try {
    const list = JSON.parse(store.get(`ip:tplrooms:${id}`) || '[]');
    return Array.isArray(list) ? list.filter((x) => x && ROOM_RE.test(x.r)) : [];
  } catch {
    return [];
  }
}

/**
 * One API request. Resolves to { status, body } (body: the JSON reply, or null); rejects when offline.
 * `keepalive`: it arrives even if the page is left meanwhile (at most 64 KB).
 */
async function api(method, path, body, { keepalive = false } = {}) {
  const write = method !== 'GET';
  const res = await fetch(path, {
    method,
    headers: write ? { 'Content-Type': 'application/json' } : {},
    body: write ? JSON.stringify(body ?? {}) : undefined,
    cache: 'no-store',
    keepalive,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, body: data };
}

const linkOf = (id) => `${location.origin}/t/${id}`;
const roomLink = (room) => `${location.origin}/r/${room}`;

async function copy(text, done, prompt) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    window.prompt(prompt, text);
  }
}

const STATES = {
  '': ['', ''],
  loading: ['Loading…', ''],
  saving: ['Saving…', ''],
  saved: ['Saved', 'Saved on the server: this page’s link opens it again.'],
  offline: ['Not saved', 'Can’t reach the server. It tries again in a few seconds.'],
  slow: ['Not saved', 'Too many saves in a row. It tries again in a few seconds.'],
  quota: ['Not saved', 'Too many new templates from your network in the last hour. It tries again in a minute.'],
  full: ['Not saved', 'The server has no room left for saved code just now. It tries again in a minute.'],
  'too-big': ['Not saved', `Code longer than ${MAX_CODE_CHARS.toLocaleString()} characters per language isn’t saved.`],
  conflict: ['Not saved: changed elsewhere', 'Someone changed this template (in another tab, or another person with its link) after this page loaded it.'],
  gone: ['Not saved: deleted elsewhere', 'Someone deleted this template (in another tab, or another person with its link).'],
  error: ['Not saved', 'Something went wrong on the server. It tries again shortly.'],
};

const ROOM_ERRORS = {
  quota: 'Too many new rooms from your network in the last hour. Try again later.',
  full: 'The server has no room left for saved code just now. Try again later.',
  'too-big': 'The template’s code is too long for a room.',
  gone: 'This template was deleted.',
  slow: 'Too many requests in a row. Try again in a few seconds.',
};

export async function templatePage(param) {
  $('tpl').hidden = false;
  let id = param === 'new' ? null : param;
  let rev = 0;
  let theirRev = 0; // the server's save number, when it turned ours down as out of date
  let dirty = false; // changes not sent yet
  let inFlight = null; // the save under way
  let timer = null;
  let paused = null; // 'conflict' | 'gone' | 'deleting': no saving until the person decides
  let leaving = false;

  const nameInput = $('tpl-name');
  const langSelect = $('tpl-lang');
  const stateEl = $('tpl-save');
  const startBtn = $('tpl-start');
  const deleteBtn = $('tpl-delete');
  const actions = $('tpl-actions');

  function showState(state) {
    const [text, title] = STATES[state] ?? STATES[''];
    stateEl.textContent = text;
    stateEl.title = title;
    stateEl.dataset.state = state;
    actions.replaceChildren();
    if (state === 'conflict') {
      actions.append(
        el('button', { class: 'btn small', type: 'button', title: 'Save this page’s version over the other one', onclick: () => {
          rev = theirRev;
          paused = null;
          dirty = true;
          flush();
        } }, 'Keep mine'),
        el('button', { class: 'btn small', type: 'button', title: 'Drop this page’s unsaved changes and load the saved template', onclick: () => {
          leaving = true;
          location.reload();
        } }, 'Load the saved one'),
      );
    } else if (state === 'gone') {
      actions.append(
        el('button', { class: 'btn small', type: 'button', title: 'Save what this page has as a new template, with a new link', onclick: async () => {
          forgetTemplate(id);
          id = null;
          rev = 0;
          paused = null;
          dirty = true;
          showRooms();
          await flush();
          if (id) toast('Saved as a new template, with a new link: bookmark this page again.');
        } }, 'Save as a new template'),
      );
    }
  }

  // ---- the "bookmark this" box: the one thing to get right, since nothing else leads back here
  function showKeep() {
    const saved = id !== null;
    $('tpl-keep').dataset.saved = String(saved);
    $('tpl-keep-title').textContent = saved
      ? 'Bookmark this page: its link is the only way back to this template'
      : 'No accounts here: once saved, this template’s link is the only way back to it';
    $('tpl-keep-text').replaceChildren(
      ...(saved
        ? [
            'There are no profiles or sign-ins, so nothing else remembers it for you. Press ',
            el('kbd', {}, `${MOD}+D`),
            ' to bookmark it, or copy the link somewhere safe. Anyone who has the link can open, change and delete the template, so keep it to yourself: candidates get a room’s link instead (rooms don’t lead back here). A template nobody opens for a year is deleted.',
          ]
        : [
            'Start typing and the template is saved under its own secret link, which shows up here. Bookmark it or keep it somewhere safe: without the link there’s no way back to the template.',
          ]),
    );
    $('tpl-link-row').hidden = !saved;
    if (saved) $('tpl-link').value = linkOf(id);
    startBtn.disabled = deleteBtn.disabled = !saved;
    startBtn.title = saved ? 'Make a new room with this template’s code, to send to a candidate' : 'Type something first: the template must be saved';
  }

  // ---- load
  const doc = new Y.Doc();
  const texts = Object.fromEntries(LANG_IDS.map((l) => [l, doc.getText(l)]));
  let name = '';
  let lang = isLang(store.get('ip:lang')) ? store.get('ip:lang') : DEFAULT_LANG;
  if (id) {
    showState('loading');
    let r = null;
    try {
      r = await api('GET', `/api/templates/${id}`);
    } catch {}
    if (r?.status !== 200 || !r.body || !isLang(r.body.lang)) {
      if (r?.status === 404) forgetTemplate(id);
      return missing(r);
    }
    ({ name, lang, rev } = r.body);
    doc.transact(() => {
      for (const l of LANG_IDS) if (typeof r.body.code?.[l] === 'string') texts[l].insert(0, r.body.code[l]);
    }, 'load');
    rememberTemplate(id, name);
    showState('saved');
  }
  showKeep();

  function missing(r) {
    showState('');
    $('tpl-keep').dataset.saved = 'missing';
    $('tpl-keep-title').textContent = r?.status === 404 ? 'No template at this link' : 'Couldn’t open this template';
    $('tpl-keep-text').replaceChildren(
      r?.status === 404
        ? 'It was deleted, or nobody opened it for a year, or the link is incomplete (a template’s link ends in 16 letters and digits).'
        : r?.status === 429
          ? 'Too many requests from your network just now. Reload the page in a few seconds.'
          : 'Can’t reach the server, or it had a problem. Reload the page to try again.',
      ' ',
      el('a', { href: '/t/new' }, 'Make a new template'),
      ' or ',
      el('a', { href: '/' }, 'go to the start page'),
      '.',
    );
    $('tpl-link-row').hidden = true;
    $('tpl-pane').hidden = true;
    startBtn.hidden = deleteBtn.hidden = true;
  }

  // ---- name and starting language
  const setTitle = () => (document.title = `${nameInput.value.trim() || 'Untitled template'} · Interview Pad template`);
  nameInput.value = name;
  setTitle();
  langSelect.replaceChildren(...Object.entries(LANGS).map(([l, L]) => el('option', { value: l }, L.label)));
  langSelect.value = lang;

  // ---- one editor, switched between the three languages' code by the tabs
  const tabs = $('tpl-tabs');
  const undo = Object.fromEntries(LANG_IDS.map((l) => [l, new Y.UndoManager(texts[l])]));
  let shown = null;
  let view = null;
  const tabButtons = Object.fromEntries(
    LANG_IDS.map((l) => [
      l,
      el('button', { class: 'tab', type: 'button', role: 'tab', id: `tpl-tab-${l}`, 'aria-controls': 'tpl-editor', onclick: () => showTab(l, true) },
        LANGS[l].label, el('span', { class: 'tab-note' })),
    ]),
  );
  tabs.replaceChildren(...LANG_IDS.map((l) => tabButtons[l]));
  const showTabNotes = () => {
    for (const l of LANG_IDS) {
      const empty = texts[l].length === 0;
      tabButtons[l].querySelector('.tab-note').textContent = empty ? ' (empty)' : '';
      tabButtons[l].title = empty ? `No ${LANGS[l].label} code: rooms get the usual ${LANGS[l].label} starter code` : '';
    }
  };
  function showTab(l, focus = false) {
    if (l !== shown) {
      shown = l;
      const L = LANGS[l];
      view?.destroy();
      view = createEditor($('tpl-editor'), texts[l], null, {
        onRun: () => {},
        label: `Starter code (${L.file})`,
        language: L.support(),
        indent: L.indent,
        undoManager: undo[l],
        maxChars: MAX_CODE_CHARS,
        hint: `Empty: rooms made from this template get the usual ${L.label} starter code here. Type or paste the ${L.label} code a candidate should start from.`,
      });
      for (const [k, b] of Object.entries(tabButtons)) b.setAttribute('aria-selected', String(k === l));
      $('tpl-file').textContent = L.file;
    }
    if (focus) view.focus();
  }
  for (const t of Object.values(texts)) t.observe(showTabNotes);
  showTabNotes();
  showTab(lang);

  // ---- saving
  const snapshot = () => ({
    name: nameInput.value,
    lang: langSelect.value,
    code: Object.fromEntries(LANG_IDS.map((l) => [l, texts[l].toString() || null])),
  });
  const schedule = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(flush, ms);
  };
  const changed = () => {
    dirty = true;
    if (paused) return;
    showState('saving');
    schedule(SAVE_AFTER_MS);
  };

  /** Save now if there's anything to save; resolves once the template is saved or the save failed. */
  async function flush() {
    clearTimeout(timer);
    timer = null;
    while (inFlight) await inFlight;
    if (!dirty || paused) return;
    inFlight = send().finally(() => (inFlight = null));
    await inFlight;
  }

  async function send() {
    const body = snapshot();
    dirty = false;
    showState('saving');
    let r;
    try {
      r = id ? await api('PUT', `/api/templates/${id}`, { ...body, rev }) : await api('POST', '/api/templates', body);
    } catch {
      dirty = true;
      showState('offline');
      return schedule(5000);
    }
    if ((r.status === 200 || r.status === 201) && Number.isInteger(r.body?.rev)) {
      if (!id) {
        if (!ID_RE.test(r.body.id)) return showState('error');
        id = r.body.id;
        history.replaceState(null, '', `/t/${id}`);
        showKeep();
        const keep = $('tpl-keep');
        keep.classList.remove('flash');
        void keep.offsetWidth; // restart the animation
        keep.classList.add('flash');
      }
      rev = r.body.rev;
      rememberTemplate(id, body.name);
      if (dirty) schedule(SAVE_AFTER_MS);
      else showState('saved');
      return;
    }
    dirty = true;
    const why = r.body?.error;
    if (r.status === 409) {
      paused = 'conflict';
      theirRev = Number(r.body?.rev) || rev;
      return showState('conflict');
    }
    if (r.status === 404) {
      paused = 'gone';
      return showState('gone');
    }
    if (why === 'quota' || r.status === 507) {
      showState(why === 'quota' ? 'quota' : 'full');
      return schedule(60_000);
    }
    if (r.status === 429) {
      showState('slow');
      return schedule(5000);
    }
    if (r.status === 413) return showState('too-big'); // the next edit tries again
    showState('error');
    schedule(15_000);
  }

  doc.on('update', (_u, origin) => origin !== 'load' && changed());
  nameInput.addEventListener('input', () => {
    setTitle();
    changed();
  });
  langSelect.addEventListener('change', () => {
    showTab(langSelect.value);
    changed();
  });
  addEventListener('beforeunload', (e) => {
    if (!leaving && (dirty || inFlight) && paused !== 'deleting') {
      flush();
      e.preventDefault();
      e.returnValue = '';
    }
  });
  addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flush());

  $('tpl-copy').addEventListener('click', () =>
    copy(linkOf(id), 'Link copied. Keep it somewhere safe: it’s the only way back to this template.', 'Copy this template’s link and keep it somewhere safe:'),
  );
  $('tpl-link').addEventListener('focus', (e) => e.target.select());

  // ---- rooms made from it in this browser
  function showRooms() {
    const list = id ? templateRooms(id) : [];
    $('tpl-rooms').hidden = !list.length;
    $('tpl-rooms-list').replaceChildren(
      ...list.map(({ r, t, c, n }) =>
        el('li', {},
          el('a', { href: `/r/${r}`, title: `Open the room (${roomLink(r)})` }, cleanTitle(n) || `Room ${r.slice(0, 4)}…`),
          el('span', { class: 'muted' }, ` made ${ago(t)}${Number.isFinite(c) ? (c > Date.now() ? `, closes ${clockTime(c)}` : ', closed') : ''} `),
          el('button', { class: 'btn small', type: 'button', title: 'Copy this room’s link, to send to the candidate', onclick: () =>
            copy(roomLink(r), 'Room link copied. Send it to the candidate.', 'Copy this room’s link and send it to the candidate:') }, 'Copy link'),
        ),
      ),
    );
  }
  showRooms();

  // ---- make a room for a candidate
  const afterSelect = $('tpl-close-after');
  afterSelect.replaceChildren(
    ...CLOSE_AFTER_MIN.map((m) => el('option', { value: String(m), selected: m === DEFAULT_CLOSE_AFTER_MIN }, minutesLabel(m))),
    el('option', { value: '0' }, 'never (close it yourself)'),
  );
  afterSelect.value = String(DEFAULT_CLOSE_AFTER_MIN);
  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    try {
      await flush();
      if (!id || dirty) return toast(paused ? 'Sort out the save first (see the note at the top).' : 'The template isn’t saved yet. Try again in a moment.');
      const after = Number(afterSelect.value);
      let r = null;
      try {
        r = await api('POST', `/api/templates/${id}/rooms`, { closeAfter: after });
      } catch {}
      if (r?.status !== 201 || !ROOM_RE.test(r.body?.room ?? '')) {
        return toast(r ? ROOM_ERRORS[r.body?.error] ?? 'Couldn’t make a room. Try again in a moment.' : 'Can’t reach the server.');
      }
      const room = r.body.room;
      const key = ROOM_KEY_RE.test(r.body.key ?? '') && roomOfKey(r.body.key) === room ? r.body.key : null;
      if (key) keepKey(room, key); // to close it, add time, and read its code once it's closed
      const closes = Number.isFinite(r.body.closes) ? r.body.closes : null;
      store.set(`ip:host:${room}`, '1'); // this browser made it: its person is the interviewer
      remember(room);
      store.set(`ip:tplrooms:${id}`, JSON.stringify([{ r: room, t: Date.now(), ...(closes ? { c: closes } : {}) }, ...templateRooms(id)].slice(0, KEEP_TEMPLATE_ROOMS)));
      showRooms();
      roomMade(room, key, closes, after);
    } finally {
      startBtn.disabled = !id;
    }
  });

  let made = null; // the room the dialog shows: { room, key, title }
  function roomMade(room, key, closes, after) {
    const dlg = $('room-dialog');
    made = { room, key, title: '' };
    $('room-title-input').value = '';
    $('room-title-note').textContent = '';
    $('room-link').value = roomLink(room);
    $('room-open').href = `/r/${room}`;
    $('room-closes').textContent = closes
      ? `It closes by itself at ${clockTime(closes)} (in ${minutesLabel(after)}): everyone is sent out and its link stops working. In the room you can add time, or close it sooner. Afterwards only you can see its code.`
      : 'It stays open until you close it (Close room, in the room). Afterwards only you can see its code.';
    $('room-own').value = key ? `${roomLink(room)}#key=${key}` : '';
    $('room-own').closest('.link-row').hidden = !key;
    $('room-own').closest('.link-row').previousElementSibling.hidden = !key;
    dlg.showModal();
    $('room-copy').focus();
  }

  // Naming the room: on the button, on Enter, or on leaving the box, so a name typed just before opening the room
  // counts too.
  const note = (text, bad = false) => {
    $('room-title-note').textContent = text;
    $('room-title-note').classList.toggle('bad', bad);
  };
  async function nameRoom() {
    const { room, key, title: was } = made;
    const title = cleanTitle($('room-title-input').value);
    if (!key || title === was) return;
    made.title = title;
    note('');
    let r = null;
    try {
      r = await api('POST', '/api/rooms/title', { room, key, title }, { keepalive: true });
    } catch {}
    const still = made.room === room && made.title === title; // not another room's dialog by now, or another name
    if (r?.status !== 200) {
      if (still) made.title = was;
      return still && note(titleError(r), true);
    }
    noteTitle(room, cleanTitle(r.body?.title));
    showRooms();
    if (still) note(title ? `It’s called “${title}” now.` : 'It has no name now.');
  }
  $('room-title-input').addEventListener('change', nameRoom);
  $('room-title-save').addEventListener('click', nameRoom);
  $('room-copy').addEventListener('click', () =>
    copy($('room-link').value, 'Room link copied. Send it to the candidate.', 'Copy this room’s link and send it to the candidate:'),
  );
  $('room-own-copy').addEventListener('click', () =>
    copy($('room-own').value, 'Your own link copied. Keep it to yourself: it carries the room’s key.', 'Copy your own link to the room, and keep it to yourself:'),
  );
  $('room-link').addEventListener('focus', (e) => e.target.select());
  $('room-own').addEventListener('focus', (e) => e.target.select());
  $('room-close').addEventListener('click', () => $('room-dialog').close());

  // ---- delete
  deleteBtn.addEventListener('click', async () => {
    if (!id) return;
    if (!confirm('Delete this template for good? Its link stops working for everyone who has it. Rooms already made from it keep their code.')) return;
    const was = paused;
    paused = 'deleting';
    clearTimeout(timer);
    while (inFlight) await inFlight;
    let r = null;
    try {
      r = await api('DELETE', `/api/templates/${id}`);
    } catch {}
    if (r?.status === 204 || r?.status === 404) {
      forgetTemplate(id);
      leaving = true;
      try {
        sessionStorage.setItem('ip:flash', 'Template deleted.');
      } catch {}
      return location.assign('/');
    }
    paused = was;
    if (dirty && !paused) schedule(SAVE_AFTER_MS);
    toast(r ? 'Couldn’t delete it. Try again in a moment.' : 'Can’t reach the server.');
  });

  if (!id) nameInput.focus();
}
