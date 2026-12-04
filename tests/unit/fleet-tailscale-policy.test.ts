import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// Local check of infra/fleet/tailscale/policy.hujson (task F1.1). It runs the file's own "tests"
// section against its "acls" with a small evaluator, and checks that the allow/deny table of
// docs/fleet/CONTRACTS.md section 5 is covered. Tailscale itself validates the file only when the
// owner saves it (task O1.1); this test catches a rule and a test drifting apart before that.

type Acl = {action: string; src: string[]; proto?: string; dst: string[]};
type PolicyTest = {src: string; proto?: string; accept?: string[]; deny?: string[]};
type Policy = {
  groups: Record<string, string[]>;
  tagOwners: Record<string, string[]>;
  acls: Acl[];
  tests: PolicyTest[];
};

/** HuJSON to JSON: drop comments and trailing commas, leaving string contents alone. */
function parseHuJson(text: string): unknown {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function splitTarget(target: string): {host: string; ports: string} {
  const at = target.lastIndexOf(':');
  return {host: target.slice(0, at), ports: target.slice(at + 1)};
}

function portMatches(spec: string, port: number): boolean {
  if (spec === '*') return true;
  return spec.split(',').some((part) => {
    const [low, high] = part.split('-').map(Number);
    return high === undefined ? low === port : low! <= port && port <= high;
  });
}

/** Would the ACLs let `src` open `host:port` with this protocol? Deny by default. */
function allowed(policy: Policy, src: string, proto: string, target: string): boolean {
  const want = splitTarget(target);
  return policy.acls.some((rule) => {
    if (rule.action !== 'accept') return false;
    if (rule.proto !== undefined && rule.proto !== proto) return false;
    if (!rule.src.includes(src) && !rule.src.includes('*')) return false;
    return rule.dst.some((dst) => {
      const have = splitTarget(dst);
      return (have.host === '*' || have.host === want.host) && portMatches(have.ports, Number(want.ports));
    });
  });
}

const policy = parseHuJson(readFileSync('infra/fleet/tailscale/policy.hujson', 'utf8')) as Policy;
const tags = ['tag:contabo', 'tag:mac-worker', 'tag:gcp-obs', 'tag:gcp-load', 'tag:fedora-lab'];

test('the policy file parses and defines every contract tag and group', () => {
  assert.deepEqual(Object.keys(policy.tagOwners).sort(), [...tags].sort());
  assert.deepEqual(Object.keys(policy.groups).sort(), ['group:developers', 'group:owner']);
  for (const owners of Object.values(policy.tagOwners)) assert.deepEqual(owners, ['group:owner']);
});

test('no login, address or tailnet name is committed in the policy', () => {
  const raw = readFileSync('infra/fleet/tailscale/policy.hujson', 'utf8');
  assert.deepEqual(policy.groups['group:owner'], ['OWNER_LOGIN']);
  assert.deepEqual(policy.groups['group:developers'], []);
  assert.equal(/[\w.+-]+@[\w-]+/.test(raw), false, 'no login or email');
  assert.equal(/\b\d{1,3}(\.\d{1,3}){3}\b/.test(raw), false, 'no IP address');
  assert.equal(/\.ts\.net/.test(raw), false, 'no tailnet DNS name');
});

test("every assertion in the file's own tests section holds against its acls", () => {
  let checked = 0;
  for (const t of policy.tests) {
    const proto = t.proto ?? 'tcp';
    for (const target of t.accept ?? []) {
      assert.equal(allowed(policy, t.src, proto, target), true, `${t.src} must reach ${target}`);
      checked += 1;
    }
    for (const target of t.deny ?? []) {
      assert.equal(allowed(policy, t.src, proto, target), false, `${t.src} must not reach ${target}`);
      checked += 1;
    }
  }
  assert.ok(checked >= 60, `only ${checked} assertions`);
});

test('test sources and destinations are specific entities the policy defines', () => {
  const known = new Set([...tags, ...Object.keys(policy.groups)]);
  for (const t of policy.tests) {
    assert.ok(known.has(t.src), `unknown test source ${t.src}`);
    for (const target of [...(t.accept ?? []), ...(t.deny ?? [])]) {
      const {host, ports} = splitTarget(target);
      assert.ok(known.has(host), `unknown test destination ${host}`);
      assert.match(ports, /^\d+$/, `a test needs one numeric port: ${target}`);
    }
  }
});

test('the allow/deny table of CONTRACTS.md section 5 is covered', () => {
  const reach = (src: string, target: string) => allowed(policy, src, 'tcp', target);
  const tested = (src: string, kind: 'accept' | 'deny', target: string) =>
    policy.tests.some((t) => t.src === src && (t[kind] ?? []).includes(target));
  const allow: [string, string][] = [
    ['tag:contabo', 'tag:gcp-obs:4317'], ['tag:contabo', 'tag:gcp-obs:443'], ['tag:contabo', 'tag:gcp-load:6565'], ['tag:contabo', 'tag:mac-worker:22'], // D-34
    ['tag:mac-worker', 'tag:contabo:443'], ['tag:mac-worker', 'tag:contabo:9443'], ['tag:mac-worker', 'tag:gcp-obs:4317'],
    ['tag:gcp-obs', 'tag:contabo:8446'],
    ['tag:gcp-load', 'tag:contabo:9443'], ['tag:gcp-load', 'tag:gcp-obs:4318'],
    ['group:owner', 'tag:contabo:22'], ['tag:fedora-lab', 'tag:contabo:22'],
  ];
  const deny: [string, string][] = [
    ['tag:contabo', 'tag:mac-worker:5037'], ['tag:contabo', 'tag:mac-worker:9443'], ['tag:contabo', 'tag:gcp-load:22'],
    ['tag:mac-worker', 'tag:contabo:22'], ['tag:mac-worker', 'tag:contabo:5432'], ['tag:mac-worker', 'tag:contabo:8200'],
    ['tag:mac-worker', 'tag:contabo:8333'], ['tag:mac-worker', 'tag:gcp-load:6565'],
    ['tag:gcp-obs', 'tag:mac-worker:22'], ['tag:gcp-obs', 'tag:contabo:443'], ['tag:gcp-obs', 'tag:contabo:9443'],
    ['tag:gcp-load', 'tag:contabo:443'], ['tag:gcp-load', 'tag:contabo:8446'], ['tag:gcp-load', 'tag:mac-worker:22'],
  ];
  for (const [src, target] of allow) {
    assert.equal(reach(src, target), true, `${src} -> ${target}`);
    assert.ok(tested(src, 'accept', target), `no accept test for ${src} -> ${target}`);
  }
  for (const [src, target] of deny) {
    assert.equal(reach(src, target), false, `${src} -> ${target}`);
    assert.ok(tested(src, 'deny', target), `no deny test for ${src} -> ${target}`);
  }
  // Developers have no test in the file yet (the group is empty), so check the rule here.
  assert.equal(reach('group:developers', 'tag:contabo:443'), true);
  for (const target of ['tag:contabo:22', 'tag:contabo:8446', 'tag:contabo:9443', 'tag:mac-worker:22', 'tag:gcp-obs:3000', 'tag:gcp-load:6565']) {
    assert.equal(reach('group:developers', target), false, `developers -> ${target}`);
  }
});

test('the evaluator itself refuses what no rule allows (control case)', () => {
  const open: Policy = {...policy, acls: [...policy.acls, {action: 'accept', src: ['tag:mac-worker'], dst: ['tag:contabo:*']}]};
  assert.equal(allowed(policy, 'tag:mac-worker', 'tcp', 'tag:contabo:22'), false);
  assert.equal(allowed(open, 'tag:mac-worker', 'tcp', 'tag:contabo:22'), true);
  assert.equal(allowed(policy, 'tag:contabo', 'udp', 'tag:gcp-obs:4317'), false, 'tcp-only rule');
});
