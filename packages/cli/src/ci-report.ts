import crypto from 'node:crypto';
import {
  RUN_EXIT, countsFor, findTestType, normalizeSignature, severitySchema, typeOutcome,
  type Assertion, type TestRunItem, type TestRunView,
} from '../../contracts/src/index.ts';

/** The quality gate of `testingagent ci` and its result files. Pure: no network, no files. */
export type Severity = 'P0' | 'P1' | 'P2' | 'P3';
export type CiJob = {status: string; summary: string | null; truncated: boolean; assertions: Assertion[]};
export type CiFinding = {
  fingerprint: string; rule: string; severity: Severity; title: string; location: string; surface: string; jobId: string | null;
  /** What is wrong, without the place: equal on every page one cause shows on. */
  cause: string;
  /** breaks: fails the gate. known: listed in the baseline. minor: below the chosen severity. */
  gate: 'breaks' | 'known' | 'minor';
};
export type CiTest = {item: TestRunItem; findings: CiFinding[]; /** Why there is no complete answer. */ open: string | null};
export type CiOutcome = 'passed' | 'bugs' | 'incomplete';
export type CiResult = {run: TestRunView; tests: CiTest[]; outcome: CiOutcome; exitCode: number; stopped: string | null};

/** The ids of projects and environments differ in every fresh container, so unlike an incident this identity leaves them out. */
export const ciFingerprint = (a: Assertion) => crypto.createHash('sha256')
  .update(['ci1', a.probe.surface, a.probe.location, a.probe.deviceProfile, a.probe.defectClass, normalizeSignature(a.signature || a.probe.defectClass)].join('\u001f')).digest('hex');

const FINGERPRINT = 'testingagent/v1';
/** The fingerprints of an earlier result of `testingagent ci`: its findings are known and do not fail the gate. */
export function readBaseline(text: string): Map<string, Severity> {
  let runs: any;
  try { runs = JSON.parse(text)?.runs; } catch {}
  if (!Array.isArray(runs) || !runs.length) throw Error('The baseline is not a SARIF file');
  const results = runs.flatMap((r: any) => r?.results ?? []);
  const known = results.map((r: any) => r?.partialFingerprints?.[FINGERPRINT]);
  if (known.some((k: unknown) => typeof k !== 'string')) throw Error('The baseline has findings that TestingAgent did not write');
  // One finding of two tests is listed twice; the more severe one counts.
  return new Map(results.map((r: any): [string, Severity] => [r.partialFingerprints[FINGERPRINT], severitySchema.safeParse(r.properties?.severity).data ?? 'P3']).sort((a: [string, Severity], b: [string, Severity]) => b[1].localeCompare(a[1])));
}

/** A finding without a severity counts as P2, as it does for incidents. */
const severityOf = (a: Assertion): Severity => a.severity ?? 'P2';
export function judge(run: TestRunView, jobs: Map<string, CiJob>, gate: {failOn: Severity; baseline?: Map<string, Severity>; stopped?: string | null}): CiResult {
  const rank = severitySchema.options;
  const tests = run.items.map((item): CiTest => {
    if (item.status === 'passed') return {item, findings: [], open: null};
    // With --all or a group, a type that does not fit the project is left out on purpose. Asked for by name, refused or without a worker, it is missing.
    if (item.status === 'skipped') return {item, findings: [], open: run.mode === 'types' || /^(Not permitted|No connected worker)/.test(item.reason) ? item.reason : null};
    const job = item.jobId ? jobs.get(item.jobId) : undefined, runner = findTestType(item.testType)?.runner;
    if (item.status !== 'failed' || !job) return {item, findings: [], open: item.note ?? `No answer (${item.status})`};
    const byPrint = new Map<string, CiFinding>();
    const gateOf = (a: Assertion, print: string) => severityOf(a) >= (gate.baseline?.get(print) ?? 'P9') ? 'known' : rank.indexOf(severityOf(a)) > rank.indexOf(gate.failOn) ? 'minor' : 'breaks';
    for (const a of job.assertions) {
      if (a.status !== 'failed' || (runner && !countsFor(runner, a.probe.defectClass))) continue;
      const fingerprint = ciFingerprint(a), before = byPrint.get(fingerprint);
      if (before && rank.indexOf(before.severity) <= rank.indexOf(severityOf(a))) continue;
      byPrint.set(fingerprint, {fingerprint, rule: `${item.testType}/${a.probe.defectClass}`, severity: severityOf(a), title: a.title ?? a.signature ?? a.probe.defectClass,
        location: a.probe.location, surface: a.probe.surface, jobId: item.jobId,
        cause: normalizeSignature(a.signature || a.title || a.probe.defectClass), gate: gateOf(a, fingerprint)});
    }
    const findings = [...byPrint.values()];
    // Would the test have a complete answer without its findings? A half-finished job with only tolerated findings must not pass.
    const rest = typeOutcome(item.testType, {...job, assertions: job.assertions.map(a => a.status === 'failed' ? {...a, status: 'passed' as const} : a)});
    return {item, findings, open: !findings.length ? 'The test failed without naming a finding' : rest.status === 'passed' ? null : rest.note ?? `The job did not finish (${job.status})`};
  });
  const answered = tests.some(t => ['passed', 'failed'].includes(t.item.status));
  // A bug that was found stays a bug when other tests gave no answer; the files name both.
  const outcome: CiOutcome = tests.some(t => t.findings.some(f => f.gate === 'breaks')) ? 'bugs' : gate.stopped || !answered || tests.some(t => t.open) ? 'incomplete' : 'passed';
  return {run, tests, outcome, stopped: gate.stopped ?? null, exitCode: {passed: RUN_EXIT.passed, bugs: RUN_EXIT.newSevereFindings, incomplete: RUN_EXIT.blocked}[outcome]};
}

