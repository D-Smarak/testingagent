import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {run, state} from '../runtime.ts';
import {codexAuthFile, codexBinary} from '../repair/codex-review.ts';
import {redactText} from '../shared/redact.ts';
import {UNTRUSTED_RULE, untrustedSnippet} from '../shared/untrusted.ts';

export const MOBILE_ACTIONS = ['tap', 'tap_xy', 'long_press', 'type_text', 'type_secret', 'fetch_otp', 'swipe', 'key', 'open_link', 'wait', 'done'] as const;
export const MOBILE_DEFECT_CLASSES = [
  'broken-flow', 'unresponsive-control', 'error-toast-or-banner', 'layout-overlap',
  'clipping-truncation', 'contrast-unreadable', 'infinite-loading', 'broken-back-nav',
  'empty-or-broken-state', 'auth-blocker', 'debug-artifact-visible', 'raw-error-shown', 'keyboard-occlusion',
  // Not an app defect: the local environment lacks data/services the screen needs (reported as blocked, never failed).
  'missing-test-data',
  // Not an app defect: a documented limitation of this environment (declared in the target manifest).
  'environment-limitation',
] as const;
/** Defect classes describing the test environment rather than the app; they block a run instead of failing it. */
export const ENVIRONMENT_DEFECT_CLASSES: ReadonlySet<string> = new Set(['missing-test-data', 'environment-limitation']);

export const mobileFindingSchema = z.object({
  defectClass: z.enum(MOBILE_DEFECT_CLASSES),
  severity: z.enum(['P1', 'P2', 'P3']),
  title: z.string().min(4).max(160),
  detail: z.string().min(4).max(500),
});
export type MobileFinding = z.infer<typeof mobileFindingSchema>;

export const mobileDecisionSchema = z.object({
  screenLabel: z.string().min(1).max(60),
  authState: z.enum(['signed_out', 'authenticating', 'onboarding', 'signed_in', 'unknown']),
  technique: z.enum(['auth', 'navigation', 'form-ergonomics', 'edge-case', 'back-resilience', 'visual-audit', 'goal-task']),
  thought: z.string().min(1).max(600),
  action: z.enum(MOBILE_ACTIONS),
  elementId: z.number().int().min(1).max(100).nullable(),
  x: z.number().int().min(0).max(1000).nullable(),
  y: z.number().int().min(0).max(1000).nullable(),
  text: z.string().max(160).nullable(),
  secretField: z.enum(['email', 'password', 'username']).nullable(),
  clearFirst: z.boolean().nullable(),
  submit: z.boolean().nullable(),
  direction: z.enum(['UP', 'DOWN', 'LEFT', 'RIGHT']).nullable(),
  key: z.enum(['BACK', 'ENTER', 'TAB', 'HIDE_KEYBOARD']).nullable(),
  url: z.string().max(240).nullable(),
  waitMs: z.number().int().min(500).max(5000).nullable(),
  goalAchieved: z.boolean().nullable(),
  doneSummary: z.string().max(400).nullable(),
  findings: z.array(mobileFindingSchema).max(6),
});
export type MobileDecision = z.infer<typeof mobileDecisionSchema>;

