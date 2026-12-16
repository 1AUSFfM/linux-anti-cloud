/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Shares — milestone B1, the read-only matrix view.
 *
 * The reasoning behind this page lives in the governing plan, outside this
 * repository; see CLAUDE.md for how to reach it.
 *
 * Everything shown comes from ONE call, `smb-matrix-gen --json`. The page
 * never parses the TOML, never renders shares.conf and never compares hashes:
 * the generator is the single brain, and this is presentation. Its exit status
 * means the tool broke; a rejected matrix, a testparm failure and drift are
 * findings inside the payload, and are shown as such.
 *
 * No polling. The matrix and the installed shares.conf are watched, and a
 * change to either re-runs the generator -- which is why --json has no
 * --no-validate: a testparm fork per real edit is cheap.
 *
 * Editing (B2) keeps the rule: the page never writes a file. Staged cell
 * changes go to `smb-matrix-gen --edit`, as the logged-in user, which writes a
 * CANDIDATE matrix and shares.conf and answers with both diffs, the
 * validation and the exact privileged commands that would apply them. All
 * staged operations are sent each time, so there is one candidate for the
 * whole change; a superseded candidate is discarded.
 *
 * Applying (D16): root runs ONLY the five commands --edit returned -- per
 * file, install a staged copy beside it and rename it over it; then reload
 * smbd -- and only after the page has checked that they have exactly that
 * shape and name exactly the files it shows. The restore commands, same
 * shape from the candidate's copies of the previous files, are shown up
 * front and run only when asked, after a failure or as an undo. Right
 * before applying, the live matrix is hashed again and must still be the
 * base the candidate was made from. Root never runs project code. The
 * candidate, with its copies, is discarded when the dialog closes.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from "@patternfly/react-core/dist/esm/components/Alert/index.js";
import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Card, CardBody, CardTitle } from "@patternfly/react-core/dist/esm/components/Card/index.js";
import {
    DescriptionList,
    DescriptionListDescription,
    DescriptionListGroup,
    DescriptionListTerm,
} from "@patternfly/react-core/dist/esm/components/DescriptionList/index.js";
import { ExpandableSection } from "@patternfly/react-core/dist/esm/components/ExpandableSection/index.js";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect/index.js";
import { Label } from "@patternfly/react-core/dist/esm/components/Label/index.js";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@patternfly/react-core/dist/esm/components/Modal/index.js";
import { Page, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Spinner } from "@patternfly/react-core/dist/esm/components/Spinner/index.js";
import { Stack, StackItem } from "@patternfly/react-core/dist/esm/layouts/Stack/index.js";
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';

import cockpit from 'cockpit';
import { superuser } from 'superuser';

import { checkApply, checkRestore, showCmd } from './apply';
import type { EditPayload } from './apply';

const _ = cockpit.gettext;

const SCHEMA = 1;

/* An installed generator lives in /usr/bin, which is on the bridge's PATH.
 * `make devel-install` links a checkout's copy into ~/.local/bin, appended
 * LAST so an installed one always wins. Safe only because --json runs as the
 * logged-in user: a privileged apply (B2) must never resolve the generator
 * through this fallback, or root would run a file the user can write. */
const GENERATOR = ["sh", "-c", 'PATH="$PATH:$HOME/.local/bin" exec smb-matrix-gen --json'];
/* The write seam, fed on stdin: no operation ever passes through a shell word. */
const EDITOR = ["sh", "-c", 'PATH="$PATH:$HOME/.local/bin" exec smb-matrix-gen --edit -'];
const discardCandidate = (dir: string) =>
    cockpit.spawn(["sh", "-c", 'PATH="$PATH:$HOME/.local/bin" exec smb-matrix-gen --discard "$1"', "--", dir],
                  { err: "message" })
            .catch((ex: Error) => console.warn("smb-matrix-gen --discard:", ex.message));

/* Candidates a page left behind (a closed tab, an ended session) are removed
 * once they are an hour old; a younger one may be another open tab's. */
const SWEEPER = ["sh", "-c", 'PATH="$PATH:$HOME/.local/bin" exec smb-matrix-gen --sweep'];
type SweepResult = { removed: string[], young: string[], refused: { dir: string, reason: string }[] };

