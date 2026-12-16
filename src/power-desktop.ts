/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * The desktop's half of the Suspend page -- milestone B5b.
 *
 * KDE's PowerDevil keeps its own inhibition list on the SESSION bus. Apps put
 * entries there (a browser's "Playing audio", a mail client's "Download in
 * progress") and logind never sees them, yet PowerDevil checks this list before
 * it asks logind to suspend on idle. So a machine can refuse to idle-suspend
 * while logind's list -- the page's other half -- shows nothing holding it.
 *
 * Read, never written (D28): no SetInhibitionAllowed, no quitting apps. The
 * deprecated ListInhibitions / InhibitionsChanged are not used; the current
 * interface is the two properties, a(ssssu) = what, who, why, mode, policy
 * mask, both emits-change, so they are subscribed rather than polled.
 *
 * Optional by design (D26): with no session bus, no PowerDevil, or a Cockpit
 * user who is not the desktop user, the state is "unavailable" -- never an
 * empty list, which would read as "nothing holds the idle timer".
 */

import { useEffect, useState } from 'react';
import cockpit from 'cockpit';

const _ = cockpit.gettext;

const PD_NAME = "org.kde.Solid.PowerManagement";
const PD_PATH = "/org/kde/Solid/PowerManagement/PolicyAgent";
const PD_IFACE = "org.kde.Solid.PowerManagement.PolicyAgent";

interface PolicyAgent extends cockpit.DBusProxy {
    ActiveInhibitions?: unknown;
    RequestedInhibitions?: unknown;
    wait(callback?: () => void): Promise<void>;
}

export interface DesktopRow {
    what: string;
    who: string;
    why: string;
    mode: string;
    mask: number;
}

export type DesktopState =
    | { status: "loading" }
    | { status: "unavailable", reason: string }
    | { status: "ok", active: DesktopRow[], requested: DesktopRow[] };

function rows(value: unknown): DesktopRow[] {
    if (!Array.isArray(value))
        return [];
    return value.filter(Array.isArray).map(r => ({
        what: String(r[0]), who: String(r[1]), why: String(r[2]), mode: String(r[3]), mask: Number(r[4]),
    }));
}

/* Why the list cannot be read: ask the session bus itself whether PowerDevil
 * owns its name. A failure to ask at all means there is no session bus to ask. */
async function whyUnavailable(): Promise<string> {
    const bus = cockpit.dbus(null, { bus: "session" });
    try {
        const [owned] = await bus.call("/org/freedesktop/DBus", "org.freedesktop.DBus",
                                       "NameHasOwner", [PD_NAME]);
        return owned
            ? _("PowerDevil is on the session bus but its inhibition list did not answer.")
            : _("PowerDevil is not running on this session bus.");
    } catch (ex) {
        return cockpit.format(_("No session bus to ask: $0"), (ex as Error).message);
    } finally {
        bus.close();
    }
}

export function useDesktopInhibitions(): DesktopState {
    const [state, setState] = useState<DesktopState>({ status: "loading" });

    useEffect(() => {
        let gone = false;
        const client = cockpit.dbus(PD_NAME, { bus: "session" });
        const agent = client.proxy(PD_IFACE, PD_PATH) as PolicyAgent;

        const unavailable = () => {
            whyUnavailable().then(reason => { if (!gone) setState({ status: "unavailable", reason }); });
        };
        const update = () => {
            if (gone)
                return;
            if (!agent.valid) {
                unavailable();
                return;
            }
            setState({
                status: "ok",
                active: rows(agent.ActiveInhibitions),
                requested: rows(agent.RequestedInhibitions),
            });
        };
        const onOwner = (_ev: unknown, owner: string | null) => {
            if (owner === null)
                unavailable();
        };

        agent.addEventListener("changed", update);
        client.addEventListener("owner", onOwner);
        agent.wait().then(update)
                .catch(unavailable);

        return () => {
            gone = true;
            agent.removeEventListener("changed", update);
            client.removeEventListener("owner", onOwner);
            client.close();
        };
    }, []);

    return state;
}

/* --- PowerDevil's idle timeout, from the desktop user's powerdevilrc ---------- */

/* AutoSuspendIdleTimeoutSec in [AC][SuspendAndShutdown], in minutes; null when
 * the file or the key is absent. A desktop runs on AC, so AC is the profile. */
export function idleTimeoutMin(ini: string | null): number | null {
    if (!ini)
        return null;
    let inSection = false;
    for (const raw of ini.split("\n")) {
        const line = raw.trim();
        if (line.startsWith("[")) {
            inSection = line === "[AC][SuspendAndShutdown]";
            continue;
        }
        const m = inSection && line.match(/^AutoSuspendIdleTimeoutSec\s*=\s*(\d+)$/);
        if (m)
            return Math.round(Number(m[1]) / 60);
    }
    return null;
}

/* The home directory comes from cockpit.user(), as cockpit's own hooks.ts gets
 * it; importing that module would pull in an npm dependency (dequal) for this. */
export function useIdleTimeout(): number | null {
    const [minutes, setMinutes] = useState<number | null>(null);

    useEffect(() => {
        let file: cockpit.FileHandle<string> | null = null;
        let watch: cockpit.FileWatchHandle | null = null;
        let gone = false;
        cockpit.user().then(user => {
            if (gone)
                return;
            file = cockpit.file(user.home + "/.config/powerdevilrc");
            watch = file.watch(content => setMinutes(idleTimeoutMin(content)));
        })
                .catch(() => setMinutes(null));
        return () => {
            gone = true;
            watch?.remove();
            file?.close();
        };
    }, []);

    return minutes;
}

/* --- who suspended, from the system journal --------------------------------- */

export interface Suspend {
    when: Date;
    comm: string;
}

export const IDLE_COMM = "org_kde_powerde";

export function requesterLabel(comm: string): string {
    if (comm === IDLE_COMM)
        return _("idle timer");
    if (comm === "plasmashell")
        return _("menu");
    if (comm === "kscreenlocker_g")
        return _("lock screen");
    if (comm.startsWith("sddm"))
        return _("login screen");
    return comm;
}

export function parseSuspends(output: string): Suspend[] {
    const out: Suspend[] = [];
    for (const line of output.split("\n")) {
        if (!line.trim())
            continue;
        const entry = JSON.parse(line);
        const comm = String(entry.MESSAGE ?? "").match(/\('([^']*)'\)/);
        if (comm)
            out.push({ when: new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000), comm: comm[1] });
    }
    return out;
}

