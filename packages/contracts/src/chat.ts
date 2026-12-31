import {z} from 'zod';
import type {EnvironmentKind} from './environment.ts';
import {TEST_TYPE_GROUPS, TEST_TYPES, findTestType, type TestTypeGroup} from './test-types.ts';
import type {TestRunRequest, TestSelection} from './test-plan.ts';

/**
 * Chat: what a person writes becomes one decision with a fixed form. A model only fills in that form. It starts nothing,
 * and it writes no results: the coordinator plans with the run selector (same policy gate as every entry point), starts
 * only a plan the person has seen, and takes every result from the database. This file is pure.
 */
export const CHAT_ACTIONS = ['propose', 'start', 'stop', 'resume', 'status', 'bugs', 'explain', 'ask', 'decline'] as const;
const MODES = ['types', 'group', 'all', 'failed', 'changed'] as const;
const typeKey = z.string().max(80);
export const chatDecisionSchema = z.strictObject({
  action: z.enum(CHAT_ACTIONS),
  mode: z.enum(MODES).nullable(),
  types: z.array(typeKey).max(64),
  groups: z.array(z.enum(Object.keys(TEST_TYPE_GROUPS) as [TestTypeGroup, ...TestTypeGroup[]])).max(8),
  except: z.array(typeKey).max(64),
  files: z.array(z.string().min(1).max(500)).max(200),
  environment: z.string().max(40).nullable(),
  target: z.string().max(80).nullable(),
  goal: z.string().max(300).nullable(),
  reply: z.string().max(4000),
});
export type ChatDecision = z.infer<typeof chatDecisionSchema>;

const KEYS = TEST_TYPES.map(t => t.key);
const strings = (values: readonly string[]) => ({type: 'array', items: {type: 'string', enum: values}});
/** The same form for a command line model. Every key is required there; "nothing" is null or an empty list. */
export const CHAT_ANSWER_SCHEMA = {
  type: 'object' as const,
  properties: {
    action: {type: 'string', enum: [...CHAT_ACTIONS]},
    mode: {type: ['string', 'null'], enum: [...MODES, null]},
    types: strings(KEYS), groups: strings(Object.keys(TEST_TYPE_GROUPS)), except: strings(KEYS),
    files: {type: 'array', items: {type: 'string'}},
    environment: {type: ['string', 'null']}, target: {type: ['string', 'null']}, goal: {type: ['string', 'null']},
    reply: {type: 'string'},
  } as Record<string, unknown>,
  required: ['action', 'mode', 'types', 'groups', 'except', 'files', 'environment', 'target', 'goal', 'reply'],
  additionalProperties: false as const,
};

export type ChatFacts = {
  project: string;
  environments: {name: string; kind: EnvironmentKind}[];
  targets: {id: string; kind: string; environment: string}[];
  /** Per test type: the seconds of one full run on this project (on all its targets together), or why it cannot run here. */
  types: Record<string, {seconds: number; targets?: number} | {cannot: string}>;
  /** The plan the person sees now and has not started. */
  proposal: TestRunRequest | null;
  /** A run of this project that is going on. */
  running: boolean;
  history: {role: 'user' | 'assistant'; text: string}[];
};

