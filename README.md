# Interview Pad

Live coding interviews in **Python, JavaScript, Rust and C++**, in the browser. Everyone in a room types in the
same file at once, with live cursors, like a shared doc. Whoever presses Run runs the code in their own browser,
and everyone sees the output.

![A room with two people in it, and the output of a run](docs/room.png)

The server never runs anyone's code. It hands out the page, passes edits between the browsers and keeps each
room's code as text, so a small machine is plenty. There are no accounts: a room is a link.

## What it does

- **Four languages, real compilers.** CPython 3.14 (Pyodide, with numpy, pandas and the rest of its packages),
  JavaScript that behaves like Node, rustc 1.83 and clang 22, all running in the browser. Standard input, tests
  (`#[test]`), warnings, tracebacks and exit codes work as you'd expect.
- **Templates.** Write your questions once, with starter code in each language, at a secret link of your own, and
  make a room from them for each candidate.
- **Named rooms.** Start "Sam's interview": everyone in the room sees what it's called, and whoever made it can change
  that.
- **Closing a room.** After the interview, whoever made the room closes it, or it closes by itself (after two hours,
  for a room made from a template, unless you pick otherwise). Its link stops working for everyone, and only its
  maker can still read the code, which the server keeps sealed with the room's key.
- **The small things.** Syntax colours, autocomplete, a console that keeps the last 20 runs, dark mode, downloads.
- **A private page** for whoever runs the site: the saved code, who opened each room, and names for rooms and templates
  that only you see.

[How it works](docs/design.md) has all the details.

## Try it

You need Node 22.13 or newer, and about 1 GB of disk for the compilers.

```
npm ci
node scripts/vendor.mjs ~/interview-pad/vendor   # once: Pyodide and the Rust and C++ compilers, ~400 MB to download
npm run dev                                      # builds, then serves http://127.0.0.1:8122
```

Open http://127.0.0.1:8122, start a room, and open its link in a second window. Without the `vendor.mjs` step
Python and JavaScript work, but Rust and C++ can't load.

## Host it

`npm run build` puts everything the server needs into `dist/` (it needs only Node, no `node_modules`). Run it
behind a reverse proxy that does HTTPS:

```
DB_PATH=/var/lib/interview-pad/pads.db VENDOR_DIR=/var/lib/interview-pad/vendor \
TRUST_PROXY=1 ALLOWED_ORIGINS=https://pad.example.com node dist/server.mjs
```

With Caddy, for example:

```
{
	# A room's link is its key, so keep the links out of the log.
	log pad {
		include http.log.access.pad http.log.error.pad
		format filter {
			request>uri regexp "^/(r|ws|t|api/templates)/[^?#]*.*$" "/${1}/…"
		}
	}
}

pad.example.com {
	log pad
	reverse_proxy 127.0.0.1:8122
}
```

- **HTTPS is required** (except on localhost): browsers give a page the shared memory that the Rust compiler needs
  only over HTTPS.
- **The server never opens a connection to anywhere**, so a firewall can block all of its outgoing ones. Only the
  visitors' browsers fetch something from elsewhere: Pyodide from jsDelivr, with your server's copy as the fallback.
- **Each new visitor who uses Rust or C++ downloads its compiler** from your server, about 40 or 35 MB, once.
- **It logs visitors:** the database keeps which address and browser opened each room, until the room is deleted.
  The landing page says so; check what your local rules ask for.

In a container, the stock Node image is enough:

```
docker run -d --name interview-pad -p 127.0.0.1:8122:8122 --user "$(id -u):$(id -g)" \
  --read-only --cap-drop=all --security-opt=no-new-privileges --memory=256m --pids-limit=64 \
  -v "$PWD/dist:/app:ro" -v "$HOME/interview-pad/vendor:/vendor:ro" -v "$HOME/interview-pad/data:/data" \
  -e HOST=0.0.0.0 -e VENDOR_DIR=/vendor -e DB_PATH=/data/pads.db \
  -e TRUST_PROXY=1 -e ALLOWED_ORIGINS=https://pad.example.com \
  docker.io/library/node:22-alpine node /app/server.mjs
```

(Make the `data` folder first. With rootless Podman, add `--userns=keep-id`.)

### The private page

Set `ADMIN_PORT` to get it, on a port of its own. **It has no login**, so keep that port where only you can reach
it: localhost, an SSH tunnel or a VPN, and never behind the public proxy. It lists the rooms by last use, shows
their code and who opened them, closes them, gives them names of your own that nobody in them sees, keeps templates that
only you see, and makes rooms from them.

With DB-IP's free City Lite database it also shows roughly where each visitor was: run
`node scripts/geo.mjs <folder>` now and then, and set `GEO_DB=<folder>/dbip-city-lite.mmdb`. Addresses are looked up
in that file, on your server, and never sent anywhere.

### Settings

All are environment variables.

