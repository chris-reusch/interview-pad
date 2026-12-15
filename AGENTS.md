# Before you change or push anything here

For people and coding agents alike.

**This repository is public. Whatever is pushed here, everyone can see at once, and it can't be taken back:** deleting it
later, rewriting the history or making the repository private doesn't reach the copies others already have.

## Check for personal information before every push

Look through everything that would become public: the files, their names, the pictures, the commit messages, and
who the commits say they're from. None of it may have:

- people's names, user names, e-mail addresses, employers or places (made-up ones, like Alice and Bob, are fine);
- paths from someone's computer, such as `/home/<name>/…`, `/Users/<name>/…` or `C:\Users\<name>\…`;
- names or addresses of real machines, networks or sites. Use `example.com`, and the addresses kept for
  documentation: `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24` and `2001:db8::/32`;
- passwords, tokens and keys, or the link or key of a real room or template;
- anything from a real interview: code, logs, screenshots, what someone typed;
- how or where anyone hosts their copy.

A new file needs the same question on its own: should this be public at all? When in doubt, leave it out and ask.

## How changes get here

The work happens in a private copy of this folder. A script there, `publish-public.sh`, makes these checks, shows
everything that would become public, and only then pushes.

- If `publish-public.sh` is next to this file, you're in the private copy. Read `HOSTING.md`, and publish with that
  script, never in another way.
- If it isn't, this is a copy of the public repository. Don't push to it or edit files on GitHub: nothing would check
  the change, and the next publish would undo it.
