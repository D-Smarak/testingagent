import type {EngineResult} from '../../../contracts/src/index.ts';
import type {EngineContext} from './types.ts';
import {browser} from './playwright.ts';
import {maestro} from './maestro.ts';
import {artemis} from './artemis.ts';
import {command} from './command.ts';
import {install} from './install.ts';
import {repair} from '../repair/index.ts';
import {web} from './web/index.ts';
import {apiContract} from './api/contract.ts';
import {apiAuthz} from './api/authz.ts';
import {apiCoverage} from './api/coverage.ts';
import {apiOracles} from './api/oracles.ts';
import {apiFuzz} from './api/fuzz.ts';
import {apiRace} from './api/race.ts';
import {apiScenario} from './api/scenario.ts';
import {apiLoad} from './api/load.ts';
import {apiFaults} from './api/faults.ts';
import {apiSecurity} from './api/security/index.ts';
import {operationsEngine} from './operations/index.ts';
import {webCompare} from './web/compare.ts';
import {infraSecurity} from './api/infra.ts';
import {wsAuth} from './api/ws.ts';
import {wsScenario} from './api/ws-scenario.ts';
import {repoSecrets, imageScan} from './security/scans.ts';
import {flutterTest} from './flutter/matrix.ts';
import {flutterJourneys} from './flutter/journeys.ts';
import {flutterBuild} from './flutter/build.ts';
import {mobileFlow} from './flutter/mobile.ts';
import {mobileExplore} from './flutter/explore.ts';
import {androidProfile} from './flutter/profile.ts';
import {staticAnalysis} from './static/index.ts';
import {diagnose} from './diagnose/index.ts';
import {investigate} from './investigate/index.ts';
import {uxReview} from './ux-review/index.ts';
import {promptTune} from './tune/index.ts';
import {apkAudit} from './apk/index.ts';
import {apkImport} from './flutter/apk-import.ts';
import {sessionEngine} from '../sessions/manager.ts';
import {reproGate} from './repro-gate.ts';
import {mobileScenario} from './scenario/index.ts';
import {logCorrelate} from './logs/correlate.ts';
import {iosExplore} from '../ios/explore-engine.ts';

import {admitJob, registerEngines, type EngineFn} from './registry.ts';

export type {EngineFn} from './registry.ts';
export {admitJob} from './registry.ts';

const m = (name: string, policyClass: string, targetKinds: string[], summary: string, defaults: {timeoutMinutes: number; memoryMiB: number}, requires: Record<string, boolean> = {}) =>
  ({name, policyClass, targetKinds, summary, defaults, requires});

