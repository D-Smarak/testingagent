import 'dart:async';

import 'package:flutter/widgets.dart';

import 'api.dart';
import 'models.dart';
import 'plants.dart';
import 'router.dart';
import 'session_store.dart';

late AppState appState;
late AppRouterDelegate appRouter;

/// Ticks whenever the app polls; open conversations refresh on it.
final ValueNotifier<int> inboxTicker = ValueNotifier<int>(0);

/// App-wide state: the session, settings, badge counters, the shared post store and drafts.
class AppState extends ChangeNotifier with WidgetsBindingObserver {
  AppState(this.api, this.store) {
    api.onSessionExpired = _sessionExpired;
  }

  final Api api;
  final SessionStore store;

  Me? me;
  String language = 'en';
  String theme = 'system';
  int cartCount = 0;
  int inboxUnread = 0;
  int notificationsUnread = 0;

  /// Last thread list, shown while the inbox reloads.
  List<ThreadSummary>? threadsCache;

  /// Single source of truth for posts the user changed (likes, comments), shared by feed and detail screens.
  final Map<String, Post> posts = <String, Post>{};

  /// Unsent text by draft key (compose, comments, messages, checkout fields).
  final Map<String, String> drafts = <String, String>{};

  /// Where to continue after the sign-in gate or an expired session.
  String? pendingLocation;
  Object? pendingExtra;

  /// One-shot message for the sign-in screen.
  String? signInNotice;

  /// Token kept after sign-out (see sign-out).
  String? lastToken;

  /// Bumped when the app returns after a long time in the background; list screens reload on change.
  int refreshEpoch = 0;

  Timer? _poll;
  DateTime? _pausedAt;
  bool _expiring = false;

  bool get signedIn => me != null && api.token != null;
  String get role => me?.role ?? '';

  /// Restore a stored session at start-up. The server decides whether it is still valid.
  Future<void> restore() async {
    WidgetsBinding.instance.addObserver(this);
    if (Plants.on('TBM-H03')) {
      await store.clear();
      return;
    }
    final s = await store.read();
    if (s == null) return;
    api.token = s.token;
    me = s.user;
    try {
      me = await api.me();
      await loadSettings();
    } on ApiException catch (e) {
      if (e.status == 401) {
        api.token = null;
        me = null;
        await store.clear();
        return;
      }
    } on NetworkException {
      // Offline at start-up: keep the stored session; screens show their own retry.
    }
    _startPolling();
    notifyListeners();
  }

  Future<void> signIn(String email, String password) async {
    final j = await api.signIn(email.trim(), password);
    api.token = j['token'] as String?;
    me = Me.fromJson(j['user'] as Map<String, dynamic>);
    lastToken = null;
    _expiring = false;
    await store.write(StoredSession(token: api.token!, user: me!));
    try {
      await loadSettings();
    } on Exception {
      // Settings fall back to defaults.
    }
    _startPolling();
    notifyListeners();
    final target = pendingLocation ?? '/home';
    final extra = pendingExtra;
    pendingLocation = null;
    pendingExtra = null;
    appRouter.go(target, extra: extra);
  }

  Future<void> signOut() async {
    final token = api.token;
    if (Plants.on('TBM-15')) {
      lastToken = token;
    } else {
      try {
        await api.signOut();
      } on Exception {
        // Revoking is best effort; the local session is erased either way.
      }
    }
    api.token = null;
    me = null;
    _poll?.cancel();
    _poll = null;
    await store.clear();
    if (!Plants.on('TBM-16')) threadsCache = null;
    posts.clear();
    drafts.clear();
    cartCount = 0;
    inboxUnread = 0;
    notificationsUnread = 0;
    language = 'en';
    theme = 'system';
    pendingLocation = null;
    pendingExtra = null;
    notifyListeners();
    appRouter.go('/sign-in');
  }

  void _sessionExpired() {
    if (_expiring || me == null) return;
    _expiring = true;
    final t = appRouter.top;
    if (t != null && t.fullPath != '/sign-in') {
      pendingLocation = t.location;
      pendingExtra = t.extra;
    }
    api.token = null;
    me = null;
    _poll?.cancel();
    _poll = null;
    unawaited(store.clear());
    signInNotice = 'Your session expired. Sign in again.';
    scheduleMicrotask(() {
      notifyListeners();
      appRouter.go('/sign-in');
    });
  }

  Future<void> loadSettings() async {
    final s = await api.settings();
    language = s.language;
    theme = s.theme;
    notifyListeners();
  }

  Future<void> updateSettings(Map<String, dynamic> patch) async {
    final s = await api.updateSettings(patch);
    language = s.language;
    theme = s.theme;
    notifyListeners();
  }

  Future<void> refreshMe() async {
    me = await api.me();
    if (me != null && api.token != null) await store.write(StoredSession(token: api.token!, user: me!));
    notifyListeners();
  }

  void setMe(Me value) {
    me = value;
    notifyListeners();
  }

  void updatePost(Post p) {
    posts[p.id] = p;
    notifyListeners();
  }

  Post latest(Post p) => posts[p.id] ?? p;

  void setCartCount(int n) {
    if (n == cartCount) return;
    cartCount = n;
    notifyListeners();
  }

  void _startPolling() {
    _poll?.cancel();
    unawaited(refreshBadges());
    _poll = Timer.periodic(const Duration(seconds: 10), (_) => unawaited(refreshBadges()));
  }

  Future<void> refreshBadges() async {
    if (!signedIn) return;
    try {
      final cart = await api.cart();
      final threads = await api.threads();
      final notes = await api.notifications();
      cartCount = cart.count;
      threadsCache = threads;
      final myId = me?.id;
      inboxUnread = Plants.on('TBM-02')
          ? threads.where((t) => t.unread && t.lastMessage?.senderId == myId).length
          : threads.where((t) => t.unread).length;
      notificationsUnread = notes.where((n) => !n.read).length;
      inboxTicker.value++;
      notifyListeners();
    } on Exception {
      // Badges keep their last value while offline.
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused) {
      _pausedAt = DateTime.now();
    } else if (state == AppLifecycleState.resumed) {
      final away = _pausedAt == null ? Duration.zero : DateTime.now().difference(_pausedAt!);
      _pausedAt = null;
      if (away >= const Duration(minutes: 5)) {
        refreshEpoch++;
        unawaited(refreshBadges());
        notifyListeners();
      }
    }
  }
}

/// Rebuilds dependants whenever [AppState] notifies.
class AppScope extends InheritedNotifier<AppState> {
  const AppScope({super.key, required AppState state, required super.child}) : super(notifier: state);

  static AppState of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<AppScope>()!.notifier!;
}
