import * as crypto from 'crypto';
import * as os from 'os';
import * as vscode from 'vscode';
import {
    OwnershipOwner,
    TargetHost,
    TargetOwnership
} from './v3Types';
import { ProxyCredentialStore } from '../security/ProxyCredentialStore';
import { hasProxyCredentials } from '../utils/ProxyStateSanitizer';

const OWNERSHIP_KEY = 'otakProxy.v3.localTargetOwnership';

/** Changes acknowledged during one locked apply, never shared across toggles. */
type OwnershipChanges = Map<string, TargetOwnership | null>;

export type ApplyOwnership = Pick<TargetOwnershipStore, 'bootstrapFromSnapshot' | 'remove' | 'inspectOwnership'>;

/** A Memento read can briefly return an older snapshot after update resolves.
 * Carry forward only this apply's acknowledged changes, not an old copy of
 * other hosts' records. Ownership checks always read the actual store. */
export function ownershipForApply(store: TargetOwnershipStore): ApplyOwnership {
    const changes: OwnershipChanges = new Map();
    return {
        bootstrapFromSnapshot: (value, snapshots, full) => store.bootstrapFromSnapshot(value, snapshots, full, changes),
        remove: id => store.remove(id, changes),
        inspectOwnership: (id, value, secret) => store.inspectOwnership(id, value, secret)
    };
}

export interface TargetSnapshot {
    targetId: string;
    targetHost: TargetHost;
    value?: string | null;
    owner?: OwnershipOwner;
}

export function publicFingerprint(value: string): string {
    return crypto.createHash('sha256').update(value).digest('hex');
}

export type TargetOwnershipVerdict = 'owned' | 'external' | 'unverifiable';

/** What tells two remote hosts of the same kind apart. */
export interface HostIdentity {
    hostname: string;
    homedir: string;
    /** `WSL_DISTRO_NAME`; unset digests as the empty string. */
    wslDistro?: string;
}

/**
 * Which host a window's records belong to. A remote workspace extension's
 * globalState is the local window's profile storage, so a local window and
 * every remote window of the profile read and write the same map; records and
 * consent keys carry this scope to stay apart. The local scope is the empty
 * string, so records and consent written before the scope existed keep their
 * keys. A remote scope is the remote name plus a digest of the host identity:
 * the host name alone is the same for every WSL distribution of one machine and
 * for two users of one SSH host, and none of it is stored in plain text.
 */
export function hostScope(remoteName: string | undefined, identity: HostIdentity): string {
    if (!remoteName) {
        return '';
    }
    const digest = crypto
        .createHash('sha256')
        .update([identity.hostname, identity.homedir, identity.wslDistro ?? ''].join('\0'))
        .digest('hex')
        .slice(0, 12);
    return `${remoteName}:${digest}`;
}

/** The scope of the window this extension host serves. */
export function currentHostScope(): string {
    return hostScope(vscode.env.remoteName, {
        hostname: os.hostname(),
        homedir: os.homedir(),
        wslDistro: process.env.WSL_DISTRO_NAME
    });
}

export class TargetOwnershipStore {
    private writeQueue: Promise<void> = Promise.resolve();

    constructor(
        private readonly globalState: vscode.Memento,
        private readonly credentialStore: ProxyCredentialStore,
        private readonly scope: string = currentHostScope()
    ) {}

    private getAll(): Record<string, TargetOwnership> {
        return this.globalState.get<Record<string, TargetOwnership>>(OWNERSHIP_KEY, {});
    }

    private recordKey(targetId: string): string {
        return this.scope ? `${this.scope}|${targetId}` : targetId;
    }

    get(targetId: string): TargetOwnership | undefined {
        return this.getAll()[this.recordKey(targetId)];
    }