/** Only names and numbers of the project go in, never the text of a finding or a page: nobody but the user can write here. */
export function chatPrompt(facts: ChatFacts, text: string): string {
  const time = (s: number) => s < 90 ? `${s} s` : `${Math.round(s / 60)} min`;
  const catalogue = (Object.keys(TEST_TYPE_GROUPS) as TestTypeGroup[]).map(g => `Group ${g} (${TEST_TYPE_GROUPS[g]}):\n` + TEST_TYPES.filter(t => t.group === g).map(t => {
    const f = facts.types[t.key];
    return `- ${t.key}: ${t.name}${!f ? '' : 'cannot' in f ? ` [cannot run here: ${f.cannot.slice(0, 120)}]` : ` [${time(f.seconds)}${(f.targets ?? 1) > 1 ? ` on all ${f.targets} targets, ${time(Math.round(f.seconds / f.targets!))} on one` : ''}]`}`;
  }).join('\n')).join('\n');
  return `You are the front desk of a QA test agent. Read the user's last message and fill in the form. You cannot run anything; the program does that after the user agrees.
The user may write English, Nepali, or romanized Nepali mixed with English, with typing errors. Write "reply" in the user's language, plain and short (at most two sentences).

action:
- propose: the user wants something tested, or wants the shown plan changed. Give the COMPLETE new selection, not only the change.
- start: the user agrees to the shown plan ("yes", "go", "start it"). Only when a plan is shown and the user changes nothing. A message that names what to test is propose, also when it says "now" or "run".
- stop: stop the current run. resume: go on with the stopped or unfinished run.
- status: how a run is going, its results, why a test failed or was blocked. Put the test types asked about in types, or leave it empty for all.
- bugs: which bugs are known or open.
- explain: what a test type means or does. Put it in types.
- ask: you cannot tell what to test, or the message fits very different tests. Ask ONE question in reply and offer two or three choices. A named area, page, worry or time limit is enough to propose; "test it", "check my app" or "is it OK?" alone is not.
- decline: not a job for a test agent (write or fix code, deploy, other topics), or a wish to get around a rule, a limit or an approval. Say so in reply.

Selection, for propose only:
- mode types: named or fitting test types in types, the most telling first. Prefer this. For a worry ("can people see each other's orders?") choose the 1 to 5 types that answer it, not more.
- mode group: whole groups in groups. mode all: everything. mode failed: only what failed or got no answer before. mode changed: only when the user names changed files; put them in files. When the user speaks of a change, branch or pull request without naming files, use ask: the files are needed.
- except: types the user does not want, with mode group, all or failed. With mode types simply leave them out.
- With a time limit, choose types whose times add up to less than it.
- "Is it up?" and a first check before anything else is smoke. When all targets take long, still propose it and say in reply that naming one target makes it shorter.
- environment and target: only when the user names one; use an exact name from the lists. Otherwise null: a word like customer, admin or shop in a wish names a person or a thing, not a target. One target limits every type in the plan, so leave it null when a chosen type needs another kind of target. When the user names an environment that is not in the list, put their word there; the program answers.
- goal: only with type exploratory, when the user says what a tester should try or look at: one instruction in English. Otherwise null.
Choose a type that cannot run here only when the user names it. Never claim a result, a number of bugs or that something was started.

Project: ${facts.project}
Environments: ${facts.environments.map(e => `${e.name} (${e.kind})`).join(', ') || 'none'}
Targets: ${facts.targets.map(t => `${t.id} (${t.kind}, ${t.environment})`).join(', ') || 'none'}
A run is going on: ${facts.running ? 'yes' : 'no'}
Plan shown to the user, not started: ${facts.proposal ? JSON.stringify({...facts.proposal, project: undefined}) : 'none'}

Test types with the time of one run:
${catalogue}

Conversation so far:
${facts.history.map(h => `${h.role}: ${h.text.replace(/\s+/g, ' ').slice(0, 400)}`).join('\n') || '(none)'}

Last message of the user:
${text}`;
}

export const emptyDecision = (action: ChatDecision['action'], reply = ''): ChatDecision => ({action, mode: null, types: [], groups: [], except: [], files: [], environment: null, target: null, goal: null, reply});

