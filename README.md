# linux-anti-cloud

**Pre-alpha. One page works. Not usable as a product yet.** See [Status](#status)
before investing any time.

A [Cockpit](https://cockpit-project.org/) module that turns a Linux workstation
into the authoritative home for your own working files — reachable from the
devices you name, reversible in time, on a machine that is also your desktop and
therefore has to sleep.

The Cockpit package is called **`cockpit-share-control`**; this repository is
named for the idea behind it.

## What "anti-cloud" means

Dropbox, OneDrive and Nextcloud solve *"my files everywhere"* by **replicating**
your data onto a server, then spending their entire complexity budget
reconciling the copies.

This solves the same problem the other way round: keep **one copy**, on hardware
you own, and make it *reachable* and *reversible* instead.

**There are no sync conflicts because there is no second copy.** Your laptop is
a terminal onto the files, not a replica of them. Windows Explorer's *Previous
Versions* dialog is your undo, served straight from filesystem snapshots.

**The travelling client is the hard case, and it is not solved yet.** A laptop
that leaves the network cannot be a terminal onto files it can no longer reach,
and the honest options — check out a subtree and check it back in, or accept
being offline — are a design problem rather than a feature to switch on. It is
on the roadmap precisely because it is where the one-copy idea is under the most
pressure.

## What this is not

Stated plainly, because the name invites the wrong guesses:

- **Not remote access.** It serves your LAN. Exposing it to the internet is a
  decision this project does not make for you.
- **Not mobile.** SMB on phones is poor. Solving that means replicas, which is
  the thesis inverted.
- **Not file sharing with other people.** No links, no external identities, no
  multi-tenancy.
- **Not sync.** The absence of a second copy is the feature.
- **Not a NAS distribution.** TrueNAS and OpenMediaVault are excellent and this
  is not competing with them. They assume a *dedicated* machine.

## Who this is for

Someone running a **btrfs workstation that doubles as a part-time file server**
— and who has noticed that every NAS product assumes a machine that is always
on and does nothing else.

That assumption is where the interesting problems live: the machine must sleep,
must *not* sleep while someone is working in a share, roams between Wi-Fi
access points, and shares its snapshot substrate with the operating system.

## The inversion

Most share-management GUIs own the configuration: you edit in the interface, the
tool writes to a database or to Samba's `net conf` registry, and the resulting
policy is whatever the tool says it is. There is nothing to review, nothing to
diff, and nothing to put in version control.

This inverts that. **A matrix file on disk is the source of truth** — a small,
human-readable table of *device × share → read/write/none*. The module is a view
and controller over that file:

1. it renders the matrix as an editable grid,
2. it writes your edits back to the matrix file,
3. it invokes the generator, which validates the rendered configuration with
   `testparm` and installs it only if that passes.

The generator is the single brain and keeps its own validation gate. The module
never reimplements that logic and never becomes a second store of policy. **If
the module is uninstalled, your matrix and the generated Samba configuration
stay exactly where they are, and Samba keeps serving your shares.** Removing the
tool never changes what the network sees.

One honest limit: the generator ships in the same package, so a packaged
uninstall removes it too. What remains is complete *data* — a matrix any copy of
the generator can render — not a working console. From a source checkout,
`cli/smb-matrix-gen` stays usable without the module.

That inversion — the GUI serving a diffable file, rather than the file being an
export of the GUI's database — is the point of the project.

## Report drift, not configuration

A console that renders your *declared* configuration is blind to the failure
that actually bites: declared and running silently diverge, and **nothing
errors**. Samba resolves `interfaces =` to addresses once, at startup; an
address that appears later is skipped with one log line, while the unit stays
`active`, `testparm` stays clean, and the share is simply not there.

So this module's job is the **difference** between what you declared and what
the machine is doing.

## Status

| Page | State |
|---|---|
| **Suspend policy** | **works** — reads `logind` live: what is blocking sleep, who is holding it, why |
| **Shares** (the matrix grid) | **read-only** — device × share access, and whether the installed `shares.conf` still matches the matrix, with the diff when not. Editing is next |
| Status (services, clients, binding drift) | not implemented |
| Snapshots | not implemented |

**The engine ships with the front end.** `cli/smb-matrix-gen` — the generator
that renders your matrix, validates it with `testparm`, and installs it only if
that passes — is in this repository, with an example matrix at
`cli/smb-matrix.example.toml`. It is usable on its own, without Cockpit:

```sh
cli/smb-matrix-gen --matrix cli/smb-matrix.example.toml --diff
```

Edit the example's share paths first: the generator refuses a share whose
path does not exist, and a passthrough key that Samba does not know.

It takes `--matrix FILE`, falling back to `$SMB_MATRIX` and then
`/etc/samba/smb-matrix.toml`. `--json` emits the declared matrix, the
rendered candidate, whether the installed `shares.conf` matches it, and the
validation result as one object — the seam the module reads, and usable by any
other front end or script. `--edit` is the write seam: given JSON operations
(`set-access` so far), it writes a **candidate** matrix — comments and layout
kept — and the `shares.conf` it implies, validates both, and prints them with
the exact privileged commands that would install them: each file is written
beside its target and renamed over it, so a failed write never leaves a
cut-short file, and only root-owned targets without group or other write are
offered. It also keeps copies of the current files and prints the commands that
would put them back. It never writes the matrix itself. `--discard DIR`
removes one candidate; `--sweep`, which the page runs on load, removes your
candidates older than an hour, left by a tab or session that ended without
discarding — and leaves, with the reason, any that hold files it did not write.

**Your live matrix belongs at `/etc/samba/smb-matrix.toml`**, next to
`smb.conf`, owned by root. You create it — copy the example and edit it. No
package installs, owns, overwrites or removes that file: packages ship the
generator to `/usr/bin` and the example to
`/usr/share/cockpit-share-control/`, and nothing else. Your access policy is
never one `pacman -R` or `dnf remove` away from being renamed or deleted.

## Removing it — two intents, never one

**Removing the tool** keeps your shares running. The package deletes nothing it
does not own; on removal it prints what was left in place, whether `smb.conf`
still includes `shares.conf`, and how to stop serving if that was what you
meant.

**Decommissioning** changes what Samba serves, so it is a separate, explicit
step — and it must run **before** the package is removed, because the generator
leaves with it:

```sh
smb-matrix-gen --archive ~/somewhere   # just the backup: matrix, shares.conf, smb.conf
smb-matrix-gen --decommission          # archive, then stop serving every share
```

`--archive` needs no root; the tarball carries a manifest with each file's
hash and how to restore it, and is read back and checked before the tool
reports success. `--decommission` archives first (into `--archive DEST`, or the
current directory), replaces `shares.conf` with a `testparm`-checked empty stub
and reloads Samba — printing the privileged commands and the share count it is
about to stop, and asking you to confirm. It never deletes the matrix, so
`smb-matrix-gen --install` undoes it. The `include` line in `smb.conf`, Samba
accounts and firewall rules are yours to retire; it lists them and touches
none.

**No releases, no packages, nothing announced.** It is developed in the open from
the first commit because that is how the author works, not because it is ready.
Issues and PRs are welcome but may sit; this serves one machine today.

## Requirements

- Python 3.11+ (for `cli/smb-matrix-gen`; `tomllib` is stdlib from 3.11)
- `tomlkit` (`python-tomlkit` / `python3-tomlkit`), for `smb-matrix-gen --edit` only
- Cockpit 137 or newer
- Samba, including `testparm`
- Node.js and `npm` for building

## Building and running against a live Cockpit

```sh
make                 # build into dist/
make devel-install   # symlink dist/ into ~/.local/share/cockpit/share-control
```

Then open Cockpit at <https://localhost:9090> and reload the page after each
build. `make watch` rebuilds on change.

To remove the development symlink:

```sh
make devel-uninstall
```

## Checks

```sh
make codecheck       # eslint + stylelint
```

## Provenance and licensing

Generated from [cockpit-project/starter-kit](https://github.com/cockpit-project/starter-kit)
(commit `a206d5a`, 2026-08-13), which is LGPL-2.1.

This project is **LGPL-2.1-or-later**, matching Cockpit and its ecosystem so
that code can move in both directions.

Borrowed code is tracked per piece, because the licence depends on it:

| Source | Licence | Use here |
|---|---|---|
| [cockpit-project/starter-kit](https://github.com/cockpit-project/starter-kit) | LGPL-2.1 | scaffold, build system, test harness |
| [cockpit-project/cockpit](https://github.com/cockpit-project/cockpit) (`pkg/lib`) | LGPL-2.1 | checked out at build time by the Makefile |
| [mietzen/smb-zfs](https://github.com/mietzen/smb-zfs) | MIT | reference for the CLI↔frontend JSON contract; archived 2025-08-19 |
| 45Drives (`cockpit-file-sharing`, `cockpit-identities`, `houston-common`) | **GPL-3.0** | **study only — must not be vendored** |

The last row is the constraint that matters: vendoring one GPL-3.0 file would
relicense this entire project. Read those for mechanism, write your own code.

## Licence

LGPL-2.1-or-later. See [LICENSE](LICENSE).
