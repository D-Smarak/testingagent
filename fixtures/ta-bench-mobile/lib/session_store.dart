import 'dart:convert';
import 'dart:io';

import 'config.dart';
import 'models.dart';

/// The signed-in session, kept on the device until sign-out so a relaunch stays signed in.
class StoredSession {
  const StoredSession({required this.token, required this.user});
  final String token;
  final Me user;
}

class SessionStore {
  SessionStore({String? directory}) : _dir = directory;
  final String? _dir;

  File get _file => File('${_dir ?? stateDirectory()}/session.json');

  Future<StoredSession?> read() async {
    try {
      if (!await _file.exists()) return null;
      final j = jsonDecode(await _file.readAsString());
      if (j is! Map<String, dynamic> || j['token'] is! String || j['user'] is! Map<String, dynamic>) return null;
      return StoredSession(token: j['token'] as String, user: Me.fromJson(j['user'] as Map<String, dynamic>));
    } on Exception {
      return null;
    }
  }

  Future<void> write(StoredSession s) async {
    try {
      await _file.parent.create(recursive: true);
      await _file.writeAsString(jsonEncode(<String, dynamic>{'token': s.token, 'user': s.user.toJson()}), flush: true);
    } on Exception {
      // A read-only state directory only costs the relaunch convenience.
    }
  }

  Future<void> clear() async {
    try {
      if (await _file.exists()) await _file.delete();
    } on Exception {
      // Nothing to clear.
    }
  }
}
