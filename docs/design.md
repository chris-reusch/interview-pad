# How Interview Pad works

The details, for whoever wants to change it or check it. The [README](../README.md) says what it does and how to
run it.

## How it works

```
 browser A ──┐                         ┌── browser B
  editor     │   WebSocket relay       │    editor
  Yjs doc  ◄─┼──► server (Node) ◄──────┼──► Yjs doc
  runner     │   passes frames on,     │    runner
             │   runs nothing,         │
             │   saves the code        │
```

- **The room is a Yjs document** held by the browsers in it. Yjs is a CRDT, so simultaneous edits merge
  without conflicts. The document holds the language, one code buffer per language, the stdin box, the run
  requests and the console output.
- **The server is a dumb relay** (`server/relay.mjs`). It forwards each binary frame to the others in the
  room, prefixed with the sender's id. The browsers run the Yjs sync and presence protocols among
  themselves (`web/src/provider.js`):
  - On connect, and whenever someone joins, a browser sends sync step 1 and its presence.
  - Every step 1 gets a step 2 back.
  - The server only adds join/leave notices, so presence clears at once when a tab closes.
  - Someone who hasn't given a name yet isn't in anyone's list, and sees no code. Their browser syncs all the
    same: as the first one in, it has the room for whoever comes next.
  - It also saves each room's code, which the browsers send it as text (below).
- **Tabs in the background stay in the room.** Chrome freezes all but the few tabs used last, for most of every
  minute, and hangs up a frozen page's WebSocket: whoever had been in several other tabs would leave the room
  and come back, again and again. It doesn't freeze a page that holds a Web Lock, so a page in a room holds one
  (`stayAwake` in `provider.js`). To see it happen, start Chrome 159 or later with
  `--enable-features=InfiniteTabsFreezing:num_protected_tabs/0` and leave a room in a hidden tab for a few minutes.
- **Running code.** Run writes a request into the document, naming the presser's own browser as the runner.
  That browser runs the code and writes the output back, in batches, tagged with the run id.
  - Anyone can press Run or Stop, and anyone can leave; nobody's tab is special.
  - If two people press Run at the same moment, the shared state settles on one run, and the other runner
    drops out: it marks its run abandoned, and the consoles hide it.
  - See `web/src/runner.js`.
- **The console keeps the runs.** Each run gets its own section, oldest first: a header with who ran it, in
  which language if not the room's current one, how it went and when, then its output. The header sticks
  to the top while you scroll through a long output, and clicking it folds the run away (each browser
  folds for itself). A new run drops the oldest, keeping the last 20 and at most 100,000 characters of the
  earlier ones' output (`web/src/history.js`); **Clear** empties it for everyone. The line next to
  "Output" shows the current run, live.

### Where a room lives

On the server, as text, and in the browsers that have been in it.

- **The saved code** (`server/store.mjs`, one SQLite file): one row per room, under the SHA-256 of the
  room's id, so nothing in the database leads to a room. A row holds the room's language and each
  language's code as text (null while it's the starter code), the room's generation and Yjs state vector
  (below), and when the room was last used. Not the Input box, the console, or people's names. What the room
  is called is in a table of its own (`titles`, below).
- **What's deleted leaves the file.** SQLite alone would only mark its place in the file as free, so the code of a closed
  room would still be there for whoever has the file. So it's overwritten (`secure_delete`), and the write-ahead log,
  which holds earlier versions of what changed, is emptied as soon as a room closes, and hourly. A database from
  before this is written anew, once, when the server starts.
- **Who opened it** (table `visits`, same file): one row per room and client address, with the browser
  (User-Agent), when that address first and last connected, and how many times. At most 100 addresses per
  room and 20,000 in all; past that the oldest go, those of rooms with no saved code first. They go with the
  room after 90 days. Only the private page shows them, each address with roughly where it is (below).
- **When it's saved** (`web/src/saving.js`): the browser of whoever typed sends the code 1.5 s after the
  change, and again on leaving the page. The others send it only if no save came within 6 to 9 s (whoever
  typed left first). The status bar says **Saved** once the server has the code that's on screen. The
  server writes a room's row at most once a second, and when its last person leaves. A room that only has
  the starter code isn't saved.
- **Coming back:** the first browser into an empty room gets the saved code. A room nobody opens for 90
  days is deleted.
- **Joining others:** the browsers in the room send the document, and until all of it is there nobody can type
  into the new one. If it doesn't come within 2.5 s, the server asks the others who has it. They may be gone
  without a goodbye (a laptop shut, a network lost), which takes the server up to a minute to notice. If
  nobody says they have it within another 2.5 s, everyone is sent to connect again, and the first one back
  gets the saved code.