    // Parallel target writers share one Memento map and the first HMAC key.
    // Serialize those operations only. A rejection belongs to that target
    // and must not prevent another target from recording or dropping its key.
    private serializeWrite<T>(write: () => Promise<T>): Promise<T> {
        const result = this.writeQueue.then(write);
        this.writeQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    update(ownership: TargetOwnership): Promise<void> {
        return this.serializeWrite(() => this.writeRecord(ownership));
    }

    private forWrite(changes?: OwnershipChanges): Record<string, TargetOwnership> {
        const records = { ...this.getAll() };
        changes?.forEach((record, key) => {
            if (record) {
                records[key] = record;
            } else {
                delete records[key];
            }
        });
        return records;
    }

    private async writeRecord(ownership: TargetOwnership, changes?: OwnershipChanges): Promise<void> {
        const key = this.recordKey(ownership.targetId);
        const records = this.forWrite(changes);
        records[key] = ownership;
        await this.globalState.update(OWNERSHIP_KEY, records);
        changes?.set(key, ownership);
    }

    remove(targetId: string, changes?: OwnershipChanges): Promise<void> {
        return this.serializeWrite(async () => {
            const all = this.forWrite(changes);
            const key = this.recordKey(targetId);
            if (!(key in all)) {
                return;
            }
            delete all[key];
            await this.globalState.update(OWNERSHIP_KEY, all);
            changes?.set(key, null);
        });
    }

    bootstrapFromSnapshot(
        intendedPublicValue: string,
        snapshots: readonly TargetSnapshot[],
        intendedFullValue?: string,
        changes: OwnershipChanges = new Map()
    ): Promise<TargetOwnership[]> {
        return this.serializeWrite(() => this.writeSnapshot(intendedPublicValue, snapshots, intendedFullValue, changes));
    }

    private async writeSnapshot(
        intendedPublicValue: string,
        snapshots: readonly TargetSnapshot[],
        intendedFullValue: string | undefined,
        changes: OwnershipChanges
    ): Promise<TargetOwnership[]> {
        const bootstrapped: TargetOwnership[] = [];
        const publicHash = publicFingerprint(intendedPublicValue);
        const hadCredentials = Boolean(intendedFullValue && hasProxyCredentials(intendedFullValue));
        const secretHash = hadCredentials && intendedFullValue
            ? await this.credentialStore.computeSecretAwareFingerprint(intendedFullValue)
            : undefined;

        for (const snapshot of snapshots) {
            if (!snapshot.value || snapshot.value !== intendedPublicValue) {
                await this.writeRecord({
                    targetId: snapshot.targetId,
                    targetHost: snapshot.targetHost,
                    owner: snapshot.owner ?? 'external',
                    lastObservedHash: snapshot.value ? publicFingerprint(snapshot.value) : undefined,
                    lastObservedAt: Date.now()
                }, changes);
                continue;
            }

            const ownership: TargetOwnership = {
                targetId: snapshot.targetId,
                targetHost: snapshot.targetHost,
                owner: 'otakProxy',
                publicFingerprint: publicHash,
                hadCredentials,
                secretAwareFingerprint: secretHash,
                fingerprintKeyRef: secretHash ? 'otakProxy.v3.hmacKey' : undefined,
                lastSuccessfulApplyAt: Date.now(),
                lastObservedHash: publicHash,
                lastObservedAt: Date.now()
            };
            await this.writeRecord(ownership, changes);
            bootstrapped.push(ownership);
        }

        return bootstrapped;
    }

    /**
     * Whether an observed target value is one otak-proxy wrote. `unverifiable`
     * means a record naming otak-proxy exists but the secret-aware fingerprint
     * or the HMAC key needed to compare a credential-bearing or legacy value is missing:
     * the value may well be ours, so a caller must keep it and say so rather
     * than treat it as someone else's.
     */
    async inspectOwnership(
        targetId: string,
        observedValue: string,
        secretBearing: boolean
    ): Promise<TargetOwnershipVerdict> {
        const ownership = this.get(targetId);
        if (!ownership || ownership.owner !== 'otakProxy') {
            return 'external';
        }

        if (ownership.hadCredentials !== undefined && ownership.hadCredentials !== secretBearing) {
            return 'external';
        }
        if (!secretBearing) {
            if (ownership.publicFingerprint !== publicFingerprint(observedValue)) {
                return 'external';
            }
            // Before #193 even a plain write could have a full-value HMAC.
            // Check it to distinguish the original from a URL stripped by the user.
            if (ownership.hadCredentials === false || !ownership.secretAwareFingerprint) {
                return 'owned';
            }
        }
        if (!ownership.secretAwareFingerprint || !(await this.credentialStore.hasHmacKey())) {
            return 'unverifiable';
        }
        const observedSecretFingerprint = await this.credentialStore.computeSecretAwareFingerprint(observedValue);
        if (!observedSecretFingerprint) {
            return 'unverifiable';
        }
        return observedSecretFingerprint === ownership.secretAwareFingerprint ? 'owned' : 'external';
    }
}