/* The last 14 days of `suspend requested from client` lines, oldest first.
 * journalctl -g exits 1 when nothing matches: that is "none", not an error. */
export function readSuspends(): Promise<Suspend[]> {
    return cockpit.spawn(["journalctl", "--since=-14d", "-g", "suspend requested from client",
        "-o", "json", "-q", "--no-pager"], { err: "message" })
            .then(parseSuspends)
            .catch((ex: cockpit.ProcessError) => {
                if (ex.exit_status === 1 && !ex.message?.trim())
                    return [];
                throw ex;
            });
}

/* --- reading the two lists together -------------------------------------- */

export interface LogindLock {
    what: string;
    who: string;
    why: string;
    mode: string;
}

/* A logind sleep BLOCK shows up in PowerDevil's list too (verified 2026-12-13):
 * the same lock seen from the desktop, marked, never counted twice. */
export function isMirror(row: DesktopRow, logind: LogindLock[]): boolean {
    return logind.some(l => l.mode === "block" && l.what.split(":").includes("sleep") &&
        l.who === row.who && l.why === row.why);
}

export interface DesktopHolder {
    who: string;
    why: string;
    count: number;
    mask: number;
    mirror: boolean;
    blockedByRule: boolean;
}

/* One row per distinct (who, why): Chrome held "Download in progress" twice.
 * Requested-but-not-Active entries with mask 0 are those a BlockedInhibitions
 * rule in powerdevilrc ignores (verified 2026-12-13). */
export function holders(state: DesktopState, logind: LogindLock[]): DesktopHolder[] {
    if (state.status !== "ok")
        return [];
    const out = new Map<string, DesktopHolder>();
    for (const r of state.active) {
        const key = r.who + "\0" + r.why;
        const h = out.get(key);
        if (h) {
            h.count += 1;
            h.mask |= r.mask;
        } else {
            out.set(key, { who: r.who, why: r.why, count: 1, mask: r.mask, mirror: isMirror(r, logind), blockedByRule: false });
        }
    }
    for (const r of state.requested) {
        const key = r.who + "\0" + r.why;
        if (r.mask === 0 && !out.has(key))
            out.set(key, { who: r.who, why: r.why, count: 1, mask: 0, mirror: false, blockedByRule: true });
    }
    return [...out.values()];
}

/* Mask bits, inferred as PowerDevil's RequiredPolicy (not read in the source). */
export function maskChips(mask: number): string[] {
    const chips: string[] = [];
    if (mask & 1)
        chips.push(_("suspend"));
    if (mask & 2)
        chips.push(_("profile switch"));
    if (mask & 4)
        chips.push(_("screen settings"));
    return chips;
}

/* What holds the idle timer: active, holding suspend (bit 1), and not a logind
 * lock seen twice -- that one is the verdict's condition 1, not 2. */
export function idleHolders(all: DesktopHolder[]): DesktopHolder[] {
    return all.filter(h => !h.blockedByRule && !h.mirror && (h.mask & 1));
}