- **Each browser's copy.** Every browser in a room also keeps the room's document in its localStorage
  (`ip:doc:<room>`, as `<generation>:<base64 Yjs update>`) and remembers the last 20 rooms. A copy that has
  everything saved, and more (edits that hadn't reached the server when the tab closed), comes back into
  the room, and the server saves it.
- **Generations.** Two copies rebuilt from the same saved text would merge into the code twice. So when a
  room starts again from its saved code, it starts a new generation, and only copies of the current one
  come in. An older copy takes the room as it is. A copy without a generation (from
  an older version) comes in only while the room has nothing saved. The rules are at the top of `server/relay.mjs`.
- **Download** saves the code to a file.

### What a room is called

Whoever starts an interview can give it a name, such as "Sam's interview", and everyone in the room sees it: at the
top of the room, in the tab's title, when they're asked for their own name ("Join “Sam's interview”"), and in their
browser's list of recent rooms. In the code it's the room's *title*, because the private page has names of its own for
rooms (next section), which the room never sees.

- **Giving one.** The start page has a box for it next to the one for your own name, and so has the dialog that comes
  with a room made from a template. In the room, its maker clicks the name to change it, or to take it away. That takes
  the room's key (`POST /api/rooms/title`; "Closing a room" below says what the key is), so on the others' pages it's
  only text.
- **What it may be** (`cleanTitle` in `web/src/schema.js`): one line of at most 80 characters, in any script, without
  control characters and the marks that turn the text around them. Pages show it as text, never as HTML.
- **On its way.** The server takes a name only for a room that someone is in, or whose code it has, so nobody can fill the
  database with names of rooms that don't exist. A room from the start page is neither yet, so that page leaves the name
  in the tab's sessionStorage (`ip:title:<room>`), and the room's page sends it once it's connected. The server tells a
  browser the name when it connects (`hello`), and everyone in the room when it changes (`title`).
- **Kept** in table `titles`, under the room's hash. It counts toward the 64 MB cap, and goes when the room's code
  and its visits are gone. When the room closes, the name is sealed along with the code (below): from then on only the
  maker sees it.

### Names and templates on the private page

On the private page (`ADMIN_PORT`; see the README), whoever runs the site can:

- **name a room** for themselves, such as "Sam, backend, June 3". The name (table `names`, under the room's hash) shows
  only on that page, in its lists and its search, next to what the room is called by the people in it. They never see
  it.
- **keep templates**: named starter code for any of the four languages, and the language the room starts
  in (table `templates`). Only the private page lists or shows them. The public site has no way to read
  them.
- **make a room**, with both kinds of name, from a template or from the usual starter code, closing by itself after 30
  minutes to a day (2 hours unless picked otherwise), or never. Its code is saved before anyone joins, so
  the first browser in gets it. The page shows the room's link once, to send, and the interviewer's own
  link: the same room with its key after `#`, so the page that opens it can close the room, add time,
  and show its code once it's closed (below). Neither is stored anywhere, as with every room.
- **close any room** (below), with a box to tick. The room's page then says when it was closed, and
  whether its code is kept. Kept code is sealed for the room's key, which this page doesn't have, so it
  can't show it.

### Templates made on the site (public, no accounts)

Anyone can make a template at **/t/new**: a name, starter code for Python, JavaScript, Rust and C++ (each one
optional; an empty one gives rooms the usual starter code), and the language rooms start in. There are no
accounts, so:

- **The link is the only way back.** A template lives at its own secret link, `/t/<16 characters>` (80
  random bits, made by the server). The page asks, in a band across the top, to bookmark it (Ctrl/⌘+D) or
  copy the link somewhere safe, and the start page says the same. The browser also lists the templates it
  opened (localStorage `ip:tpls`), with a note that this list is no substitute for a bookmark.
- **The link is the key.** Anyone who has it can open, change, delete or make rooms from the template.
  Nothing lists templates (`GET /api/templates` is 405), except the private page.
- **Saving** is automatic, 1.2 s after the last change: the whole template, with the number of the save it
  follows (`rev`). A save from a page that is behind (another tab, another person with the link) is turned
  down (409), and the page says so and offers **Keep mine** or **Load the saved one**. A template deleted
  meanwhile can be saved again as a new one, with a new link.
- **Make a room for a candidate** saves the template, then makes a room with its code (`POST
  /api/templates/<id>/rooms`, which counts as a new room for the address), and shows that room's link to
  copy and send, with **Open the room**. The room has a copy of the code: changing the template later
  doesn't change it, and nothing in the room leads back to the template. The template's page lists the
  rooms this browser made from it, each with **Copy link** and when it closes (localStorage
  `ip:tplrooms:<id>`).
- **The room closes by itself** after the time picked next to the button: 30 minutes, 1, 2, 4 or 8 hours,
  a day, or never. **2 hours** is picked unless you pick otherwise. The dialog says when, and also gives
  the interviewer's own link (the room with its key after `#`), for opening it in another browser.
- **Stored** in table `link_templates` under the SHA-256 of the id, like rooms, with the name, language,
  code, `rev`, when it was made and last used. The bytes count toward the 64 MB cap. A template nobody
  opens, saves or makes a room from for 365 days is deleted (`TEMPLATE_TTL_DAYS`); opening one writes its
  "last used" at most once a day.
- **The private page** lists them (name, language, size, saves, made, last used), shows their code, and can
  delete one. It can't show their links.

The API (`server/server.mjs`, `server/templates.mjs`), JSON both ways:

| Request | Body | Answer |
|---------|------|--------|
| `POST /api/templates` | `{name, lang, code: {python, javascript, rust, cpp}}` | 201 `{id, rev}` |
| `GET /api/templates/<id>` | | `{name, lang, code, rev, made}` |
| `PUT /api/templates/<id>` | `{name, lang, code, rev}` | `{rev}`, or 409 `{error: "conflict", rev}` |
| `DELETE /api/templates/<id>` | | 204 |
| `POST /api/templates/<id>/rooms` | `{closeAfter}`: minutes (30, 60, 120, 240, 480, 1440; 0 never; default 120) | 201 `{room, key, closes}` (the key closes the room, below) |
| `POST /api/rooms/close` | `{room, key}` | `{closed: true}` (below) |
| `POST /api/rooms/code` | `{room, key}` | `{closed, saved, lang, code, title}`: a closed room's code, and its name |
| `POST /api/rooms/forget` | `{room, key}` | `{deleted: true}`: that code, deleted for good |
| `POST /api/rooms/time` | `{room, key}` | `{closes}`: 30 minutes more before it closes by itself |
| `POST /api/rooms/title` | `{room, key, title}` | `{title}`: what the room is called now (`""`: nothing) |

Errors are `{error}`: `bad` 400, `forbidden` 403, `gone` 404, `too-big` 413, `quota`/`rate`/`slow` 429,
`full` 507.

### Closing a room after the interview

Whoever made a room can close it for good, so nobody can open it again: **Close room** at the top of the
room, which only their page shows. A room made from a template also closes by itself when its time is up.
Its code stays, sealed so that only the room's key reads it: its maker can look at it again, and nobody
else can, the private page and the database included.

- **The key.** A room's id is made from a key: 24 random characters (120 bits), and the room id is 12 characters made
  from the first 12 bytes of the key's SHA-256 (`roomOfKey` in `web/src/schema.js`). The browser that starts
  a room on the start page makes the key and keeps it (localStorage `ip:keys`, the newest 200). A room made
  from a template gets its key from the server along with its id, and the template's page keeps it. A room
  made on the private page comes with the interviewer's own link, `/r/<id>#key=<key>`; the page that opens
  it keeps the key and takes it out of the address bar. Browsers never send what follows `#`. The server
  stores no keys: `POST /api/rooms/close {room, key}` checks that the key makes that id. The id doesn't
  give the key away. Rooms made by an older version have no key, and only the private page can close them.
- **Closing** (`relay.mjs`, `closeKey`): the page first sends what isn't saved yet, then everyone in the
  room is sent away (close code 4010), and the room is remembered as closed (table `closed`, under its
  hash), so its link opens nothing from then on. A browser that connects to it gets 4010 straight away.
  Without the key, its page shows "This room is closed" and forgets its own copy (`ip:doc:<room>`, the
  room list). With the key, the page keeps all that (the room list marks it closed) and shows the code,
  read-only, with a note: the code on screen if it was in the room, or else the code the server kept. The
  language menu still switches between the languages' code, and **Download** works. The private page keeps
  the visit log and its own name for the room.
- **The code is kept, sealed** (`server/seal.mjs`), and so is the room's name: a key pair (X25519) is made from
  the room's key. The code and the name (JSON, deflated) are encrypted with AES-256-GCM under a key agreed
  between that pair's public half and a new key pair made for each seal (HKDF-SHA256). Only the private half,
  which only the room's key makes, opens it. The server keeps the public half (table `seals`) for the rooms it made: the private
  page's, and those made from templates. Closing with the key brings the public half along, so a room made
  in a browser is kept too. A room with neither (made in a browser, closed on the private page) has its
  code deleted, and the private page says so before closing it.
- **Reading it** (`POST /api/rooms/code {room, key}`): the server checks the key, opens the seal and
  answers with the code and the name. Nothing else can: not the private page, not a copy of the database. **Delete its
  code for good**, on the page, deletes it (`POST /api/rooms/forget`); the room stays closed.
- **Closing by itself**: a room made from a template (or on the private page) has a closing time (table
  `seals`, column `closes`). The relay looks every 30 s and closes the rooms whose time is up, just as
  their maker would. Everyone in the room sees when it closes, at the top ("Closes at 4:30 PM", then "Closes
  in 12 min" for the last 15 minutes), and is told 10 and 2 minutes before. The maker's page has **+30
  min** (`POST /api/rooms/time`), up to a day ahead, and everyone in the room hears of the new time.
- **The private page** closes any room, by its hash, and shows when a room was closed and closes, and
  whether its code is kept.
- A closed room, and its kept code, is remembered for a year and at most 50,000 of them (the oldest go
  first). The kept code counts toward the 64 MB cap. After that its link would open an empty room.
- The page asks for a name while it connects, so a closed room's link says so straight away.

### Where visitors are (private)

The private page's visit lists say roughly where each address is: "Toronto, Ontario,
Canada". The answer comes from DB-IP's free **IP to City Lite** database, a 125 MB MaxMind DB file kept
on the server (`GEO_DB`), so no address is ever sent anywhere to be looked up.

- `server/geo.mjs` reads the file in place, through a fixed 1 MB cache, so the server stays small.
  A lookup takes about 0.1 ms. `test/geo.test.mjs` checks it against files made in the test, and against
  `mmdb-lib` on the real file (26,000 random addresses).
- `scripts/geo.mjs <dir>` fetches the current month's file (DB-IP publishes one at the start of each
  month) and checks it before it replaces the old one. Run it once a month, if you
  like, and point `GEO_DB` at its `dbip-city-lite.mmdb`.
- The locations are rough: often only the region is right, and a VPN or a phone network shows where its
  exit is. Private, tailnet and loopback addresses are named as such and never looked up.
- License: CC BY 4.0. The page says "IP Geolocation by DB-IP", with a link to https://db-ip.com, wherever it
  shows locations (`NOTICE.txt` in the folder).

### The four languages

| Language   | Where it runs | How |
|------------|---------------|-----|
| Python     | the presser's browser | Pyodide 314.0.8 (CPython 3.14.2 in WebAssembly) in a module worker, about 6 MB the first time. It comes from jsDelivr, or from this server's own copy if jsDelivr doesn't answer. Pyodide's packages (numpy, pandas, …) load on `import`. |
| JavaScript | the presser's browser | A fresh worker per run, with Node-like behaviour (`web/src/js-worker.js`). Nothing is fetched from anywhere: the runner is part of the site. |
| Rust       | the presser's browser | rustc 1.83 itself, compiled to WebAssembly (with LLVM and lld), builds the file into a wasm32-wasip1 program, which then runs in a worker. Both come from this server, about 40 MB the first time. |
| C++        | the presser's browser | clang 22 and lld, compiled to WebAssembly (YoWASP's build), compile the file against libc++ into a wasm32-wasip1 program, which runs in a worker like Rust's. The compiler and the precompiled standard headers come from this server, about 35 MB the first time. |

### Self-hosted runtimes

The big runtimes live outside the app, in a folder of their own (`VENDOR_DIR`), and the server streams them
from disk under `/vendor/` (`server/server.mjs`). `scripts/vendor.mjs <dir>` fetches them.

| Folder | What | Source | License |
|--------|------|--------|---------|
| `pyodide/314.0.8/` (368 MB) | The full Pyodide release, packages included: the fallback for jsDelivr | [pyodide/pyodide releases](https://github.com/pyodide/pyodide/releases) | MPL-2.0; CPython under the PSF license; each package its own |
| `rustc/1.83-v0.2.1/` (37 MB) | rustc 1.83 for wasm32-wasip1-threads, and the wasm32-wasip1 standard library | [oligamiq/rust_wasm v0.2.1](https://github.com/oligamiq/rust_wasm/releases/tag/v0.2.1) | MIT or Apache-2.0, as Rust |
| `clang/22.0.0-git20695-13/` (104 MB, 20 MB brotli) | clang and lld (LLVM 22) as WebAssembly, and in `llvm-resources.tar` the wasm32-wasip1 sysroot: wasi-libc, libc++ and libc++abi (built without exceptions), compiler-rt | the npm package [@yowasp/clang](https://www.npmjs.com/package/@yowasp/clang) 22.0.0-git20695-13, as published (`gen/`) | LLVM: Apache-2.0 WITH LLVM-exception; YoWASP's build Apache-2.0, its runtime ISC; wasi-libc: Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT, with parts under MIT (musl), BSD (cloudlibc, musl-fts) and CC0 (dlmalloc) |
| `clang-pch/<id>/` (30 MB, 15 MB brotli) | every C++ standard header, precompiled with the site's flags | built by `scripts/vendor.mjs` with that clang | as libc++ |

- Every download is checked against a pinned SHA-256 before it is unpacked. A finished folder gets a
  `.complete` marker and is skipped next time, so re-running is cheap. Each folder has a `NOTICE.txt`.
- The versions are in `web/src/versions.js`. A new version means a new folder name, so the server sends
  these files with `Cache-Control: immutable`, and browsers fetch them once.
- Text and wasm files (and C++'s `.tar` and `.pch`) are kept brotli-compressed next to the originals, and
  the Rust files only as brotli. A browser that doesn't take brotli gets them unpacked on the fly.
- Paths are plain segments. Dot-files (the markers), `..`, symlinks and folders all get 404.
- JavaScript needs no copy: its runner is bundled into the site.

### JavaScript, in detail

Programs behave like Node scripts:

- `console.log` prints like Node's `util.inspect`. `web/src/inspect.js` is checked against Node's own output
  in `test/lang.test.mjs`.
- Top-level `await` works.
- A run ends when the code returns and no timers are left, or at `process.exit(n)`.
- An uncaught error or unhandled rejection exits with code 1 and prints the line with a caret, the way Node
  does.
- stdin is the Input box: `readline()`, `prompt()`, `require('fs').readFileSync(0)`, `require('readline')`
  (events or `for await`), and `process.stdin` events.
- `require` also gives `assert`, `util` and `process`. There is nothing from npm.

### Rust, in detail

`web/src/rust.js` is the entry point; the workers are listed under Layout.

- **Toolchain.** The compiler runs on several threads that share one WebAssembly memory. That needs
  `SharedArrayBuffer`, so the server makes the page cross-origin isolated (COOP + COEP), and
  `Atomics.waitAsync`. Current browsers have both. In one that doesn't, the hint says it can't compile
  Rust, and someone else can press Run.
- **Firefox** needs `'wasm-unsafe-eval'` in the policy of `rust-bg.js`, the worker that starts the threads:
  without it, Firefox can't hand that worker the compiled rustc, and Run waited until the time limit.
- **File calls.** rustc's threads ask `rust-fs.js` for files through shared memory. `scripts/shim-fixes.mjs`
  fixes two races in the library that does it, when the workers are built, and a timer in `rust-fs.js` and
  `rust-bg.js` makes up for wake-ups that Safari's engine misses. Without them, compiles with many error
  messages sometimes hung until the time limit (in WebKit about one in ten; with them, none of 250).
- **Loading.** When a room switches to Rust, each browser in it starts loading the compiler, about 40 MB
  the first time and from the browser's cache after that.
- **Build.** The flags are in `rustcArgs` in `web/src/rust-util.js`:
  - edition 2021, since this rustc predates 2024;
  - optimized like `--release`, but with overflow checks and `debug_assert!` kept on. An unoptimized build
    ran 5 to 10 times slower, compiled no faster, and nested only a third as many calls.
  - Compiling takes 1 to 3 s.
- **Program.** It runs in a fresh worker with a WASI shim that has only stdin (the Input box), stdout,
  stderr, args, a clock and random numbers. There are no files, network or threads.
  - Output streams as it is written.
  - A panic prints its message and exits with 101, as natively.
  - Running out of the 1 GiB of memory prints "memory allocation of N bytes failed".
  - A stack overflow prints Rust's own message.
- **Tests.** A file with `#[test]`s and no `main()` runs its tests, with `cargo test`-style output:
  - A panic can't be caught here, because wasm32-wasip1 has no unwinding. So each test runs in a fresh
    instance (`<name> --exact --nocapture`), and the summary is assembled from those runs.
  - `#[should_panic]` is blanked out before compiling, with the same length so line numbers stay right.
    The runner then checks for the panic and its `expected` text itself.
- Compiler warnings show, dimmed, above the output.

### C++, in detail

`web/src/cpp.js` is the entry point; the compiler runs in one worker (`web/src/cpp-worker.js`, served as
`cpp-clang.js`).

- **Toolchain.** clang 22 and lld from YoWASP's `@yowasp/clang` npm package, unchanged. They run on one
  thread, so unlike rustc they need no shared memory or `Atomics.waitAsync`.
- **Loading.** When a room switches to C++, each browser in it loads the compiler (17 MB brotli), its
  headers and libraries (3 MB) and the precompiled headers (15 MB): about 35 MB the first time, from the
  browser's cache after that.
- **Build.** The flags are in `web/src/cpp-config.js`:
  - `-std=gnu++20 -O1 -Wall`. -O1 compiles about 30% faster than -O2.
  - Every standard header is precompiled, and `<bits/stdc++.h>` includes them all and adds GCC's
    `std::__gcd` and `std::__lg`, which libc++ lacks. Including a header costs nothing then. A
    precompiled header works only with the exact flags it was built with, so its folder is named by a
    hash of the clang version, the flags and the header (`CPP_PCH_ID`); `scripts/vendor.mjs` builds it.
  - Compiling takes about 1.5 to 3 s; the first compile in a page is the slowest (the browser is still
    tuning the compiler's code).
  - No exceptions: this libc++ is built without them. `throw` and `try` don't compile, and the console
    says why. A library call that would throw (`.at()`, `stoi`, `new` with no memory left) prints its
    message and stops the program.
  - libc++'s hardening checks are on, so `v[i]` past the end stops the program with a message instead
    of reading other memory.
- **Program.** It runs in `rust-run.js`, the same worker and WASI shim as a Rust program: stdin, stdout,
  stderr, args, a clock and random numbers. Output streams as it is written. A trap gets a note that says
  what it means: a stack overflow, a segmentation fault (a bad pointer), a division by zero, a failed
  `assert`, a library check, an exception, an abort. A file without `int main()` gets a note too.
- `long` is 32 bits here (wasm32); `long long` is 64.
- Compiler warnings show, dimmed, above the output.

### Browsers

All four languages were run in the engines of Chrome and Edge (Chromium 159), Safari (WebKit 27.2) and
Firefox (162) in December 2026, with Playwright's builds. `npm run e2e` tests Chromium only.

### Autocomplete

While someone types, the code editors (a room's and a template's) offer names: the code's own variables,
functions and classes, the language's keywords and built-ins, and after a dot, `->` or `::` what's in the
thing before it. Enter or Tab takes one, the arrows choose another, Escape closes the list and Ctrl+Space
asks for it. Enter after a word that's already typed in full is just Enter.

- **It's no language server** (`web/src/suggest.js`). It reads the code's syntax tree in the browser of
  whoever is typing, and works out types from what's plain to see: literals, type hints and declarations,
  constructors, methods whose result is known, loops, and the code's own classes. Nothing is sent or run,
  and the others in the room don't see the list.
- **When it can't tell** what's before a dot, the list opens with the first letter typed, and has every
  member that fits, with the types that have it.
- **The languages' names** are plain-text tables (`web/src/suggest-names.js`) of what interviews use, not
  the whole standard libraries. `test/e2e-suggest.mjs` looks up every one of them in the page's own Python,
  JavaScript, Rust and C++.
- There's nothing to offer in strings, comments and numbers, or where a new name is being made up. Files
  over 50,000 characters have no autocomplete: reading them for each word would be felt.

## Security model

The code a person runs may have been typed by someone else in the room, so the runners are locked down with
their own Content-Security-Policy headers (`server/server.mjs`). These keep that code from using the
presser's browser to reach the network, their LAN, or other sites. `test/e2e.mjs` probes the Python and
JavaScript sandboxes in a real browser. `HOST` in the table is the site's own host, so a worker can reach
one folder of this server, not all of it.

| Worker | Policy | What it allows |
|--------|--------|----------------|
| Python | `default-src 'none'; script-src https://cdn.jsdelivr.net/pyodide/ HOST/vendor/pyodide/ 'wasm-unsafe-eval'; connect-src` (the same two) | Loads Pyodide and its packages, from jsDelivr or this server's copy, and nothing else. No eval, so Pyodide's `run_js` fails. |
| JavaScript | `default-src 'none'; script-src 'unsafe-eval'` | Eval, which is how it runs the program. No fetch, imports, `importScripts`, sockets or nested workers. IndexedDB, Cache Storage and BroadcastChannel are removed before the program starts. |
| Rust compiler (`rust-fs.js`, `rust-rustc.js`, `rust-bg.js`, `rust-thread.js`) | `default-src 'none'`, plus `connect-src HOST/vendor/rustc/` for the two that fetch, `'wasm-unsafe-eval'` for all but `rust-fs.js`, and `worker-src` naming the one next worker | Fetches the compiler and standard library, and starts its own threads. Nothing else. |
| C++ compiler (`cpp-clang.js`) | `default-src 'none'; script-src HOST/vendor/clang/<version>/ 'wasm-unsafe-eval'; connect-src HOST/vendor/clang/<version>/ HOST/vendor/clang-pch/<id>/` | Loads the compiler's module, and fetches its files and the precompiled headers. No workers, nothing else. |
| Rust and C++ programs (`rust-run.js`) | `default-src 'none'; script-src 'wasm-unsafe-eval'` | Compiles the program's WebAssembly. No fetch, imports or workers. |

The page:

- loads nothing from other origins, and may connect only to this server;
- sends `X-Frame-Options: DENY`, COOP `same-origin`, COEP `require-corp`, CORP `same-origin`, `nosniff`
  and `no-referrer`.

The server:

- refuses WebSocket upgrades whose Origin isn't the site's (403);
- takes API writes (templates, closing and naming rooms) only from its own pages: they need the site's Origin and a JSON
  Content-Type (403 otherwise; another site can't send that without a preflight, which is never allowed),
  and any request another site's page starts (`Sec-Fetch-Site` cross-site or same-site) gets 403, reads
  too. API answers are `no-store`;
- gives one client address at most 16 sockets, and 30 new ones in a row, then one every 2 s (429). Behind a
  reverse proxy the address comes from X-Forwarded-For (`TRUST_PROXY=1`), and an IPv6 address counts as its /64;
- limits rooms to 8 people, and the whole server to 1,000 rooms and 2,000 sockets;
- rate-limits each socket by messages and bytes;
- caps frames at 4 MiB;
- saves at most 50,000 characters per language and 64 MB in all (rooms and templates together), and saves
  new rooms for one address at most 30 times an hour. When the store is full, saves that would grow it are
  turned down (the page says "Not saved"). Nothing is evicted to make room;
- lets one address make 20 templates an hour, save templates once a second (30 in a row), close 30 rooms
  an hour, name rooms 60 times an hour, and send 5 API requests a second (60 in a row); an API body is at most
  1 MiB;
- serves one address at most 1 GiB of `/vendor/` (the runtimes) an hour;
- writes no room ids and no addresses to its own log. It keeps who opened each room (address
  and browser, under the room's hash) in the database, for the private page;
- looks addresses up only in its own copy of the location database. It never opens a connection to anywhere,
  so a firewall can block all of its outgoing ones.

The private page (`server/admin.mjs`, `ADMIN_PORT`) has no login: keep its port off the internet, on
localhost or a VPN, and out of the public proxy. It:

- answers only to IP addresses and the names in `ADMIN_HOSTS` (421 otherwise), against DNS rebinding;
- runs no script (its CSP allows none) and escapes every value it shows;
- takes changes only as form POSTs whose Origin is its own (403 otherwise), so another site open in the same
  browser can't make changes through it. Its `Referrer-Policy` is `same-origin`: with `no-referrer`,
  browsers send `Origin: null` on its own forms.

A reverse proxy's own access log is another matter: it would hold the links of rooms and templates, and a
link is a key. Mask `/r/…`, `/ws/…`, `/t/…` and `/api/templates/…` there (the README has an example for
Caddy). The room API (`/api/rooms/…`: closing, the kept code, more time, the name) sends the room's id in the request's
body, which proxies don't log. The landing page tells people that each room's visitors are logged.

A room id is 12 random characters (60 bits), a template id 16 (80 bits); the link is the key. The database
only has its SHA-256. A room's key, which closes it and reads its code once it's closed, is 24 characters
(120 bits), and stored nowhere; the server keeps only the public half of the key pair made from it.

Things to know:

- **Any participant can write any part of the document.** A modified client could fake output or a run
  status. Rerun in your own browser if it matters.
- All four languages run in the browser of whoever presses Run. Code goes nowhere else to run. It leaves
  the browser only as the room's document, to the others in the room, and as text, to be saved.
- **Anyone with a room's link can read its saved code**, until 90 days after the room's last use, or until
  the room closes (its maker closes it, or its time runs out). After that only the room's key reads it:
  the server keeps it sealed. Anyone with a template's link can read, change and delete it; there are no
  accounts to stop them.
- A Python or JavaScript program that eats all memory can crash the tab of whoever pressed Run. The others
  keep the room; reload and carry on. A Rust or C++ program stops at 1 GiB.

## Layout

```
server/server.mjs           HTTP (the app from memory, /vendor/ from disk, CSPs) + WebSocket upgrade
server/relay.mjs            rooms, relaying, rate limits, heartbeat, saving rooms' code (generations), closing, names
server/store.mjs            the saved code: SQLite (DB_PATH) or memory, keyed by a hash of the room id
server/admin.mjs            the private page: saved code, visits, names, templates, new rooms (ADMIN_PORT)
server/templates.mjs        templates made on the site (/t/<id>): checks, save numbers, limits, rooms from them
server/seal.mjs             a closed room's code and name, sealed so that only the room's key reads them
server/geo.mjs              where an address is, roughly, from the DB-IP file (GEO_DB), read in place
scripts/vendor.mjs          fetches the self-hosted runtimes (checked by SHA-256)
scripts/shim-fixes.mjs      two fixes to the library behind rustc's file calls, applied by build.mjs
scripts/geo.mjs             fetches this month's DB-IP City Lite file, for server/geo.mjs
web/index.html, style.css, favicon.svg
web/py-worker.js            Python runner (jsDelivr first, then /vendor/pyodide/)
web/src/main.js             the page: landing, room, editor swap, console, status line, Input fold
web/src/template-page.js    a template's page (/t/new, /t/<id>): bookmark note, saving, rooms from it
web/src/ui.js               what the pages share: DOM helpers, localStorage, toast, the browser's rooms
web/src/provider.js         Yjs sync + presence over the relay, reconnecting
web/src/saving.js           saving the code, and which copy of a room the page starts from
web/src/schema.js           what the page and the server share: languages, limits, hashes, state vectors
web/src/runner.js           run requests, engines, output batching
web/src/history.js          the console's runs: sections, what each header says, what a new run keeps
web/src/langs.js            languages, starter code, seeding
web/src/editor.js           CodeMirror 6 + y-codemirror.next
web/src/carets.js           other people's carets and selections, with no text of theirs in the page; names show on hover
web/src/highlight.js        syntax colours: the grammars' tags, plus rules for names (built-ins, types, …)
web/src/suggest.js          autocomplete: what to offer where, and the editor's list
web/src/suggest-code.js     autocomplete: reading the code, what its names stand for, types
web/src/suggest-readers.js  autocomplete: what to look for in each language's syntax tree
web/src/suggest-names.js    autocomplete: the languages' own names and members, as plain-text tables
web/src/versions.js         runtime versions and their /vendor/ paths
web/src/js-worker.js        JavaScript runner
web/src/inspect.js          Node-style console formatting
web/src/rust.js             Rust: the compiler's workers, compile, run, run tests
web/src/rust-util.js        Rust: rustc flags, tar reading, diagnostics, test verdicts, traps (pure)
web/src/rust-fs-worker.js       → rust-fs.js      the files rustc sees (standard library, main.rs)
web/src/rust-rustc-worker.js    → rust-rustc.js   rustc
web/src/rust-bg-worker.js       → rust-bg.js      starts rustc's threads
web/src/rust-thread-worker.js   → rust-thread.js  one rustc thread
web/src/rust-run-worker.js      → rust-run.js     runs the compiled program (Rust's or C++'s)
web/src/cpp.js              C++: the compiler's worker, compile (programs run in rust-run.js)
web/src/cpp-config.js       C++: clang's flags, the precompiled headers' header and id (vendor.mjs uses it too)
web/src/cpp-util.js         C++: tidying diagnostics, traps and their notes (pure)
web/src/cpp-worker.js           → cpp-clang.js    clang and lld
test/relay.test.mjs         server, relay and /vendor/ (node:test, real sockets)
test/save.test.mjs          the stores, saving and generations in the relay, the private page, saving.js
test/lang.test.mjs          formatting vs Node, the Rust and C++ helpers (against recorded compiler output),
                            the fixes to rustc's file calls, seeding
test/history.test.mjs       the console's runs, including two runs merging from two browsers
test/geo.test.mjs           the IP-location reader (made-up files, and the real one against mmdb-lib)
test/templates.test.mjs     templates made on the site: both stores, the API, limits, expiry, private page
test/close.test.mjs         closing rooms: keys, sealing, both stores, closing by itself, the API, the private page
test/title.test.mjs         what rooms are called: both stores, the relay, the API, sealing, the private page
test/highlight.test.mjs     the name rules of highlight.js: which names get which colour, in all four languages
test/suggest.test.mjs       autocomplete: what's offered where, in all four languages
test/real-names.mjs         programs that check autocomplete's tables against the languages (for e2e-suggest)
test/e2e.mjs                three browsers in one room, all four languages (headless Chromium)
test/e2e-editor.mjs         selections, the other person's caret and syntax colours in a real browser, light and dark
test/e2e-suggest.mjs        autocomplete in a real browser: keys, typing whole programs, two people, real names
test/e2e-admin.mjs          the private page's forms in a real browser: template, room from it, rename, close
test/e2e-templates.mjs      a template made on the site in a real browser: link, saving, room, two tabs
build.mjs                   esbuild bundles (app + workers) + .br/.gz copies + licenses.txt into dist/
licenses/                   license texts of the runtimes (and of one npm package that ships without)
```

The shared document:

- `pad.lang`: `python` | `javascript` | `rust` | `cpp`.
- `code.py`, `code.js`, `code.rs`, `code.cpp`: one Y.Text per language.
- `stdin`: Y.Text.
- `output`: a Y.Array, oldest first, of
  - `{r: runId, s: 'run', st: {id, n, lang, by, runner, at}}`: a run begins (its section's header);
  - `{r: runId, s: 'out' | 'err' | 'sys', t}`: what it printed;
  - `{r: runId, s: 'end', st}`: how it ended, its last `run.state` (status `abandoned` hides it).
- `run`: a Y.Map with these fields:
  - `request {id, by, runner, lang, at}`
  - `stop {run, by, at}`
  - `state {id, n, lang, status, phase, by, runner, ms, compileMs, exit, stoppedBy, note}`

Starter code goes in as a Yjs update from a made-up client whose id is a hash of the text. Every browser
produces the same update, so two people seeding a buffer at once still get one copy.

Relay frames are `[u32 BE sender id][varuint type][payload]`, where type 0 is Yjs sync and 1 is presence.
Control messages are JSON text frames: `hello` (with the room's closing time, `closes`, and its name, `title`), `join`,
`leave`, `saved`, `unsaved`, `closes`, `title` and `who` (who has the document?) from the server; `save`, `have` (the
answer to `who`) and `nodoc` (nobody sent it) from the browsers. A page connects to `/ws/<room>?v=6`, plus
`&local=1&gen=…&sv=…` when it has a copy of the room. A page of another version is closed with 4009, and reloads.
A room nobody has the document of is closed with 4011, and its pages connect again. A closed room's sockets are
closed with 4010, and the page doesn't come back.
