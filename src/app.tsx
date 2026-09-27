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
 */

import React, { useCallback, useEffect, useState } from 'react';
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
import { Label } from "@patternfly/react-core/dist/esm/components/Label/index.js";
import { Page, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Spinner } from "@patternfly/react-core/dist/esm/components/Spinner/index.js";
import { Stack, StackItem } from "@patternfly/react-core/dist/esm/layouts/Stack/index.js";
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';

import cockpit from 'cockpit';

const _ = cockpit.gettext;

const SCHEMA = 1;

/* An installed generator lives in /usr/bin, which is on the bridge's PATH.
 * `make devel-install` links a checkout's copy into ~/.local/bin, appended
 * LAST so an installed one always wins. Safe only because --json runs as the
 * logged-in user: a privileged apply (B2) must never resolve the generator
 * through this fallback, or root would run a file the user can write. */
const GENERATOR = ["sh", "-c", 'PATH="$PATH:$HOME/.local/bin" exec smb-matrix-gen --json'];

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

const ShareRow = ({ name, share, devices }: { name: string, share: Share, devices: string[] }) => {
    const extra = Object.entries(share.extra).map(([k, v]) => `${k} = ${fmt(v)}`);

    return (
        <Tr>
            <Th isStickyColumn hasRightBorder>{name}</Th>
            {devices.map(d => (
                <Td key={d} dataLabel={d}>
                    <AccessCell share={share} device={d} />
                </Td>
            ))}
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

const MatrixCard = ({ p }: { p: Payload }) => {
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
                        <ShareRow key={name} name={name} share={s} devices={devices} />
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
            </CardBody>
        </Card>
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
                <StackItem>
                    <StatusCard p={payload} onRefresh={refresh} />
                </StackItem>
                <StackItem>
                    <MatrixCard p={payload} />
                </StackItem>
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
        </Page>
    );
};
