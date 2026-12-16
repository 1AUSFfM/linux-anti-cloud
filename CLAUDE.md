# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Cockpit module for administering Samba shares from a **declarative
device-by-share access matrix**. Generated from `cockpit-project/starter-kit`
(commit `a206d5a`, 2026-08-13).

Status: **Suspend policy** (`src/power.tsx`) is real — it reads logind live,
and (B5b, `src/power-desktop.ts`) KDE PowerDevil's own inhibition list on the
session bus, which holds the idle timer and which logind never sees; that half
is optional and says *unavailable* when it cannot be read.
**Shares** (`src/app.tsx`) shows the device × share grid and the
declared-vs-installed state, all from one `smb-matrix-gen --json` call,
re-checked when either file changes (B1), and edits access cells (B2): staged
changes go to `smb-matrix-gen --edit -` as the user, and the apply dialog runs
the five commands it returns through Cockpit's superuser channel — **only
after `src/apply.ts` has checked their exact shape** (for each of the two
targets the page shows, `install -o 0` to `.NAME.new` beside it with no setuid
or group/other-write mode, then `mv -f -T` over it; then
`smbcontrol all reload-config`) and the live matrix still hashes as the
candidate's base. The restore commands, same shape from the candidate's
`previous/` copies, are shown up front and offered after a failure or as an
undo — never run on their own. The page never writes a file and root never runs project
code (D16). The page finds the generator on the bridge's PATH, falling back to
`~/.local/bin` (linked by `make devel-install`) — **unprivileged calls only**;
root runs only `install` and `smbcontrol`, never the generator. The generator
(`cli/smb-matrix-gen`) is complete for render, validate, diff, install,
archive, decommission, `--json` (the front end's read seam) and `--edit` (the
write seam, B2: a tomlkit-written candidate matrix and shares.conf plus the
fixed root commands that would install them and put them back — root never runs project
code, D16). Removal is **two intents**: uninstalling deletes
nothing and only reports (`packaging/removal-report.sh`, spliced by the Makefile
into both the Arch `post_remove` and the RPM `%postun` — edit it there, once,
and keep it free of `%`); `--decommission` is the explicit way to stop serving.

## Commands

```sh
make                  # build into dist/  (requires a git repo — see below)
make watch            # rebuild on change
make devel-install    # symlink dist/ -> ~/.local/share/cockpit/share-control
make devel-uninstall  # remove that symlink
make codecheck        # eslint + stylelint (+ python linters if installed)
npm run eslint:fix    # autofix JS/TS
npm run stylelint:fix # autofix SCSS
```

After a build, reload the Cockpit page in the browser — there is no hot reload.
Cockpit runs at `https://localhost:9090`, bound to loopback deliberately.

Integration tests need a downloaded VM image and are slow:

```sh
make vm                                       # build the test VM (TEST_OS, default centos-9-stream)
make check                                    # run test/check-application against it
./test/check-application -l                   # list the tests that would run
./test/check-application -tv TestApplication.testBasic   # one test, traced
TEST_BROWSER=firefox ./test/check-application -tv        # browser is an env var, not a flag (default chromium)
```

`make codecheck` is the gate that matters for ordinary work; `make check` is
rarely worth running locally.

## Two ordering constraints that will waste your time

**`git init` must precede `make`.** The build checks out cockpit's `pkg/lib`,
`test/common` and `tools/node-modules` by running `git fetch` *into this working
tree* at a pinned commit (`COCKPIT_REPO_COMMIT` in the Makefile). In a
non-repository it fails with "Kein Git-Repository" / "not a git repository",
which does not obviously point at the real cause.

**`node_modules` is a btrfs subvolume**, created before the first `npm install`
so ~400 MB of regenerable churn stays out of `~/projects` snapshots. Do not
delete and recreate it as a plain directory — use `btrfs subvolume delete` and
`btrfs subvolume create` if it ever needs resetting.

## The naming chain — do not "fix" it

`package.json` says `"name": "share-control"`, **not** `cockpit-share-control`.
Everything else is derived:

```make
PACKAGE_NAME  := share-control                 # from package.json
RPM_NAME      := cockpit-$(PACKAGE_NAME)       # cockpit-share-control
APPSTREAMFILE  = io.github.1ausffm.$(subst -,_,$(PACKAGE_NAME)).metainfo.xml
install path   = $(PREFIX)/share/cockpit/$(PACKAGE_NAME)
```

So the installed module and its Cockpit URL are **`/share-control`**, while the
distro package is `cockpit-share-control`. Renaming the npm package to the full
name produces `cockpit-cockpit-share-control` in the RPM name, spec file,
tarballs and PKGBUILD.

The AppStream id was deliberately moved out of `org.cockpit_project.*` (a
namespace this project does not own) into `io.github.1ausffm.*`. The
`<extends>org.cockpit_project.cockpit</extends>` line is correct and must stay.

## Not our code

`pkg/`, `test/common/` and `tools/node-modules` are fetched from the cockpit
repository at build time and are gitignored. Never edit them — changes are lost
on the next checkout. To move to newer cockpit library code, bump
`COCKPIT_REPO_COMMIT` in the Makefile (the `.github/workflows/cockpit-lib-update.yml`
workflow does this automatically once the repo is on GitHub).

`package-lock.json` is gitignored, which is upstream starter-kit's convention
(their release model ships a separate node-cache tarball). Builds are therefore
not pinned.

## Licensing constraint on borrowed code

This project is **LGPL-2.1-or-later**, matching cockpit so code can move both
ways. That makes the following a hard rule rather than a preference:

- `cockpit-project/*` (LGPL-2.1) and `mietzen/smb-zfs` (MIT) — may be copied,
  with attribution recorded in the README's provenance table.
- **45Drives** (`cockpit-file-sharing`, `cockpit-identities`, `houston-common`)
  are **GPL-3.0 — study only.** Vendoring a single file relicenses this entire
  project. Read them for mechanism; write the code yourself.

Add a row to the README provenance table whenever code is borrowed.

## Intended architecture

This is the part not discoverable from the code, because the other half lives
outside this repository.

The design inverts the usual share-management GUI. **The matrix file on disk is
the source of truth** — not a database, and not Samba's `net conf` registry:

```
/etc/samba/smb-matrix.toml  ← the only place policy is written (device × share → rw/ro/none)
        │
        ▼
   smb-matrix-gen        ← renders it, validates with testparm, installs it
        │
        ▼
/etc/samba/shares.conf   ← generated output; never hand-edited
```

This module is a **view and controller over that file**. Two rules follow, and
they are the project's identity:

1. **Never reimplement the generator.** The module invokes `smb-matrix-gen`
   through the cockpit bridge, the same way a shell would. The Python side stays
   the single brain; the TypeScript side is presentation. The `testparm`
   validation gate lives in the generator, once.
2. **Never become a second store of policy.** If this module is uninstalled, the
   matrix and the generated `shares.conf` stay in place and Samba keeps serving.
   The generator leaves with the package; the data does not.

**No package ever owns the live matrix.** The admin creates
`/etc/samba/smb-matrix.toml`; `make install` ships only the generator
(`$(PREFIX)/bin`) and the example (`$(PREFIX)/share/cockpit-share-control/`).
Do not add the live path to either packaging recipe, not even as protected
config — decided 2026-09-27, reasons in the governing plan § Project work list.

The read path follows `mietzen/smb-zfs`: one JSON-emitting command
(`get-state` there) that the frontend consumes, with mutation through imperative
subcommands. Here it is **`smb-matrix-gen --json`** (schema 1): the declared
matrix, the rendered candidate, the installed delta (`in_sync`, `diff`) and
validation. Its contract, which the front end must rely on and not re-derive:

- **Exit status means the tool broke** (unreadable matrix, malformed TOML, no
  `testparm`) — stdout is then empty. A matrix that breaks a rule
  (`render_ok: false`), a `testparm` rejection and drift are **findings**, in the
  payload, with exit 0.
- **`in_sync` is computed in the generator.** Never compare hashes in JS.
- **Key names are Samba's** (`vfs objects`, not `vfs_objects`).
- **Known fields only** — an unknown matrix key is not emitted until someone
  decides it may be.
