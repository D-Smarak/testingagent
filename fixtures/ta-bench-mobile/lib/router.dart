// A small Router-API router with no package dependency.
//
// Its public shape follows go_router's on purpose (`currentConfiguration.matches`, `fullPath`, `builder.configuration`
// with `router` and nested `routes`, and `go` / `push` taking a location string), so the unmodified TestingAgent bridge
// (`targets/nepolive/flutter/testingagent_bridge.dart`) can log `TA_ROUTE <pattern>`, list registered routes and
// navigate without knowing this app.
import 'dart:async';

import 'package:flutter/material.dart';

typedef RouteWidgetBuilder = Widget Function(BuildContext context, RouteMatch match);

/// Who may open a route.
enum Access { public, signedIn, admin, vendor, creator }

class AppRoute {
  AppRoute({
    required this.path,
    required this.builder,
    this.routes = const <AppRoute>[],
    this.access = Access.signedIn,
    this.needsExtra = false,
    this.tabRoot = false,
  });

  /// Absolute at the top level (`/shop`), relative below (`product/:productId`).
  final String path;
  final RouteWidgetBuilder builder;
  final List<AppRoute> routes;
  final Access access;

  /// The screen needs an argument object that only a tap on a list item supplies.
  final bool needsExtra;

  /// Bottom-tab roots switch without a page transition.
  final bool tabRoot;
}

class RouteMatch {
  RouteMatch._(this.route, this.fullPath, this.location, this.params, this.extra) : serial = ++_serials;
  static int _serials = 0;

  final AppRoute route;

  /// The route pattern, e.g. `/shop/product/:productId`.
  final String fullPath;

  /// The concrete location, e.g. `/shop/product/3`.
  final String location;
  final Map<String, String> params;
  final Object? extra;
  final int serial;

  LocalKey get pageKey => ValueKey<String>('page-$serial');
}

class RouteMatchList {
  RouteMatchList(this.matches, {String? requested}) : requested = requested ?? (matches.isEmpty ? '/' : matches.last.location);
  final List<RouteMatch> matches;
  final String requested;
  String get fullPath => matches.isEmpty ? '' : matches.last.fullPath;
  String get location => requested;
}

class RouteConfiguration {
  RouteConfiguration(this.routes, this.router);
  final List<AppRoute> routes;
  final AppRouterDelegate router;
}

class RouteBuilderView {
  RouteBuilderView(this.configuration);
  final RouteConfiguration configuration;
}

class _Flat {
  _Flat(this.route, this.fullPath, this.parent) : segments = fullPath.split('/').where((s) => s.isNotEmpty).toList();
  final AppRoute route;
  final String fullPath;
  final _Flat? parent;
  final List<String> segments;
  int get staticCount => segments.where((s) => !s.startsWith(':')).length;
}

/// Decides where a navigation request may land. Returns a different location to redirect, or null to allow.
typedef RouteGuard = String? Function(AppRoute route, String fullPath, String location, Object? extra);

class AppRouterDelegate extends RouterDelegate<RouteMatchList> with ChangeNotifier, PopNavigatorRouterDelegateMixin<RouteMatchList> {
  AppRouterDelegate({required this.routes, required this.guard, this.homeLocation = '/home', this.initialLocation = '/splash'}) {
    void visit(List<AppRoute> list, _Flat? parent) {
      for (final r in list) {
        final full = parent == null ? r.path : _join(parent.fullPath, r.path);
        final f = _Flat(r, full, parent);
        _flat.add(f);
        visit(r.routes, f);
      }
    }

    visit(routes, null);
    _flat.sort((a, b) => b.staticCount.compareTo(a.staticCount));
    _stack.addAll(_resolveChain(initialLocation, null) ?? const <RouteMatch>[]);
  }

  final List<AppRoute> routes;

  /// go_router-shaped accessor read by the TestingAgent bridge: `builder.configuration.router` / `.routes`.
  late final RouteBuilderView builder = RouteBuilderView(RouteConfiguration(routes, this));
  RouteConfiguration get configuration => builder.configuration;
  final RouteGuard guard;
  final String homeLocation;
  final String initialLocation;
  final List<_Flat> _flat = <_Flat>[];
  final List<RouteMatch> _stack = <RouteMatch>[];

  @override
  final GlobalKey<NavigatorState> navigatorKey = GlobalKey<NavigatorState>();

  /// Every registered route pattern.
  List<String> get patterns => _flat.map((f) => f.fullPath).toList()..sort();

  @override
  RouteMatchList get currentConfiguration => RouteMatchList(List<RouteMatch>.unmodifiable(_stack));

  String get currentLocation => _stack.isEmpty ? '/' : _stack.last.location;
  RouteMatch? get top => _stack.isEmpty ? null : _stack.last;

  static String _join(String parent, String child) =>
      '/${<String>[...parent.split('/'), ...child.split('/')].where((s) => s.isNotEmpty).join('/')}';