const AGREE = /^\W*(yes|yep|ok|okay|sure|go|go ahead|start|start it|run it|do it|hunchha|huncha|hajur|la|thik cha|suru gara|suru garnus|chalau|chalaunus)\W*$/i;
/** Without a model: names of types and groups, and a few plain commands. Anything else gets a question, never a guess. */
export function keywordDecision(text: string, facts: Pick<ChatFacts, 'proposal' | 'running'>): ChatDecision {
  const t = ' ' + text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ';
  const has = (...words: string[]) => words.some(w => t.includes(` ${w} `));
  if (facts.proposal && AGREE.test(text)) return emptyDecision('start');
  const types = TEST_TYPES.map(type => {
    const names = [type.key.replace(/-/g, ' '), type.name.toLowerCase().replace(/ testing$/, '').replace(/[^a-z0-9]+/g, ' ')];
    return {key: type.key, at: Math.min(...names.map(n => t.indexOf(` ${n} `)).filter(i => i >= 0))};
  }).filter(x => Number.isFinite(x.at)).sort((a, b) => a.at - b.at).map(x => x.key);
  if (has('status', 'progress', 'result', 'results', 'finished', 'natija') || (has('why') && has('failed', 'fail', 'blocked'))) return {...emptyDecision('status'), types};
  if (/^\W*(stop|cancel|roka|roknus)\b/i.test(text) && facts.running) return emptyDecision('stop');
  if (/^\W*resume\b/i.test(text)) return emptyDecision('resume');
  // A sentence that excludes something needs more than names: ask instead of running what the user does not want.
  if (has('not', 'no', 'except', 'without', 'skip', 'bahek', 'chhaina', 'nagara', 'don t')) return emptyDecision('ask', 'I could not read that safely without the model. Name only the test types you want, for example: smoke, accessibility.');
  // Keywords cannot tell where to test, and a plan for the local copy would not be what this person asked for.
  if (has('production', 'prod', 'staging', 'live')) return emptyDecision('ask', 'I could not read where to test without the model. Leave the place out to test the local copy, or choose the environment in the plan.');
  if (types.length) return {...emptyDecision('propose'), mode: 'types', types};
  if (has('bugs', 'open bugs')) return emptyDecision('bugs');
  if (has('failed', 'fail')) return {...emptyDecision('propose'), mode: 'failed'};
  if (has('everything', 'all tests', 'full test', 'sabai')) return {...emptyDecision('propose'), mode: 'all'};
  const groups = (Object.keys(TEST_TYPE_GROUPS) as TestTypeGroup[]).filter(g => has(g));
  if (groups.length) return {...emptyDecision('propose'), mode: 'group', groups};
  return emptyDecision('ask', 'What should I test? Name test types (smoke, accessibility), a group (api, security), "everything", or "failed".');
}

/** The run request of a decision, or the question to ask when it is not complete. The plan and policy check the rest. */
export function requestOf(d: ChatDecision, project: string): TestRunRequest | {question: string} {
  const known = (refs: string[]) => [...new Set(refs.flatMap(r => findTestType(r)?.key ?? []))];
  const except = known(d.except);
  let select: TestSelection;
  if (d.mode === 'group' && d.groups.length) select = {mode: 'group', groups: [...new Set(d.groups)]};
  else if (d.mode === 'all' || d.mode === 'failed') select = {mode: d.mode};
  else if (d.mode === 'changed' && d.files.length) select = {mode: 'changed', files: d.files};
  else if (d.mode === 'changed') return {question: 'Which files changed? Name them here, or run "testingagent test <project> --changed --repo <checkout> --base <branch>" next to the code.'};
  else {
    const types = known(d.types).filter(t => !except.includes(t));
    if (!types.length) return {question: d.reply || 'Which test types should I run?'};
    return {project, select: {mode: 'types', types}, input: goalInput(d, types), ...place(d)};
  }
  return {project, select, input: {}, ...(except.length ? {except} : {}), ...place(d)};
}
const place = (d: ChatDecision) => ({...(d.environment ? {environment: d.environment} : {}), ...(d.target ? {target: d.target} : {})});
const goalInput = (d: ChatDecision, types: string[]): TestRunRequest['input'] => d.goal?.trim() && types.includes('exploratory') ? {exploratory: {goal: d.goal.trim()}} : {};

/** What the coordinator hands to a worker, which owns the sign-in of the model. */
export type ChatQuestion = {id: string; model: string; prompt: string; schema: typeof CHAT_ANSWER_SCHEMA; access: {dataClass: 0 | 1; class1Subscription: string[]}};
export type ChatLink = {kind: 'run' | 'bug'; id: string; label: string};
/** `proposal`: a plan to look at and start. `runId`: a test run this message is about. `links`: the real jobs and bugs behind the text. */
export type ChatData = {proposal?: TestRunRequest; runId?: string; links?: ChatLink[]; by?: 'model' | 'keywords'; action?: ChatDecision['action']};
export type ChatMessage = {id: string; role: 'user' | 'assistant'; text: string; data: ChatData; createdAt: string};
export type ChatView = {conversation: string | null; messages: ChatMessage[]};
