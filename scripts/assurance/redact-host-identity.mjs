/**
 * @file redact-host-identity
 *
 * Assurance evidence is generated on a developer machine and then committed.
 * The generators record absolute paths (the TLC install, the temp directory of
 * a run, the checkout, the npm CLI, the arguments of every child process) and
 * the host name. None of that is evidence of anything, and all of it names the
 * machine and the account that produced the run (#166).
 *
 * Every script that writes into the evidence directory passes the text it is
 * about to persist through redactHostIdentity(), so the tracked files hold
 * placeholders instead:
 *
 *   <repo>  the checkout the script runs in
 *   <tmp>   the temp directory (long and 8.3 spelling alike)
 *   <home>  the user's home directory, and any other user-profile path
 *   <host>  the host name
 *
 * The same text is rewritten whether it holds raw paths or the contents of an
 * already JSON-escaped file, so this module also serves to clean a committed
 * file in place. It is plain ESM with node built-ins only, because the
 * assurance scripts run without (and before) `tsc`.
 *
 * This module is the one place that knows where an absolute path starts and
 * ends inside a text, JSON-escaped or not: the redactor and the leak test
 * (findProfilePaths, findDrivePaths) ask it, so they cannot disagree.
 *
 * What it does not do: redact credentials (run-mutation.mjs does that for its
 * own output tails) or paths that are not identifying (C:\Program Files,
 * /usr/bin). A profile folder whose name contains a space is only caught
 * through the exact home directory of the machine that wrote the text. A host
 * name made of letters only is not searched for in free text (see
 * isIdentifyingHostname); the "host" field is redacted whatever it holds.
 */
import { realpathSync } from 'node:fs';
import os from 'node:os';

export const PLACEHOLDERS = Object.freeze({
  repo: '<repo>',
  tmp: '<tmp>',
  home: '<home>',
  host: '<host>'
});

// A host name this short is indistinguishable from an ordinary word.
const MIN_HOSTNAME_LENGTH = 4;

// One or more separators. The "or more" is what lets a pattern match the
// doubled backslash of text that is already JSON-escaped.
const SEPARATORS = '[\\\\/]+';
// A path component that names a user: letters and digits of any script, then
// also . _ ~ - (john.doe, ALICE~1).
const NAME = '[\\p{L}\\p{N}_~][\\p{L}\\p{N}._~-]*';
// What JSON.stringify writes for a newline, a carriage return, a tab, a
// backspace, a form feed or any other control character: a backslash and a
// letter (\n) or four hex digits (\u001b). Looked behind, that is one
// separator, not the end of a name that happens to end in "n".
const JSON_ESCAPE_ENDING = '\\\\(?:[nrtbf]|u[0-9a-fA-F]{4})';
// Where a path starts: not in the middle of a longer name.
const PATH_START = `(?:(?<![\\p{L}\\p{N}_.~-])|(?<=${JSON_ESCAPE_ENDING}))`;
// Where a path ends: not in the middle of a longer name.
const NOT_FOLLOWED_BY_NAME = '(?![\\p{L}\\p{N}_~-]|\\.[\\p{L}\\p{N}_~-])';

const PROFILE_PATTERNS = [
  // C:\Users\<name>, c:/users/<name>, the JSON-escaped C:\\Users\\<name>, and
  // a path relative to the checkout that climbs into one (..\..\Users\<name>,
  // which is how npm, installed outside the checkout, shows up).
  new RegExp(
    `(?:${PATH_START}[A-Za-z]:${SEPARATORS}|(?:\\.\\.${SEPARATORS})+)Users${SEPARATORS}${NAME}`,
    'giu'
  ),
  // /home/<name> (Linux), /Users/<name> (macOS), /c/Users/<name> (Git Bash).
  new RegExp(`${PATH_START}/(?:home|Users|[A-Za-z]/Users)/${NAME}`, 'gu')
];

// Any drive-letter path, whoever's it is: one or two backslashes (raw or
// JSON-escaped) or a forward slash that is not the start of "//" (a URL).
// Wider than the profile rule on purpose: the leak test is the net under it,
// so a drive letter may follow punctuation such as "-" that the redactor
// itself does not treat as a path start.
const DRIVE_PATH = new RegExp(
  `(?:(?<![A-Za-z0-9])|(?<=${JSON_ESCAPE_ENDING}))[A-Za-z]:(?:\\\\{1,2}|/(?!/))[^\\s"']+`,
  'gu'
);

