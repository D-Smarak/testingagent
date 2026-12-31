import YAML from 'yaml';

export type UnsafeSetting = {rule: string; severity: 'P2' | 'P3'; text: string};
const NOT_LIVE = /(^|\/)(tests?|fixtures?|docs?|examples?|samples?|\.github)\/|(^|[./_-])(dev|development|local|test|testing|ci|example|sample|override)([./_-]|$)/i;
const LIVE = /(^|[./_-])(prod|production|live)([./_-]|$)/i;
const COMPOSE = /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i, DOCKERFILE = /(^|\/)(Dockerfile|Containerfile)[^/]*$/i, NGINX = /(^|\/)[^/]*nginx[^/]*(\/.*)?\.(conf|template)$/i, DATA = /\.(json|ya?ml)$/i;
const STORE = /(^|\/)(postgres|postgis|mysql|mariadb|mongo|redis|valkey|minio|elasticsearch|rabbitmq|memcached)\b/i;
const on = (v: unknown) => v === true || /^(true|1|on|yes)$/i.test(String(v));

/** Files whose settings this check understands. Settings for tests and development machines may be loose. */
export const isSettingsFile = (file: string) => !NOT_LIVE.test(file) && (COMPOSE.test(file) || DOCKERFILE.test(file) || NGINX.test(file) || (DATA.test(file) && LIVE.test(file)));

/** Settings that make a live service easy to attack. Values are never repeated, only the names of the settings. */
export function unsafeSettings(file: string, text: string): UnsafeSetting[] {
  const out = new Map<string, UnsafeSetting>();
  const add = (rule: string, severity: 'P2' | 'P3', what: string) => { if (!out.has(rule)) out.set(rule, {rule, severity, text: what}); };
  if (DOCKERFILE.test(file)) {
    const last = text.split(/^(?=FROM\s)/im).at(-1)!;
    if (/^FROM\s/i.test(last) && !/^FROM\s+\S*(unprivileged|nonroot|distroless)/i.test(last) && !/^USER\s+(?!root\b|0\b)\S+/im.test(last)) add('runs-as-root', 'P3', 'the program in the container runs as root');
    return [...out.values()];
  }
  if (NGINX.test(file)) {
    const live = text.replace(/#.*$/gm, '');
    if (/\bautoindex\s+on\b/i.test(live)) add('folder-listing', 'P2', 'visitors can list the files of a folder');
    if (/\bssl_protocols\b[^;]*\b(SSLv\d|TLSv1(\.1)?)(?![.\d])/i.test(live)) add('old-tls', 'P2', 'connections with outdated encryption are allowed');
    return [...out.values()];
  }
  let data: any;
  try { data = YAML.parse(text, {merge: true}); } catch { return []; }
  if (!COMPOSE.test(file)) {
    const walk = (v: any) => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) /^(app_?)?debug(_?mode)?$/i.test(k) && on(x) ? add('debug', 'P2', 'debug mode is on') : walk(x); };
    walk(data);
    return [...out.values()];
  }
  for (const [name, service] of Object.entries<any>(data?.services ?? {})) {
    if (!service || typeof service !== 'object') continue;
    if (service.privileged === true) add(`privileged ${name}`, 'P2', `${name} may control the whole server (privileged)`);
    if ((service.volumes ?? []).some((v: any) => /docker\.sock/.test(typeof v === 'string' ? v : String(v?.source)))) add(`docker-socket ${name}`, 'P2', `${name} can control all containers (docker.sock)`);
    if (STORE.test(String(service.image ?? ''))) for (const p of service.ports ?? []) {
      const open = typeof p === 'string' || typeof p === 'number' ? /:/.test(String(p)) && !/^(127\.|\[?::1|localhost|\$\{)/.test(String(p)) : p?.published && !/^(127\.|::1|localhost)/.test(String(p.host_ip ?? ''));
      if (open) add(`open-store ${name}`, 'P2', `the data store ${name} can be reached from other computers`);
    }
    const env = service.environment ?? {}, pairs: [string, unknown][] = Array.isArray(env) ? env.map((e: any) => { const [k, ...v] = String(e).split('='); return [k!, v.join('=')]; }) : Object.entries(env);
    for (const [k, v] of pairs) {
      const value = String(v ?? '');
      if (/^(APP_|DJANGO_|FLASK_)?DEBUG$/i.test(k) && on(value)) add('debug', 'P2', `debug mode is on for ${name}`);
      if (/(PASSWORD|SECRET|SECRET_KEY|PRIVATE_KEY)$/i.test(k) && value && !/^\$/.test(value) && !/^\/run\//.test(value)) add(`fixed-password ${name} ${k}`, 'P2', `${k} of ${name} is written into the file`);
      else if (/(PASSWORD|SECRET|SECRET_KEY|PRIVATE_KEY)$/i.test(k) && /^\$\{\w+:-[^}]+\}$/.test(value)) add(`default-password ${name} ${k}`, 'P3', `${k} of ${name} has a known default, used when nobody sets it`);
    }
  }
  return [...out.values()];
}