| Variable | Default | Meaning |
|----------|---------|---------|
| `PORT` | 8122 | port to listen on |
| `HOST` | 127.0.0.1 | address to listen on |
| `PUBLIC_DIR` | `./public` next to `server.mjs` | the built site |
| `VENDOR_DIR` | unset | the folder `scripts/vendor.mjs` filled; unset, Rust and C++ can't load |
| `ALLOWED_ORIGINS` | empty | comma-separated origins allowed to open WebSockets; empty means the Origin must match the Host |
| `TRUST_PROXY` | unset | `1`: take the client's address from the last X-Forwarded-For entry (only behind a proxy) |
| `DB_PATH` | unset | the SQLite file for the saved code; unset, it's kept in memory and lost on restart |
| `MAX_DB_MB` | 64 | the most the saved code may take; saves that would grow it past that are turned down |
| `ROOM_TTL_DAYS` | 90 | rooms nobody opened for this long are deleted (checked hourly) |
| `TEMPLATE_TTL_DAYS` | 365 | the same, for templates made on the site |
| `NEW_ROOMS_PER_HOUR` | 30 | rooms one client address may save for the first time, an hour |
| `NEW_TEMPLATES_PER_HOUR` | 20 | templates one client address may make on the site, an hour |
| `MAX_SOCKETS_PER_IP` | 16 | WebSockets one client address may hold open |
| `VENDOR_MB_PER_HOUR` | 1024 | megabytes of compilers one client address may download an hour |
| `ADMIN_PORT` | unset | serve the private page on this port (on `HOST`) |
| `ADMIN_HOSTS` | empty | names the private page answers to, besides IP addresses |
| `PUBLIC_URL` | empty | the site's address, for the links of rooms made on the private page |
| `GITHUB_URL` | unset | where the source of your copy is on GitHub: the start page gets a small icon that links to it |
| `GEO_DB` | unset | DB-IP's City Lite `.mmdb`, for the private page's locations |
| `TZ` | the server's | the time zone of the times on the private page, such as `Europe/Paris` |

## Security, in short

- The code someone runs may have been typed by somebody else in the room, so each runner is a worker with its own
  Content-Security-Policy: no network, no access to the page, nothing to load but its own compiler.
- **The link is the key.** Anyone with a room's link can read its code, until 90 days after its last use or until the
  room is closed. Anyone with a template's link can read, change and delete it.
- The database has only hashes of those links. A closed room's code and name are encrypted for its maker's key, which
  the server doesn't keep.
- Anyone in a room can write any part of its document, so a modified client could fake an output. Rerun the code
  in your own browser if it matters.

[The security model](docs/design.md#security-model) has the rest. Nobody outside the project has reviewed it yet.

## Limits

- 30 s per run. For Rust and C++ that counts compiling and running, not the compiler's first download.
- 100,000 characters of output per run. The console keeps the last 20 runs, and at most 100,000 characters
  of the earlier runs' output.
- 50,000 characters of code per language: the editor stops there, and that's the most the server saves.
  200,000 in the Input box.
- 8 people per room.
- Room names: 80 characters; 60 an hour per address, changes included.
- Templates: 100 characters of name, 50,000 of code per language; 20 new ones an hour per address.
- Closing rooms: 30 an hour per address. A closed room's link stays dead for a year, and its kept code
  stays for as long (or until its maker deletes it).
- Rooms from templates close by themselves after 30 minutes to a day (2 hours unless picked otherwise),
  or never; **+30 min** adds time up to a day ahead.
- Python: no threads or sockets; `input()` reads the Input box (it isn't interactive).
- JavaScript: no DOM, no npm.
- Rust:
  - rustc 1.83, edition 2021, the standard library only (no crates);
  - no threads, files or network; at most 1 GiB of memory;
  - an 8 MiB stack, as natively, but the browser's own stack runs out first: a simple recursive function
    gets about 5,000 calls deep. Deeper recursion needs a loop and a `Vec`.
- C++:
  - C++20 (GNU dialect), clang 22 and libc++, the standard library only;
  - no exceptions; no threads, files or network; at most 1 GiB of memory;
  - `long` is 32 bits;
  - an 8 MiB stack, but the browser's own stack runs out first: a simple recursive function gets some
    tens of thousands of calls deep.

## Develop and test

```
npm run dev                     # build, then serve on http://127.0.0.1:8122 (VENDOR_DIR says where the compilers are)
npm test                        # server, relay, saving, closing, names, languages, colours, autocomplete
npm run e2e                     # the browser tests; they need `npm run build`, the compilers and internet access
node test/e2e-editor.mjs        # just how the editor looks
node test/e2e-suggest.mjs       # just autocomplete
node test/e2e-admin.mjs         # just the private page
node test/e2e-templates.mjs     # just templates made on the site
node test/e2e.mjs --shots DIR   # rooms and all four languages, with screenshots
node test/e2e.mjs --url https://pad.example.com    # the same, against a running site; its rooms are closed again
```

The browser tests use Chromium from Playwright's cache (`npx playwright-core install chromium`), or
`CHROME=/path/to/chrome`. The files are listed in [docs/design.md](docs/design.md#layout).

## License

[MIT](LICENSE). The compilers and libraries it downloads and bundles have licenses of their own: `npm run build` puts
them all into `licenses.txt`, which the landing page links to ([licenses/](licenses/README.md) has the ones that
npm packages don't carry). The IP locations come from DB-IP, under CC BY 4.0.
