// TestingAgent local build of NepoLive's prod_phase1 FEATURE SET (FeatureFlags.prodPhase1, ProdPhase1AppInfo) under the
// allowlisted dev test package. The Gradle flavor stays `dev`: the real prod_phase1 Gradle flavor builds the production
// application id, which TestingAgent never installs. The local transport pins every request to the loopback origin.
import 'package:nepo_live/features/shared/utils/app_flavor.dart';
import 'package:nepo_live/others/app_bootstrap.dart';

import 'testingagent_transport.dart';

void main() {
  installLocalTransport();
  AppBootstrap(AppFlavor.prodPhase1);
}