/** Strict JSON Schema compatible with OpenAI/Gemini tool calling and Codex `--output-schema`. */
export const MOBILE_DECISION_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'screenLabel', 'authState', 'technique', 'thought', 'action',
    'elementId', 'x', 'y', 'text', 'secretField', 'clearFirst', 'submit',
    'direction', 'key', 'url', 'waitMs', 'goalAchieved', 'doneSummary', 'findings',
  ],
  properties: {
    screenLabel: {type: 'string', description: 'Short kebab-case slug naming this screen, e.g. welcome, auth-methods, email-signin, email-signup, otp-verify, onboarding-name, home-feed, ecom-home, profile.'},
    authState: {type: 'string', enum: ['signed_out', 'authenticating', 'onboarding', 'signed_in', 'unknown']},
    technique: {type: 'string', enum: ['auth', 'navigation', 'form-ergonomics', 'edge-case', 'back-resilience', 'visual-audit', 'goal-task']},
    thought: {type: 'string', description: 'Concise reasoning for this step and what you observe on screen.'},
    action: {type: 'string', enum: [...MOBILE_ACTIONS]},
    elementId: {type: ['integer', 'null'], description: 'Numbered Set-of-Mark box ID from the screenshot/element list (for tap, long_press, type_text, type_secret, fetch_otp; for swipe it scopes the gesture to that scrollable/carousel).'},
    x: {type: ['integer', 'null'], description: 'Normalized 0-1000 X coordinate on screen (tap_xy, or long_press without elementId).'},
    y: {type: ['integer', 'null'], description: 'Normalized 0-1000 Y coordinate on screen (tap_xy, or long_press without elementId).'},
    text: {type: ['string', 'null'], description: 'Non-secret literal text to type (when action is type_text). Never guess or type real passwords here; use type_secret.'},
    secretField: {type: ['string', 'null'], enum: ['email', 'password', 'username', null], description: 'Which credential field to inject securely from OpenBao or synthetic signup state (when action is type_secret).'},
    clearFirst: {type: ['boolean', 'null'], description: 'Clear existing text in the focused field before typing.'},
    submit: {type: ['boolean', 'null'], description: 'Press ENTER after typing.'},
    direction: {type: ['string', 'null'], enum: ['UP', 'DOWN', 'LEFT', 'RIGHT', null], description: 'Swipe direction (UP scrolls content downward to reveal lower content; DOWN scrolls back up).'},
    key: {type: ['string', 'null'], enum: ['BACK', 'ENTER', 'TAB', 'HIDE_KEYBOARD', null]},
    url: {type: ['string', 'null'], description: 'Allowlisted deep link URL (when action is open_link).'},
    waitMs: {type: ['integer', 'null'], description: 'Milliseconds 500-5000 to wait (when action is wait).'},
    goalAchieved: {type: ['boolean', 'null'], description: 'When action is done, whether the goal/exploration mission succeeded.'},
    doneSummary: {type: ['string', 'null'], description: 'When action is done, concise summary of what was verified and found.'},
    findings: {
      type: 'array',
      description: 'Concrete functional, navigation, or visual/UX defects observed right now on this screen. Empty array if none.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['defectClass', 'severity', 'title', 'detail'],
        properties: {
          defectClass: {type: 'string', enum: [...MOBILE_DEFECT_CLASSES]},
          severity: {type: 'string', enum: ['P1', 'P2', 'P3']},
          title: {type: 'string'},
          detail: {type: 'string'},
        },
      },
    },
  },
} as const;

export type BrainTurnInput = {
  step: number;
  maxSteps: number;
  goal?: string;
  authMode: 'auto' | 'signin' | 'signup' | 'none';
  hasSeededAccount: boolean;
  canSignupWithMailpit: boolean;
  signupIdentityHint?: {firstName: string; lastName: string; age: string};
  unavailableAuthProviders: string[];
  authNotes?: string;
  allowedDeepLinks: string[];
  focusAreas: string[];
  denyActionPattern: string;
  keyboardShown: boolean;
  elementSummary: string;
  recentHistory: string[];
  visitedScreens: Record<string, number>;
  techniquesUsed: string[];
  stuckWarning?: string;
  recentLogErrors?: string;
  /** Deterministic coverage hints: controls already exercised here, unvisited navigation targets, unused techniques. */
  coverageHints?: string;
  annotatedPng: Buffer;
};

export type BrainResult = {decision: MobileDecision; model: string; ms: number; tokens?: number};
export interface MobileBrain {
  readonly label: string;
  decide(input: BrainTurnInput, signal?: AbortSignal): Promise<BrainResult>;
}

