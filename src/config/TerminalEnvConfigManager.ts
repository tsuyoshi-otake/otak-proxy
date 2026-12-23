import { Logger } from '../utils/Logger';

type EnvCollectionReplaceLike = {
    replace(name: string, value: string, options?: TerminalEnvMutationOptions): void;
};

type EnvCollectionDeleteLike = {
    delete(name: string): void;
};

type EnvCollectionGetLike = {
    get(name: string): unknown;
};

type EnvCollectionMetadataLike = {
    persistent?: boolean;
    description?: string;
};

interface TerminalEnvMutationOptions {
    applyAtProcessCreation?: boolean;
}

/** `''` for no proxy. The URLs may carry credentials. */
export interface ProxyByScheme {
    httpUrl: string;
    httpsUrl: string;
}

export interface TerminalEnvConfigOptions {
    includeLowercase?: boolean;
    noProxy?: string;
    maskOnUnset?: boolean;
    description?: string;
    /** What new terminals start from; default: the environment of VS Code. */
    inheritedEnvironment?: Readonly<Record<string, string | undefined>>;
    /**
     * Called after the variables were written, with what new terminals now get:
     * after a removal, that is `proxyWhenOff`. The URLs may carry credentials.
     */
    onProxyWritten?: (httpUrl: string, httpsUrl: string) => void;
}

