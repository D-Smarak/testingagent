// TestingAgent bridge hook: no-op in the plain fixture build.
//
// `bootstrap.sh --with-bridge` copies the reviewed bridge (targets/nepolive/flutter/testingagent_bridge.dart) to
// lib/testingagent_bridge.dart and replaces this file with tool/ta_hook_bridge.dart.txt, which calls
// installTestingAgentCompanion() and wraps the app in TestingAgentDisplayHost.
import 'package:flutter/widgets.dart';

void taInstall() {}

Widget taWrap(Widget app) => app;