/** XML 1.0 has no way at all to write most control characters. */
const xml = (s: string) => s.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD')
  .replace(/[&<>"\n\r\t]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c] ?? `&#${c.charCodeAt(0)};`));
const GATE_WORD = {breaks: '', known: ' (known)', minor: ' (below the limit)'};
const line = (f: CiFinding) => `${f.severity} ${f.title} at ${f.location}${GATE_WORD[f.gate]}`;
const caseName = (i: TestRunItem) => `${i.name}${i.targetId ? ` on ${i.targetId}` : ''}`;
const suite = (name: string, cases: string[], counts: {failures: number; errors: number; skipped: number}) => {
  const attributes = `name="${xml(name)}" tests="${cases.length}" failures="${counts.failures}" errors="${counts.errors}" skipped="${counts.skipped}"`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="${cases.length}" failures="${counts.failures}" errors="${counts.errors}" skipped="${counts.skipped}">\n<testsuite ${attributes}>\n${cases.join('\n')}\n</testsuite>\n</testsuites>\n`;
};

/** One test case per test type and target. Only what fails the gate is a failure; a test without a complete answer is an error. */
export function toJunit({run, tests, stopped}: CiResult): string {
  const counts = {failures: 0, errors: 0, skipped: 0};
  const cases = tests.map(({item, findings, open}) => {
    const breaks = findings.filter(f => f.gate === 'breaks'), body = findings.map(line).join('\n');
    let inner = '';
    if (breaks.length) (counts.failures++, inner = `<failure message="${xml(`${breaks.length} finding(s): ${breaks[0].title}`.slice(0, 300))}">${xml(body + (open ? `\nNot complete: ${open}` : ''))}</failure>`);
    else if (open) (counts.errors++, inner = `<error message="${xml(open.slice(0, 300))}">${xml([open, body].filter(Boolean).join('\n'))}</error>`);
    else if (item.status === 'skipped') (counts.skipped++, inner = `<skipped message="${xml(item.reason.slice(0, 300))}"/>`);
    else if (body) inner = `<system-out>${xml(body)}</system-out>`;
    return `<testcase classname="${xml(`testingagent.${run.project}.${item.testType}`)}" name="${xml(caseName(item))}">${inner}</testcase>`;
  });
  // Without this line a run cut off after its last answer would look complete.
  if (stopped && !counts.errors) (counts.errors++, cases.push(`<testcase classname="testingagent.${xml(run.project)}" name="Test run"><error message="${xml(stopped)}"/></testcase>`));
  return suite(`TestingAgent ${run.project}`, cases, counts);
}
/** The result file when the agent itself failed, so a CI page shows an error and not an empty list. */
export const junitOfError = (project: string, message: string) =>
  suite(`TestingAgent ${project}`, [`<testcase classname="testingagent.${xml(project)}" name="Test run"><error message="${xml(message.slice(0, 300))}">${xml(message)}</error></testcase>`], {failures: 0, errors: 1, skipped: 0});

const LEVEL = {P0: 'error', P1: 'error', P2: 'warning', P3: 'note'} as const;
/** GitHub sorts alerts by this number: critical from 9, high from 7, medium from 4. */
const SECURITY_SEVERITY = {P0: '9.5', P1: '8.0', P2: '5.5', P3: '2.0'};
/** `<repository id>:<file>`, as code tests write it, with a line when known. */
const SOURCE_FILE = /^[\w-]+:((?!\/)[\w@.+/-]+\.\w+)(?::(\d+))?$/;
/** SARIF 2.1.0 with every finding, tolerated ones too. `anchor` is the file that stands for the running app, because GitHub shows no result without a file. */
export function toSarif({run, tests, outcome, stopped}: CiResult, o: {baseline?: boolean; anchor?: string} = {}): string {
  const all = tests.flatMap(t => t.findings.map(f => ({t, f}))), rules = [...new Set(all.map(x => x.f.rule))];
  const notes = tests.filter(t => t.open).map(t => `${caseName(t.item)}: ${t.open}`);
  if (stopped) notes.unshift(stopped);
  return JSON.stringify({
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{
      tool: {driver: {name: 'TestingAgent', rules: rules.map(id => {
        const type = findTestType(id.split('/')[0]), security = type?.group === 'security';
        const worst = all.filter(x => x.f.rule === id).map(x => x.f.severity).sort()[0];
        return {id, name: id.split('/')[1], shortDescription: {text: `${type?.name ?? id.split('/')[0]}: ${id.split('/')[1]}`},
          properties: {tags: [...(security ? ['security'] : []), 'testingagent'], ...(security ? {'security-severity': SECURITY_SEVERITY[worst]} : {})}};
      })}},
      automationDetails: {id: `testingagent/${run.project}/`},
      invocations: [{executionSuccessful: outcome !== 'incomplete' && !notes.length, toolExecutionNotifications: notes.map(text => ({level: 'error', message: {text}}))}],
      results: all.map(({t, f}) => {
        const file = SOURCE_FILE.exec(f.location), uri = file?.[1] ?? o.anchor;
        return {
          ruleId: f.rule, ruleIndex: rules.indexOf(f.rule), level: LEVEL[f.severity], message: {text: `${f.title} (${f.location})`},
          ...(o.baseline ? {baselineState: f.gate === 'known' ? 'unchanged' : 'new'} : {}),
          partialFingerprints: {[FINGERPRINT]: f.fingerprint},
          locations: [{...(uri ? {physicalLocation: {artifactLocation: {uri: encodeURI(uri)}, region: {startLine: Number(file?.[2] ?? 1) || 1}}} : {}), logicalLocations: [{fullyQualifiedName: f.location}]}],
          properties: {severity: f.severity, surface: f.surface, target: t.item.targetId, job: f.jobId},
        };
      }),
    }],
  }, null, 2) + '\n';
}

const HEAD = {passed: 'Passed', bugs: 'Bugs found', incomplete: 'No complete answer'};
const cell = (s: string) => s.replace(/\s+/g, ' ').replace(/[\\|`<>[\]]/g, c => '\\' + c).slice(0, 300);
export function toSummary({run, tests, outcome, stopped, exitCode}: CiResult, failOn: Severity): string {
  const all = tests.flatMap(t => t.findings), of = (g: CiFinding['gate']) => all.filter(f => f.gate === g), breaks = of('breaks');
  const open = tests.filter(t => t.open), ran = tests.filter(t => t.item.status !== 'skipped');
  // One button without a name on 25 pages and two widths is one row, not 50.
  const rows = new Map<string, {f: CiFinding; places: Set<string>}>();
  for (const f of breaks.sort((a, b) => a.severity.localeCompare(b.severity))) {
    const key = f.rule + '\u001f' + f.cause, row = rows.get(key) ?? {f, places: new Set<string>()};
    rows.set(key, row).get(key)!.places.add(f.location);
  }
  const where = (places: string[]) => places.slice(0, 3).join(', ') + (places.length > 3 ? ` and ${places.length - 3} more` : '');
  return [`## TestingAgent on ${cell(run.project)}: ${HEAD[outcome]}`, '',
    `${ran.length} test(s): ${tests.filter(t => t.item.status === 'passed').length} passed, ${tests.filter(t => t.findings.length).length} with findings, ${open.length} without a complete answer. ${tests.length - ran.length} not run. Exit code ${exitCode}.`,
    `Findings of ${failOn} or worse fail this check: ${breaks.length}. Known from the baseline: ${of('known').length}. Less severe: ${of('minor').length}.`,
    ...(stopped ? ['', `**${cell(stopped)}**`] : []),
    ...(breaks.length ? ['', '| Severity | Finding | Where | Test |', '| --- | --- | --- | --- |', ...[...rows.values()].slice(0, 50).map(({f, places}) => `| ${f.severity} | ${cell(f.title)} | ${cell(where([...places]))} | ${cell(f.rule.split('/')[0])} |`),
      ...(rows.size > 50 ? ['', `${rows.size - 50} more rows are left out; results.sarif has every finding.`] : [])] : []),
    ...(open.length ? ['', 'Without a complete answer:', '', ...open.slice(0, 30).map(t => `- ${cell(caseName(t.item))}: ${cell(t.open!)}`)] : []), ''].join('\n');
}