const UPPER_PROXY_ENV_VARS = ['HTTP_PROXY', 'HTTPS_PROXY'] as const;
const LOWER_PROXY_ENV_VARS = ['http_proxy', 'https_proxy'] as const;
const OPTIONAL_BYPASS_ENV_VARS = ['ALL_PROXY', 'NO_PROXY', 'all_proxy', 'no_proxy'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function canReplace(value: unknown): value is EnvCollectionReplaceLike {
    return isRecord(value) && typeof value.replace === 'function';
}

function canDelete(value: unknown): value is EnvCollectionDeleteLike {
    return isRecord(value) && typeof value.delete === 'function';
}

function canGet(value: unknown): value is EnvCollectionGetLike {
    return isRecord(value) && typeof value.get === 'function';
}

function isIterableCollection(value: unknown): value is Iterable<readonly [string, unknown]> {
    return typeof value === 'object' && value !== null && typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function';
}

/**
 * Result of a terminal environment variable operation.
 */
export interface OperationResult {
    success: boolean;
    error?: string;
    errorType?: 'NOT_AVAILABLE' | 'UNKNOWN';
}

/**
 * Manages proxy-related environment variables for newly created VSCode integrated terminals.
 *
 * This uses ExtensionContext.environmentVariableCollection to inject:
 * - HTTP_PROXY / HTTPS_PROXY
 * - http_proxy / https_proxy
 *
 * Off masking (`maskOnUnset`) applies only to those HTTP(S)_PROXY variables
 * otak-proxy writes. NO_PROXY / ALL_PROXY are left untouched unless this
 * manager previously wrote them (`options.noProxy`). Leftover empty mutators
 * from older Off masks are deleted so inherited bypass values return.
 */
export class TerminalEnvConfigManager {
    constructor(
        private readonly envCollection: unknown,
        private readonly options: TerminalEnvConfigOptions = {}
    ) {
        this.configureCollectionMetadata();
    }

    async setProxy(url: string): Promise<OperationResult> {
        return this.setProxyByScheme(url, url);
    }

    async setProxyByScheme(httpUrl: string, httpsUrl: string): Promise<OperationResult> {
        try {
            if (!canReplace(this.envCollection)) {
                Logger.warn('environmentVariableCollection is not available; skipping terminal env proxy set');
                return { success: true };
            }

            this.envCollection.replace('HTTP_PROXY', httpUrl, this.mutationOptions());
            this.envCollection.replace('HTTPS_PROXY', httpsUrl, this.mutationOptions());
            if (this.includeLowercase()) {
                this.envCollection.replace('http_proxy', httpUrl, this.mutationOptions());
                this.envCollection.replace('https_proxy', httpsUrl, this.mutationOptions());
            }

            if (this.options.noProxy) {
                this.envCollection.replace('NO_PROXY', this.options.noProxy, this.mutationOptions());
                if (this.includeLowercase()) {
                    this.envCollection.replace('no_proxy', this.options.noProxy, this.mutationOptions());
                }
            }

            this.deleteUnownedOptionalMutators();
            this.options.onProxyWritten?.(httpUrl, httpsUrl);

            return { success: true };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            Logger.error('Failed to set terminal environment proxy:', error);
            return { success: false, error: errorMessage, errorType: 'UNKNOWN' };
        }
    }

    async unsetProxy(): Promise<OperationResult> {
        try {
            if (this.options.maskOnUnset && canReplace(this.envCollection)) {
                for (const variable of this.getMaskVariables()) {
                    this.envCollection.replace(variable, '', this.mutationOptions());
                }
                this.deleteUnownedOptionalMutators();
                this.reportProxyWhenOff();
                return { success: true };
            }

            if (!canDelete(this.envCollection)) {
                Logger.warn('environmentVariableCollection is not available; skipping terminal env proxy unset');
                return { success: true };
            }

            for (const variable of this.getMaskVariables()) {
                this.envCollection.delete(variable);
            }
            this.deleteUnownedOptionalMutators();
            this.reportProxyWhenOff();

            return { success: true };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            Logger.error('Failed to unset terminal environment proxy:', error);
            return { success: false, error: errorMessage, errorType: 'UNKNOWN' };
        }
    }

    /**
     * The proxy of new terminals while Off. Without masking, Off only removes the
     * override, so a proxy that VS Code itself inherited is in effect again.
     */
    proxyWhenOff(): ProxyByScheme {
        if (this.options.maskOnUnset) {
            return { httpUrl: '', httpsUrl: '' };
        }
        const environment = this.options.inheritedEnvironment ?? process.env;
        return {
            httpUrl: environment.HTTP_PROXY || environment.http_proxy || '',
            httpsUrl: environment.HTTPS_PROXY || environment.https_proxy || ''
        };
    }

    private reportProxyWhenOff(): void {
        const { httpUrl, httpsUrl } = this.proxyWhenOff();
        this.options.onProxyWritten?.(httpUrl, httpsUrl);
    }

    async cleanupStaleProxyMutators(): Promise<OperationResult> {
        return await this.unsetProxy();
    }

    private includeLowercase(): boolean {
        return this.options.includeLowercase ?? true;
    }

    private getSetProxyVariables(): string[] {
        const variables: string[] = [...UPPER_PROXY_ENV_VARS];
        if (this.includeLowercase()) {
            variables.push(...LOWER_PROXY_ENV_VARS);
        }
        return variables;
    }

    private getOwnedOptionalVariables(): string[] {
        if (!this.options.noProxy) {
            return [];
        }

        const variables = ['NO_PROXY'];
        if (this.includeLowercase()) {
            variables.push('no_proxy');
        }
        return variables;
    }

    /**
     * Variables Off may empty-replace. Limited to proxy vars otak writes,
     * plus NO_PROXY only when this manager set it.
     */
    private getMaskVariables(): string[] {
        return [...this.getSetProxyVariables(), ...this.getOwnedOptionalVariables()];
    }

    private hasMutator(name: string): boolean {
        if (canGet(this.envCollection)) {
            const mutator = this.envCollection.get(name);
            return mutator !== undefined && mutator !== null;
        }

        if (!isIterableCollection(this.envCollection)) {
            return false;
        }

        for (const entry of this.envCollection) {
            if (Array.isArray(entry) && entry[0] === name) {
                return true;
            }
        }
        return false;
    }

    private deleteUnownedOptionalMutators(): void {
        if (!canDelete(this.envCollection)) {
            return;
        }

        const owned = new Set(this.getOwnedOptionalVariables());
        for (const name of OPTIONAL_BYPASS_ENV_VARS) {
            if (!owned.has(name) && this.hasMutator(name)) {
                this.envCollection.delete(name);
            }
        }
    }

    private mutationOptions(): TerminalEnvMutationOptions {
        return { applyAtProcessCreation: true };
    }

    private configureCollectionMetadata(): void {
        if (!isRecord(this.envCollection)) {
            return;
        }

        const metadata = this.envCollection as EnvCollectionMetadataLike;
        if (typeof metadata.persistent === 'boolean') {
            metadata.persistent = true;
        }
        if ('description' in metadata) {
            metadata.description = this.options.description ?? 'Managed by otak-proxy for newly created terminals.';
        }
    }
}