type Access = "rw" | "ro" | "none";

interface SetAccess {
    op: "set-access";
    share: string;
    user: string;
    access: Access;
}

/* Staged changes, keyed share NUL device; a cell set back to what the matrix
 * says is not a change and is dropped. */
type Staged = Record<string, Access>;
const cellKey = (share: string, device: string) => share + "\0" + device;

type Value = string | number | boolean | Array<string | number>;

interface Share {
    path: string | null;
    force_user: string | null;
    hosts: string[];
    rw: string[];
    ro: string[];
    extra: Record<string, Value>;
}

interface Payload {
    schema: number;
    generated_at: string;
    matrix: { path: string, globals: Record<string, Value>, shares: Record<string, Share> };
    candidate: { text: string, sha256: string } | null;
    installed: {
        path: string,
        present: boolean,
        sha256: string | null,
        in_sync: boolean,
        diff: string | null,
    };
    validation: { render_ok: boolean, testparm_ok: boolean | null, message: string };
}

const sha256 = (files: string[]) =>
    cockpit.spawn(["sha256sum", "--", ...files], { err: "message" })
            .then((out: string) => out.trim().split("\n")
                    .map(l => l.split(/\s+/)[0].replace(/^\\/, "")));

type StepState = "waiting" | "running" | "done" | "failed" | "not run";

interface Run {
    steps: StepState[];
    /* refused before anything ran */
    refused: string | null;
    /* a command failed; the steps before it took effect */
    error: string | null;
    finished: boolean;
}

const newRun = (n: number): Run => ({ steps: Array(n).fill("waiting"), refused: null, error: null, finished: false });

/* Run argv commands as root in order, stopping at the first failure. */
const runAsRoot = async (cmds: string[][], show: (r: Run) => void): Promise<string | null> => {
    const steps: StepState[] = cmds.map(() => "waiting");
    const update = (patch: Partial<Run> = {}) => show({ steps: [...steps], refused: null, error: null, finished: false, ...patch });
    let error: string | null = null;
    for (let i = 0; i < cmds.length; i++) {
        if (error) {
            steps[i] = "not run";
            continue;
        }
        steps[i] = "running";
        update();
        try {
            await cockpit.spawn(cmds[i], { superuser: "require", err: "message" });
            steps[i] = "done";
        } catch (ex) {
            steps[i] = "failed";
            error = cockpit.format("$0: $1", showCmd(cmds[i]), (ex as Error).message);
        }
    }
    update({ error, finished: true });
    return error;
};

const fmt = (v: Value) => (Array.isArray(v) ? v.join(" ") : String(v));

/* Devices in order of first appearance, so the columns follow the matrix. */
const devicesOf = (shares: Record<string, Share>) => {
    const seen: string[] = [];
    for (const s of Object.values(shares))
        for (const d of [...s.rw, ...s.ro])
            if (!seen.includes(d))
                seen.push(d);
    return seen;
};

const accessOf = (share: Share, device: string): Access =>
    share.rw.includes(device) ? "rw" : share.ro.includes(device) ? "ro" : "none";

const AccessSelect = ({ name, device, value, changed, onSet }: {
    name: string, device: string, value: Access, changed: boolean, onSet: (a: Access) => void,
}) => (
    <FormSelect
        value={value}
        onChange={(_ev, v) => onSet(v as Access)}
        aria-label={cockpit.format(_("Access of $0 to $1"), device, name)}
        className={changed ? "sc-access sc-changed" : "sc-access"}
    >
        <FormSelectOption value="rw" label={_("read-write")} />
        <FormSelectOption value="ro" label={_("read-only")} />
        <FormSelectOption value="none" label={_("none")} />
    </FormSelect>
);

const AccessCell = ({ share, device }: { share: Share, device: string }) => {
    if (share.rw.includes(device))
        return <Label color="green" isCompact>{_("read-write")}</Label>;
    if (share.ro.includes(device))
        return <Label color="blue" isCompact>{_("read-only")}</Label>;
    return <span className="sc-denied">—</span>;
};

