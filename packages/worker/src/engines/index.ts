import type {EngineResult} from '../../../contracts/src/index.ts';
import type {EngineContext} from './types.ts';
import {browser} from './playwright.ts';
import {maestro} from './maestro.ts';
import {artemis} from './artemis.ts';
import {command} from './command.ts';
import {install} from './install.ts';
import {repair} from '../repair/index.ts';
import {web} from './web/index.ts';

export type EngineFn = (job: any, signal?: AbortSignal, ctx?: EngineContext) => Promise<EngineResult>;

/** Engines this worker implements. Phase A engines register here as their milestones land. */
export const ENGINE_REGISTRY: Record<string, EngineFn> = {playwright: browser, maestro, artemis, repair, command, install, web: web as EngineFn};
