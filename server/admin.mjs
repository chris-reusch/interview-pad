// The private page, for whoever runs the site: the saved code (the rooms by last use, each one's code
// and who opened it, the latest visits, a search, "look up a link"), names for rooms that only this page
// shows (next to the ones their makers gave them, which everyone in the room sees), the code templates,
// and "new room" (named, from a template, closing by itself after a while), which gives the link to
// send and the interviewer's own link (with the room's key, which lets their page close the room and
// read its code once it's closed), and "close room", for any room. A closed room's code is sealed for
// its key (seal.mjs), so this page can't show it. The store has only hashes of room ids (store.mjs), so
// this page can't link to a room it didn't just make.
//
// Visitors' addresses come with roughly where they are, when there's an IP-location database (geo.mjs,
// GEO_DB): looked up here, never sent anywhere.
//
// It has no login. It listens on a port of its own (ADMIN_PORT), which whoever runs the site keeps off
// the internet: on localhost or a VPN, never behind the public proxy. This page's own templates live
// only here: the public site has no way to list or read them, and a template's code reaches a room only
// when a room is made from it here. Templates people make on the site (templates.mjs) are listed here
// too, by the hash of their link (this page can't show the links), to look at or delete.
//
// Every value goes into the page escaped, and the page runs no script (its CSP allows none). Requests
// must name this server by IP address or by a name in `hosts` (ADMIN_HOSTS), so a web page can't reach
// it through DNS rebinding. Changes are POSTs from its own forms: a POST whose Origin isn't this page's
// is refused, so another site open in the same browser can't make changes through it.

import http from 'node:http';
import { LANG_IDS, DEFAULT_LANG, MAX_CODE_CHARS, MAX_TITLE, ROOM_KEY_RE, CLOSE_AFTER_MIN, DEFAULT_CLOSE_AFTER_MIN, cleanTitle, isLang, roomOfKey } from '../web/src/schema.js';
import { roomKey } from './store.mjs';

const LABEL = { python: 'Python', javascript: 'JavaScript', rust: 'Rust', cpp: 'C++' };
const PAGE = 50;
const MAX_NAME = 100;
const MAX_TEMPLATES = 500;
const MAX_BODY = 1024 * 1024; // three languages at MAX_CODE_CHARS, form-encoded
const ROOM_IN_LINK = /(?:^|\/r\/)([A-Za-z0-9_-]{6,64})\/?(?:[?#].*)?$/;
const IP_HOST = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-fA-F:.]+\])(:\d+)?$/;
const KEY_RE = /^[0-9a-f]{64}$/;