const Pre = ({ text }: { text: string }) => <pre className="sc-pre">{text}</pre>;

/* What the generator found, most severe first. One alert, never a stack of
 * them: a matrix that does not render has no candidate to be out of sync. */
const StateAlert = ({ p }: { p: Payload }) => {
    const v = p.validation;
    const i = p.installed;

    if (!v.render_ok) {
        return (
            <Alert isInline variant="danger" title={_("The matrix is rejected — it does not render")}>
                <Pre text={v.message} />
            </Alert>
        );
    }
    if (v.testparm_ok === false) {
        return (
            <Alert isInline variant="danger" title={_("testparm rejects what the matrix renders")}>
                <Pre text={v.message} />
            </Alert>
        );
    }
    if (!i.present) {
        return (
            <Alert
                isInline
                variant="warning"
                title={cockpit.format(_("$0 does not exist — Samba serves none of this"), i.path)}
            />
        );
    }
    if (!i.in_sync) {
        return (
            <Alert
                isInline
                variant="warning"
                title={cockpit.format(_("$0 differs from what the matrix renders"), i.path)}
            >
                {_("Samba is serving something other than what is declared. Apply the matrix to bring them back together.")}
                <ExpandableSection toggleText={_("Show the difference")}>
                    <Pre text={i.diff ?? ""} />
                </ExpandableSection>
            </Alert>
        );
    }
    return (
        <Alert
            isInline
            variant="success"
            title={cockpit.format(_("$0 matches the matrix, and testparm accepts it"), i.path)}
        />
    );
};

const StatusCard = ({ p, onRefresh }: { p: Payload, onRefresh: () => void }) => (
    <Card>
        <CardTitle>{_("Declared and installed")}</CardTitle>
        <CardBody>
            <Stack hasGutter>
                <StackItem>
                    <StateAlert p={p} />
                </StackItem>
                <StackItem>
                    <DescriptionList isHorizontal isCompact>
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Matrix")}</DescriptionListTerm>
                            <DescriptionListDescription>{p.matrix.path}</DescriptionListDescription>
                        </DescriptionListGroup>
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Generated")}</DescriptionListTerm>
                            <DescriptionListDescription>{p.installed.path}</DescriptionListDescription>
                        </DescriptionListGroup>
                        <DescriptionListGroup>
                            <DescriptionListTerm>{_("Checked")}</DescriptionListTerm>
                            <DescriptionListDescription>
                                {new Date(p.generated_at).toLocaleString()}
                            </DescriptionListDescription>
                        </DescriptionListGroup>
                    </DescriptionList>
                </StackItem>
                <StackItem>
                    <Button variant="secondary" onClick={onRefresh}>{_("Check again")}</Button>
                </StackItem>
            </Stack>
        </CardBody>
    </Card>
);

interface EditProps {
    editing: boolean;
    staged: Staged;
    onSet: (share: string, device: string, access: Access) => void;
}

const ShareRow = ({ name, share, devices, editing, staged, onSet }: {
    name: string, share: Share, devices: string[],
} & EditProps) => {
    const extra = Object.entries(share.extra).map(([k, v]) => `${k} = ${fmt(v)}`);

    return (
        <Tr>
            <Th isStickyColumn hasRightBorder>{name}</Th>
            {devices.map(d => {
                const key = cellKey(name, d);
                return (
                    <Td key={d} dataLabel={d}>
                        {editing
                            ? (
                                <AccessSelect
                                    name={name}
                                    device={d}
                                    value={staged[key] ?? accessOf(share, d)}
                                    changed={key in staged}
                                    onSet={a => onSet(name, d, a)}
                                />
                            )
                            : <AccessCell share={share} device={d} />}
                    </Td>
                );
            })}
            <Td dataLabel={_("Path")}>
                <code>{share.path}</code>
            </Td>
            <Td dataLabel={_("Hosts allowed")}>{share.hosts.join(", ")}</Td>
            <Td dataLabel={_("Runs as")}>{share.force_user}</Td>
            <Td dataLabel={_("Also")}>
                {extra.map(e => <div key={e}><code>{e}</code></div>)}
            </Td>
        </Tr>
    );
};

