/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * What the Shares page lets root run (B2, D16), kept apart from the page so
 * it can be tested on its own.
 */

import cockpit from 'cockpit';

const _ = cockpit.gettext;

export interface FileRef {
    path: string;
    sha256: string;
}

export interface EditPayload {
    schema: number;
    matrix: { path: string, base_sha256: string };
    changed: boolean;
    candidate: {
        dir: string,
        matrix: FileRef & { diff: string },
        shares_conf: (FileRef & { diff: string }) | null,
    } | null;
    validation: { render_ok: boolean | null, testparm_ok: boolean | null, message: string };
    apply: string[][] | null;
    /* why the generator offered no commands although the change validates */
    apply_blocked?: string | null;
    /* the previous files and the commands that put them back */
    restore?: { commands: string[][], matrix: FileRef, shares_conf: FileRef } | null;
}

/* The two files the page shows: the matrix, and the shares.conf it installs. */
export interface Targets {
    matrix: { path: string };
    installed: { path: string };
}

/* The only commands root may run, checked against the files the page shows,
 * so a generator that answered anything else -- in development it is a file
 * the user can write -- gets nothing run as root.
 *
 * Per target, two commands: `install` writes a staged copy beside it, and
 * `mv -T` renames that over it -- install unlinks before writing, so writing
 * the live file directly could leave it cut short on a failure. Then one
 * reload. Root keeps the files root's, and never makes them setuid, setgid,
 * sticky, or writable by group or others: either would hand what Samba
 * serves to someone other than root. */
const ID = /^\d+$/;
const MODE = /^0?[0-7][0145][0145]$/;

const argv = (cmd: unknown, n: number): cmd is string[] =>
    Array.isArray(cmd) && cmd.length === n && cmd.every(a => typeof a === "string");

export const stagedName = (target: string) => {
    const i = target.lastIndexOf("/");
    return target.slice(0, i + 1) + "." + target.slice(i + 1) + ".new";
};

const isReplace = (install: unknown, mv: unknown, src: string, dst: string) => {
    const staged = stagedName(dst);
    return argv(install, 9) && install[0] === "install" && install[1] === "-o" && install[2] === "0" &&
        install[3] === "-g" && ID.test(install[4]) && install[5] === "-m" && MODE.test(install[6]) &&
        install[7] === src && install[8] === staged &&
        argv(mv, 5) && mv[0] === "mv" && mv[1] === "-f" && mv[2] === "-T" && mv[3] === staged && mv[4] === dst;
};

const isReload = (cmd: unknown) =>
    argv(cmd, 3) && cmd[0] === "smbcontrol" && cmd[1] === "all" && cmd[2] === "reload-config";

/* Five commands putting `srcMatrix` and `srcConf` in place, matrix first. */
const isFive = (cmds: unknown, srcMatrix: string, srcConf: string, t: Targets) =>
    Array.isArray(cmds) && cmds.length === 5 &&
    isReplace(cmds[0], cmds[1], srcMatrix, t.matrix.path) &&
    isReplace(cmds[2], cmds[3], srcConf, t.installed.path) &&
    isReload(cmds[4]);

const inside = (dir: string, f: string) => f.startsWith(dir + "/") && !f.slice(dir.length).includes("/../");

export const checkApply = (e: EditPayload, t: Targets): string | null => {
    const c = e.candidate;
    if (!Array.isArray(e.apply) || !c || !c.shares_conf)
        return e.apply_blocked || _("smb-matrix-gen offered no commands for this change.");
    if (e.matrix.path !== t.matrix.path ||
        !inside(c.dir, c.matrix.path) || !inside(c.dir, c.shares_conf.path) ||
        !isFive(e.apply, c.matrix.path, c.shares_conf.path, t))
        return _("The commands smb-matrix-gen offered are not the ones this page allows. Nothing can be applied.");
    return null;
};

/* Why the previous files cannot be put back from this candidate, or null. */
export const checkRestore = (e: EditPayload, t: Targets): string | null => {
    const c = e.candidate;
    const r = e.restore;
    if (!c || !r)
        return _("smb-matrix-gen kept no copy of the previous files.");
    const prev = c.dir + "/previous";
    if (e.matrix.path !== t.matrix.path ||
        !inside(prev, r.matrix.path) || !inside(prev, r.shares_conf.path) ||
        !isFive(r.commands, r.matrix.path, r.shares_conf.path, t))
        return _("The restore commands smb-matrix-gen offered are not the ones this page allows.");
    return null;
};

/* For display only: quote what a shell would split, so what is shown is
 * unambiguous. The commands themselves are run as argv, never by a shell. */
const shq = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : "'" + a.replace(/'/g, "'\\''") + "'");
export const showCmd = (cmd: string[]) => cmd.map(shq).join(" ");
