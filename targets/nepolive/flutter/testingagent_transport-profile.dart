import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

import 'testingagent_bridge.dart';

void installLocalTransport() {
  const origin = String.fromEnvironment('TA_ORIGIN');
  const certificate = String.fromEnvironment('TA_CERT_SHA256');
  final target = Uri.parse(origin);
  if (target.scheme != 'https' ||
      !{'127.0.0.1', 'localhost'}.contains(target.host) ||
      !RegExp(r'^[a-f0-9]{64}$').hasMatch(certificate)) {
    throw StateError('The TestingAgent local origin or certificate is missing');
  }
  HttpOverrides.global = _LocalTransport(target, certificate);
  WidgetsFlutterBinding.ensureInitialized();
  installTestingAgentBridge();
  SchedulerBinding.instance.addTimingsCallback((frames) {
    if (frames.isNotEmpty) {
      final durations = frames.map((frame) => frame.totalSpan.inMicroseconds);
      debugPrint('TA_FRAME_TIMING_US ${durations.join(',')}');
      for (final frame in frames) {
        debugPrint('TA_FRAME_PHASES_US ${frame.buildDuration.inMicroseconds},'
            '${frame.rasterDuration.inMicroseconds},${frame.totalSpan.inMicroseconds}');
      }
    }
  });
}

class _LocalTransport extends HttpOverrides {
  _LocalTransport(this.target, this.certificate);

  final Uri target;
  final String certificate;

  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final client = super.createHttpClient(
      SecurityContext(withTrustedRoots: false),
    );
    client.findProxy = (url) {
      if (url.scheme != 'https' ||
          url.host != target.host ||
          url.port != target.port) {
        throw StateError(
          'TestingAgent local build blocked an off-target request',
        );
      }
      return 'DIRECT';
    };
    client.badCertificateCallback = (cert, host, port) =>
        host == target.host &&
        port == target.port &&
        sha256.convert(cert.der).toString() == certificate;
    return client;
  }
}
