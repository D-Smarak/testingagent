import 'dart:io' show Directory, Platform;

/// Backend base URL, e.g. `--dart-define=TA_BENCH_API=http://127.0.0.1:18490`.
const String kApiBase = String.fromEnvironment('TA_BENCH_API', defaultValue: 'http://127.0.0.1:18490');

/// TestingAgent run id, sent as `X-TestingAgent-Run` on every request when set.
const String kRunId = String.fromEnvironment('TA_RUN_ID');

/// Optional build label shown on the About screen, e.g. a git sha.
const String kBuildLabel = String.fromEnvironment('TA_BUILD');

/// Optional state directory (several desktop instances on one host need one each).
const String _kStateDirDefine = String.fromEnvironment('TA_STATE_DIR');

const String kAppVersion = '1.0.0';

String stateDirectory() {
  if (_kStateDirDefine.isNotEmpty) return _kStateDirDefine;
  final fromEnv = Platform.environment['TA_PILOT_STATE_DIR'];
  if (fromEnv != null && fromEnv.isNotEmpty) return fromEnv;
  return '${Directory.systemTemp.path}/ta_pilot';
}
