import {execFileSync} from 'node:child_process';

/** Use the local database's own socket and psql variable quoting without loading application credentials. */
export function localSql(sql: string, bindings: Record<string, string | number> = {}) {
  const vars = Object.entries(bindings).flatMap(([key, value]) => ['-v', key + '=' + value]);
  return execFileSync('podman', [
    'exec', '-i', 'testingagent-postgres-1', 'psql', '-U', 'testingagent', 'testingagent', '-XqAt', '-v', 'ON_ERROR_STOP=1', ...vars,
  ], {input: sql, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 15_000});
}

export function reportRows<T = any>(sql: string, bindings: Record<string, string | number> = {}): T[] {
  return JSON.parse(localSql(`BEGIN READ ONLY;\nSELECT COALESCE(json_agg(report_row),'[]'::json) FROM (${sql}) report_row;\nCOMMIT;\n`, bindings));
}
