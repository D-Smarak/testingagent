import type {Assertion} from '../../../contracts/src/index.ts';
import type {FlowStep} from './flow.ts';

/** Defect classes a flow step can observe. A class is "checked" only when its step actually ran. */
export function stepChecks(step: FlowStep): string[] {
  if ('tapOn' in step || 'assertVisible' in step) return ['control-visibility', 'keyboard-occlusion'];
  if ('assertNotVisible' in step) return ['control-visibility'];
  if ('assertKeyboard' in step) return [step.assertKeyboard === 'visible' ? 'keyboard-not-shown' : 'keyboard-not-dismissed'];
  if ('hideKeyboard' in step) return ['keyboard-not-dismissed'];
  if ('scroll' in step) return ['scroll-did-not-move'];
  if ('openLink' in step) return ['app-link-not-opened'];
  return [];
}

/**
 * Passing step assertions, so a later clean run can close an incident. Emitted only when every step of the flow ran
 * (a flow that stopped early never checked its later controls, and a pass from an earlier step must not close an
 * incident a later step opened), and only for classes that were checked and did not fail anywhere in this run.
 */
export function stepPassAssertions(opts: {location: string; deviceProfile: string; completed: boolean; checked: Iterable<string>; failed: Iterable<string>}): Assertion[] {
  if (!opts.completed) return [];
  const failed = new Set(opts.failed);
  return [...new Set(opts.checked)].filter(defectClass => !failed.has(defectClass)).sort()
    .map(defectClass => ({probe: {surface: 'android' as const, location: opts.location, deviceProfile: opts.deviceProfile, defectClass}, status: 'passed' as const}));
}

/** `TA_ROUTE <pattern>` lines from the app's own log, de-duplicated in first-seen order. */
export function routesFromLog(log: string): string[] {
  const seen = new Set<string>();
  for (const match of log.matchAll(/\bTA_ROUTE (\S{1,200})/g)) seen.add(match[1]);
  return [...seen];
}