const MatrixCard = ({ p, editing, staged, onSet, onEdit }: {
    p: Payload, onEdit: () => void,
} & EditProps) => {
    const shares = Object.entries(p.matrix.shares);
    const devices = devicesOf(p.matrix.shares);

    let body = <p className="sc-plain">{_("The matrix declares no shares.")}</p>;
    if (shares.length > 0) {
        body = (
            <Table variant="compact" gridBreakPoint="grid-lg">
                <Thead>
                    <Tr>
                        <Th isStickyColumn hasRightBorder>{_("Share")}</Th>
                        {devices.map(d => <Th key={d}>{d}</Th>)}
                        <Th>{_("Path")}</Th>
                        <Th>{_("Hosts allowed")}</Th>
                        <Th>{_("Runs as")}</Th>
                        <Th>{_("Also")}</Th>
                    </Tr>
                </Thead>
                <Tbody>
                    {shares.map(([name, s]) => (
                        <ShareRow
                            key={name}
                            name={name}
                            share={s}
                            devices={devices}
                            editing={editing}
                            staged={staged}
                            onSet={onSet}
                        />
                    ))}
                </Tbody>
            </Table>
        );
    }

    return (
        <Card>
            <CardTitle>{_("Access — device by share")}</CardTitle>
            <CardBody>
                <p className="sc-plain">
                    {_("Each column is a credential a device connects with. Anyone not listed on a share is refused.")}
                </p>
                {body}
                {!editing && shares.length > 0 &&
                    <Button variant="secondary" className="sc-after-table" onClick={onEdit}>{_("Edit access")}</Button>}
            </CardBody>
        </Card>
    );
};

/* What the generator made of the staged change: never a file the page wrote. */
const ProposalCard = ({ edit, busy, error, blocked, onApply, onDiscard }: {
    edit: EditPayload | null, busy: boolean, error: string | null,
    /* why Apply cannot be offered, or null */
    blocked: string | null,
    onApply: () => void, onDiscard: () => void,
}) => {
    const applicable = !busy && !error && edit?.changed && edit.apply;
    let body: React.ReactNode = <Spinner size="md" aria-label={_("Asking smb-matrix-gen")} />;
    if (error) {
        body = (
            <Alert isInline variant="danger" title={_("smb-matrix-gen could not prepare the change")}>
                <Pre text={error} />
            </Alert>
        );
    } else if (busy || !edit) {
        /* a staged set is being re-asked: never show the diff of the last one */
    } else if (!edit.changed) {
        body = <p className="sc-plain">{_("No change: every cell is as the matrix declares it.")}</p>;
    } else if (edit.candidate) {
        const v = edit.validation;
        const c = edit.candidate;
        let verdict;
        if (v.render_ok === false)
            verdict = <Alert isInline variant="danger" title={_("This change would be refused — the matrix would not render")}><Pre text={v.message} /></Alert>;
        else if (v.testparm_ok === false)
            verdict = <Alert isInline variant="danger" title={_("testparm rejects what this change renders")}><Pre text={v.message} /></Alert>;
        else
            verdict = <Alert isInline variant="success" title={_("The change renders, and testparm accepts it")} />;
        body = (
            <Stack hasGutter>
                <StackItem>{verdict}</StackItem>
                <StackItem>
                    <ExpandableSection toggleText={cockpit.format(_("Change to $0"), edit.matrix.path)} isExpanded>
                        <Pre text={c.matrix.diff} />
                    </ExpandableSection>
                </StackItem>
                {c.shares_conf &&
                    <StackItem>
                        <ExpandableSection toggleText={_("What Samba would serve instead")}>
                            <Pre text={c.shares_conf.diff} />
                        </ExpandableSection>
                    </StackItem>}
                {edit.apply &&
                    <StackItem>
                        <p className="sc-plain">{_("Applying it runs exactly these commands as root, matrix first:")}</p>
                        <Pre text={edit.apply.map(showCmd).join("\n")} />
                    </StackItem>}
            </Stack>
        );
    }

    return (
        <Card>
            <CardTitle>{_("Proposed change")}</CardTitle>
            <CardBody>
                <Stack hasGutter>
                    <StackItem>{body}</StackItem>
                    {applicable && blocked &&
                        <StackItem>
                            <Alert isInline variant="info" title={blocked} />
                        </StackItem>}
                    <StackItem>
                        {applicable &&
                            <Button variant="primary" className="sc-gap" isDisabled={!!blocked} onClick={onApply}>
                                {_("Apply…")}
                            </Button>}
                        <Button variant="secondary" onClick={onDiscard}>{_("Discard changes")}</Button>
                    </StackItem>
                </Stack>
            </CardBody>
        </Card>
    );
};

