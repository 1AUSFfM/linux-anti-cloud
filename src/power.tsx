/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Suspend policy surface — milestone B5.
 *
 * The reasoning behind this page lives in the governing plan, outside this
 * repository; see CLAUDE.md for how to reach it.
 *
 * DESIGN NOTE, and it is the reason this page exists at all:
 * we read **logind**, not our own daemon. The page shows what the machine
 * actually reports, so a lock taken by anything else -- a hand-run
 * systemd-inhibit, PowerDevil, a package manager -- is equally visible, and
 * smb-suspend-guard appears as one inhibitor among several, which is what it
 * really is. A surface that rendered only our daemon's opinion would agree
 * with itself and disagree with the machine.
 *
 * BlockInhibited is a property with emits-change, so it is subscribed rather
 * than polled. ListInhibitors() returns a(ssssuu): what, who, why, mode, uid, pid.
 *
 * B5b adds the desktop's half (power-desktop.ts): KDE PowerDevil's own
 * inhibition list, which holds the IDLE timer and which logind never sees.
 * Two sources, each card labelled with the one it renders, never merged into
 * one opinion; the verdict reads both, logind first.
 */

import React, { useEffect, useState } from 'react';
import { HelperText, HelperTextItem } from "@patternfly/react-core/dist/esm/components/HelperText/index.js";
import { Spinner } from "@patternfly/react-core/dist/esm/components/Spinner/index.js";
import { Tooltip } from "@patternfly/react-core/dist/esm/components/Tooltip/index.js";
import { Alert } from "@patternfly/react-core/dist/esm/components/Alert/index.js";
import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Card, CardBody, CardTitle } from "@patternfly/react-core/dist/esm/components/Card/index.js";
import {
    DescriptionList,
    DescriptionListDescription,
    DescriptionListGroup,
    DescriptionListTerm,
} from "@patternfly/react-core/dist/esm/components/DescriptionList/index.js";
import { Label } from "@patternfly/react-core/dist/esm/components/Label/index.js";
import { Page, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Stack, StackItem } from "@patternfly/react-core/dist/esm/layouts/Stack/index.js";
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';

import cockpit from 'cockpit';
import * as timeformat from 'timeformat';

import {
    type DesktopHolder, type DesktopState, type Suspend,
    holders as desktopHolders, idleHolders, IDLE_COMM, maskChips, readSuspends, requesterLabel,
    useDesktopInhibitions, useIdleTimeout,
} from './power-desktop';

const _ = cockpit.gettext;

const GUARD_UNIT = "smb-suspend-guard.service";
const GUARD_WHO = "smb-suspend-guard";

/* cockpit.d.ts types every proxy property as `unknown` and declares neither
 * call() nor wait(), though both exist at runtime. Name what this page uses,
 * the way cockpit's own superuser-dialogs.tsx types its proxy. */
interface Login1Manager extends cockpit.DBusProxy {
    BlockInhibited?: string;
    call(method: string, args: unknown[]): Promise<unknown[]>;
    wait(callback?: () => void): Promise<void>;
}

type InhibitorTuple = [string, string, string, string, number, number];

interface Inhibitor {
    what: string;
    who: string;
    why: string;
    mode: string;
    uid: number;
    pid: number;
}

const MAX_NAMED = 2;
const DAY_MS = 24 * 3600 * 1000;

interface VerdictProps {
    blocked: boolean;
    mine: Inhibitor | undefined;
    desktop: DesktopState;
    idle: DesktopHolder[];
    timeout: number | null;
}

interface HistoryProps {
    idle: DesktopHolder[];
    timeout: number | null;
    suspends: Suspend[] | null;
    historyError: string | null;
}

type SleepProps = VerdictProps & HistoryProps;

/* The verdict: the first condition that holds (decisions node § B5b, card 1). */
const Verdict = ({ blocked, mine, desktop, idle, timeout }: VerdictProps) => {
    if (blocked) {
        let detail = _("Held by something other than the share guard — see the system locks below.");
        if (mine)
            detail = cockpit.format(_("Held by $0: $1"), mine.who, mine.why);
        return (
            <Alert isInline variant="warning" title={_("Suspend is blocked — this host will not sleep")}>
                {detail}
            </Alert>
        );
    }
    if (idle.length > 0) {
        const named = idle.slice(0, MAX_NAMED)
                .map(h => cockpit.format("$0: $1", h.who, h.why) + (h.count > 1 ? ` (×${h.count})` : ""))
                .join("; ");
        const more = idle.length > MAX_NAMED
            ? " " + cockpit.format(_("and $0 more"), idle.length - MAX_NAMED)
            : "";
        return (
            <Alert isInline variant="warning" title={_("Idle suspend is held back by the desktop")}>
                <p>{named}{more}</p>
                <p>{_("Suspend from the menu still works; the idle timer does not.")}</p>
            </Alert>
        );
    }
    if (desktop.status === "unavailable") {
        return (
            <Alert
isInline variant="info"
                   title={_("Suspend is allowed by the system — the desktop's list is unknown")}
            >
                {desktop.reason}
            </Alert>
        );
    }
    if (desktop.status === "loading") {
        /* never "allowed" before the desktop has answered */
        return (
            <Alert
isInline variant="info"
                   title={_("Suspend is allowed by the system — reading the desktop's list")}
            />
        );
    }
    const title = timeout !== null
        ? cockpit.format(_("Suspend is allowed — idle suspend after $0 min without input"), timeout)
        : _("Suspend is allowed — idle suspend after the desktop's idle timeout");
    return <Alert isInline variant="success" title={title} />;
};