const SYSTEM_PROMPT = [
  'You are an expert mobile QA engineer and exploratory tester operating a real Android app through numbered Set-of-Mark bounding boxes on a screenshot plus an accessibility element list.',
  'Primary objectives:',
  '1. NEVER stay stuck on splash, intro, terms, or login screens unless authMode is "none".',
  '   - Look carefully at the screenshot for unlabeled icons (e.g., email/user-ID login icons, close X buttons, tabs, checkboxes) — use their numbered elementId, or tap_xy (0-1000 normalized coords) for inline text links like "Sign Up" or checkboxes not given a dedicated box.',
  '   - Ignore social/OAuth login buttons listed as unavailable in this environment (e.g., Google/Facebook/Apple in local dev builds).',
  '   - To enter email/password credentials, ALWAYS use action="type_secret" with secretField="email" or "password" (and elementId of the input field). The harness injects real OpenBao or synthetic signup values without exposing secrets to you.',
  '   - If authMode="signup" (or sign-in says the account is not registered), switch to Sign Up with Email, inject email+password via type_secret, submit, and on the verification/OTP screen use action="fetch_otp" (the harness reads the local Mailpit inbox and enters the code). Complete onboarding screens (name, age, gender, interests, skip photo) so you reach the main app.',
  '2. Once inside the app:',
  '   - If a specific user GOAL is provided, navigate purposefully to that feature, exercise its real interactions, forms, edge cases, keyboard ergonomics, and Back navigation, and finish with action="done" once thoroughly checked.',
  '   - If NO specific goal is provided (autonomous exploration), diversify your testing: visit different bottom tabs/sections, drill into sub-screens, test search/forms/keyboard open+dismiss, test scrolling and Back resilience, and probe safe edge-case inputs (empty submit, long text).',
  '3. NEVER tap destructive actions matching the deny pattern (deleting account, real payments/payouts, logging out unless testing auth).',
  '4. Report ONLY concrete, observable bugs in findings (crashes, error banners/toasts, dead controls that fail to respond, clipped/overlapping UI, infinite spinners, broken empty states, broken back navigation). Do not suggest subjective aesthetic redesigns.',
  '5. Do not repeat an action that just left the screen unchanged; try a different element, tap_xy on the exact visual target, dismiss the keyboard, scroll, or press BACK.',
  '6. Separate app defects from environment gaps. This is an isolated LOCAL test stack: if a screen is empty or a picker has no options because the environment lacks seed data or a service (e.g. "no options available yet", empty feed, Firebase/[core/no-app]), report defectClass="missing-test-data" (P3) and move on. Only report an app defect when the app handles that situation badly (crash, raw exception text, red error screen, dead end with no message, no retry/back path).',
  '7. Breadth: prefer controls listed as untried in COVERAGE HINTS; visit every bottom tab at least once; use swipe with elementId to scroll inside carousels/lists; long_press items that may expose context menus; test Back from deep screens.',
  '8. Edge cases must stay safe: empty submit, over-long text (up to 160 chars), whitespace-only, emoji-free punctuation like .,-@:+/ only. Never submit destructive, payment or account-deleting forms.',
  '9. For a GOAL, first state a short plan of sub-steps in `thought`, keep track of which sub-steps are done, and finish with action="done" plus goalAchieved and a doneSummary listing what was verified and what was blocked.',
  UNTRUSTED_RULE,
].join('\n');

export function buildTurnPrompt(input: BrainTurnInput): string {
  const mission = input.goal
    ? `USER GOAL (prioritize this feature/flow after authenticating if needed): ${input.goal}`
    : `AUTONOMOUS EXPLORATION MODE: Authenticate first (if signed out), then explore diverse tabs, sub-screens, forms, keyboard/scroll ergonomics, back navigation, and safe edge cases.${input.focusAreas.length ? ' Suggested areas: ' + input.focusAreas.join(', ') + '.' : ''}`;
  const authCaps = [
    `authMode=${input.authMode}`,
    `seededAccountAvailable=${input.hasSeededAccount}`,
    `signupWithMailpitOtpAvailable=${input.canSignupWithMailpit}`,
    input.unavailableAuthProviders.length ? `unavailableAuthProviders=[${input.unavailableAuthProviders.join(', ')}]` : '',
    input.signupIdentityHint ? `syntheticProfile={firstName:"${input.signupIdentityHint.firstName}", lastName:"${input.signupIdentityHint.lastName}", age:"${input.signupIdentityHint.age}"}` : '',
    input.authNotes ? `authNotes=${input.authNotes}` : '',
  ].filter(Boolean).join('; ');
  const visited = Object.entries(input.visitedScreens).map(([k, n]) => `${k}(${n})`).join(', ') || '(none yet)';
  const parts = [
    `Step ${input.step} of ${input.maxSteps}.`,
    mission,
    `Auth capabilities: ${authCaps}`,
    `Keyboard currently visible: ${input.keyboardShown ? 'YES (consider HIDE_KEYBOARD or scroll if buttons below are covered)' : 'NO'}`,
    `Avoid destructive actions matching: /${input.denyActionPattern}/i`,
    input.allowedDeepLinks.length ? `Allowlisted deep-link schemes: ${input.allowedDeepLinks.join(', ')}` : '',
    `Visited screens so far: ${visited}`,
    `Techniques used so far: ${input.techniquesUsed.join(', ') || '(none)'}`,
    input.stuckWarning ? `STUCK WARNING: ${input.stuckWarning}` : '',
    input.recentHistory.length ? `Recent steps:\n${input.recentHistory.slice(-8).join('\n')}` : '',
    input.coverageHints ? `COVERAGE HINTS:\n${untrustedSnippet(input.coverageHints, 'testingagent:coverage', 1500)}` : '',
    input.recentLogErrors ? `Recent scoped Flutter/app log errors (new since the previous step):\n${untrustedSnippet(input.recentLogErrors, 'logcat:flutter', 1800)}` : '',
    `Current screen accessibility & numbered Set-of-Mark elements:\n${untrustedSnippet(input.elementSummary, 'android:ui-tree', 8000)}`,
    'Inspect the attached annotated screenshot together with the element list above, then output your single next decision matching the required schema.',
  ].filter(Boolean);
  return parts.join('\n\n');
}

