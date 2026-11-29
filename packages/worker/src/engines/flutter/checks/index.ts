/**
 * W10 X4.2 — the twelve check families (plan Appendix D), registered for the explorer's `CheckRegistry`.
 * See `README.md` in this folder for the family → detector → plant test → decoy test table.
 */
import {CheckRegistry} from '../explore-driver.ts';
import type {CheckFamily} from './common.ts';
import {uiBackendFamily} from './f01-ui-backend.ts';
import {navConsistencyFamily} from './f02-nav-consistency.ts';
import {lifecycleFamily} from './f03-lifecycle.ts';
import {visualDiffFamily} from './f04-visual-diff.ts';
import {accessibilityFamily} from './f05-accessibility.ts';
import {performanceFamily} from './f06-performance.ts';
import {technicalTextFamily} from './f07-technical-text.ts';
import {clientSecurityFamily} from './f08-client-security.ts';
import {inputLocaleFamily} from './f09-input-locale.ts';
import {crossDeviceFamily} from './f10-cross-device.ts';
import {releaseParityFamily} from './f11-release-parity.ts';
import {networkFaultsFamily} from './f12-network-faults.ts';

export type {ApiFact, CheckFamily, FactfulActResult, ScreenSnapshot} from './common.ts';
export * from './f01-ui-backend.ts';
export * from './f02-nav-consistency.ts';
export * from './f03-lifecycle.ts';
export * from './f04-visual-diff.ts';
export * from './f05-accessibility.ts';
export * from './f06-performance.ts';
export * from './f07-technical-text.ts';
export * from './f08-client-security.ts';
export * from './f09-input-locale.ts';
export * from './f10-cross-device.ts';
export * from './f11-release-parity.ts';
export * from './f12-network-faults.ts';

// Families are heterogeneous in their batch input; the list erases it (call `analyze` through the typed export).
export type AnyCheckFamily = CheckFamily<any>;

/** The twelve families in Appendix D order. A fresh array each call (callers may filter it). */
export function defaultCheckFamilies(): AnyCheckFamily[] {
  return [
    uiBackendFamily, navConsistencyFamily, lifecycleFamily, visualDiffFamily, accessibilityFamily, performanceFamily,
    technicalTextFamily, clientSecurityFamily, inputLocaleFamily, crossDeviceFamily, releaseParityFamily, networkFaultsFamily,
  ];
}

/** Register a fresh streaming check per family (optionally only some families) on a registry. */
export function registerDefaultChecks(registry: CheckRegistry = new CheckRegistry(), only?: readonly string[]): CheckRegistry {
  for (const f of defaultCheckFamilies()) if (!only || only.includes(f.family)) registry.register(f.createCheck());
  return registry;
}