- **No runtime state.** Service state, clients and bound addresses come from
  their own sources (binding drift: `50-smb-rebind --json`), never this.
- **`testparm` exits 0 on unknown parameters** (it warns and ignores them), so
  the generator checks every passthrough key against
  `testparm --show-all-parameters` itself (D15): an unknown or wrong-section
  key is `render_ok: false` naming it. Keys are canonicalised as Samba does —
  case and whitespace ignored, synonyms resolved — **before** the reserved-key
  checks; compare names any other way and `directory` reaches `path`.
  Unit tests: `pytest test/unit` (needs `testparm`).

Note that smb-zfs *keeps its own state* and syncs Samba to it — the same
inversion this project rejects. Borrow its seam, not its ownership model.

## Where the project context lives — read this at session start

The plan driving this work — milestones, open decisions, rejected alternatives,
and the reasoning behind every design choice above — lives **outside this
repository**, in the AUSGPC chronicles bundle:

- `~/chronicles/plans/ausgpc-cockpit-share-control.md` — **this module's
  governing plan.** Status, milestones, the decision register and the next
  milestone's steps. **Extracted 2026-09-01** from the file-master plan's
  § Track B, which had outgrown being a section of another plan. Since
  2026-11-18 it is split, and three files sit beside it:
  - `…-decisions.md` — **the reasoning behind every design decision**:
    structure, naming, B2's design, the structural rules, package scope.
  - `…-fieldlog.md` — what was built and checked, milestone by milestone;
    decisions taken during B1 are argued there.
  - `~/chronicles/systems/ausgpc-cockpit-share-control.md` and its
    `-howto.md` — what is installed and running on AUSGPC now, and how to
    operate it.
- `~/chronicles/meta/anti-cloud-one-copy-authority.md` — **the positioning this
  project is held against**, including a three-question decision test every
  proposed feature must answer.
- `~/chronicles/plans/ausgpc-smb-master.md` — the machine track this module
  administers. The **one-way rule** lives here: machine-side work never waits
  on this module.
- **That machine's live matrix left the bundle on 2026-09-27** for
  `/etc/samba/smb-matrix.toml`, under the second stage of
  `~/chronicles/meta/code-moves-out-when-development-starts.md`: this project
  now owns the matrix's format, location and lifecycle; the host owns the
  instance. The generator finds it by default — no `--matrix` needed.
  **The instance never enters this repository**, which is public; it ships
  `cli/smb-matrix.example.toml` instead.

**The generator lives here now**, in `cli/smb-matrix-gen` — moved out of the
bundle on 2026-09-01 per `~/chronicles/meta/code-moves-out-when-development-starts.md`,
so that cloning this repository gives you the engine and not just the front end.
It takes `--matrix FILE`, then `$SMB_MATRIX`, then `/etc/samba/smb-matrix.toml`.
- `~/chronicles/CLAUDE.md` — how that bundle expects to be worked in

**Read the governing plan before adding features or making architectural
decisions.** It holds decisions already reasoned through; code written without
it re-derives them or contradicts them.

**Two structural decisions already made, 2026-09-01 — do not re-litigate them
in code:**

- **One package, several menu entries** (cockpit's own `systemd` pattern), not
  a suite of packages. Each `menu` entry in `src/manifest.json` maps to
  `<name>.html` with its own bundle in `build.js`.
- **The package is `cockpit-share-control`; the GitHub repository is
  [`linux-anti-cloud`](https://github.com/1AUSFfM/linux-anti-cloud).** They
  differ deliberately — the thesis in the repo name and the README, a
  searchable functional name for the package.

**If those paths are unreachable, say so and stop guessing.** The bundle is
outside this working directory, so a session started without access to it cannot
see the design. In that case: report it plainly, and treat architectural
questions as blocked rather than answerable — do not infer an architecture from
the code in this repo and proceed. That inference looks like work and diverges
silently.

To grant access, launch with:

```sh
claude --add-dir ~/chronicles
```

`.claude/settings.local.json` carries the matching permission rules. It is
gitignored deliberately — it contains machine-specific paths and must not ship
to anyone who clones this repository.

The general arrangement, and why it is set up this way, is
`~/chronicles/meta/chronicle-project-cross-awareness.md`.
