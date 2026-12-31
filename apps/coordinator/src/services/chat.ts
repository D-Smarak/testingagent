import crypto from 'node:crypto';
import type pg from 'pg';
import {
  CHAT_ANSWER_SCHEMA, TEST_TYPES, chatDecisionSchema, chatPrompt, class1SubscriptionList, dataClassOf, findTestType, isSubscriptionModel,
  keywordDecision, maxDataClass, requestOf, testRunRequestSchema,
  type ChatData, type ChatDecision, type ChatFacts, type ChatLink, type ChatMessage, type ChatQuestion, type ChatView, type TestPlan, type TestRunRequest, type TestRunView,
} from '../../../../packages/contracts/src/index.ts';
import {redact} from '../config.ts';
import {setting} from '../db/settings.ts';
import {resolveProject} from './qa-platform.ts';
import {getTestRun, planTestRun, resumeTestRun, startTestRun, stopTestRun} from './test-runs.ts';

const fail = (statusCode: number, message: string) => Object.assign(Error(message), {statusCode});

/**
 * Questions to the model. The sign-in lives on a worker, so a worker fetches the question (long poll) and brings the
 * answer. Kept in memory on purpose: after a restart the person simply sends the message again.
 */
export class ChatModel {
  private waiting: ChatQuestion[] = [];
  private open = new Map<string, {worker?: string; resolve: (v: unknown) => void; reject: (e: Error) => void}>();
  private idle = new Set<() => void>();
  /** Starts as now: after a restart of the coordinator a worker needs some seconds to come back. */
  private lastPoll = Date.now();
  constructor(private timeoutMs = 60_000, private takeMs = 20_000) {}

  /** A worker that polled in the last minute can answer; without one there is no point in waiting. */
  get ready() { return this.idle.size > 0 || Date.now() - this.lastPoll < 60_000; }

  ask(q: Omit<ChatQuestion, 'id'>): Promise<unknown> {
    if (!this.ready) return Promise.reject(Error('No worker is connected'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(() => reject(Error('The model did not answer in time'))), this.timeoutMs);
      const taken = setTimeout(() => { if (!this.open.get(id)?.worker) settle(() => reject(Error('No worker took the question'))); }, this.takeMs);
      const settle = (done: () => void) => {
        clearTimeout(timer);
        clearTimeout(taken);
        this.open.delete(id);
        this.waiting = this.waiting.filter(w => w.id !== id);
        done();
      };
      this.open.set(id, {resolve: v => settle(() => resolve(v)), reject: e => settle(() => reject(e))});
      this.waiting.push({...q, id});
      for (const wake of this.idle) wake();
    });
  }

  async next(worker: string, waitMs: number, gone?: AbortSignal): Promise<ChatQuestion | null> {
    this.lastPoll = Date.now();
    if (!this.waiting.length && waitMs > 0 && !gone?.aborted) await new Promise<void>(resolve => {
      const wake = () => { clearTimeout(timer); this.idle.delete(wake); gone?.removeEventListener('abort', wake); resolve(); };
      const timer = setTimeout(wake, waitMs);
      this.idle.add(wake);
      gone?.addEventListener('abort', wake, {once: true});
    });
    if (gone?.aborted) return null;
    const q = this.waiting.shift();
    if (!q) return null;
    this.open.get(q.id)!.worker = worker;
    return q;
  }

  /** Only the worker that took the question may answer it, once. */
  answer(worker: string, id: string, a: {value?: unknown; error?: string}): boolean {
    const o = this.open.get(id);
    if (!o || o.worker !== worker) return false;
    if (a.error !== undefined) o.reject(Error(a.error));
    else o.resolve(a.value);
    return true;
  }
}

const MESSAGE = 'id::text AS id, role, text, data, created_at AS "createdAt"';
async function messagesOf(db: pg.Pool, conversation: string, projectId: string): Promise<ChatMessage[]> {
  return (await db.query(`SELECT * FROM (SELECT ${MESSAGE} FROM chat_messages WHERE conversation=$1 AND project_id=$2 ORDER BY chat_messages.id DESC LIMIT 100) m ORDER BY m.id::bigint`, [conversation, projectId])).rows;
}
const say = async (db: pg.Pool, conversation: string, projectId: string, role: ChatMessage['role'], text: string, data: ChatData = {}): Promise<ChatMessage> =>
  (await db.query(`INSERT INTO chat_messages(conversation,project_id,role,text,data) VALUES($1,$2,$3,$4,$5) RETURNING ${MESSAGE}`, [conversation, projectId, role, redact(text), data])).rows[0];

