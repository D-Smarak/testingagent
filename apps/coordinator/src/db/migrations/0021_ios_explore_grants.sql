-- D-42 (2026-12-06): the `ios-explore` job. The grants CHECK keeps the Android package allowlist and gains exactly one
-- iOS bundle id, the NepoLive prod_phase1 bundle of D-28 (`com.nepolive.nepoLive`, backend staging-live). Its scope is
-- enforced in code (packages/contracts/src/ios-grants.ts `d28DeviceRefusal`, ios-explore.ts `iosExploreLaneDecision`):
-- a ta-* iOS simulator owned by a mac-lab worker, the ios-explore engine, a staging environment. The Android production
-- package `com.nepolive.nepo_live` stays outside the CHECK. Every existing row still satisfies the wider CHECK.
ALTER TABLE device_package_grants DROP CONSTRAINT IF EXISTS device_package_grants_package_name_check;
ALTER TABLE device_package_grants ADD CONSTRAINT device_package_grants_package_name_check
  CHECK (package_name IN ('internal.testingagent.pilot','com.nepolive.nepo_live.dev','com.nepolive.nepo_live.stg','com.nepolive.nepoLive'));
