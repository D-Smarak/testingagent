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
import {apiFuzz} from './api/fuzz.ts';
import {apiRace} from './api/race.ts';
import {infraSecurity} from './api/infra.ts';
import {wsAuth} from './api/ws.ts';
import {repoSecrets, imageScan} from './security/scans.ts';
import {flutterTest} from './flutter/matrix.ts';
import {flutterBuild} from './flutter/build.ts';
import {mobileFlow} from './flutter/mobile.ts';

export type EngineFn = (job: any, signal?: AbortSignal, ctx?: EngineContext) => Promise<EngineResult>;

/** Engines this worker implements. Phase A engines register here as their milestones land. */
export const ENGINE_REGISTRY: Record<string, EngineFn> = {playwright: browser, maestro, artemis, repair, command, install, web: web as EngineFn,
  'api-contract': apiContract as EngineFn,
  'api-authz': apiAuthz as EngineFn,
  'api-fuzz': apiFuzz as EngineFn,
  'api-race': apiRace as EngineFn,
  'infra-security': infraSecurity as EngineFn,
  'ws-auth': wsAuth as EngineFn,
  'repo-secrets': repoSecrets as EngineFn,
  'image-scan': imageScan as EngineFn,
  'flutter-test': flutterTest as EngineFn,
  'flutter-build': flutterBuild as EngineFn,
  'mobile-flow': mobileFlow as EngineFn,
};