/** The newest conversation of a project, or the named one. */
export async function chatView(db: pg.Pool, projectName: string, conversation?: string): Promise<ChatView> {
  const project = await resolveProject(db, projectName);
  const id = conversation ?? (await db.query('SELECT conversation FROM chat_messages WHERE project_id=$1 ORDER BY id DESC LIMIT 1', [project.id])).rows[0]?.conversation ?? null;
  return {conversation: id, messages: id ? await messagesOf(db, id, project.id) : []};
}

/** The plan that waits for an answer: the newest one, unless a run was started or another plan was tried after it. */
const openProposal = (messages: ChatMessage[]) => messages.findLast(m => m.data.proposal || m.data.action === 'propose' || (m.data.action === 'start' && m.data.runId))?.data.proposal ?? null;

async function factsOf(db: pg.Pool, project: any, messages: ChatMessage[]): Promise<ChatFacts> {
  const config = project.config ?? {};
  // One dry run of everything says what each type takes here and why one cannot run, policy included.
  const all = await planTestRun(db, {project: project.id, select: {mode: 'all'}}).catch(() => undefined);
  const types: ChatFacts['types'] = {};
  for (const t of TEST_TYPES) {
    const items = all?.items.filter(i => i.testType === t.key) ?? [], runs = items.filter(i => i.action === 'run');
    if (runs.length) types[t.key] = {seconds: runs.reduce((n, i) => n + i.seconds, 0), targets: runs.length};
    else if (items.length) types[t.key] = {cannot: items[0].reason};
  }
  return {
    project: project.name, environments: config.environments ?? [], targets: config.targets ?? [], types, proposal: openProposal(messages),
    running: !!(await db.query("SELECT 1 FROM test_runs WHERE project_id=$1 AND status='running'", [project.id])).rowCount,
    // Answers with results hold titles of findings, which come from the tested app; they never enter the prompt.
    history: messages.slice(-8).map(m => ({role: m.role, text: ['status', 'bugs'].includes(m.data.action ?? '') ? '(results were shown)' : m.text})),
  };
}

async function decide(db: pg.Pool, model: ChatModel, facts: ChatFacts, environments: any[], text: string): Promise<{decision: ChatDecision; by: 'model' | 'keywords'; why?: string}> {
  const roles = await setting('models', db) as Record<string, any> | undefined;
  try {
    if (!isSubscriptionModel(roles?.explorer)) throw Error('No model is set for the role "explorer" that chat can use');
    const value = await model.ask({
      model: roles!.explorer, prompt: chatPrompt(facts, text), schema: CHAT_ANSWER_SCHEMA,
      access: {dataClass: maxDataClass(...environments.map(e => dataClassOf(e.kind, e.dataClass))), class1Subscription: class1SubscriptionList(roles)},
    });
    return {decision: chatDecisionSchema.parse(value), by: 'model'};
  } catch (e) {
    const why = (e as Error).name === 'ZodError' ? 'The model gave an answer that does not fit' : redact((e as Error).message).slice(0, 200);
    return {decision: keywordDecision(text, facts), by: 'keywords', why};
  }
}

const minutes = (s: number) => s < 90 ? `${s} seconds` : `${Math.round(s / 60)} minutes`;
const names = (list: string[], max = 6) => list.slice(0, max).join(', ') + (list.length > max ? ` and ${list.length - max} more` : '');
function planText(plan: TestPlan): string {
  const {run, seconds, costUsd, costUnknown} = plan.totals, targets = new Set(plan.items.filter(i => i.action === 'run').flatMap(i => i.targetId ?? [])).size, skipped = plan.items.filter(i => i.action === 'skip');
  const first = skipped.slice(0, 3).map(i => `${i.name}: ${i.reason}`).join('\n');
  const not = skipped.length ? `\nNot run (${skipped.length}):\n${first}${skipped.length > 3 ? `\nand ${skipped.length - 3} more, listed in the plan` : ''}` : '';
  if (!run) return `Nothing in this plan can run.${not}`;
  const kinds = [...new Set(plan.items.filter(i => i.action === 'run').map(i => i.name))];
  return `Plan: ${names(kinds)}. ${run} test${run === 1 ? '' : 's'}, about ${minutes(seconds)}, model cost $${costUsd.toFixed(2)}${costUnknown ? ' plus an unknown part' : ''}. Nothing runs before you start it.${targets > 2 && seconds > 1800 ? ` It covers ${targets} targets; name one to make it shorter.` : ''}${not}`;
}

type Answer = {text: string; data?: ChatData};
async function propose(db: pg.Pool, request: TestRunRequest, reply: string): Promise<Answer> {
  let plan: TestPlan;
  try {
    plan = await planTestRun(db, request);
  } catch (e) {
    if ((e as any).statusCode !== 400) throw e;
    return {text: `That does not fit this project: ${(e as Error).message}.`};
  }
  if (!plan.items.length) return {text: request.select.mode === 'failed' ? 'Nothing to repeat: no test failed.' : 'That selection contains no test. What should I test?'};
  return {text: [reply, planText(plan)].filter(Boolean).join('\n\n'), data: plan.totals.run ? {proposal: request} : {}};
}