const History = ({ idle, timeout, suspends, historyError }: HistoryProps) => {
    let last: React.ReactNode = <Spinner size="sm" aria-label={_("Reading the journal")} />;
    let lastIdle: React.ReactNode = last;

    if (historyError !== null) {
        last = lastIdle = historyError;
    } else if (suspends !== null) {
        const latest = suspends.length > 0 ? suspends[suspends.length - 1] : undefined;
        const idleRuns = suspends.filter(x => x.comm === IDLE_COMM);
        const latestIdle = idleRuns.length > 0 ? idleRuns[idleRuns.length - 1] : undefined;

        last = latest
            ? <>{timeformat.dateTime(latest.when)}{" "}<Label isCompact>{requesterLabel(latest.comm)}</Label></>
            : _("none in 14 days");

        /* No idle suspend for a day while an app holds the desktop's list: how
         * both incidents of 2026 were diagnosed by hand. */
        const stale = idle.length > 0 && (!latestIdle || Date.now() - latestIdle.when.getTime() > DAY_MS);
        lastIdle = (
            <>
                {latestIdle
                    ? cockpit.format("$0 ($1)", timeformat.dateTime(latestIdle.when),
                                     timeformat.distanceToNow(latestIdle.when))
                    : _("none in 14 days")}
                {stale && <>{" "}<Label color="orange" isCompact>{_("idle timer has not fired since")}</Label></>}
            </>
        );
    }

    return (
        <DescriptionList isHorizontal isCompact>
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Last suspend")}</DescriptionListTerm>
                <DescriptionListDescription>{last}</DescriptionListDescription>
            </DescriptionListGroup>
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Last idle suspend")}</DescriptionListTerm>
                <DescriptionListDescription>{lastIdle}</DescriptionListDescription>
            </DescriptionListGroup>
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Idle timeout")}</DescriptionListTerm>
                <DescriptionListDescription>
                    {timeout !== null ? cockpit.format(_("$0 min (AC)"), timeout) : _("unknown")}
                </DescriptionListDescription>
            </DescriptionListGroup>
        </DescriptionList>
    );
};

const SleepCard = (props: SleepProps) => (
    <Card>
        <CardTitle>{_("Suspend")}</CardTitle>
        <CardBody>
            <Stack hasGutter>
                <StackItem><Verdict {...props} /></StackItem>
                <StackItem><History {...props} /></StackItem>
            </Stack>
        </CardBody>
    </Card>
);

const InhibitorRow = ({ item }: { item: Inhibitor }) => {
    const who = item.who === GUARD_WHO ? <Label color="blue">{item.who}</Label> : item.who;
    /* Present on every KDE desktop and mistaken for the culprit in both 2026
     * incidents: it stops logind acting on the keys, it does not block sleep. */
    const keysOnly = item.who === "PowerDevil" && item.what.includes("handle-power-key") &&
        !item.what.split(":").includes("sleep");
    const mode = item.mode === "block"
        ? <Label color="orange" isCompact>{item.mode}</Label>
        : <Label isCompact>{item.mode}</Label>;

    return (
        <Tr>
            <Td>
                {who}
                {keysOnly && <>{" "}<Label color="grey" isCompact>{_("keys only — does not block sleep")}</Label></>}
            </Td>
            <Td>{item.what}</Td>
            <Td>{item.why}</Td>
            <Td>{mode}</Td>
            <Td>{item.pid}</Td>
        </Tr>
    );
};