const StepLabel = ({ state }: { state: StepState }) => {
    switch (state) {
    case "running": return <Spinner size="sm" aria-label={_("running")} />;
    case "done": return <Label color="green" isCompact>{_("done")}</Label>;
    case "failed": return <Label color="red" isCompact>{_("failed")}</Label>;
    case "not run": return <Label isCompact>{_("not run")}</Label>;
    default: return <Label isCompact variant="outline">{_("waiting")}</Label>;
    }
};

const CommandTable = ({ cmds, run, label }: { cmds: string[][], run: Run | null, label: string }) => (
    <Table variant="compact" aria-label={label}>
        <Tbody>
            {cmds.map((cmd, i) => (
                <Tr key={i}>
                    <Td><code className="sc-cmd">{showCmd(cmd)}</code></Td>
                    <Td modifier="fitContent"><StepLabel state={run?.steps[i] ?? "waiting"} /></Td>
                </Tr>
            ))}
        </Tbody>
    </Table>
);

const RunOutcome = ({ run, done }: { run: Run | null, done: string }) => {
    if (run?.refused)
        return <Alert isInline variant="warning" title={_("Nothing was run")}>{run.refused}</Alert>;
    if (run?.error) {
        return (
            <Alert isInline variant="danger" title={_("A command failed; the ones after it were not run")}>
                <Pre text={run.error} />
                {_("The commands before it took effect. No file was left half-written: each is renamed into place whole.")}
            </Alert>
        );
    }
    if (run?.finished)
        return <Alert isInline variant="success" title={done} />;
    return null;
};

const ApplyDialog = ({ edit, run, undo, restoreBlocked, onApply, onRestore, onClose }: {
    edit: EditPayload, run: Run | null, undo: Run | null,
    /* why the previous files cannot be put back, or null */
    restoreBlocked: string | null,
    onApply: () => void, onRestore: () => void, onClose: () => void,
}) => {
    const running = (run !== null && !run.finished) || (undo !== null && !undo.finished);
    const ran = run?.finished && !run.refused;
    const canRestore = ran && !restoreBlocked && undo === null;

    let footer;
    if (run === null) {
        footer = (
            <>
                <Button variant="primary" onClick={onApply}>{_("Apply as root")}</Button>
                <Button variant="link" onClick={onClose}>{_("Cancel")}</Button>
            </>
        );
    } else {
        footer = (
            <>
                <Button variant="primary" isDisabled={running} onClick={onClose}>{_("Close")}</Button>
                {canRestore &&
                    <Button variant={run.error ? "danger" : "secondary"} onClick={onRestore}>
                        {run.error ? _("Restore the previous files") : _("Undo: restore the previous files")}
                    </Button>}
            </>
        );
    }

    return (
        <Modal isOpen variant="medium" onClose={running ? undefined : onClose} aria-labelledby="sc-apply-title">
            <ModalHeader title={_("Apply the change")} labelId="sc-apply-title" />
            <ModalBody>
                <Stack hasGutter>
                    <StackItem>
                        {_("These commands run as root, in this order, and nothing else. Each file is written beside its target and renamed over it, so a failure never leaves one half-written. Right before, the matrix is read again: if it changed since this change was prepared, nothing runs.")}
                    </StackItem>
                    <StackItem>
                        <CommandTable cmds={edit.apply ?? []} run={run} label={_("Commands run as root")} />
                    </StackItem>
                    <StackItem><RunOutcome run={run} done={_("Applied: the matrix is installed and Samba reloaded")} /></StackItem>
                    <StackItem>
                        <Alert isInline isPlain variant="info" title={_("Clients already connected keep the access they had until they reconnect: Samba applies a reload to new connections only.")} />
                    </StackItem>
                    <StackItem>
                        {restoreBlocked
                            ? <p className="sc-plain">{cockpit.format(_("No undo is available: $0"), restoreBlocked)}</p>
                            : (
                                <>
                                    <p className="sc-plain">{_("If it fails, or to undo it while this dialog is open, these put the previous files back — run only when you ask:")}</p>
                                    <CommandTable cmds={edit.restore?.commands ?? []} run={undo} label={_("Commands that restore the previous files")} />
                                </>
                            )}
                    </StackItem>
                    {undo && <StackItem><RunOutcome run={undo} done={_("Restored: the previous files are back and Samba reloaded")} /></StackItem>}
                </Stack>
            </ModalBody>
            <ModalFooter>{footer}</ModalFooter>
        </Modal>
    );
};

