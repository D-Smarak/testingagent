import fs from 'node:fs';
import os from 'node:os';
import {spawnSync} from 'node:child_process';

export function reclaimableDarwinBytes(report: string, fallbackPageSize = 0): number {
  const pageSize = Number(report.match(/page size of (\d+) bytes/)?.[1] ?? fallbackPageSize);
  const counts = [...report.matchAll(/^Pages (free|inactive|speculative|purgeable):\s*(\d+)\.$/gm)];
  if (!pageSize || counts.length !== 4 || new Set(counts.map(match => match[1])).size !== 4) return 0;
  return counts.reduce((pages, match) => pages + Number(match[2]), 0) * pageSize;
}

export function availableMemoryBytes(platform = process.platform): number {
  if (platform === 'linux') {
    try {
      const kb = Number(fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/)?.[1]);
      if (kb > 0) return kb * 1024;
    } catch {}
  }
  if (platform === 'darwin') {
    const report = spawnSync('/usr/bin/vm_stat', {encoding: 'utf8', timeout: 3000}).stdout ?? '';
    const pageSize = /page size of \d+ bytes/.test(report) ? 0 :
      Number(spawnSync('/usr/sbin/sysctl', ['-n', 'hw.pagesize'], {encoding: 'utf8', timeout: 3000}).stdout);
    const available = reclaimableDarwinBytes(report, pageSize);
    if (available > 0) return available;
  }
  return os.freemem();
}
