/** Same-origin admin API (session cookie). Errors carry the coordinator's message. */
export async function api(url: string, body?: unknown, method?: string) {
  const r = await fetch('/api/v1' + url, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? {} : {'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(data.error || 'Request failed');
  return data;
}

export const ago = (iso?: string | null) => {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 0) return 'in ' + (s > -3600 ? Math.round(-s / 60) + ' min' : Math.round(-s / 3600) + ' h');
  return s < 90 ? s + ' s ago' : s < 5400 ? Math.round(s / 60) + ' min ago' : s < 172800 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago';
};

/** Phase A projects, the most substantial first (schedules, then targets): fixtures never become the default view. */
export function v2Projects(projects: any[]) {
  const weight = (p: any) => (p.config?.schedules?.length ?? 0) * 100 + (p.config?.targets?.length ?? 0);
  return projects.filter(p => p.config?.schemaVersion === 2).sort((a, b) => weight(b) - weight(a) || a.name.localeCompare(b.name));
}
