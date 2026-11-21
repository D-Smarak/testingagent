import {execFileSync} from 'node:child_process';

/** Read QA evidence through the local PostgreSQL container without loading application credentials. */
export function reportRows<T = any>(sql: string, bindings: Record<string, string | number> = {}): T[] {
  const vars = Object.entries(bindings).flatMap(([key, value]) => ['-v', key + '=' + value]);
  const command = `BEGIN READ ONLY;\nSELECT COALESCE(json_agg(report_row),'[]'::json) FROM (${sql}) report_row;\nCOMMIT;\n`;
  return JSON.parse(execFileSync('podman', [
    'exec', '-i', 'testingagent-postgres-1', 'psql', '-U', 'testingagent', 'testingagent', '-XqAt', '-v', 'ON_ERROR_STOP=1', ...vars,
  ], {input: command, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 15_000}));
}
