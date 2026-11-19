import fs from 'node:fs';
import path from 'node:path';
import {under} from '../runtime.ts';

/** A repair tool may touch only declared writable paths, never metadata, secrets, env files or symlink escapes. */
export function allowedFile(worktree: string, relative: string, writable: string[]) {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).some(p => p === '..' || p === '.git' || p === '.secrets' || p === '.pi' || p.startsWith('.env'))) throw Error('Forbidden source path');
  const normalized = relative.replaceAll('\\', '/');
  if (!writable.some(p => normalized === p || normalized.startsWith(p.replace(/\/$/, '') + '/'))) throw Error('File is outside writable source paths');
  const full = path.resolve(worktree, relative);
  under(worktree, fs.existsSync(full) ? full : path.dirname(full));
  return full;
}
