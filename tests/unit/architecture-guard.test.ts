import test from 'node:test';
import assert from 'node:assert/strict';
import {root} from '../../packages/worker/src/config.ts';
import {auditWorkspaceArchitecture, checkSourceAst} from '../../scripts/arch-guard.ts';

/**
 * M8 Phase 8A: Deterministic AST architecture & boundary guard.
 * Verifies the live repository has zero boundary/chokepoint violations AND proves every rule catches planted violations.
 */

test('workspace passes AST architecture and boundary guard with zero violations', () => {
  const res = auditWorkspaceArchitecture(root);
  assert.ok(res.filesChecked >= 80, `expected >= 80 scanned source files, got ${res.filesChecked}`);
  assert.deepEqual(
    res.violations,
    [],
    `Architecture violations:\n${res.violations.map(v => `${v.file}:${v.line} [${v.rule}] ${v.message} -> ${v.remediation}`).join('\n')}`,
  );
});

test('AST guard catches layer import boundary violations with root-cause remediations', () => {
  const vContracts = checkSourceAst('packages/contracts/src/bad.ts', `import {run} from '../../worker/src/runners/process-runner.ts';\nexport const x = run;`);
  assert.ok(vContracts.some(v => v.rule === 'layer-contracts-pure' && v.remediation.includes('packages/contracts/src/')));

  const vDashNode = checkSourceAst('apps/dashboard/src/views/Bad.tsx', `import fs from 'node:fs';\nexport const X = () => fs.existsSync('/');`);
  assert.ok(vDashNode.some(v => v.rule === 'layer-dashboard-browser-only'));

  const vDashWorker = checkSourceAst('apps/dashboard/src/views/Bad2.tsx', `import {x} from '../../../../packages/worker/src/config.ts';\nexport const y = x;`);
  assert.ok(vDashWorker.some(v => v.rule === 'layer-dashboard-boundary'));

  const vCoordWorker = checkSourceAst('apps/coordinator/src/services/bad.ts', `import {x} from '../../../../packages/worker/src/index.ts';\nexport const y = x;`);
  assert.ok(vCoordWorker.some(v => v.rule === 'layer-coordinator-boundary'));

  const vWorkerCoord = checkSourceAst('packages/worker/src/engines/bad.ts', `import {x} from '../../../../apps/coordinator/src/app.ts';\nexport const y = x;`);
  assert.ok(vWorkerCoord.some(v => v.rule === 'layer-worker-boundary'));
});

test('AST guard catches bypassed ADB, child_process, eval, XSS, secrets, cloud helper and unit-test sleeps', () => {
  const vAdbImport = checkSourceAst('packages/worker/src/engines/flutter/bad.ts', `import {adb} from '../../runtime.ts';\nexport const a = adb;`);
  assert.ok(vAdbImport.some(v => v.rule === 'single-adb-chokepoint' && v.remediation.includes('DeviceBroker')));

  const vAdbSpawn = checkSourceAst('packages/worker/src/engines/flutter/bad2.ts', `import {spawn} from 'node:child_process';\nspawn('adb', ['shell', 'input', 'tap', '1', '1']);`);
  assert.ok(vAdbSpawn.some(v => v.rule === 'single-process-runner'));
  assert.ok(vAdbSpawn.some(v => v.rule === 'single-adb-chokepoint'));

  const vCoordSpawn = checkSourceAst('apps/coordinator/src/routes/bad.ts', `import {execSync} from 'node:child_process';\nexecSync('ls');`);
  assert.ok(vCoordSpawn.some(v => v.rule === 'no-child-process-in-layer'));
  assert.ok(vCoordSpawn.some(v => v.rule === 'no-shell-exec'));

  const vEval = checkSourceAst('packages/contracts/src/bad2.ts', `export const f = () => eval('1+1');\nexport const g = new Function('return 2');`);
  assert.ok(vEval.some(v => v.rule === 'no-eval'));
  assert.ok(vEval.some(v => v.rule === 'no-new-function'));

  const vXss = checkSourceAst('apps/dashboard/src/views/Bad3.tsx', `export function X() { return <div dangerouslySetInnerHTML={{__html: '<b>hi</b>'}} />; }`);
  assert.ok(vXss.some(v => v.rule === 'no-dangerous-html'));

  const vSecret = checkSourceAst('packages/worker/src/engines/api/bad.ts', `import fs from 'node:fs';\nexport const k = fs.readFileSync('.secrets/gemini.key', 'utf8');`);
  assert.ok(vSecret.some(v => v.rule === 'no-direct-secret-read' && v.remediation.includes('OpenBao')));

  const vCloud = checkSourceAst('packages/worker/src/engines/ios.ts', `import * as cm from '../../../scripts/ios-codemagic.mjs';\nexport const x = cm;`);
  assert.ok(vCloud.some(v => v.rule === 'no-cloud-helper-import'));

  const vSleep = checkSourceAst('tests/unit/bad.test.ts', `export async function wait() { await new Promise(r => setTimeout(r, 500)); }`);
  assert.ok(vSleep.some(v => v.rule === 'no-unit-test-sleep'));

  // Clean code produces zero violations (regex.exec is NOT shell exec).
  const clean = checkSourceAst('packages/contracts/src/clean.ts', `const re = /foo/;\nexport const m = re.exec('foo');`);
  assert.deepEqual(clean, []);
});