/** Every engine this worker implements, with its manifest. Policy classes must match ENGINE_POLICY exactly. */
export const ENGINES = registerEngines([
  [m('playwright', 'observe', ['legacy'], 'Phase 1 Playwright smoke and registered browser checks', {timeoutMinutes: 10, memoryMiB: 768}), browser],
  [m('maestro', 'device', ['legacy'], 'Phase 1 Maestro flows on the authorized pilot package', {timeoutMinutes: 15, memoryMiB: 512}, {device: true}), maestro],
  [m('artemis', 'device', ['legacy'], 'Artemis observation-only Android exploration', {timeoutMinutes: 20, memoryMiB: 768}, {device: true, modelGateway: true}), artemis],
  [m('repair', 'source', ['legacy', 'project'], 'Pi source repair in an isolated worktree with independent verification', {timeoutMinutes: 30, memoryMiB: 1024}, {modelGateway: true, containerEngine: true}), repair],
  [m('command', 'source', ['legacy'], 'Registered check command in the restricted container', {timeoutMinutes: 10, memoryMiB: 768}, {containerEngine: true}), command],
  [m('install', 'device', ['legacy'], 'Install the authorized pilot APK through the device broker', {timeoutMinutes: 5, memoryMiB: 256}, {device: true}), install],
  [m('web', 'observe', ['web'], 'Route x viewport matrix, quality checks and bounded explorer', {timeoutMinutes: 30, memoryMiB: 1024}), web as EngineFn],
  [m('api-contract', 'observe', ['api'], 'Live schema vs client call sites and committed specs', {timeoutMinutes: 10, memoryMiB: 512}), apiContract as EngineFn],
  [m('api-authz', 'mutating', ['api'], 'Four-role authentication/authorization matrix and IDOR probes', {timeoutMinutes: 20, memoryMiB: 512}), apiAuthz as EngineFn],
  [m('api-coverage', 'mutating', ['api'], 'Full-catalog live OpenAPI operation sweep across primary and service schemas', {timeoutMinutes: 25, memoryMiB: 512}), apiCoverage as EngineFn],
  [m('api-oracles', 'mutating', ['api'], 'W11 API oracles: authorization matrix, wallet conservation, session lifecycle and chat WebSocket authorization with test accounts; <=100 req/min, <=5 in flight, request guard', {timeoutMinutes: 30, memoryMiB: 512}), apiOracles as EngineFn],
  [m('api-fuzz', 'destructive', ['api'], 'Bounded Schemathesis shards in a container', {timeoutMinutes: 30, memoryMiB: 1024}, {containerEngine: true}), apiFuzz as EngineFn],
  [m('api-race', 'destructive', ['api'], 'Parallel identical requests against declared race probes', {timeoutMinutes: 10, memoryMiB: 256}), apiRace as EngineFn],
  [m('api-scenario', 'destructive', ['api'], 'Written requirements as given/when/then scenarios through the API, the browser, the mailbox and the clock', {timeoutMinutes: 25, memoryMiB: 768}), apiScenario as EngineFn],
  [m('api-security', 'destructive', ['api'], 'Sessions, injection, personal data, request limits and uploads, with harmless probes', {timeoutMinutes: 30, memoryMiB: 768}), apiSecurity as EngineFn],
  [m('load', 'destructive', ['api'], 'Declared reads with many people at once, in one moment, for a long time and beyond the limit; stops when a neighbour suffers', {timeoutMinutes: 50, memoryMiB: 512}), apiLoad as EngineFn],
  [m('fault-injection', 'destructive', ['api'], 'Takes a service, the data or the connection away on purpose, looks at what a user gets, and puts it back', {timeoutMinutes: 40, memoryMiB: 1024}), apiFaults as EngineFn],
  [m('operations', 'destructive', ['api'], 'Clean installation, upgrade, rollback and wrong settings of a local copy; what its log says and must not say', {timeoutMinutes: 50, memoryMiB: 512}), operationsEngine as EngineFn],
  [m('infra-security', 'observe', ['api'], 'Django/nginx/storage hardening and login abuse probes', {timeoutMinutes: 10, memoryMiB: 256}), infraSecurity as EngineFn],
  [m('ws-auth', 'observe', ['api', 'websocket'], 'WebSocket authentication probes', {timeoutMinutes: 5, memoryMiB: 256}), wsAuth as EngineFn],
  [m('ws-scenario', 'mutating', ['api'], 'One synthetic two-user message, delivery receipt and reconnect', {timeoutMinutes: 12, memoryMiB: 256}), wsScenario],
  [m('repo-secrets', 'observe', ['api', 'project'], 'Gitleaks over declared repositories', {timeoutMinutes: 15, memoryMiB: 768}, {containerEngine: true}), repoSecrets as EngineFn],
  [m('image-scan', 'observe', ['api', 'project'], 'Trivy over repository manifests and images', {timeoutMinutes: 20, memoryMiB: 1024}, {containerEngine: true}), imageScan as EngineFn],
  [m('flutter-test', 'observe', ['flutter'], 'Headless Flutter ergonomics matrix and reviewed widget journeys', {timeoutMinutes: 15, memoryMiB: 2048}, {flutterSdk: true}),
    (job, signal, ctx) => job.input?.mode === 'widget-journeys' ? flutterJourneys(job, signal, ctx) : flutterTest(job, signal, ctx)],
  [m('flutter-build', 'source', ['flutter'], 'Local dev APK build with the reviewed overlay and synthetic environment', {timeoutMinutes: 20, memoryMiB: 4096}, {flutterSdk: true}), flutterBuild as EngineFn],
  [m('mobile-flow', 'device', ['flutter'], 'Reviewed Maestro subset through the package-scoped broker', {timeoutMinutes: 15, memoryMiB: 512}, {device: true}), mobileFlow as EngineFn],
  [m('mobile-explore', 'device', ['flutter'], 'Screen-graph, fast-check and AI-assisted mobile exploration with independent oracles', {timeoutMinutes: 25, memoryMiB: 1024}, {device: true}), mobileExplore as EngineFn],
  [m('android-profile', 'device', ['flutter'], 'Frame phases, memory and CPU on a granted physical device or ta-* emulator', {timeoutMinutes: 3, memoryMiB: 256}, {device: true}), androidProfile],
  [m('static-analysis', 'observe', ['project'], 'Semgrep plus stack-native analyzers on a private export', {timeoutMinutes: 20, memoryMiB: 2048}), staticAnalysis as EngineFn],
  [m('diagnose', 'model', ['project'], 'Read-only cross-repo diagnosis of open incidents with grounded citations', {timeoutMinutes: 30, memoryMiB: 512}, {modelGateway: true}), diagnose as EngineFn],
  [m('investigate', 'model', ['project'], 'Reviewed local probes with separately grounded model synthesis', {timeoutMinutes: 15, memoryMiB: 1024}, {modelGateway: true}), investigate],
  [m('web-compare', 'observe', ['web'], 'Pages against approved pictures, in Firefox and WebKit, and in other languages', {timeoutMinutes: 30, memoryMiB: 1024}), webCompare as EngineFn],
  [m('ux-review', 'model', ['project'], 'Two-pass visual UX review of stored web and Flutter screenshots', {timeoutMinutes: 30, memoryMiB: 1024}, {modelGateway: true}), uxReview as EngineFn],
  [m('session-web', 'mutating', ['web'], 'M9 warm interactive web session for the developer MCP (preview steps, locator cache, oracles)', {timeoutMinutes: 60, memoryMiB: 768}), sessionEngine as EngineFn],
  [m('session-mobile', 'device', ['flutter'], 'M9 warm interactive Flutter/Android session for the developer MCP (DeviceBroker + bridge)', {timeoutMinutes: 60, memoryMiB: 512}, {device: true}), sessionEngine as EngineFn],
  [m('repro-gate', 'mutating', ['web', 'api', 'project'], 'M9 Clean-Room Reproducer Gate for web/API candidates (fresh context, 0-model replay)', {timeoutMinutes: 30, memoryMiB: 768}), reproGate as EngineFn],
  [m('repro-gate-mobile', 'device', ['flutter', 'project'], 'M9 Clean-Room Reproducer Gate for Flutter candidates (cleared app data, 0-model replay)', {timeoutMinutes: 45, memoryMiB: 512}, {device: true}), reproGate as EngineFn],
  [m('mobile-scenario', 'device', ['flutter'], 'W10 X5 multi-device scenario: N leased devices (sorted, all or nothing), barriers, cross-device checks; synthetic lanes only', {timeoutMinutes: 32, memoryMiB: 768}, {device: true}), mobileScenario as EngineFn],
  [m('prompt-tune', 'model', ['project'], 'Offline Harness² prompt probes: golden floor, decision-point corpus replay, guidance proposals', {timeoutMinutes: 30, memoryMiB: 256}, {modelGateway: true}), promptTune as EngineFn],
  [m('log-correlate', 'observe', ['api', 'flutter', 'project'], 'W11: read the host\'s container logs for a device job that ran on another site and label its findings frontend/backend', {timeoutMinutes: 5, memoryMiB: 256}), logCorrelate as EngineFn],
  [m('apk-audit', 'observe', ['flutter'], 'Deterministic manifest, signing and bundled-content audit of a local APK', {timeoutMinutes: 20, memoryMiB: 2048}), apkAudit as EngineFn],
  [m('ios-explore', 'device', ['flutter'], 'D-42 iOS companion explorer on a granted ta-* simulator (rule frontier, staging touch rules, D-28 bundle scope)', {timeoutMinutes: 35, memoryMiB: 768}, {device: true}), iosExplore as EngineFn],
  [m('apk-import', 'observe', ['flutter'], 'Verify an uploaded dev/staging APK (package allowlist, synthetic environment, identity) so mobile jobs can use it', {timeoutMinutes: 20, memoryMiB: 1024}, {androidSdk: true}), apkImport as EngineFn],
]);

/** Name → implementation, kept for callers that only need the engine list (worker join, CLI). */
export const ENGINE_REGISTRY: Record<string, EngineFn> = Object.fromEntries([...ENGINES].map(([name, e]) => [name, e.run]));
