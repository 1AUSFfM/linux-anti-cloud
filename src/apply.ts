/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * What the Shares page lets root run (B2, D16), kept apart from the page so
 * it can be tested on its own.
 */

import cockpit from 'cockpit';

const _ = cockpit.gettext;

export interface EditPayload {
    schema: number;
    matrix: { path: string, base_sha256: string };
    changed: boolean;
    candidate: {
        dir: string,
        matrix: { path: string, sha256: string, diff: string },
        shares_conf: { path: string, sha256: string, diff: string } | null,
    } | null;
    validation: { render_ok: boolean | null, testparm_ok: boolean | null, message: string };
    apply: string[][] | null;
}

/* The two files the page shows: the matrix, and the shares.conf it installs. */
export interface Targets {
    matrix: { path: string };
    installed: { path: string };
}

/* The only commands root may run. Checked against the files the page shows,
 * so a generator that answered anything else -- in development it is a file
 * the user can write -- gets nothing run as root. */
const ID = /^\d+$/;
/* Root keeps the files root's (D12), and never makes them setuid, setgid,
 * sticky, or writable by group or others: such a mode would hand the
 * matrix -- what Samba serves -- to someone other than root. */
const MODE = /^0?[0-7][0145][0145]$/;
const argv = (cmd: unknown, n: number): cmd is string[] =>
    Array.isArray(cmd) && cmd.length === n && cmd.every(a => typeof a === "string");
const isInstall = (cmd: unknown, src: string, dst: string) =>
    argv(cmd, 9) && cmd[0] === "install" && cmd[1] === "-o" && cmd[2] === "0" &&
    cmd[3] === "-g" && ID.test(cmd[4]) && cmd[5] === "-m" && MODE.test(cmd[6]) &&
    cmd[7] === src && cmd[8] === dst;

export const checkApply = (e: EditPayload, p: Targets): string | null => {
    const c = e.candidate;
    if (!Array.isArray(e.apply) || !c || !c.shares_conf)
        return _("smb-matrix-gen offered no commands for this change.");
    const inside = (f: string) => f.startsWith(c.dir + "/") && !f.slice(c.dir.length).includes("/../");
    const [m, conf, reload] = e.apply;
    if (e.apply.length !== 3 ||
        e.matrix.path !== p.matrix.path ||
        !inside(c.matrix.path) || !inside(c.shares_conf.path) ||
        !isInstall(m, c.matrix.path, p.matrix.path) ||
        !isInstall(conf, c.shares_conf.path, p.installed.path) ||
        !argv(reload, 3) || reload[0] !== "smbcontrol" || reload[1] !== "all" || reload[2] !== "reload-config")
        return _("The commands smb-matrix-gen offered are not the three this page allows. Nothing can be applied.");
    return null;
};

/* For display only: quote what a shell would split, so what is shown is
 * unambiguous. The commands themselves are run as argv, never by a shell. */
const shq = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : "'" + a.replace(/'/g, "'\\''") + "'");
export const showCmd = (cmd: string[]) => cmd.map(shq).join(" ");