  (_Flat, Map<String, String>)? _find(String location) {
    final uri = Uri.tryParse(location);
    if (uri == null) return null;
    final segs = uri.pathSegments.where((s) => s.isNotEmpty).toList();
    for (final f in _flat) {
      if (f.segments.length != segs.length) continue;
      final params = <String, String>{};
      var ok = true;
      for (var i = 0; i < segs.length; i++) {
        final p = f.segments[i];
        if (p.startsWith(':')) {
          params[p.substring(1)] = segs[i];
        } else if (p != segs[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return (f, params);
    }
    return null;
  }

  String _fill(String pattern, Map<String, String> params) => pattern
      .split('/')
      .map((s) => s.startsWith(':') ? Uri.encodeComponent(params[s.substring(1)] ?? '') : s)
      .join('/');

  /// The page chain for [location]: the route and its ancestors, after the guard. Null when nothing matches.
  List<RouteMatch>? _resolveChain(String location, Object? extra, {int depth = 0}) {
    final found = _find(location);
    if (found == null) return location == '/not-found' ? null : _resolveChain('/not-found', null, depth: depth + 1);
    final (f, params) = found;
    final redirect = guard(f.route, f.fullPath, location, extra);
    if (redirect != null && redirect != location && depth < 4) return _resolveChain(redirect, null, depth: depth + 1);
    final chain = <RouteMatch>[];
    for (_Flat? cur = f; cur != null; cur = cur.parent) {
      final isLeaf = identical(cur, f);
      final loc = isLeaf ? location : _fill(cur.fullPath, params);
      chain.insert(0, RouteMatch._(cur.route, cur.fullPath, loc, params, isLeaf || cur.route.needsExtra ? extra : null));
    }
    return chain;
  }

  /// Replace the whole stack (like go_router's `go`).
  void go(String location, {Object? extra}) {
    final chain = _resolveChain(location, extra);
    if (chain == null || chain.isEmpty) return;
    _stack
      ..clear()
      ..addAll(chain);
    notifyListeners();
  }

  /// Push one page on top of the stack (like go_router's `push`).
  Future<void> push(String location, {Object? extra}) async {
    final chain = _resolveChain(location, extra);
    if (chain == null || chain.isEmpty) return;
    final leaf = chain.last;
    if (leaf.fullPath != _find(location)?.$1.fullPath) {
      // Redirected (sign-in gate, role gate): show the redirect target as the whole stack.
      _stack
        ..clear()
        ..addAll(chain);
    } else {
      _stack.add(leaf);
    }
    notifyListeners();
  }

  /// Replace the top page.
  void replace(String location, {Object? extra}) {
    if (_stack.length <= 1) {
      go(location, extra: extra);
      return;
    }
    _stack.removeLast();
    push(location, extra: extra);
  }

  /// Pop the top page (in-app back).
  void pop() {
    final nav = navigatorKey.currentState;
    if (nav != null && nav.canPop()) {
      nav.pop();
    } else if (_stack.length > 1) {
      _stack.removeLast();
      notifyListeners();
    } else if (currentLocation != homeLocation) {
      go(homeLocation);
    }
  }

  /// System back: pop a page, else go to the home tab, else let the platform close the app.
  @override
  Future<bool> popRoute() async {
    final nav = navigatorKey.currentState;
    if (nav != null && await nav.maybePop()) return true;
    final t = top;
    if (_stack.length == 1 && t != null && t.route.tabRoot && t.location != homeLocation) {
      go(homeLocation);
      return true;
    }
    return false;
  }

  void _didRemovePage(Page<Object?> page) {
    final before = _stack.length;
    _stack.removeWhere((m) => m.pageKey == page.key);
    if (_stack.length != before) scheduleMicrotask(notifyListeners);
  }

  @override
  Future<void> setNewRoutePath(RouteMatchList configuration) async {
    if (configuration.matches.isNotEmpty) {
      _stack
        ..clear()
        ..addAll(configuration.matches);
      notifyListeners();
      return;
    }
    final requested = configuration.requested;
    go(requested == '/' || requested.isEmpty ? initialLocation : requested);
  }

  @override
  Widget build(BuildContext context) {
    return Navigator(
      key: navigatorKey,
      pages: <Page<Object?>>[for (final m in _stack) _pageFor(m)],
      onDidRemovePage: _didRemovePage,
    );
  }

  Page<Object?> _pageFor(RouteMatch m) {
    final child = Builder(builder: (context) => m.route.builder(context, m));
    if (m.route.tabRoot) return _InstantPage(key: m.pageKey, name: m.fullPath, arguments: m.extra, child: child);
    return MaterialPage<Object?>(key: m.pageKey, name: m.fullPath, arguments: m.extra, child: child);
  }
}

class _InstantPage extends Page<Object?> {
  const _InstantPage({required super.key, required super.name, required super.arguments, required this.child});
  final Widget child;

  @override
  Route<Object?> createRoute(BuildContext context) => PageRouteBuilder<Object?>(
        settings: this,
        transitionDuration: Duration.zero,
        reverseTransitionDuration: Duration.zero,
        pageBuilder: (context, animation, secondaryAnimation) => child,
      );
}

/// Platform route information (initial route, deep links) to an unresolved request, and back.
class AppRouteParser extends RouteInformationParser<RouteMatchList> {
  const AppRouteParser();

  @override
  Future<RouteMatchList> parseRouteInformation(RouteInformation routeInformation) async {
    final uri = routeInformation.uri;
    final path = uri.path.isEmpty ? '/' : uri.path;
    return RouteMatchList(const <RouteMatch>[], requested: uri.hasQuery ? '$path?${uri.query}' : path);
  }

  @override
  RouteInformation? restoreRouteInformation(RouteMatchList configuration) => RouteInformation(uri: Uri.parse(configuration.location));
}