const GlobalsCard = ({ globals }: { globals: Record<string, Value> }) => {
    const entries = Object.entries(globals);
    if (entries.length === 0)
        return null;

    return (
        <Card>
            <CardTitle>{_("Server-wide settings from the matrix")}</CardTitle>
            <CardBody>
                <DescriptionList isHorizontal isCompact>
                    {entries.map(([k, v]) => (
                        <DescriptionListGroup key={k}>
                            <DescriptionListTerm>{k}</DescriptionListTerm>
                            <DescriptionListDescription>{fmt(v)}</DescriptionListDescription>
                        </DescriptionListGroup>
                    ))}
                </DescriptionList>
            </CardBody>
        </Card>
    );
};

const readPayload = (out: string): Payload => {
    const p = JSON.parse(out);
    if (p.schema !== SCHEMA)
        throw new Error(cockpit.format(_("smb-matrix-gen speaks schema $0; this page understands $1"),
                                       p.schema, SCHEMA));
    return p;
};

export const Application = () => {
    const [payload, setPayload] = useState<Payload | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);

    const refresh = useCallback(() => {
        cockpit.spawn(GENERATOR, { err: "message" })
                .then((out: string) => {
                    setPayload(readPayload(out));
                    setError(null);
                })
                .catch((ex: Error) => {
                    setPayload(null);
                    setError(ex.message);
                })
                .finally(() => setLoading(false));
    }, []);

    useEffect(refresh, [refresh]);

    const [sweepRefused, setSweepRefused] = useState<SweepResult["refused"]>([]);
    useEffect(() => {
        cockpit.spawn(SWEEPER, { err: "message" })
                .then((out: string) => {
                    const r: SweepResult = JSON.parse(out);
                    if (r.removed.length > 0)
                        console.info("smb-matrix-gen --sweep removed", r.removed);
                    setSweepRefused(r.refused);
                })
                .catch((ex: Error) => console.warn("smb-matrix-gen --sweep:", ex.message));
    }, []);

    /* --- editing ------------------------------------------------------ */
    /* the candidate the apply dialog holds; never discarded under it */
    const held = useRef<{ dir: string } | null>(null);
    const [editing, setEditing] = useState(false);
    const [staged, setStaged] = useState<Staged>({});
    const [edit, setEdit] = useState<EditPayload | null>(null);
    const [editError, setEditError] = useState<string | null>(null);
    const [editBusy, setEditBusy] = useState(false);

    const onSet = useCallback((share: string, device: string, access: Access) => {
        setStaged(prev => {
            const next = { ...prev };
            const declared = payload ? accessOf(payload.matrix.shares[share], device) : null;
            if (access === declared)
                delete next[cellKey(share, device)];
            else
                next[cellKey(share, device)] = access;
            return next;
        });
    }, [payload]);

    /* Re-ask the generator whenever the staged set or the matrix changes: the
     * operations are absolute, so they reapply to a matrix edited meanwhile. */
    useEffect(() => {
        const keys = Object.keys(staged);
        if (keys.length === 0) {
            setEdit(null);
            setEditError(null);
            setEditBusy(false);
            return;
        }
        const ops: SetAccess[] = keys.map(k => {
            const [share, user] = k.split("\0");
            return { op: "set-access", share, user, access: staged[k] };
        });
        let superseded = false;
        let made: string | null = null;
        setEditBusy(true);
        cockpit.spawn(EDITOR, { err: "message" })
                .input(JSON.stringify(ops))
                .then((out: string) => {
                    const e = JSON.parse(out) as EditPayload;
                    made = e.candidate?.dir ?? null;
                    if (superseded) {
                        if (made && made !== held.current?.dir)
                            discardCandidate(made);
                        return;
                    }
                    if (e.schema !== SCHEMA)
                        throw new Error(cockpit.format(_("smb-matrix-gen speaks schema $0; this page understands $1"),
                                                       e.schema, SCHEMA));
                    setEdit(e);
                    setEditError(null);
                })
                .catch((ex: Error) => { if (!superseded) setEditError(ex.message); })
                .finally(() => { if (!superseded) setEditBusy(false); });
        return () => {
            superseded = true;
            /* the apply dialog's candidate stays: installing the matrix
             * re-runs this effect while the dialog still needs the files */
            if (made && made !== held.current?.dir)
                discardCandidate(made);
        };
    }, [staged, payload?.generated_at]);

    const onDiscard = () => {
        setStaged({});
        setEditing(false);
    };

    /* --- applying ----------------------------------------------------- */
    const [admin, setAdmin] = useState<boolean | null>(superuser.allowed);
    useEffect(() => {
        const update = () => setAdmin(superuser.allowed);
        superuser.addEventListener("changed", update);
        update();
        return () => superuser.removeEventListener("changed", update);
    }, []);

    const [applying, setApplying] = useState<EditPayload | null>(null);
    const [run, setRun] = useState<Run | null>(null);
    const [undo, setUndo] = useState<Run | null>(null);

    let blocked: string | null = null;
    if (edit && payload)
        blocked = checkApply(edit, payload);
    if (!blocked && admin === false)
        blocked = _("Applying needs administrative access: turn it on at the top of the page.");
    if (!blocked && admin === null)
        blocked = _("Waiting to learn whether administrative access is available…");

    const openApply = () => {
        if (!edit?.candidate || blocked)
            return;
        held.current = { dir: edit.candidate.dir };
        setRun(null);
        setUndo(null);
        setApplying(edit);
    };

    const doApply = async () => {
        const e = applying;
        const c = e?.candidate;
        if (!e || !c || !c.shares_conf || !e.apply || !payload || checkApply(e, payload))
            return;
        setRun(newRun(e.apply.length));

        let refused: string | null = null;
        try {
            const [live, cm, cs] = await sha256([e.matrix.path, c.matrix.path, c.shares_conf.path]);
            if (live !== e.matrix.base_sha256)
                refused = _("The matrix changed since this change was prepared. The page prepares it again against the new matrix; look at the change once more before applying.");
            else if (cm !== c.matrix.sha256 || cs !== c.shares_conf.sha256)
                refused = _("The prepared files changed after smb-matrix-gen checked them.");
        } catch (ex) {
            refused = cockpit.format(_("The files could not be checked: $0"), (ex as Error).message);
        }
        if (refused) {
            setRun({ ...newRun(e.apply.length), refused, finished: true });
            return;
        }

        const error = await runAsRoot(e.apply, setRun);
        if (!error) {
            setStaged({});
            setEditing(false);
        }
        refresh();
    };

    /* Put the previous files back: after a failure, or as an undo. */
    const doRestore = async () => {
        const e = applying;
        const c = e?.candidate;
        const r = e?.restore;
        if (!e || !c || !r || !payload || checkRestore(e, payload))
            return;
        setUndo(newRun(r.commands.length));

        let refused: string | null = null;
        try {
            const [live, pm, pc] = await sha256([e.matrix.path, r.matrix.path, r.shares_conf.path]);
            if (pm !== r.matrix.sha256 || pc !== r.shares_conf.sha256)
                refused = _("The copies of the previous files changed after smb-matrix-gen made them.");
            /* after a clean apply the matrix must still be what was applied;
             * after a failure it may be either, and restoring is the point */
            else if (!run?.error && live !== c.matrix.sha256)
                refused = _("The matrix changed after this apply; restoring would overwrite that change.");
        } catch (ex) {
            refused = cockpit.format(_("The files could not be checked: $0"), (ex as Error).message);
        }
        if (refused) {
            setUndo({ ...newRun(r.commands.length), refused, finished: true });
            return;
        }
        await runAsRoot(r.commands, setUndo);
        refresh();
    };

    const closeApply = () => {
        const h = held.current;
        held.current = null;
        const ran = run !== null && !run.refused;
        /* the candidate goes once anything ran from it, or when it is no
         * longer the page's own; otherwise the page keeps using it */
        if (h && (ran || h.dir !== edit?.candidate?.dir))
            discardCandidate(h.dir);
        setApplying(null);
        setRun(null);
        setUndo(null);
    };

    /* Re-check when either file changes. The paths come from the payload, so
     * a matrix given by $SMB_MATRIX is watched where it really is. */
    const matrixPath = payload?.matrix.path;
    const installedPath = payload?.installed.path;
    useEffect(() => {
        if (!matrixPath || !installedPath)
            return;
        const handles = [cockpit.file(matrixPath), cockpit.file(installedPath)];
        const watches = handles.map(h => {
            /* watch() fires once on subscribe; only later calls are changes */
            let subscribed = false;
            return h.watch(() => {
                if (subscribed)
                    refresh();
                subscribed = true;
            }, { read: false });
        });
        return () => {
            watches.forEach(w => w.remove());
            handles.forEach(h => h.close());
        };
    }, [matrixPath, installedPath, refresh]);

    let content = <Spinner aria-label={_("Asking smb-matrix-gen")} />;
    if (error) {
        content = (
            <Alert isInline variant="danger" title={_("smb-matrix-gen could not report")}>
                <Pre text={error} />
                <Button variant="secondary" onClick={refresh}>{_("Try again")}</Button>
            </Alert>
        );
    } else if (payload) {
        content = (
            <Stack hasGutter>
                {sweepRefused.length > 0 &&
                    <StackItem>
                        <Alert isInline variant="warning" title={_("Left-over candidate directories were not removed")}>
                            <p>{_("They hold something smb-matrix-gen did not write, so they are left for you to look at:")}</p>
                            <ul>{sweepRefused.map(r => <li key={r.dir}><code>{r.reason}</code></li>)}</ul>
                        </Alert>
                    </StackItem>}
                <StackItem>
                    <StatusCard p={payload} onRefresh={refresh} />
                </StackItem>
                <StackItem>
                    <MatrixCard
                        p={payload}
                        editing={editing}
                        staged={staged}
                        onSet={onSet}
                        onEdit={() => setEditing(true)}
                    />
                </StackItem>
                {editing &&
                    <StackItem>
                        {Object.keys(staged).length > 0
                            ? (
                                <ProposalCard
                                    edit={edit}
                                    busy={editBusy}
                                    error={editError}
                                    blocked={blocked}
                                    onApply={openApply}
                                    onDiscard={onDiscard}
                                />
                            )
                            : (
                                <Card>
                                    <CardTitle>{_("Proposed change")}</CardTitle>
                                    <CardBody>
                                        <p className="sc-plain">{_("Choose an access level in any cell. Nothing is written until the change is applied.")}</p>
                                        <Button variant="secondary" onClick={onDiscard}>{_("Stop editing")}</Button>
                                    </CardBody>
                                </Card>
                            )}
                    </StackItem>}
                <StackItem>
                    <GlobalsCard globals={payload.matrix.globals} />
                </StackItem>
            </Stack>
        );
    } else if (!loading) {
        content = <p className="sc-plain">{_("No answer from smb-matrix-gen.")}</p>;
    }

    return (
        <Page className='pf-m-no-sidebar'>
            <PageSection>{content}</PageSection>
            {applying &&
                <ApplyDialog
                    edit={applying}
                    run={run}
                    undo={undo}
                    restoreBlocked={payload ? checkRestore(applying, payload) : null}
                    onApply={doApply}
                    onRestore={doRestore}
                    onClose={closeApply}
                />}
        </Page>
    );
};
