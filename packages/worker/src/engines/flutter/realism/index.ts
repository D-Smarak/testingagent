/** W10 X6.3 / X6.5 — realism catalogue, safety gate, runner and levels. */
export * from './types.ts';
export * from './invariants.ts';
export {REALISM_CASES, realismCase, catalogueSummary, LONG_IDLE_MS} from './cases.ts';
export {realismCasesFor, realismRefusal, compileSteps, capabilitiesOf, type RealismSelection, type RealismRefusal} from './gate.ts';
export {runRealismCase, runRealismCases, redactEvidence, type RealismRunResult, type RealismRunStatus} from './runner.ts';
export {realismLevel, casesForLevel, REALISM_LEVELS, LEVEL_RULES, type RealismConfig, type RealismLevel, type RealismLevelReport} from './levels.ts';
