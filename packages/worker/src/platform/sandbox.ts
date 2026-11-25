import fs from 'node:fs';
import path from 'node:path';

export const seatbeltBinary = '/usr/bin/sandbox-exec';

type SeatbeltOptions = {
  work: string;
  cliHome: string;
  readOnly: string[];
  denied: string[];
};

const systemPaths = ['/System', '/usr', '/bin', '/sbin', '/Library/Apple', '/private/etc/ssl', '/private/etc/hosts',
  '/private/etc/resolv.conf', '/private/var/db/timezone', '/opt/homebrew', '/usr/local'];

function filter(kind: 'subpath' | 'literal', file: string) {
  if (!path.isAbsolute(file) || /[\u0000-\u001f\u007f]/.test(file)) throw Error('Invalid Seatbelt path');
  return `(${kind} ${JSON.stringify(file)})`;
}

const inside = (base: string, file: string) => file === base || file.startsWith(base + path.sep);

/** Seatbelt cannot remap paths. Only the two private staging directories are writable. */
export function seatbeltProfile({work, cliHome, readOnly, denied}: SeatbeltOptions) {
  for (const file of [work, cliHome, ...readOnly]) {
    if (denied.some(dir => inside(dir, file) || inside(file, dir))) throw Error('Seatbelt staging or CLI path overlaps a protected directory');
  }
  const dirs = [work, cliHome].map(file => filter('subpath', file)).join(' ');
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-fork sysctl-read)',
    `(allow process-exec ${systemPaths.map(file => filter('subpath', file)).join(' ')} ${readOnly.map(file => filter('literal', file)).join(' ')})`,
    `(allow file-read* ${dirs} ${systemPaths.map(file => filter('subpath', file)).join(' ')} ${readOnly.map(file => filter('literal', file)).join(' ')} (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/private/var/run/mDNSResponder"))`,
    `(allow file-write* ${dirs} (literal "/dev/null"))`,
    '(allow network-outbound (remote ip "*:*"))',
    '(deny network-outbound (remote ip "localhost:*"))',
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    '(allow mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.system.opendirectoryd.libinfo"))',
    ...denied.map(file => `(deny file-read* file-write* process-exec ${filter('subpath', file)})`),
    '',
  ].join('\n');
}

export function realSandboxPath(file: string) {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/** Provide a fixed environment to the launcher and CLI. The CLI's sign-in is supplied by its own plan. */
export function seatbeltEnv(work: string): NodeJS.ProcessEnv {
  return {PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: work, TMPDIR: work, LANG: 'en_US.UTF-8'};
}
