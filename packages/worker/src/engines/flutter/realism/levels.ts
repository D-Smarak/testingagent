/**
 * W10 X6.5 — realism levels.
 *
 * - RL1 fixed timing: exact centres, no think time (`fast` mode; the `m9-baseline` behaviour).
 * - RL2 motor model: `human` mode — Fitts pointing, tap offset and miss-taps, reading time, per-key typing with
 *   typos, minimum-jerk swipes, hesitation.
 * - RL3 interruption and impatience cases: RL2 plus ≥ 4 interruption and ≥ 2 impatience cases enabled.
 * - RL4 environment, session and two-device cases: RL3 plus ≥ 3 environment, ≥ 2 session and ≥ 1 two-device cases.
 * - RL5 calibrated: RL4 plus a fit to ≥ 3 recorded sessions whose simulated and recorded distributions agree on
 *   ≥ 5 of the 6 features (bar H5).
 *
 * Only cases that are `implemented` (or `partial`, for the part that runs) count, and, when a device is given, only
 * cases the safety gate allows on it.
 */
import type {HumanMode} from '../explore-driver.ts';
import {HUMAN_PERSONA_NAMES} from '../explore-human.ts';
import {REALISM_CASES} from './cases.ts';
import {realismRefusal} from './gate.ts';
import type {RealismDevice, RealismGroup} from './types.ts';

export const REALISM_LEVELS = ['RL1', 'RL2', 'RL3', 'RL4', 'RL5'] as const;
export type RealismLevel = typeof REALISM_LEVELS[number];

export const LEVEL_RULES = Object.freeze({
  RL3: Object.freeze({interruption: 4, impatience: 2}),
  RL4: Object.freeze({environment: 3, session: 2, 'two-device': 1}),
  RL5: Object.freeze({recordings: 3, agreeing: 5}),
});

export type RealismConfig = {
  human: {mode: HumanMode; persona?: string};
  /** Enabled case ids (`RC01` …). */
  cases?: readonly string[];
  /** X6.4 calibration result. */
  calibration?: {recordings: number; agreeing: number; compared: number};
};

export type RealismLevelReport = {
  level: RealismLevel;
  features: {fixedTiming: boolean; motorModel: boolean; persona: string | null; calibrated: boolean};
  /** Counted cases per group. */
  casesOn: Record<RealismGroup, string[]>;
  /** Enabled cases that do not count, with the reason. */
  ignored: {id: string; reason: string}[];
  /** What the next level still needs (absent at RL5). */
  next?: {level: RealismLevel; needs: string[]};
};

export function realismLevel(config: RealismConfig, device?: RealismDevice): RealismLevelReport {
  const casesOn: Record<RealismGroup, string[]> = {interruption: [], impatience: [], input: [], environment: [], session: [], 'two-device': []};
  const ignored: {id: string; reason: string}[] = [];
  for (const id of new Set(config.cases ?? [])) {
    const c = REALISM_CASES.find((x) => x.id === id);
    if (!c) { ignored.push({id, reason: 'unknown case'}); continue; }
    if (c.status === 'blocked') { ignored.push({id, reason: `blocked: ${c.blockedBy ?? ''}`.trim()}); continue; }
    const refusal = device ? realismRefusal(c, device) : undefined;
    if (refusal) { ignored.push({id, reason: refusal}); continue; }
    casesOn[c.group].push(id);
  }
  for (const g of Object.keys(casesOn) as RealismGroup[]) casesOn[g].sort();

  const human = config.human.mode === 'human';
  const persona = human ? (config.human.persona ?? 'careful') : null;
  if (persona && !(HUMAN_PERSONA_NAMES as readonly string[]).includes(persona)) ignored.push({id: `persona:${persona}`, reason: 'unknown persona'});
  const motor = human && (!persona || (HUMAN_PERSONA_NAMES as readonly string[]).includes(persona));

  const need = (rules: Record<string, number>) => Object.entries(rules)
    .filter(([g, n]) => casesOn[g as RealismGroup].length < n)
    .map(([g, n]) => `${n - casesOn[g as RealismGroup].length} more ${g} case(s)`);
  const rl3 = need(LEVEL_RULES.RL3), rl4 = need(LEVEL_RULES.RL4);
  const cal = config.calibration;
  const rl5: string[] = [];
  if (!cal || cal.recordings < LEVEL_RULES.RL5.recordings) rl5.push(`${LEVEL_RULES.RL5.recordings - (cal?.recordings ?? 0)} more recorded session(s)`);
  if (!cal || cal.agreeing < LEVEL_RULES.RL5.agreeing) rl5.push(`${LEVEL_RULES.RL5.agreeing - (cal?.agreeing ?? 0)} more agreeing feature(s) of 6`);

  let level: RealismLevel = 'RL1';
  let next: RealismLevelReport['next'] = {level: 'RL2', needs: ['human mode with a known persona']};
  if (motor) {
    level = 'RL2'; next = {level: 'RL3', needs: rl3};
    if (!rl3.length) {
      level = 'RL3'; next = {level: 'RL4', needs: rl4};
      if (!rl4.length) {
        level = 'RL4'; next = {level: 'RL5', needs: rl5};
        if (!rl5.length) { level = 'RL5'; next = undefined; }
      }
    }
  }
  return {
    level,
    features: {fixedTiming: !human, motorModel: motor, persona, calibrated: level === 'RL5'},
    casesOn, ignored, ...(next ? {next} : {}),
  };
}

/** The smallest configuration that reaches a level on a device (for campaign planning and the H4 report). */
export function casesForLevel(level: RealismLevel, device?: RealismDevice): string[] {
  const groups: Record<RealismGroup, number> = {interruption: 0, impatience: 0, input: 0, environment: 0, session: 0, 'two-device': 0};
  const idx = REALISM_LEVELS.indexOf(level);
  if (idx >= 2) Object.assign(groups, LEVEL_RULES.RL3);
  if (idx >= 3) Object.assign(groups, LEVEL_RULES.RL4);
  const out: string[] = [];
  for (const c of REALISM_CASES) {
    if (c.status === 'blocked' || (device && realismRefusal(c, device))) continue;
    if (groups[c.group] > 0) { out.push(c.id); groups[c.group]--; }
  }
  return out;
}