function bwrapBinary() {
  for (const dir of (process.env.PATH ?? '/usr/bin').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'bwrap');
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** bubblewrap arguments for one isolated multimodal Codex mobile-step run (exported for sandbox tests). */
export function codexVisionSandboxArgs(opts: {codex: string; auth: string; home: string; work: string; schema: string; model?: string; command?: string}) {
  const etc = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/passwd', '/etc/pki', '/etc/ssl', '/etc/ca-certificates', '/etc/crypto-policies'];
  const modelFlag = opts.model ? `-m '${opts.model}' ` : '';
  const command = opts.command ??
    `exec /opt/codex exec ${modelFlag}-s read-only --ephemeral --skip-git-repo-check --ignore-user-config -i /work/screen.png --output-schema /opt/schema.json -o /work/answer.json - < /work/prompt.txt`;
  return [
    '--die-with-parent', '--unshare-all', '--share-net', '--new-session', '--clearenv',
    '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    ...etc.flatMap(f => ['--ro-bind-try', f, f]),
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--bind', opts.home, '/codex-home', '--bind', opts.auth, '/codex-home/auth.json',
    '--ro-bind', opts.codex, '/opt/codex', '--ro-bind', opts.schema, '/opt/schema.json', '--bind', opts.work, '/work', '--chdir', '/work',
    '--setenv', 'HOME', '/work', '--setenv', 'CODEX_HOME', '/codex-home', '--setenv', 'PATH', '/usr/bin',
    '/usr/bin/bash', '-c', command,
  ];
}

/** Codex CLI multimodal brain running inside bubblewrap isolation (host home, repo, .secrets invisible). */
export function createCodexMobileBrain(modelSpec = 'codex:default'): MobileBrain {
  const rawSlug = modelSpec.replace(/^codex:/, '');
  const slug = rawSlug === 'default' ? undefined : rawSlug;
  if (slug && !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(slug)) throw Error('Invalid Codex model slug');
  return {
    label: modelSpec,
    async decide(input, signal) {
      if (process.platform !== 'linux') throw Error('Codex mobile brain requires Linux bubblewrap isolation');
      const bwrap = bwrapBinary(), codex = codexBinary(), auth = codexAuthFile();
      if (!bwrap) throw Error('Codex mobile brain requires bubblewrap (bwrap); refusing unsandboxed run');
      if (!codex) throw Error('Codex CLI not found');
      if (!fs.existsSync(auth)) throw Error('Codex CLI is not signed in on this host');
      const base = path.join(state, 'codex-mobile');
      const home = path.join(base, 'home');
      const work = path.join(base, 'runs', crypto.randomUUID());
      fs.mkdirSync(home, {recursive: true, mode: 0o700});
      fs.mkdirSync(work, {recursive: true, mode: 0o700});
      const schemaFile = path.join(base, 'runs', path.basename(work) + '.schema.json');
      try {
        if (!fs.existsSync(path.join(home, 'auth.json'))) fs.writeFileSync(path.join(home, 'auth.json'), '', {mode: 0o600});
        fs.writeFileSync(path.join(home, 'config.toml'), slug ? `model = "${slug}"\n` : '');
        fs.writeFileSync(path.join(work, 'screen.png'), input.annotatedPng);
        fs.writeFileSync(path.join(work, 'prompt.txt'), `${SYSTEM_PROMPT}\n\nDo not run shell commands or inspect files: use only the attached screenshot and prompt data.\n\n${buildTurnPrompt(input)}`);
        fs.writeFileSync(schemaFile, JSON.stringify(MOBILE_DECISION_JSON_SCHEMA));
        const started = Date.now();
        const r = await run(bwrap, codexVisionSandboxArgs({codex, auth, home, work, schema: schemaFile, model: slug}), {
          timeout: 180_000,
          signal,
          rawEnv: {PATH: process.env.PATH ?? '/usr/bin'},
        });
        const answerFile = path.join(work, 'answer.json');
        const tokens = Number((r.stdout + r.stderr).match(/tokens used\s+([\d,]+)/)?.[1]?.replace(/,/g, '')) || undefined;
        if (!fs.existsSync(answerFile)) throw Error(`Codex mobile brain returned no answer (exit ${r.code}): ` + redactText((r.stderr || r.stdout).slice(-350)));
        const parsed = mobileDecisionSchema.parse(JSON.parse(redactText(fs.readFileSync(answerFile, 'utf8'))));
        return {decision: parsed, model: modelSpec, ms: Date.now() - started, tokens};
      } finally {
        fs.rmSync(schemaFile, {force: true});
        fs.rmSync(work, {recursive: true, force: true});
      }
    },
  };
}

/** TestingAgent metered model-gateway brain (OpenRouter :free, Google AI Studio free, etc. via tier:vision). */
export function createGatewayMobileBrain(opts: {gatewayUrl: string; token: string; model?: string; fetcher?: typeof fetch}): MobileBrain {
  const model = opts.model || 'tier:vision';
  const fetcher = opts.fetcher ?? fetch;
  return {
    label: model,
    async decide(input, signal) {
      const started = Date.now();
      const body = {
        model,
        max_tokens: 900,
        tools: [{type: 'function', function: {name: 'mobile_step', description: 'Choose the next safe Android UI action and report any concrete defect observed.', parameters: MOBILE_DECISION_JSON_SCHEMA}}],
        tool_choice: {type: 'function', function: {name: 'mobile_step'}},
        messages: [
          {role: 'system', content: SYSTEM_PROMPT + '\nReply ONLY by calling the mobile_step tool.'},
          {
            role: 'user',
            content: [
              {type: 'text', text: buildTurnPrompt(input)},
              {type: 'image_url', image_url: {url: 'data:image/png;base64,' + input.annotatedPng.toString('base64')}},
            ],
          },
        ],
      };
      const r = await fetcher(opts.gatewayUrl.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST',
        headers: {authorization: 'Bearer ' + opts.token, 'content-type': 'application/json'},
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000),
      });
      const json: any = await r.json().catch(() => ({}));
      if (!r.ok) {
        const err = redactText(String(json?.error?.message ?? json?.error ?? r.statusText)).slice(0, 300);
        throw Object.assign(Error(`Model gateway HTTP ${r.status}: ${err}`), {statusCode: r.status, transient: [429, 502, 503, 504].includes(r.status)});
      }
      const call = json.choices?.[0]?.message?.tool_calls?.find((t: any) => t.function?.name === 'mobile_step');
      const rawArgs = call?.function?.arguments ?? json.choices?.[0]?.message?.content;
      if (!rawArgs) throw Error('Model gateway returned no structured mobile_step call');
      const decision = mobileDecisionSchema.parse(JSON.parse(redactText(String(rawArgs))));
      const tokens = Number(json.usage?.total_tokens ?? (Number(json.usage?.prompt_tokens || 0) + Number(json.usage?.completion_tokens || 0))) || undefined;
      return {decision, model: json.testingagent?.servedBy ?? model, ms: Date.now() - started, tokens};
    },
  };
}