async function start(db: pg.Pool, request: TestRunRequest): Promise<Answer> {
  try {
    const run = await startTestRun(db, request, 'admin');
    const n = run.items.filter(i => i.status !== 'skipped').length;
    return {text: `Started: ${n} test${n === 1 ? '' : 's'}, one after another. Ask me any time how it is going.`, data: {runId: run.id}};
  } catch (e) {
    if (![400, 409].includes((e as any).statusCode)) throw e;
    return {text: `Not started: ${(e as Error).message}.`, data: {proposal: request}};
  }
}

async function latestRun(db: pg.Pool, projectId: string, messages: ChatMessage[]): Promise<TestRunView | null> {
  const id = messages.findLast(m => m.data.runId)?.data.runId ?? (await db.query('SELECT id FROM test_runs WHERE project_id=$1 ORDER BY created_at DESC LIMIT 1', [projectId])).rows[0]?.id;
  return id ? getTestRun(db, id) : null;
}

const bugLink = (r: {id: string; title: string}): ChatLink => ({kind: 'bug', id: r.id, label: redact(r.title).slice(0, 160)});
/** Facts only: every line is a job of the run, and every link opens that job or bug. No model writes here. */
async function status(db: pg.Pool, projectId: string, run: TestRunView | null, asked: string[]): Promise<Answer> {
  const wanted = new Set(asked.flatMap(a => findTestType(a)?.key ?? []));
  // Asked about a type that the last run did not have: the newest run with it answers.
  if (wanted.size && !run?.items.some(i => wanted.has(i.testType) && i.status !== 'skipped')) {
    const other = (await db.query("SELECT r.id FROM test_runs r JOIN test_run_items i ON i.run_id=r.id WHERE r.project_id=$1 AND i.test_type=ANY($2) AND i.status<>'skipped' ORDER BY r.created_at DESC LIMIT 1", [projectId, [...wanted]])).rows[0];
    if (other) run = await getTestRun(db, other.id);
  }
  if (!run) return {text: 'There is no test run on this project yet.'};
  const items = run.items.filter(i => wanted.size ? wanted.has(i.testType) : i.status !== 'skipped');
  const absent = [...wanted].filter(k => !run.items.some(i => i.testType === k)).map(k => findTestType(k)!.name);
  const count = (s: string) => run.items.filter(i => i.status === s).length;
  const counts = ['passed', 'failed', 'blocked', 'interrupted', 'cancelled', 'running', 'pending'].filter(count).map(s => `${count(s)} ${s === 'pending' ? 'waiting' : s === 'blocked' ? 'without an answer (blocked)' : s}`).join(', ');
  const head = `Test run ${run.id.slice(0, 8)}, ${new Date(run.createdAt).toISOString().slice(0, 16).replace('T', ' ')} UTC: ${run.status === 'finished' ? `finished, ${run.result}` : run.status}. ${counts}.`;
  const left = run.status === 'running' ? run.items.filter(i => ['pending', 'running'].includes(i.status)).reduce((n, i) => n + i.estimateSeconds, 0) : 0;
  const order = (s: string) => ['failed', 'blocked', 'interrupted', 'running'].indexOf(s) >>> 0;
  const shown = [...items].sort((a, b) => order(a.status) - order(b.status)).slice(0, 12);
  const lines = shown.map(i => `- ${i.name}${i.targetId ? ` on ${i.targetId}` : ''}: ${i.status === 'pending' ? 'waiting' : i.status}${i.findings ? `, ${i.findings} finding${i.findings === 1 ? '' : 's'}` : ''}${i.jobId ? ` (job ${i.jobId.slice(0, 8)})` : ''}${i.note && i.status !== 'passed' ? `. ${i.note.slice(0, 240)}` : i.status === 'skipped' ? `. ${i.reason}` : ''}`);
  const jobs = items.flatMap(i => i.jobId ?? []);
  const bugs = jobs.length ? (await db.query(
    `SELECT DISTINCT i.id, i.title, i.severity FROM incident_occurrences o JOIN incidents i ON i.id=o.incident_id WHERE o.job_id=ANY($1) AND i.project_id=$2 ORDER BY i.severity, i.title LIMIT 10`, [jobs, projectId])).rows : [];
  return {
    text: [head, left ? `About ${minutes(left)} left.` : '', ...lines, items.length > shown.length ? `and ${items.length - shown.length} more` : '',
      absent.length ? `Not part of this run: ${absent.join(', ')}.` : '', bugs.length ? `Bugs these jobs reported${bugs.length === 10 ? ' (first 10)' : ''}:` : '', ...bugs.map(b => `- ${b.severity ?? ''} ${redact(b.title)}`)].filter(Boolean).join('\n'),
    data: {runId: run.id, links: [...shown.flatMap((i): ChatLink[] => i.jobId ? [{kind: 'run', id: i.jobId, label: `${i.name}: ${i.status}`}] : []), ...bugs.map(bugLink)]},
  };
}

