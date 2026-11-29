import {z} from 'zod';

/**
 * M7 producer-neutral iOS build artifact contract: `.state/ios-builds/<buildId>/build-artifact.json` + the files it lists.
 * Today a temporary cloud build helper (`scripts/`) writes it; the local Mac mini will write the same shape
 * (`producer: 'local-mac'`), so retiring the cloud helper needs zero core changes. Pure: verification lives in
 * `scripts/ios-build-verify.ts`.
 */
/** Producer is a free slug (core never names a build vendor); the Mac mini writes `local-mac`. */
export const IOS_BUILD_PRODUCER = /^[a-z0-9][a-z0-9-]{1,40}$/;
export const IOS_BUILD_ID = /^[A-Za-z0-9_-]{6,64}$/;
export const IOS_ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(?:ipa|app\.zip|dSYM\.zip|xcarchive\.zip)$/;

/**
 * Exact iOS bundle-id allowlist, the counterpart of the Android package allowlist (`android.ts`). Empty until the owner
 * names the dev/stg bundle ids (owner decision 4), so `ios-build-verify` fails closed on every bundle id until then.
 */
export const IOS_ALLOWED_BUNDLE_IDS: readonly string[] = [];

export const iosBuildArtifactSchema = z.strictObject({
  schemaVersion: z.literal(1),
  producer: z.string().regex(IOS_BUILD_PRODUCER),
  buildId: z.string().regex(IOS_BUILD_ID),
  bundleId: z.string().regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+){1,8}$/).max(160).nullable(),
  flavor: z.enum(['dev', 'stg', 'prod_phase1']).nullable(), // prod_phase1: owner override 2026-11-28 (mac-lab handoff 1910)
  status: z.string().max(40).optional(),
  branch: z.string().max(200).nullable().optional(),
  sourceCommit: z.string().regex(/^[a-f0-9]{7,64}$/).nullable().optional(),
  createdAt: z.iso.datetime(),
  files: z.array(z.strictObject({
    name: z.string().regex(IOS_ARTIFACT_NAME),
    bytes: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })).min(1).max(8),
});
export type IosBuildArtifact = z.infer<typeof iosBuildArtifactSchema>;