const InhibitorsCard = ({ inhibitors }: { inhibitors: Inhibitor[] }) => {
    let body = <p>{_("None. Nothing is inhibiting power operations.")}</p>;

    if (inhibitors.length > 0) {
        body = (
            <Table variant="compact">
                <Thead>
                    <Tr>
                        <Th>{_("Who")}</Th>
                        <Th>{_("What")}</Th>
                        <Th>{_("Why")}</Th>
                        <Th>{_("Mode")}</Th>
                        <Th>{_("PID")}</Th>
                    </Tr>
                </Thead>
                <Tbody>
                    {inhibitors.map(i => <InhibitorRow key={`${i.pid}-${i.what}`} item={i} />)}
                </Tbody>
            </Table>
        );
    }

    return (
        <Card>
            <CardTitle>{_("System locks (logind)")}</CardTitle>
            <CardBody>{body}</CardBody>
        </Card>
    );
};

const REVERSE_DNS = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+){2,}$/;

const DesktopRowView = ({ h }: { h: DesktopHolder }) => {
    const app = REVERSE_DNS.test(h.who) ? <code>{h.who}</code> : h.who;
    const holds = h.blockedByRule
        ? (
            <Tooltip content={_("A BlockedInhibitions rule in ~/.config/powerdevilrc ignores every lock from this app with this reason, including future ones.")}>
                <Label color="grey" isCompact>{_("blocked by a rule")}</Label>
            </Tooltip>
        )
        : (
            <Tooltip content={cockpit.format(_("Policy mask $0; its meaning is inferred"), h.mask)}>
                <span>
                    {maskChips(h.mask).map(c => <Label key={c} isCompact className="pf-v6-u-mr-xs">{c}</Label>)}
                </span>
            </Tooltip>
        );
    return (
        <Tr style={h.blockedByRule ? { opacity: 0.6 } : undefined}>
            <Td>
                {app}
                {h.count > 1 && <>{" "}<Label isCompact>{`×${h.count}`}</Label></>}
            </Td>
            <Td>{h.why}</Td>
            <Td>{holds}</Td>
            <Td>
                {h.mirror
                    ? <Label color="blue" isCompact>{_("logind lock")}</Label>
                    : <Label isCompact>{_("app")}</Label>}
            </Td>
        </Tr>
    );
};

const DesktopCard = ({ desktop, rows }: { desktop: DesktopState, rows: DesktopHolder[] }) => {
    let body: React.ReactNode;
    if (desktop.status === "loading") {
        body = <Spinner size="md" aria-label={_("Reading the desktop's list")} />;
    } else if (desktop.status === "unavailable") {
        body = (
            <Alert
isInline variant="info"
                   title={cockpit.format(_("The desktop's list could not be read: $0"), desktop.reason)}
            >
                {_("This happens without a graphical session, or when Cockpit runs as a different user than the desktop.")}
            </Alert>
        );
    } else if (rows.length === 0) {
        body = <p>{_("None. Nothing holds the desktop's idle timer.")}</p>;
    } else {
        body = (
            <Table variant="compact">
                <Thead>
                    <Tr>
                        <Th>{_("App")}</Th>
                        <Th>{_("Reason")}</Th>
                        <Th>{_("Holds")}</Th>
                        <Th>{_("Source")}</Th>
                    </Tr>
                </Thead>
                <Tbody>
                    {rows.map(h => <DesktopRowView key={h.who + "\0" + h.why} h={h} />)}
                </Tbody>
            </Table>
        );
    }

    return (
        <Card>
            <CardTitle>{_("Desktop inhibitions (KDE)")}</CardTitle>
            <CardBody>
                <HelperText className="pf-v6-u-mb-sm">
                    <HelperTextItem>
                        {_("Apps ask the desktop to hold off its idle suspend. logind never sees these. A new entry appears about 5 s after the app takes it.")}
                    </HelperTextItem>
                </HelperText>
                {body}
            </CardBody>
        </Card>
    );
};

interface GuardProps {
    active: string;
    enabled: string;
    busy: boolean;
    error: string | null;
    onAction: (verb: string) => void;
}

const GuardCard = ({ active, enabled, busy, error, onAction }: GuardProps) => {
    const running = active === "active";
    const alert = error ? <Alert isInline variant="danger" title={error} /> : null;

    return (
        <Card>
            <CardTitle>{_("Share suspend guard")}</CardTitle>
            <CardBody>
                {alert}
                <DescriptionList isHorizontal>
                    <DescriptionListGroup>
                        <DescriptionListTerm>{_("Unit")}</DescriptionListTerm>
                        <DescriptionListDescription>{GUARD_UNIT}</DescriptionListDescription>
                    </DescriptionListGroup>
                    <DescriptionListGroup>
                        <DescriptionListTerm>{_("State")}</DescriptionListTerm>
                        <DescriptionListDescription>
                            <Label color={running ? "green" : "red"}>{active || _("unknown")}</Label>
                        </DescriptionListDescription>
                    </DescriptionListGroup>
                    <DescriptionListGroup>
                        <DescriptionListTerm>{_("At boot")}</DescriptionListTerm>
                        <DescriptionListDescription>{enabled || _("unknown")}</DescriptionListDescription>
                    </DescriptionListGroup>
                </DescriptionList>
                <br />
                <Button
                    variant="secondary"
                    isDisabled={busy}
                    onClick={() => onAction(running ? "stop" : "start")}
                >
                    {running ? _("Stop guard") : _("Start guard")}
                </Button>
            </CardBody>
        </Card>
    );
};

