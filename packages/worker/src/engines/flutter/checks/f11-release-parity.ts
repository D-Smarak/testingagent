/**
 * Family 11 — release parity (X4.3 contract): the same quarantined journeys replayed on a build with the in-app
 * bridge and on a release build without it (through the black-box driver). Outcomes must agree.
 * Plants: a crash only in release; a journey that passes with the bridge and fails without it.
 * Decoys: a journey that uses a bridge-only step (direct route jump) — not comparable; a journey blocked on either
 * side (lane/device problem, not app behaviour); a black-box final route that is unknown (`null`).
 *
 * Running the comparator on a real release build is device-side work (Tier D); this file is the pure contract.
 */
import type {CheckFinding} from '../explore-driver.ts';
import {dedupe, finding, type CheckFamily} from './common.ts';

export const RELEASE_PARITY = 'release-parity';

export type JourneyOutcome = 'passed' | 'failed' | 'crashed' | 'blocked';
export type JourneyResult = {
  journeyId: string;
  outcome: JourneyOutcome;
  /** Final route when the driver knows it (black box: usually null). */
  finalRoute?: string | null;
  /** Crash or failure signature (already redacted). */
  signature?: string;
  /** The journey contains steps only the bridge can perform (route jump, semantic tap by key). */
  bridgeOnly?: boolean;
};
export type JourneyRun = {build: {id: string; bridge: boolean}; journeys: JourneyResult[]};

export type ParityReport = {
  compared: number;
  agreed: number;
  findings: CheckFinding[];
  /** Journeys that could not be compared, with the reason. Never counted as agreement. */
  inconclusive: {journeyId: string; reason: 'missing-on-one-side' | 'blocked' | 'bridge-only-steps'}[];
};

const SEVERITY: Record<string, CheckFinding['severity']> = {crashed: 'critical', failed: 'high'};
const BADNESS: Record<JourneyOutcome, number> = {passed: 0, failed: 1, crashed: 2, blocked: -1};

/** Compare journey outcomes between a bridge build run and a black-box (release, no bridge) run. Pure. */
export function releaseParity(bridgeRun: JourneyRun, blackBoxRun: JourneyRun): ParityReport {
  if (!bridgeRun.build.bridge || blackBoxRun.build.bridge) throw Error('releaseParity needs (bridge build run, no-bridge build run)');
  const other = new Map(blackBoxRun.journeys.map(j => [j.journeyId, j]));
  const report: ParityReport = {compared: 0, agreed: 0, findings: [], inconclusive: []};
  const ids = [...new Set([...bridgeRun.journeys.map(j => j.journeyId), ...blackBoxRun.journeys.map(j => j.journeyId)])].sort();
  const mine = new Map(bridgeRun.journeys.map(j => [j.journeyId, j]));
  for (const id of ids) {
    const a = mine.get(id), b = other.get(id);
    if (!a || !b) { report.inconclusive.push({journeyId: id, reason: 'missing-on-one-side'}); continue; }
    if (a.bridgeOnly || b.bridgeOnly) { report.inconclusive.push({journeyId: id, reason: 'bridge-only-steps'}); continue; }
    if (a.outcome === 'blocked' || b.outcome === 'blocked') { report.inconclusive.push({journeyId: id, reason: 'blocked'}); continue; }
    report.compared++;
    if (a.outcome !== b.outcome) {
      // The worse side (crashed > failed > passed) names the defect; release-only is the usual one.
      const releaseWorse = BADNESS[b.outcome] > BADNESS[a.outcome];
      const worse = releaseWorse ? b : a;
      const where = releaseWorse ? 'release-only' : 'bridge-only';
      report.findings.push(finding(RELEASE_PARITY, `${worse.outcome}-${where}`, SEVERITY[worse.outcome] ?? 'high',
        `Journey ${id} ${worse.outcome} ${releaseWorse ? 'only in the release build' : 'only with the bridge'} (bridge build ${bridgeRun.build.id}: ${a.outcome}; release ${blackBoxRun.build.id}: ${b.outcome})${worse.signature ? `: ${worse.signature.slice(0, 120)}` : ''}`,
        a.finalRoute ?? null, 0, `${id} ${worse.signature ?? ''}`));
      continue;
    }
    if (a.outcome === 'passed' && a.finalRoute && b.finalRoute && a.finalRoute !== b.finalRoute) {
      report.findings.push(finding(RELEASE_PARITY, 'end-route-differs', 'medium', `Journey ${id} ends on ${a.finalRoute} with the bridge and on ${b.finalRoute} in release`, a.finalRoute, 0, id));
      continue;
    }
    report.agreed++;
  }
  report.findings = dedupe(report.findings);
  return report;
}

export const releaseParityFamily: CheckFamily<{bridgeRun: JourneyRun; blackBoxRun: JourneyRun}> = {
  n: 11, family: RELEASE_PARITY, title: 'Release parity',
  analyze: ({bridgeRun, blackBoxRun}) => releaseParity(bridgeRun, blackBoxRun).findings,
  createCheck: () => ({family: RELEASE_PARITY}),
};
