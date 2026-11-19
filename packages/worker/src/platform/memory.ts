import fs from 'node:fs';
import os from 'node:os';

/** Memory available for new work. Linux reads MemAvailable (page-cache aware); elsewhere free memory. */
export function availableMemoryBytes(platform = process.platform): number {
  if (platform === 'linux' && fs.existsSync('/proc/meminfo')) {
    const kb = Number(fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/)?.[1] || 0);
    if (kb > 0) return kb * 1024;
  }
  return os.freemem();
}