const OSES = [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/CrOS/, 'ChromeOS'], [/Mac OS X|Macintosh/, 'macOS'], [/Windows/, 'Windows'], [/Linux/, 'Linux']];
const BROWSERS = [
  [/Edg(?:A|iOS)?\/(\d+)/, 'Edge'], [/OPR\/(\d+)/, 'Opera'], [/FxiOS\/(\d+)/, 'Firefox'], [/Firefox\/(\d+)/, 'Firefox'],
  [/HeadlessChrome\/(\d+)/, 'Headless Chrome'], [/CriOS\/(\d+)/, 'Chrome'], [/Chrome\/(\d+)/, 'Chrome'], [/Version\/(\d+)[\d.]* .*Safari\//, 'Safari'],
];

/** A short name for a User-Agent: "Chrome 131, macOS". */
export function browserLabel(ua) {
  if (!ua) return 'no user agent';
  const os = OSES.find(([re]) => re.test(ua))?.[1];
  for (const [re, name] of BROWSERS) {
    const m = re.exec(ua);
    if (m) return `${name} ${m[1]}${os ? `, ${os}` : ''}`;
  }
  return ua.slice(0, 60);
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const when = (t) => {
  const s = Math.max(0, (Date.now() - t) / 1000);
  const ago = s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
  return `<time datetime="${new Date(t).toISOString()}" title="${esc(new Date(t).toISOString())}">${ago}</time>`;
};
// A moment in the server's time zone (the environment variable TZ), then how long ago. ZONE is that
// zone's short name: "PT", "Germany Time", "GMT+0".
const CLOCK = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const ZONE = esc(new Intl.DateTimeFormat('en-US', { timeZoneName: 'shortGeneric' }).formatToParts().find((p) => p.type === 'timeZoneName').value);
const at = (t) => `${esc(CLOCK.format(new Date(t)))} <span class="muted">(${when(t)})</span>`;
// A moment ahead: the time, then how long from now.
const ahead = (t) => {
  const min = Math.max(0, Math.round((t - Date.now()) / 60_000));
  const left = min < 60 ? `in ${min} min` : `in ${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
  return `${esc(CLOCK.format(new Date(t)))} <span class="muted">(${left})</span>`;
};
/** "2 hours", for CLOSE_AFTER_MIN. */
const afterLabel = (m) => (m === 1440 ? '1 day' : m % 60 ? `${m} minutes` : m === 60 ? '1 hour' : `${m / 60} hours`);

/** A name as typed into a form: one line, trimmed, at most MAX_NAME characters. */
const cleanName = (s) => String(s ?? '').replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_NAME);
/** Code from a textarea: browsers send its line breaks as CRLF. */
const cleanCode = (s) => String(s ?? '').replace(/\r\n?/g, '\n');

const STYLE = `
  :root { color-scheme: light dark; --muted: #6b7280; --line: #8883; font: 14px/1.45 system-ui, sans-serif; }
  body { margin: 2rem auto; max-width: 1100px; padding: 0 1rem; }
  h1 { font-size: 1.3rem; margin: 0 0 .3rem; } h2 { font-size: 1.05rem; margin: 1.6rem 0 .4rem; }
  nav { margin: .2rem 0 .6rem; } nav a { margin-right: 1rem; font-weight: 600; }
  .muted { color: var(--muted); } a { color: #3e63dd; }
  form.inline { display: inline-flex; gap: .4rem; margin: .8rem 1.2rem .8rem 0; }
  form.block { display: grid; gap: .7rem; margin: .8rem 0; max-width: 100%; }
  form.block label { display: grid; gap: .25rem; font-weight: 600; } form.block label .muted { font-weight: 400; }
  input, select { font: inherit; padding: .3rem .5rem; } input[type=text], input:not([type]) { min-width: 18rem; }
  button { font: inherit; padding: .3rem .8rem; justify-self: start; }
  textarea { font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; padding: .5rem; width: 100%; box-sizing: border-box; tab-size: 4; }
  table { border-collapse: collapse; width: 100%; } th, td { text-align: left; padding: .35rem .6rem; border-bottom: 1px solid var(--line); }
  th { font-weight: 600; } td.n { text-align: right; font-variant-numeric: tabular-nums; } code { font-size: .92em; }
  pre { background: #8881; border: 1px solid var(--line); border-radius: 6px; padding: .8rem; overflow: auto; max-height: 70vh;
        font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre; tab-size: 4; }
  .note { padding: .6rem .8rem; border: 1px solid var(--line); border-radius: 6px; margin: .8rem 0; }
  .link { font: 15px ui-monospace, SFMono-Regular, Menlo, monospace; user-select: all; }
  .danger { color: #c0392b; }
`;

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

/** Read a form POST's body (application/x-www-form-urlencoded), at most MAX_BODY bytes. */
function readForm(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('too big'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

/**
 * @param {object} o
 * @param {string} [o.publicUrl]  the site's own address (PUBLIC_URL), for the links of rooms made here
 * @param {{where(ip: string): string|null, describe(): string}|null} [o.geo]  IP locations (geo.mjs)
 */
export function startAdmin({ port, host = '127.0.0.1', store, relay = null, templates = null, hosts = [], publicUrl = '', geo = null, log = () => {} }) {
  const names = hosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
  const hostOk = (h) => !!h && (IP_HOST.test(h) || names.includes(h.replace(/:\d+$/, '').toLowerCase()));
  const base = publicUrl.replace(/\/+$/, '');
  const roomLink = (id) => `${base}/r/${id}`;

  const header = () => {
    const { rooms, bytes, visits, linkTemplates = 0, closed = 0 } = store.stats();
    const cap = relay ? ` of ${(relay.o.maxBytes / 1048576).toFixed(0)} MB` : '';
    const ttl = relay ? `; rooms nobody opens for ${relay.o.ttlDays} days are deleted` : '';
    let saves = '';
    if (relay) {
      const { since, ok, ...no } = relay.saves;
      const down = Object.entries(no).filter(([, n]) => n).map(([why, n]) => `${why} ${n}`).join(', ');
      saves = `<br>Saves since the server started (${esc(CLOCK.format(new Date(since)))} ${ZONE}): ${ok} taken, ${down ? `turned down: ${esc(down)}` : 'none turned down'}.`;
    }
    return `<h1><a href="/">Interview Pad: private page</a></h1>
<nav><a href="/">Rooms</a><a href="/new">New room</a><a href="/templates">Templates</a></nav>
<p class="muted">${rooms} room${rooms === 1 ? '' : 's'} with saved code and ${linkTemplates} template${linkTemplates === 1 ? '' : 's'} made on the site, ${(bytes / 1048576).toFixed(2)} MB${cap}${ttl}. ${closed} room${closed === 1 ? '' : 's'} closed.
Visit log: ${visits} entr${visits === 1 ? 'y' : 'ies'} (one per room and address).${saves}<br>
Rooms are stored under a hash of their link, so this page can't link to them; paste a link or a room id below to find its room.</p>
<form class="inline" action="/" method="get"><input name="q" placeholder="Search names and code" aria-label="Search names and code"><button>Search</button></form>
<form class="inline" action="/link" method="get"><input name="u" placeholder="Paste a room link or id" aria-label="Room link or id"><button>Look up</button></form>`;
  };

  const place = (ip) => {
    try {
      return geo.where(ip) ?? 'not known';
    } catch (err) {
      log(`admin: IP location: ${err.message}`);
      return 'not known';
    }
  };
  const visitCols = geo ? 7 : 6;
  // DB-IP's license (CC BY 4.0) asks for this wherever its locations show.
  const geoNote = () =>
    geo
      ? `<p class="muted">Locations are rough: often only the region is right, and a VPN or a phone network shows where its exit is. They come from a copy of DB-IP’s free database on this server (${esc(geo.describe())}), so no address is sent anywhere to be looked up. <a href="https://db-ip.com" target="_blank" rel="noopener noreferrer">IP Geolocation by DB-IP</a></p>`
      : '';
  // A room by this page's own name for it, then in quotes what the people in it see it called; or else by its key.
  const roomCell = (key, name, title) =>
    `<a href="/room/${esc(key)}">${name ? esc(name) : title ? `“${esc(title)}”` : `<code>${esc(key.slice(0, 12))}</code>`}</a>${name && title ? ` <span class="muted">“${esc(title)}”</span>` : ''}`;
  const visitRows = (vs, withRoom) =>
    vs.map((v) => `<tr>${withRoom ? `<td>${roomCell(v.room, v.name, v.title)}</td>` : ''}<td><code>${esc(v.ip)}</code></td>${geo ? `<td>${esc(place(v.ip))}</td>` : ''}
<td title="${esc(v.ua)}">${esc(browserLabel(v.ua))}</td><td>${at(v.first)}</td><td>${at(v.last)}</td><td class="n">${v.n.toLocaleString('en-US')}</td></tr>`).join('\n');
  const visitHead = (withRoom) =>
    `<thead><tr>${withRoom ? '<th>Room</th>' : ''}<th>Address</th>${geo ? '<th>Where (roughly)</th>' : ''}<th>Browser</th><th>First (${ZONE})</th><th>Last (${ZONE})</th><th class="n">Times</th></tr></thead>`;
  const chars = (n) => (n == null ? '<td class="n muted">starter</td>' : `<td class="n">${n.toLocaleString('en-US')}</td>`);

  const list = (url) => {
    const q = (url.searchParams.get('q') || '').slice(0, 200);
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get('from')) || 0));
    const { total, rows } = store.list({ q, limit: PAGE, offset });
    const trs = rows
      .map((r) => `<tr><td>${roomCell(r.id, r.name, r.title)}</td><td>${when(r.at)}</td><td>${esc(LABEL[r.lang] || r.lang)}</td>${LANG_IDS.map((l) => chars(r.chars[l])).join('')}
<td class="n">${r.people ?? 0}</td></tr>`)
      .join('\n');
    const more = offset + rows.length < total ? `<p><a href="/?${new URLSearchParams({ ...(q ? { q } : {}), from: offset + PAGE })}">Next ${PAGE}</a></p>` : '';
    const title = q ? `Rooms whose name or code contains “${esc(q)}”: ${total}` : `Rooms with saved code, most recently used first`;
    const latest = q || offset ? '' : `<h2>Latest visits</h2>
<p class="muted">Who opened which room, newest first (every room, saved or not).</p>
<table>${visitHead(true)}<tbody>${visitRows(store.recentVisits(PAGE), true) || `<tr><td colspan="${visitCols}" class="muted">None yet.</td></tr>`}</tbody></table>${geoNote()}`;
    return page(
      'Interview Pad',
      `${header()}<h2>${title}</h2>
<table><thead><tr><th>Room (name, or key)</th><th>Last used</th><th>Language</th>${LANG_IDS.map((l) => `<th class="n">${LABEL[l]} chars</th>`).join('')}<th class="n">People</th></tr></thead>
<tbody>${trs || `<tr><td colspan="7" class="muted">None.</td></tr>`}</tbody></table>${more}${latest}`,
    );
  };

  const room = (key, url) => {
    if (!KEY_RE.test(key)) return null;
    const r = store.get(key);
    const vs = store.visits(key);
    const name = store.nameOf(key);
    const called = store.titleOf(key); // what the people in it see
    const closedAt = store.closedAt(key);
    const sealed = store.sealOf(key); // rooms the server made: their code can be kept when they close
    if (!r && !vs.length && !name && !called && closedAt == null && !sealed) return null;
    const made = url.searchParams.get('made') || '';
    const k = url.searchParams.get('key') || '';
    // The interviewer's own link carries the room's key after #: their page keeps it (and takes it out
    // of the address bar), and can then close the room. Browsers never send what's after # anywhere.
    const own = ROOM_KEY_RE.test(k) && roomOfKey(k) === made ? `${roomLink(made)}#key=${k}` : '';
    const madeNote =
      made && /^[A-Za-z0-9_-]{6,64}$/.test(made) && roomKey(made) === key && closedAt == null
        ? `<div class="note"><strong>New room made.</strong> Its link, to send to the candidate (this page can show it only now):<br>
<span class="link">${esc(roomLink(made))}</span>${own ? `<br><br>Your own link, the same room with its key: open it yourself, and your page can rename the room, close it after the interview, and show you its code once it’s closed. Keep it to yourself.<br>
<span class="link">${esc(own)}</span>${base ? ` · <a href="${esc(own)}" target="_blank" rel="noopener noreferrer">open it</a>` : ''}` : base ? ` · <a href="${esc(roomLink(made))}" target="_blank" rel="noopener noreferrer">open it</a>` : ''}${sealed?.closes ? `<br><br>It closes by itself ${ahead(sealed.closes)}; your own link can add time.` : ''}</div>`
        : '';
    const kept = closedAt != null && store.sealedCode(key) != null;
    const shut =
      closedAt != null
        ? `<p class="note"><strong>Closed</strong> ${at(closedAt)}, and its link opens nothing anymore. ${
            kept
              ? 'Its code is kept, sealed with the room’s key: only the interviewer’s own link (or the browser that made the room) can show it, so this page can’t. It goes a year after closing, or when they delete it.'
              : 'Its code isn’t kept: it was deleted (closed before code was kept, or by its maker, or this server never had the room’s key to keep it for).'
          }</p>`
        : `<h2 class="danger">Close the room</h2>
${sealed?.closes ? `<p>It closes by itself ${ahead(sealed.closes)}.</p>` : ''}<p class="muted">For good: everyone in it is sent away, and its link opens nothing from then on. ${
            sealed
              ? 'Its code is kept, sealed for whoever has the room’s key (the interviewer’s own link); this page can’t read it.'
              : 'Its code is deleted: the room was made in a browser, so this server never had its key to keep the code for.'
          } This page’s name for it and who opened it stay here.</p>
<form class="inline" action="/room/${esc(key)}/close" method="post"><label><input type="checkbox" name="sure" value="1"> Yes, close it</label><button>Close room</button></form>`;
    const rename = `${called ? `<p>In the room it’s called <strong>“${esc(called)}”</strong>: its maker named it, and everyone in the room sees that.</p>` : ''}
<form class="inline" action="/room/${esc(key)}/name" method="post">
<input name="name" value="${esc(name ?? '')}" maxlength="${MAX_NAME}" placeholder="Name this room, on this page only" aria-label="This page’s own name for the room"><button>${name ? 'Rename' : 'Name it'}</button></form>`;
    const who = `<h2>Who opened it</h2>
<p class="muted">Every address whose browser connected to this room, from the server’s own log. A page that reconnects counts again.</p>
${vs.length ? `<table>${visitHead(false)}<tbody>${visitRows(vs, false)}</tbody></table>${geoNote()}` : '<p class="muted">Nobody since the log started.</p>'}`;
    const title = name || called ? esc(name || `“${called}”`) : `Room <code>${esc(key.slice(0, 12))}</code>`;
    if (!r) {
      return page(
        name || called || `Room ${key.slice(0, 12)}`,
        `${header()}${madeNote}<h2>${title}</h2>${rename}
<p class="muted">Key ${esc(key)}</p>${closedAt != null ? '' : '<p class="note">No saved code: nobody has typed in this room yet, or its code was deleted.</p>'}${shut}${who}`,
      );
    }
    const blocks = LANG_IDS.map((l) =>
      r.code[l] == null
        ? `<h2>${LABEL[l]}</h2><p class="muted">Starter code (nobody typed in it).</p>`
        : `<h2>${LABEL[l]}${l === r.lang ? ' <span class="muted">(the room’s language)</span>' : ''}</h2>
<p class="muted">${r.code[l].length.toLocaleString('en-US')} characters, ${r.code[l].split('\n').length} lines</p><pre>${esc(r.code[l])}</pre>`,
    ).join('\n');
    return page(
      name || called || `Room ${key.slice(0, 12)}`,
      `${header()}${madeNote}<h2>${title}</h2>${rename}
<p class="muted">Key ${esc(key)}<br>Language ${esc(isLang(r.lang) ? LABEL[r.lang] : r.lang)} · last used ${when(r.at)} · generation ${esc(r.gen)}</p>${who}${blocks}${shut}`,
    );
  };

  const langSelect = (value) =>
    `<select name="lang">${LANG_IDS.map((l) => `<option value="${l}"${l === value ? ' selected' : ''}>${LABEL[l]}</option>`).join('')}</select>`;

  const templatesPage = (url) => {
    const ts = store.templates();
    const trs = ts
      .map((t) => `<tr><td><a href="/templates/${t.id}">${esc(t.name)}</a></td><td>${esc(LABEL[t.lang] || t.lang)}</td>${LANG_IDS.map((l) => chars(t.chars[l])).join('')}
<td>${when(t.at)}</td><td><a href="/new?template=${t.id}">New room from it</a></td></tr>`)
      .join('\n');
    const gone = url.searchParams.get('deleted') ? '<p class="note">Template deleted.</p>' : '';
    const ls = store.linkTemplates();
    const lrows = ls
      .map((t) => `<tr><td><a href="/site-templates/${esc(t.id)}">${t.name ? esc(t.name) : '<span class="muted">(no name)</span>'}</a></td><td>${esc(LABEL[t.lang] || t.lang)}</td>${LANG_IDS.map((l) => chars(t.chars[l])).join('')}
<td class="n">${t.rev.toLocaleString('en-US')}</td><td>${when(t.made)}</td><td>${when(t.at)}</td></tr>`)
      .join('\n');
    const ttl = templates ? ` Templates nobody opens or uses for ${templates.o.ttlDays} days are deleted.` : '';
    return page(
      'Templates',
      `${header()}${gone}<h2>Templates (this page’s own)</h2>
<p class="muted">Code a new room can start from. Only this page shows them; people in a room see a template’s code only in a room made from it.</p>
<p><a href="/templates/new">New template</a></p>
<table><thead><tr><th>Name</th><th>Starts in</th>${LANG_IDS.map((l) => `<th class="n">${LABEL[l]} chars</th>`).join('')}<th>Changed</th><th></th></tr></thead>
<tbody>${trs || '<tr><td colspan="7" class="muted">None yet.</td></tr>'}</tbody></table>
<h2>Templates made on the site</h2>
<p class="muted">Anyone can make one at <code>/t/new</code>, and make rooms from it. Each lives at its own secret link, which only the people its maker gave it to have:
the server keeps a hash of the link, so this page can’t show or open the links, only the templates.${ttl} Most recently used first.</p>
<table><thead><tr><th>Name</th><th>Starts in</th>${LANG_IDS.map((l) => `<th class="n">${LABEL[l]} chars</th>`).join('')}<th class="n">Saves</th><th>Made</th><th>Last used</th></tr></thead>
<tbody>${lrows || '<tr><td colspan="8" class="muted">None yet.</td></tr>'}</tbody></table>`,
    );
  };

  /** A template made on the site, by the hash of its link: to look at, or delete. */
  const siteTemplate = (key) => {
    const t = KEY_RE.test(key) ? store.linkTemplate(key) : null;
    if (!t) return null;
    const title = t.name || '(no name)';
    const blocks = LANG_IDS.map((l) =>
      t.code[l] == null
        ? `<h2>${LABEL[l]}</h2><p class="muted">Empty: rooms made from it get the usual starter code.</p>`
        : `<h2>${LABEL[l]}${l === t.lang ? ' <span class="muted">(rooms start in it)</span>' : ''}</h2>
<p class="muted">${t.code[l].length.toLocaleString('en-US')} characters, ${t.code[l].split('\n').length} lines</p><pre>${esc(t.code[l])}</pre>`,
    ).join('\n');
    return page(
      title,
      `${header()}<h2>Template made on the site: ${esc(title)}</h2>
<p class="muted">Key ${esc(key)}<br>Rooms start in ${esc(LABEL[t.lang] || t.lang)} · made ${at(t.made)} · last used ${at(t.at)} · saved ${t.rev.toLocaleString('en-US')} time${t.rev === 1 ? '' : 's'}</p>
${blocks}
<h2 class="danger">Delete</h2><form class="inline" action="/site-templates/${esc(key)}/delete" method="post">
<label><input type="checkbox" name="sure" value="1" required> Delete “${esc(title)}”</label><button>Delete template</button></form>
<p class="muted">Its link stops working for everyone who has it. Rooms already made from it keep their code.</p>`,
    );
  };

  const templateForm = (t, note = '') => {
    const isNew = t.id == null;
    const action = isNew ? '/templates/new' : `/templates/${t.id}`;
    const areas = LANG_IDS.map(
      (l) => `<label><span>${LABEL[l]} <span class="muted">(empty: the usual starter code)</span></span>
<textarea name="${l}" rows="14" maxlength="${MAX_CODE_CHARS}" spellcheck="false">${esc(t.code[l] ?? '')}</textarea></label>`,
    ).join('\n');
    const del = isNew
      ? ''
      : `<h2 class="danger">Delete</h2><form class="inline" action="/templates/${t.id}/delete" method="post">
<label><input type="checkbox" name="sure" value="1" required> Delete “${esc(t.name)}”</label><button>Delete template</button></form>
<p class="muted">Rooms already made from it keep their code.</p>`;
    return page(
      isNew ? 'New template' : t.name,
      `${header()}${note}<h2>${isNew ? 'New template' : `Template: ${esc(t.name)}`}</h2>
${isNew ? '' : `<p><a href="/new?template=${t.id}">New room from this template</a></p>`}
<form class="block" action="${action}" method="post">
<label>Name <input name="name" value="${esc(t.name ?? '')}" maxlength="${MAX_NAME}" required></label>
<label>The room starts in ${langSelect(t.lang)}</label>
${areas}
<button>${isNew ? 'Add template' : 'Save template'}</button></form>${del}`,
    );
  };

  const newRoomPage = (url) => {
    const pick = Number(url.searchParams.get('template')) || 0;
    const ts = store.templates();
    const options = [`<option value="">None: starter code</option>`, ...ts.map((t) => `<option value="${t.id}"${t.id === pick ? ' selected' : ''}>${esc(t.name)} (${LABEL[t.lang] || esc(t.lang)})</option>`)].join('');
    return page(
      'New room',
      `${header()}<h2>New room</h2>
<p class="muted">Makes a room with its code already saved, and gives you its link to send. Both names can be changed later: the interview’s in the room, with your own link to it, and this page’s here.</p>
<form class="block" action="/new" method="post">
<label><span>Interview name <span class="muted">(optional; everyone in the room sees it)</span></span> <input name="title" maxlength="${MAX_TITLE}" placeholder="e.g. Sam’s interview"></label>
<label><span>Name on this page <span class="muted">(optional; only this page shows it)</span></span> <input name="name" maxlength="${MAX_NAME}" placeholder="e.g. Alex, backend, Dec 16"></label>
<label>Template <select name="template">${options}</select></label>
<label>Language, with no template ${langSelect(DEFAULT_LANG)}</label>
<label>Closes by itself after <select name="closeAfter">${CLOSE_AFTER_MIN.map((m) => `<option value="${m}"${m === DEFAULT_CLOSE_AFTER_MIN ? ' selected' : ''}>${afterLabel(m)}</option>`).join('')}<option value="0">Never: close it yourself</option></select></label>
<p class="muted">When it closes, everyone in it is sent away and its link stops working. Its code is kept, sealed: only your own link to the room (with its key) shows it.</p>
<button>Make the room</button></form>`,
    );
  };

  const problem = (status, title, text) => [status, page(title, `${header()}<p class="note">${text}</p>`)];

  /** The changes. Each returns [status, html] or [303, location]. */
  const post = async (path, form) => {
    if (path === '/templates/new' || /^\/templates\/\d+$/.test(path)) {
      const id = path === '/templates/new' ? null : Number(path.split('/')[2]);
      if (id != null && !store.template(id)) return problem(404, 'Not found', 'No such template.');
      if (id == null && store.templates().length >= MAX_TEMPLATES) return problem(400, 'Too many', `There are ${MAX_TEMPLATES} templates already.`);
      const t = { id, name: cleanName(form.get('name')), lang: isLang(form.get('lang')) ? form.get('lang') : DEFAULT_LANG, code: {} };
      for (const l of LANG_IDS) t.code[l] = cleanCode(form.get(l)) || null;
      if (!t.name) return [400, templateForm(t, '<p class="note">Give the template a name.</p>')];
      if (LANG_IDS.some((l) => (t.code[l]?.length ?? 0) > MAX_CODE_CHARS)) {
        return [400, templateForm(t, `<p class="note">At most ${MAX_CODE_CHARS.toLocaleString('en-US')} characters per language.</p>`)];
      }
      const saved = store.putTemplate({ ...t, at: Date.now() });
      return [303, `/templates/${saved}?saved=1`];
    }
    let m = /^\/templates\/(\d+)\/delete$/.exec(path);
    if (m) {
      if (form.get('sure') !== '1') return problem(400, 'Not deleted', 'Tick the box to delete the template.');
      if (!store.deleteTemplate(Number(m[1]))) return problem(404, 'Not found', 'No such template.');
      return [303, '/templates?deleted=1'];
    }
    m = /^\/site-templates\/([0-9a-f]{64})\/delete$/.exec(path);
    if (m) {
      if (form.get('sure') !== '1') return problem(400, 'Not deleted', 'Tick the box to delete the template.');
      if (!(templates ? templates.removeKey(m[1]) : store.deleteLinkTemplate(m[1]))) return problem(404, 'Not found', 'No such template.');
      log('a template made on the site was deleted on the private page');
      return [303, '/templates?deleted=1'];
    }
    if (path === '/new') {
      if (!relay) return problem(503, 'Unavailable', 'This page isn’t connected to the server’s rooms.');
      const tid = form.get('template') || '';
      const t = /^\d{1,9}$/.test(tid) ? store.template(Number(tid)) : null;
      if (tid && !t) return problem(404, 'Not found', 'No such template.');
      const lang = t ? t.lang : isLang(form.get('lang')) ? form.get('lang') : DEFAULT_LANG;
      const after = Number(form.get('closeAfter') ?? DEFAULT_CLOSE_AFTER_MIN);
      if (after !== 0 && !CLOSE_AFTER_MIN.includes(after)) return problem(400, 'Not made', 'Pick when the room closes.');
      let id, key;
      try {
        ({ id, key } = relay.createRoom({ lang, code: t ? t.code : {}, name: cleanName(form.get('name')), title: cleanTitle(form.get('title')), closes: after ? Date.now() + after * 60_000 : null }));
      } catch (err) {
        if (err.message === 'full') return problem(507, 'Full', 'The saved code has reached its size limit, so no room can be added.');
        if (err.message === 'too-big') return problem(400, 'Too big', 'That template has more code than a room may save.');
        throw err;
      }
      log('a room was made on the private page');
      return [303, `/room/${roomKey(id)}?made=${id}&key=${key}`];
    }
    m = /^\/room\/([0-9a-f]{64})\/close$/.exec(path);
    if (m) {
      if (form.get('sure') !== '1') return problem(400, 'Not closed', 'Tick the box to close the room.');
      if (!relay) return problem(503, 'Unavailable', 'This page isn’t connected to the server’s rooms.');
      if (!relay.closeKey(m[1])) return problem(404, 'Not found', 'Nothing saved or logged for that room.');
      log('a room was closed on the private page');
      return [303, `/room/${m[1]}`];
    }
    m = /^\/room\/([0-9a-f]{64})\/name$/.exec(path);
    if (m) {
      const key = m[1];
      store.setName(key, cleanName(form.get('name')), Date.now());
      // A room with nothing left to show (no code, visits or name) has no page: back to the list.
      return [303, store.get(key) || store.visits(key).length || store.nameOf(key) || store.titleOf(key) || store.closedAt(key) != null ? `/room/${key}` : '/'];
    }
    return problem(404, 'Not found', 'Not found.');
  };

  const server = http.createServer(async (req, res) => {
    const send = (code, html, extra = {}) => {
      res.writeHead(code, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
        // Not no-referrer: with it, browsers send "Origin: null" on this page's own form POSTs, and
        // those would be refused below. same-origin still sends other sites nothing.
        'Referrer-Policy': 'same-origin',
        'X-Robots-Tag': 'noindex, nofollow',
        ...extra,
      });
      res.end(req.method === 'HEAD' ? undefined : html);
    };
    const redirect = (location) => {
      res.writeHead(303, { Location: location, 'Cache-Control': 'no-store' });
      res.end();
    };
    if (!hostOk(req.headers.host)) return send(421, page('Wrong host', '<p>This page answers only to the server’s IP address and to the names in ADMIN_HOSTS.</p>'));
    let url;
    try {
      url = new URL(req.url, 'http://admin');
    } catch {
      return send(400, page('Bad request', '<p>Bad request.</p>'));
    }
    try {
      if (req.method === 'POST') {
        // Only this page's own forms: browsers send Origin with every POST, and another site's is its own.
        if (req.headers.origin !== `http://${req.headers.host}`) return send(403, page('Refused', '<p>Changes are only taken from this page’s own forms.</p>'));
        if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers['content-type'] || '')) return send(415, page('Refused', '<p>Not a form.</p>'));
        const [status, out] = await post(url.pathname, await readForm(req));
        return status === 303 ? redirect(out) : send(status, out);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, page('No', '<p>Not here.</p>'), { Allow: 'GET, HEAD, POST' });
      if (url.pathname === '/') return send(200, list(url));
      if (url.pathname.startsWith('/room/')) {
        const html = room(url.pathname.slice('/room/'.length), url);
        return html ? send(200, html) : send(404, page('Not found', `${header()}<p class="note">Nothing saved or logged for that room.</p>`));
      }
      if (url.pathname === '/link') {
        const m = ROOM_IN_LINK.exec((url.searchParams.get('u') || '').trim());
        if (!m) return send(400, page('Not a link', `${header()}<p class="note">That doesn’t look like a room link (…/r/&lt;room id&gt;).</p>`));
        const key = roomKey(m[1]);
        if (!store.get(key) && !store.visits(key).length && !store.nameOf(key) && !store.titleOf(key) && store.closedAt(key) == null) {
          return send(404, page('Not found', `${header()}<p class="note">Nothing for room <code>${esc(m[1])}</code> (key <code>${key.slice(0, 12)}</code>): no saved code, and nobody in the visit log.</p>`));
        }
        return redirect(`/room/${key}`);
      }
      if (url.pathname === '/templates') return send(200, templatesPage(url));
      if (url.pathname === '/templates/new') return send(200, templateForm({ id: null, name: '', lang: DEFAULT_LANG, code: {} }));
      const tm = /^\/templates\/(\d+)$/.exec(url.pathname);
      if (tm) {
        const t = store.template(Number(tm[1]));
        if (!t) return send(404, page('Not found', `${header()}<p class="note">No such template.</p>`));
        return send(200, templateForm(t, url.searchParams.get('saved') ? '<p class="note">Saved.</p>' : ''));
      }
      if (url.pathname === '/new') return send(200, newRoomPage(url));
      if (url.pathname.startsWith('/site-templates/')) {
        const html = siteTemplate(url.pathname.slice('/site-templates/'.length));
        return html ? send(200, html) : send(404, page('Not found', `${header()}<p class="note">No such template.</p>`));
      }
      return send(404, page('Not found', `${header()}<p class="note">Not found.</p>`));
    } catch (err) {
      if (err.status === 413) return send(413, page('Too big', '<p>That form is too big.</p>'));
      log(`admin: ${err.message}`);
      return send(500, page('Error', '<p>Something went wrong with the database.</p>'));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