export const PowerPage = () => {
    const [blocked, setBlocked] = useState(false);
    const [inhibitors, setInhibitors] = useState<Inhibitor[]>([]);
    const [active, setActive] = useState("");
    const [enabled, setEnabled] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [suspends, setSuspends] = useState<Suspend[] | null>(null);
    const [historyError, setHistoryError] = useState<string | null>(null);
    const [, setTick] = useState(0);
    const desktop = useDesktopInhibitions();
    const timeout = useIdleTimeout();

    /* re-render each minute so "… ago" stays true; the data itself is subscribed */
    useEffect(() => {
        const t = window.setInterval(() => setTick(n => n + 1), 60000);
        return () => window.clearInterval(t);
    }, []);

    useEffect(() => {
        const dbus = cockpit.dbus("org.freedesktop.login1", { bus: "system" });
        const manager = dbus.proxy("org.freedesktop.login1.Manager",
                                   "/org/freedesktop/login1") as Login1Manager;

        const refreshList = () => {
            manager.call("ListInhibitors", [])
                    .then(reply => {
                        const rows = (reply[0] as InhibitorTuple[]).map(r => ({
                            what: r[0], who: r[1], why: r[2], mode: r[3], uid: r[4], pid: r[5],
                        }));
                        setInhibitors(rows);
                    })
                    .catch((ex: Error) => setError(ex.message));
        };

        const onChanged = () => {
            /* "sleep" in BlockInhibited is the machine's own answer to "will this
             * host suspend?" -- not our daemon's belief about it. */
            const bi = manager.BlockInhibited || "";
            setBlocked(bi.split(":").includes("sleep"));
            refreshList();
        };

        const refreshHistory = () => {
            readSuspends()
                    .then(list => { setSuspends(list); setHistoryError(null) })
                    .catch((ex: Error) => setHistoryError(ex.message));
        };

        manager.addEventListener("changed", onChanged);
        manager.wait(onChanged);
        refreshHistory();
        /* PrepareForSleep(false) is the resume: a new suspend line is in the journal */
        const resumed = dbus.subscribe(
            { path: "/org/freedesktop/login1", interface: "org.freedesktop.login1.Manager", member: "PrepareForSleep" },
            (_path, _iface, _signal, args) => { if (args[0] === false) refreshHistory(); });

        return () => {
            manager.removeEventListener("changed", onChanged);
            resumed.remove();
            dbus.close();
        };
    }, []);

    const refreshUnit = () => {
        cockpit.spawn(["systemctl", "is-active", GUARD_UNIT], { err: "out" })
                .then((s: string) => setActive(s.trim()))
                .catch(() => setActive("inactive"));
        cockpit.spawn(["systemctl", "is-enabled", GUARD_UNIT], { err: "out" })
                .then((s: string) => setEnabled(s.trim()))
                .catch(() => setEnabled("unknown"));
    };

    useEffect(refreshUnit, []);

    const onAction = (verb: string) => {
        setBusy(true);
        setError(null);
        cockpit.spawn(["systemctl", verb, GUARD_UNIT], { superuser: "require", err: "message" })
                .then(refreshUnit)
                .catch((ex: Error) => setError(ex.message))
                .finally(() => setBusy(false));
    };

    const mine = inhibitors.find(i => i.who === GUARD_WHO && i.what.split(":").includes("sleep"));
    const rows = desktopHolders(desktop, inhibitors);
    const idle = idleHolders(rows);

    return (
        <Page className='pf-m-no-sidebar'>
            <PageSection>
                <Stack hasGutter>
                    <StackItem>
                        <SleepCard
                            blocked={blocked}
                            mine={mine}
                            desktop={desktop}
                            idle={idle}
                            timeout={timeout}
                            suspends={suspends}
                            historyError={historyError}
                        />
                    </StackItem>
                    <StackItem>
                        <GuardCard
                            active={active}
                            enabled={enabled}
                            busy={busy}
                            error={error}
                            onAction={onAction}
                        />
                    </StackItem>
                    <StackItem>
                        <InhibitorsCard inhibitors={inhibitors} />
                    </StackItem>
                    <StackItem>
                        <DesktopCard desktop={desktop} rows={rows} />
                    </StackItem>
                </Stack>
            </PageSection>
        </Page>
    );
};
