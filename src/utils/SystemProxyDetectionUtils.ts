import { Logger } from './Logger';
import { unknownDetection } from '../config/DetectedProxyValue';
import { isUnsupportedAutoConfig, type ProxyDetectionWithSource } from '../config/SystemProxyDetector';
import {
    getSanitizer,
    getSystemProxyDetector,
    getUserNotifier,
    getValidator
} from './ProxyUtilityInstances';

/** Stop waiting for a read without cancelling a shared OS query. Promise.race
 * observes late rejections too. Never detach an in-flight settings write. */
export async function waitForDetection<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    let release!: () => void;
    const cancelled = new Promise<never>((_, reject) => { release = () => reject(signal.reason); });
    signal.addEventListener('abort', release, { once: true });
    try {
        const result = await Promise.race([read(), cancelled]);
        signal.throwIfAborted();
        return result;
    } finally {
        signal.removeEventListener('abort', release);
    }
}

/**
 * Detects system proxy settings.
 *
 * @returns The detected proxy URL or null if not found/invalid
 */
export async function detectSystemProxySettings(): Promise<string | null> {
    const result = await detectSystemProxySettingsWithSource();
    return result.proxyUrl;
}

/**
 * Detects system proxy settings, reporting which source produced the value.
 * The source is needed to persist provenance for echo suppression (issue #29).
 *
 * @returns The detected proxy URL with its source, or nulls if not found/invalid.
 *          kind 'unknown' means the query itself failed: callers keep their
 *          last known value instead of treating it as "no proxy".
 */
export async function detectSystemProxySettingsWithSource(): Promise<ProxyDetectionWithSource> {
    const detector = getSystemProxyDetector();
    const notifier = getUserNotifier();
    const urlValidator = getValidator();
    const urlSanitizer = getSanitizer();

    try {
        const detected = await detector.detectSystemProxyWithSource();

        if (isUnsupportedAutoConfig(detected)) {
            Logger.log(`System auto-config detected but unsupported (${detected.kind})`);
            return detected;
        }

        if (detected.kind === 'unknown') {
            Logger.warn('System proxy detection failed; the system proxy is unknown');
            return unknownDetection();
        }

        if (!detected.proxyUrl) {
            Logger.log('No system proxy detected');
            return { proxyUrl: null, source: null, kind: detected.kind, bypass: detected.bypass };
        }

        const urlsToValidate = [detected.httpUrl, detected.httpsUrl, detected.proxyUrl]
            .filter((url, index, all): url is string => Boolean(url) && all.indexOf(url) === index);

        for (const url of urlsToValidate) {
            const validationResult = urlValidator.validate(url);
            if (!validationResult.isValid) {
                Logger.warn('Detected system proxy has invalid format:', url);
                Logger.warn('Validation errors:', validationResult.errors.join(', '));

                notifier.showWarning(
                    'warning.invalidFormat',
                    { url: urlSanitizer.maskPassword(url) }
                );

                return { proxyUrl: null, source: null };
            }
        }

        return detected;
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        Logger.error('System proxy detection failed:', errorMsg);

        notifier.showWarning('warning.detectionFailed');

        return unknownDetection();
    }
}