async function bugs(db: pg.Pool, projectId: string): Promise<Answer> {
  const rows = (await db.query("SELECT id, title, severity, count(*) OVER ()::int AS total FROM incidents WHERE project_id=$1 AND status NOT IN ('resolved','dismissed') ORDER BY severity, last_seen_at DESC LIMIT 10", [projectId])).rows;
  if (!rows.length) return {text: 'No open bugs are recorded for this project. That only covers what was tested so far.'};
  return {text: `${rows[0].total} open bug${rows[0].total === 1 ? '' : 's'}${rows[0].total > rows.length ? ', the most severe 10' : ''}:\n${rows.map(r => `- ${r.severity ?? ''} ${redact(r.title)}`).join('\n')}`, data: {links: rows.map(bugLink)}};
}

function explain(d: ChatDecision, facts: ChatFacts): Answer {
  const types = d.types.flatMap(k => findTestType(k) ?? []);
  if (!types.length) return {text: d.reply || 'Name a test type and I explain it.'};
  return {text: [d.reply, ...types.slice(0, 5).map(t => {
    const f = facts.types[t.key];
    return `${t.name} (${t.key}): ${t.gap ? `limits: ${t.gap}. ` : ''}${!f ? '' : 'cannot' in f ? `Cannot run on this project: ${f.cannot}` : `Takes about ${minutes(f.seconds)} here.`}`.trim();
  })].filter(Boolean).join('\n')};
}

async function act(db: pg.Pool, project: any, facts: ChatFacts, messages: ChatMessage[], d: ChatDecision): Promise<Answer> {
  switch (d.action) {
    case 'propose': {
      const request = requestOf(d, project.name);
      return 'question' in request ? {text: request.question} : propose(db, testRunRequestSchema.parse(request), d.reply);
    }
    // Only the plan the person has seen, exactly as shown. Without one there is nothing to agree to.
    case 'start': return facts.proposal ? start(db, facts.proposal) : {text: 'There is no plan to start yet. What should I test?'};
    case 'stop': case 'resume': {
      const run = await latestRun(db, project.id, messages);
      if (!run) return {text: 'There is no test run on this project yet.'};
      try {
        const r = await (d.action === 'stop' ? stopTestRun : resumeTestRun)(db, run.id, 'admin');
        return {text: d.action === 'stop' ? 'Stopped. Finished answers stay; say "resume" to go on.' : 'Going on with the tests that have no answer yet.', data: {runId: r.id}};
      } catch (e) {
        if (![400, 409].includes((e as any).statusCode)) throw e;
        return {text: `${(e as Error).message}.`, data: {runId: run.id}};
      }
    }
    case 'status': return status(db, project.id, await latestRun(db, project.id, messages), d.types);
    case 'bugs': return bugs(db, project.id);
    case 'explain': return explain(d, facts);
    case 'ask': return {text: d.reply || 'What should I test?'};
    case 'decline': return {text: d.reply || 'I can only plan, run and explain tests.'};
  }
}

/** One message in, one answer out; both are kept. */
export async function chat(db: pg.Pool, model: ChatModel, o: {project: string; conversation?: string; text: string}): Promise<{conversation: string; message: ChatMessage; decision: ChatDecision}> {
  const project = await resolveProject(db, o.project);
  if (project.config?.schemaVersion !== 2) throw fail(400, 'Chat needs a project with schemaVersion 2');
  const conversation = o.conversation ?? crypto.randomUUID(), text = redact(o.text.trim());
  const messages = await messagesOf(db, conversation, project.id);
  const facts = await factsOf(db, project, messages);
  await say(db, conversation, project.id, 'user', text);
  const {decision, by, why} = await decide(db, model, facts, project.config.environments ?? [], text);
  const a = await act(db, project, facts, messages, decision);
  const note = by === 'keywords' ? `\n\n(Read by keywords only: ${why}.)` : '';
  return {conversation, decision, message: await say(db, conversation, project.id, 'assistant', a.text + note, {...a.data, by, action: decision.action})};
}

/** The Start button: the plan as the person left it, checked again like every other request. */
export async function chatStart(db: pg.Pool, o: {conversation: string; request: unknown}): Promise<{conversation: string; message: ChatMessage}> {
  const request = testRunRequestSchema.parse(o.request);
  const project = await resolveProject(db, request.project);
  const a = await start(db, request);
  return {conversation: o.conversation, message: await say(db, o.conversation, project.id, 'assistant', a.text, {...a.data, action: 'start'})};
}