// In evidence a "host" field is the machine that ran the generator.
const HOST_FIELD = /("host"\s*:\s*")(?:[^"\\]|\\.)*(")/gu;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function segmentsOf(root) {
  return root.split(/[\\/]+/u).filter(segment => segment !== '');
}

/**
 * A root is only worth rewriting when it names a directory below the top of
 * the filesystem and one level more. '/', 'C:\\' and '/tmp' would rewrite far
 * more than the identity of one machine.
 */
export function isRedactableRoot(root) {
  return segmentsOf(String(root)).length >= 2;
}

/**
 * Whether the host name can be searched for in free text. A name made of
 * letters only (unit, true, null, runner, localhost) is also a word the
 * evidence uses for something else: a JSON literal, the id of a check, a
 * class of machines. Rewriting it would corrupt the file and identify nobody.
 * A name with a digit, a hyphen, an underscore or a dot (DESKTOP-4F2K9Q1,
 * fv-az123, laptop.local) names one machine and cannot collide by accident.
 */
export function isIdentifyingHostname(hostname) {
  const name = String(hostname);
  return name.length >= MIN_HOSTNAME_LENGTH && /[\p{N}_.-]/u.test(name);
}

function rootPattern(root) {
  const leadingSeparator = /^[\\/]/u.test(root) ? SEPARATORS : '';
  const body = segmentsOf(root).map(escapeRegExp).join(SEPARATORS);
  return new RegExp(`${PATH_START}${leadingSeparator}${body}${NOT_FOLLOWED_BY_NAME}`, 'giu');
}

function spellings(directory) {
  const known = new Set([directory]);
  try {
    // On Windows this also turns an 8.3 short name into the long one.
    known.add(realpathSync.native(directory));
  } catch {
    // The directory does not exist (any more): only the spelling we were given.
  }
  return [...known];
}

/**
 * Describes the machine this process runs on: the roots to replace and the
 * host name. The checkout is process.cwd() unless told otherwise, which is
 * what every assurance script treats as the repository.
 */
export function hostIdentity({ repoRoot = process.cwd() } = {}) {
  const roots = [
    [repoRoot, PLACEHOLDERS.repo],
    [os.tmpdir(), PLACEHOLDERS.tmp],
    [os.homedir(), PLACEHOLDERS.home]
  ].flatMap(([directory, token]) => spellings(directory).map(root => ({ root, token })));
  return { roots, hostname: os.hostname() };
}

let defaultIdentity;

/**
 * Returns `text` with the identity of the machine removed.
 *
 * Order matters: the known roots go first, longest first, so a temp directory
 * inside the home becomes <tmp> rather than <home>\AppData\Local\Temp; the
 * generic profile rule then catches a profile the machine does not know about
 * (a path copied from another machine, or an 8.3 spelling); the host name
 * goes last, as the "host" field whatever it holds and, when it names one
 * machine (isIdentifyingHostname), as a whole word anywhere. The result is
 * stable: redacting it again changes nothing.
 */
export function redactHostIdentity(text, identity = (defaultIdentity ??= hostIdentity())) {
  let redacted = String(text);
  const roots = identity.roots
    .filter(({ root }) => isRedactableRoot(root))
    .sort((left, right) => right.root.length - left.root.length);
  for (const { root, token } of roots) {
    redacted = redacted.replace(rootPattern(root), token);
  }
  for (const pattern of PROFILE_PATTERNS) {
    redacted = redacted.replace(pattern, PLACEHOLDERS.home);
  }
  redacted = redacted.replace(HOST_FIELD, (_, open, close) => `${open}${PLACEHOLDERS.host}${close}`);
  if (isIdentifyingHostname(identity.hostname)) {
    const whole = new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(identity.hostname)}(?![\\p{L}\\p{N}_-])`, 'giu');
    redacted = redacted.replace(whole, PLACEHOLDERS.host);
  }
  return redacted;
}

/**
 * The user-profile paths in `text`, as the generic profile rule of
 * redactHostIdentity() sees them. The leak test uses this to check tracked
 * files, so what it reports is exactly what the redactor would have removed.
 */
export function findProfilePaths(text) {
  return PROFILE_PATTERNS.flatMap(pattern => [...String(text).matchAll(pattern)].map(match => match[0]));
}

/**
 * Every drive-letter path in `text`, whoever's it is. The leak test holds the
 * generated evidence to "no absolute path but the Node install" with this.
 */
export function findDrivePaths(text) {
  return String(text).match(DRIVE_PATH) ?? [];
}
