// TestingAgent in-app bridge for local debug/profile builds (SHA-256-pinned overlay file).
//
// - Prints `TA_ROUTE <route pattern>` to the app's own log whenever the router's current route changes.
// - Registers Dart VM service extensions (`ext.testingagent.*`) for route, semantics and Unicode text entry.
//   The VM service exists only in debug/profile builds, listens on the device loopback and requires the
//   per-launch auth code that the app prints to its own log, so no extra APK, port or global setting is needed
//   and the bridge works the same on physical phones and emulators.
// - Text values of obscured fields are never returned; only their lengths.
// - Companion (identical on Android and iOS): pointer input (`tap`, `swipe`), `back`, `screenshot`, a `logs` ring
//   and a `frames` ring, plus `info` and an in-app `lifecycle` signal. The host needs no adb input, no XCUITest
//   and no OS screenshot tool for ordinary Flutter screens. The VM service URI is also printed as `TA_VM_SERVICE <uri>` on stdout, which is how
//   iOS hosts find it (iOS does not print the Dart announcement to the console in profile builds).
import 'dart:async';
import 'dart:convert';
import 'dart:developer' as developer;
import 'dart:io' show stdout;
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

bool _installed = false;
RouterDelegate<Object?>? _delegate;
String? _lastRoute;
SemanticsHandle? _semantics;

class TaDisplayOverrides {
  const TaDisplayOverrides({this.textScale, this.brightness});
  final double? textScale;
  final Brightness? brightness;
}

final ValueNotifier<TaDisplayOverrides> taDisplayOverrides =
    ValueNotifier<TaDisplayOverrides>(const TaDisplayOverrides());

class TestingAgentDisplayHost extends StatelessWidget {
  const TestingAgentDisplayHost({super.key, required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return RepaintBoundary(key: _taCaptureKey, child: _build(context));
  }

  Widget _build(BuildContext context) {
    return ValueListenableBuilder<TaDisplayOverrides>(
      valueListenable: taDisplayOverrides,
      builder: (context, ov, _) {
        final mq = MediaQuery.maybeOf(context);
        if (mq == null || (ov.textScale == null && ov.brightness == null)) {
          return child;
        }
        return MediaQuery(
          data: mq.copyWith(
            textScaler: ov.textScale != null
                ? TextScaler.linear(ov.textScale!)
                : mq.textScaler,
            platformBrightness: ov.brightness ?? mq.platformBrightness,
          ),
          child: child,
        );
      },
    );
  }
}

/// Staging/companion entry point: bridge only, no origin redirect (the app keeps its own backend and Firebase).
void installTestingAgentCompanion() {
  WidgetsFlutterBinding.ensureInitialized();
  installTestingAgentBridge();
}

void installTestingAgentBridge() {
  if (_installed || kReleaseMode) return;
  _installed = true;
  _installCompanion();
  // Preserve exception type/message even in --profile builds where Flutter strips full diagnostics.
  final prevOnError = FlutterError.onError;
  FlutterError.onError = (FlutterErrorDetails details) {
    try {
      final ex = details.exception;
      final summary = '${ex.runtimeType}: ${details.exceptionAsString()}'.replaceAll(RegExp(r'\s+'), ' ');
      debugPrint('TA_FLUTTER_ERROR ${summary.length > 260 ? summary.substring(0, 260) : summary}');
    } catch (_) {}
    if (prevOnError != null) {
      prevOnError(details);
    } else {
      FlutterError.presentError(details);
    }
  };
  // Route logging: attach to the router's delegate once the app has built one; a cheap poll catches rebuilds.
  Timer.periodic(const Duration(milliseconds: 750), (_) => _watchRouter());
  _registerCompanionExtensions();
  developer.registerExtension('ext.testingagent.route', (method, params) async =>
      developer.ServiceExtensionResponse.result(jsonEncode({'route': _currentRoute()})));
  developer.registerExtension('ext.testingagent.semantics', (method, params) async {
    try {
      return developer.ServiceExtensionResponse.result(jsonEncode(await _semanticsSnapshot()));
    } catch (error) {
      return developer.ServiceExtensionResponse.error(developer.ServiceExtensionResponse.extensionError, 'semantics unavailable: ${error.runtimeType}');
    }
  });
  developer.registerExtension('ext.testingagent.enterText', (method, params) async {
    final text = params['text'];
    if (text == null || text.isEmpty || text.length > 500) {
      return developer.ServiceExtensionResponse.error(developer.ServiceExtensionResponse.invalidParams, 'text is required');
    }
    try {
      return developer.ServiceExtensionResponse.result(jsonEncode(_enterText(text)));
    } catch (error) {
      return developer.ServiceExtensionResponse.result(jsonEncode({'entered': false, 'reason': '${error.runtimeType}'}));
    }
  });
  developer.registerExtension('ext.testingagent.routes', (method, params) async {
    try {
      final list = _collectRegisteredRoutes();
      return developer.ServiceExtensionResponse.result(jsonEncode({'count': list.length, 'routes': list}));
    } catch (error) {
      return developer.ServiceExtensionResponse.error(developer.ServiceExtensionResponse.extensionError, 'routes unavailable: ${error.runtimeType}');
    }
  });
  developer.registerExtension('ext.testingagent.navigate', (method, params) async {
    final location = params['location'];
    if (location == null || !location.startsWith('/') || location.length > 240) {
      return developer.ServiceExtensionResponse.error(developer.ServiceExtensionResponse.invalidParams, 'location must start with / (max 240 chars)');
    }
    final mode = params['mode'] == 'push' ? 'push' : 'go';
    try {
      return developer.ServiceExtensionResponse.result(jsonEncode(await _navigate(location, mode)));
    } catch (error) {
      final msg = '${error.runtimeType}: $error';
      return developer.ServiceExtensionResponse.result(jsonEncode({
        'navigated': false,
        'requested': location,
        'route': _currentRoute(),
        'error': msg.length > 200 ? msg.substring(0, 200) : msg,
      }));
    }
  });
  developer.registerExtension('ext.testingagent.uiHealth', (method, params) async {
    try {
      return developer.ServiceExtensionResponse.result(jsonEncode(_uiHealthSnapshot()));
    } catch (error) {
      return developer.ServiceExtensionResponse.error(
        developer.ServiceExtensionResponse.extensionError,
        'uiHealth unavailable: ${error.runtimeType}',
      );
    }
  });
  // M9: one round-trip step observation (route + semantics + optional uiHealth + lifecycle), replacing 2-3 serial RPCs.
  // `lifecycleResumed` lets the host skip a redundant `dumpsys` for read-only observation; mutating actions still run
  // the host's fail-closed foreground + focused-window checks.
  developer.registerExtension('ext.testingagent.stepSnapshot', (method, params) async {
    try {
      final semantics = await _semanticsSnapshot();
      final views = RendererBinding.instance.renderViews;
      final view = views.isEmpty ? null : views.first.flutterView;
      final ratio = view?.devicePixelRatio ?? 1.0;
      return developer.ServiceExtensionResponse.result(jsonEncode({
        'route': semantics['route'],
        'routeHasExtra': _currentRouteHasExtra(),
        'devicePixelRatio': ratio,
        'viewport': {
          'width': view == null ? 0 : (view.physicalSize.width / ratio).round(),
          'height': view == null ? 0 : (view.physicalSize.height / ratio).round(),
        },
        'nodes': semantics['nodes'],
        'uiHealth': params['uiHealth'] == 'true' ? _uiHealthSnapshot() : null,
        // Keyboard state as the app itself sees it (physical px): replaces a 4+ s, 670 KB `dumpsys input_method` per step.
        'ime': {
          'insetBottom': view == null ? 0 : view.viewInsets.bottom.round(),
          'shown': view != null && view.viewInsets.bottom > 0,
          'physicalHeight': view == null ? 0 : view.physicalSize.height.round(),
          'physicalWidth': view == null ? 0 : view.physicalSize.width.round(),
        },
        'lifecycleResumed': WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed,
        'timestampMs': DateTime.now().millisecondsSinceEpoch,
      }));
    } catch (error) {
      return developer.ServiceExtensionResponse.error(developer.ServiceExtensionResponse.extensionError, 'stepSnapshot unavailable: ${error.runtimeType}');
    }
  });
  developer.registerExtension('ext.testingagent.setDisplayOverrides', (method, params) async {
    try {
      return developer.ServiceExtensionResponse.result(jsonEncode(await _setDisplayOverrides(params)));
    } catch (error) {
      return developer.ServiceExtensionResponse.error(
        developer.ServiceExtensionResponse.extensionError,
        'setDisplayOverrides failed: ${error.runtimeType}',
      );
    }
  });
}

Element? _find(bool Function(Element element) test) {
  Element? found;
  void visit(Element element) {
    if (found != null) return;
    if (test(element)) {
      found = element;
      return;
    }
    element.visitChildElements(visit);
  }
  final root = WidgetsBinding.instance.rootElement;
  if (root != null) visit(root);
  return found;
}

void _attachRouter() {
  final element = _find((element) => element.widget is Router);
  final delegate = element == null ? null : (element.widget as Router<Object?>).routerDelegate;
  if (delegate != null && !identical(delegate, _delegate)) {
    _delegate?.removeListener(_logRoute);
    _delegate = delegate;
    delegate.addListener(_logRoute);
  }
}

void _watchRouter() {
  _attachRouter();
  _logRoute();
}

/// The route pattern (go_router `fullPath`, e.g. `/product/:id`), never concrete ids or query strings.
/// Unwraps `ShellRouteMatch` and `ImperativeRouteMatch` (`context.push(...)`) so pushed screens are logged accurately.
String? _currentRoute() {
  final dynamic activeList = _activeMatchList();
  if (activeList == null) return null;
  try {
    final Object? pattern = activeList.fullPath;
    if (pattern is String && pattern.isNotEmpty) return pattern;
  } catch (_) {}
  return null;
}

/// Whether the active go_router match was entered with an `extra` argument object. Such a screen cannot be rebuilt
/// by a plain `go(location)`, so the host never jumps to it programmatically (W10 X0.2). Null when unknown.
bool? _currentRouteHasExtra() {
  final dynamic activeList = _activeMatchList();
  if (activeList == null) return null;
  try {
    final Object? extra = activeList.extra;
    return extra != null;
  } catch (_) {}
  return null;
}

/// The innermost active `RouteMatchList` (shell and imperative matches unwrapped), or null.
dynamic _activeMatchList() {
  if (_delegate == null) _attachRouter();
  final config = _delegate?.currentConfiguration;
  if (config == null) return null;
  try {
    dynamic activeList = config;
    dynamic cursor = activeList.matches;
    for (int depth = 0; depth < 12; depth++) {
      if (cursor is List && cursor.isNotEmpty) {
        final dynamic top = cursor.last;
        try {
          final dynamic sub = top.matches;
          if (sub is List) {
            cursor = sub;
            continue;
          }
          if (sub != null) {
            activeList = sub;
            cursor = sub.matches;
            continue;
          }
        } catch (_) {}
      }
      break;
    }
    return activeList;
  } catch (_) {}
  return null;
}

void _logRoute() {
  final route = _currentRoute();
  if (route != null && route != _lastRoute) {
    _lastRoute = route;
    debugPrint('TA_ROUTE $route');
  }
}

/// Resolve the live `GoRouter` instance via pure `dynamic` reflection (no direct `go_router` import).
dynamic _resolveGoRouter() {
  _attachRouter();
  if (_delegate != null) {
    try {
      final dynamic cfg = (_delegate as dynamic).builder.configuration;
      final dynamic router = cfg?.router;
      if (router != null) return router;
    } catch (_) {}
  }
  final inherited = _find((element) => element.widget.runtimeType.toString() == 'InheritedGoRouter');
  if (inherited != null) {
    try {
      return (inherited.widget as dynamic).goRouter;
    } catch (_) {}
  }
  return null;
}

/// Resolve GoRouter's `RouteConfiguration` via dynamic reflection across go_router 17.x / delegate layouts.
dynamic _resolveRouteConfiguration() {
  _watchRouter();
  final dynamic router = _resolveGoRouter();
  if (router != null) {
    try {
      final dynamic cfg = router.configuration;
      if (cfg != null) return cfg;
    } catch (_) {}
  }
  if (_delegate != null) {
    try {
      final dynamic cfg = (_delegate as dynamic).builder.configuration;
      if (cfg != null) return cfg;
    } catch (_) {}
    try {
      final dynamic cfg = (_delegate as dynamic).configuration;
      if (cfg != null) return cfg;
    } catch (_) {}
  }
  return null;
}

String _joinRoutePaths(String parentPath, String childPath) {
  final segments = <String>[
    ...parentPath.split('/'),
    ...childPath.split('/'),
  ].where((segment) => segment.isNotEmpty);
  return '/${segments.join('/')}';
}

/// Recursively collect all registered GoRoute paths across `GoRoute`, `ShellRoute`, and `StatefulShellRoute` branches.
List<String> _collectRegisteredRoutes() {
  final dynamic cfg = _resolveRouteConfiguration();
  if (cfg == null) return const <String>[];
  final routes = <String>{};
  void visit(dynamic list, String parentPath, int depth) {
    if (list is! Iterable || depth > 24) return;
    for (final dynamic route in list) {
      var nextPath = parentPath;
      try {
        final Object? p = route.path;
        if (p is String && p.isNotEmpty) {
          nextPath = _joinRoutePaths(parentPath, p);
          routes.add(nextPath);
        }
      } catch (_) {}
      try {
        final dynamic branches = route.branches;
        if (branches is Iterable) {
          for (final dynamic branch in branches) {
            try {
              visit(branch.routes, nextPath, depth + 1);
            } catch (_) {}
          }
        }
      } catch (_) {}
      try {
        final dynamic children = route.routes;
        if (children is Iterable) {
          visit(children, nextPath, depth + 1);
        }
      } catch (_) {}
    }
  }
  try {
    visit(cfg.routes, '', 0);
  } catch (_) {}
  final sorted = routes.toList()..sort();
  return sorted;
}

/// Navigate programmatically via GoRouter (`go` or `push`) scheduled on a post-frame callback so builds never collide.
Future<Map<String, Object?>> _navigate(String location, String mode) async {
  final dynamic router = _resolveGoRouter();
  if (router == null) {
    return {
      'navigated': false,
      'requested': location,
      'route': _currentRoute(),
      'error': 'GoRouter instance unavailable',
    };
  }
  final completer = Completer<Map<String, Object?>>();
  void perform() {
    try {
      if (mode == 'push') {
        final Object? pending = router.push(location);
        if (pending is Future) {
          pending.then<void>((_) {}, onError: (Object _) {});
        }
      } else {
        router.go(location);
      }
      SchedulerBinding.instance.scheduleFrame();
      Future<void>.delayed(const Duration(milliseconds: 120), () {
        _logRoute();
        if (!completer.isCompleted) {
          completer.complete({
            'navigated': true,
            'requested': location,
            'route': _currentRoute(),
          });
        }
      });
    } catch (error) {
      final msg = '${error.runtimeType}: $error';
      if (!completer.isCompleted) {
        completer.complete({
          'navigated': false,
          'requested': location,
          'route': _currentRoute(),
          'error': msg.length > 200 ? msg.substring(0, 200) : msg,
        });
      }
    }
  }
  WidgetsBinding.instance.addPostFrameCallback((_) => perform());
  SchedulerBinding.instance.scheduleFrame();
  return completer.future.timeout(
    const Duration(seconds: 4),
    onTimeout: () => {
      'navigated': false,
      'requested': location,
      'route': _currentRoute(),
      'error': 'navigation callback timed out',
    },
  );
}

Future<Map<String, Object?>> _semanticsSnapshot() async {
  // Semantics are built only on demand, so startup profiling is unaffected until the first snapshot.
  if (_semantics == null) {
    _semantics = SemanticsBinding.instance.ensureSemantics();
    SchedulerBinding.instance.scheduleFrame();
    await SchedulerBinding.instance.endOfFrame;
  }
  final nodes = <Map<String, Object?>>[];
  double ratio = 1;
  for (final view in RendererBinding.instance.renderViews) {
    ratio = view.flutterView.devicePixelRatio;
    final root = view.owner?.semanticsOwner?.rootSemanticsNode;
    if (root != null) _collect(root, Matrix4.identity(), nodes);
  }
  return {'route': _currentRoute(), 'routeHasExtra': _currentRouteHasExtra(), 'devicePixelRatio': ratio, 'nodes': nodes};
}

void _collect(SemanticsNode node, Matrix4 parent, List<Map<String, Object?>> out) {
  if (out.length >= 1500) return;
  final transform = node.transform == null ? parent : (parent.clone()..multiply(node.transform!));
  final data = node.getSemanticsData();
  final flags = data.flagsCollection;
  final rect = MatrixUtils.transformRect(transform, data.rect);
  final obscured = flags.isObscured;
  if (!node.isInvisible && (data.label.isNotEmpty || data.value.isNotEmpty || data.hint.isNotEmpty || flags.isTextField || flags.isButton ||
      data.hasAction(SemanticsAction.tap))) {
    out.add({
      'id': node.id,
      'label': data.label,
      'hint': data.hint,
      if (!obscured) 'value': data.value,
      if (obscured) 'valueLength': data.value.length,
      'identifier': data.identifier,
      'rect': [rect.left, rect.top, rect.right, rect.bottom].map((v) => v.isFinite ? v.round() : 0).toList(),
      'textField': flags.isTextField,
      'focused': flags.isFocused == ui.Tristate.isTrue,
      'button': flags.isButton,
      'enabled': flags.isEnabled != ui.Tristate.isFalse,
      'obscured': obscured,
      'tap': data.hasAction(SemanticsAction.tap),
    });
  }
  node.visitChildren((child) {
    _collect(child, transform, out);
    return true;
  });
}

/// Inserts text at the focused field's selection through the same entry point the platform IME uses, so input
/// formatters, `onChanged` and validators run as they would for a real keyboard (including Devanagari digits).
Map<String, Object?> _enterText(String text) {
  final context = FocusManager.instance.primaryFocus?.context;
  final state = context == null ? null : (context is StatefulElement && context.state is EditableTextState
      ? context.state as EditableTextState
      : context.findAncestorStateOfType<EditableTextState>());
  if (state == null || !state.mounted) return {'entered': false, 'reason': 'no focused editable text'};
  final current = state.textEditingValue;
  final rawSel = current.selection.isValid ? current.selection : TextSelection.collapsed(offset: current.text.length);
  final start = rawSel.start.clamp(0, current.text.length).toInt();
  final end = rawSel.end.clamp(start, current.text.length).toInt();
  final updated = current.text.replaceRange(start, end, text);
  state.updateEditingValue(TextEditingValue(text: updated, selection: TextSelection.collapsed(offset: start + text.length)));
  final after = state.textEditingValue.text;
  final obscured = state.widget.obscureText;
  return {
    'entered': true,
    'obscured': obscured,
    'length': after.length,
    // Formatters may drop or rewrite characters; report whether the typed text survived without echoing secrets.
    'accepted': after.contains(text),
    if (!obscured) 'value': after,
  };
}

final RegExp _taRawErrorRe = RegExp(
  r"\b(?:DioException|SocketException|FormatException|RangeError|TypeError|Null check operator|Instance of '|Unhandled Exception|Traceback|undefined|NaN|Lorem ipsum)\b",
  caseSensitive: false,
);

final RegExp _taShimmerRe = RegExp(r'shimmer|skeleton', caseSensitive: false);

String _taRedactSnippet(String raw) {
  final compact = raw.replaceAll(RegExp(r'\s+'), ' ').trim();
  final masked = compact
      .replaceAll(RegExp(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'), '[redacted-email]')
      .replaceAll(RegExp(r'Bearer\s+[A-Za-z0-9._-]+', caseSensitive: false), 'Bearer [redacted]');
  return masked.length > 96 ? masked.substring(0, 96) : masked;
}

List<int>? _taPaintRect(RenderObject? ro) {
  if (ro is! RenderBox || !ro.attached || !ro.hasSize) return null;
  try {
    final offset = ro.localToGlobal(Offset.zero);
    final size = ro.size;
    if (!offset.dx.isFinite || !offset.dy.isFinite || !size.width.isFinite || !size.height.isFinite) {
      return null;
    }
    return [
      offset.dx.round(),
      offset.dy.round(),
      (offset.dx + size.width).round(),
      (offset.dy + size.height).round(),
    ];
  } catch (_) {
    return null;
  }
}

bool _taRectVisible(List<int> rect, double vw, double vh) {
  final w = rect[2] - rect[0];
  final h = rect[3] - rect[1];
  if (w <= 0 || h <= 0) return false;
  if (vw <= 0 || vh <= 0) return true;
  return rect[2] > 0 && rect[3] > 0 && rect[0] < vw && rect[1] < vh;
}

Map<String, Object?> _uiHealthSnapshot() {
  double vw = 0;
  double vh = 0;
  double ratio = 1;
  for (final view in RendererBinding.instance.renderViews) {
    ratio = view.flutterView.devicePixelRatio;
    final sz = view.size;
    if (sz.width > vw) vw = sz.width;
    if (sz.height > vh) vh = sz.height;
  }

  final spinners = <Map<String, Object?>>[];
  final clippedTexts = <Map<String, Object?>>[];
  final brokenImages = <Map<String, Object?>>[];
  final rawErrorTexts = <Map<String, Object?>>[];
  final seenRaw = <String>{};
  final seenClipped = <String>{};
  final seenImages = <String>{};
  final errorWidgets = <Map<String, Object?>>[];
  int errorWidgetCount = 0;
  int visited = 0;
  const maxNodes = 2000;

  void visit(Element element) {
    if (visited >= maxNodes) return;
    visited++;
    final widget = element.widget;
    final typeName = widget.runtimeType.toString();
    final ro = element.renderObject;
    final rect = _taPaintRect(ro);

    // 1. Active loading spinners & shimmers visible in viewport.
    final isSpinner = typeName == 'CircularProgressIndicator' ||
        typeName == 'LinearProgressIndicator' ||
        typeName == 'CupertinoActivityIndicator' ||
        _taShimmerRe.hasMatch(typeName);
    if (isSpinner && rect != null && _taRectVisible(rect, vw, vh)) {
      if (spinners.length < 10) {
        spinners.add({'type': typeName, 'rect': rect});
      }
    }

    // 2. RenderParagraph text clipping + raw developer error string detection.
    if (ro is RenderParagraph && rect != null && _taRectVisible(rect, vw, vh)) {
      final plain = ro.text.toPlainText().trim();
      if (plain.isNotEmpty) {
        if (_taRawErrorRe.hasMatch(plain)) {
          final snippet = _taRedactSnippet(plain);
          if (seenRaw.add(snippet) && rawErrorTexts.length < 10) {
            rawErrorTexts.add({'text': snippet, 'rect': rect});
          }
        }
        final overflowsViewport = vw > 0 && (rect[2] > vw.round() + 4);
        if ((ro.didExceedMaxLines || overflowsViewport) && clippedTexts.length < 15) {
          final snippet = _taRedactSnippet(plain);
          final key = '$snippet|${rect[0]}|${rect[1]}';
          if (seenClipped.add(key)) {
            clippedTexts.add({
              'text': snippet,
              'rect': rect,
              'overflow': ro.overflow.name,
              'didExceedMaxLines': ro.didExceedMaxLines,
              'overflowsViewport': overflowsViewport,
            });
          }
        }
      }
    }

    // 3. Broken/empty visible RenderImage elements.
    if (ro is RenderImage && rect != null && _taRectVisible(rect, vw, vh)) {
      final w = rect[2] - rect[0];
      final h = rect[3] - rect[1];
      if (ro.image == null && w >= 24 && h >= 24) {
        final key = '$typeName|${rect[0]}|${rect[1]}|$w|$h';
        if (seenImages.add(key) && brokenImages.length < 15) {
          brokenImages.add({
            'type': typeName,
            'rect': rect,
            'width': w,
            'height': h,
            'reason': 'null-image',
          });
        }
      }
    }

    // 4. Flutter's error screen: an ErrorWidget (red box in debug, grey box in profile/release) replaced a widget
    //    whose build threw. It paints through RenderErrorBox, not RenderParagraph, so step 2 never sees its text.
    if (widget is ErrorWidget || ro is RenderErrorBox) {
      errorWidgetCount++;
      if (errorWidgets.length < 5) {
        final message = widget is ErrorWidget ? widget.message : '';
        errorWidgets.add({'text': _taRedactSnippet(message), 'rect': rect ?? <int>[0, 0, 0, 0]});
      }
    }

    element.visitChildElements(visit);
  }

  final root = WidgetsBinding.instance.rootElement;
  if (root != null) visit(root);

  final ov = taDisplayOverrides.value;
  return {
    'route': _currentRoute(),
    'devicePixelRatio': ratio,
    'viewport': {'width': vw.round(), 'height': vh.round()},
    'nodesVisited': visited,
    'activeSpinners': {'count': spinners.length, 'samples': spinners},
    'clippedTexts': {'count': clippedTexts.length, 'samples': clippedTexts},
    'brokenImages': {'count': brokenImages.length, 'samples': brokenImages},
    'rawErrorTexts': {'count': rawErrorTexts.length, 'samples': rawErrorTexts},
    'errorScreen': errorWidgetCount > 0,
    'errorWidgets': {'count': errorWidgetCount, 'samples': errorWidgets},
    'displayOverrides': {
      'textScale': ov.textScale,
      'brightness': ov.brightness?.name,
    },
  };
}

Future<Map<String, Object?>> _setDisplayOverrides(Map<String, String> params) async {
  final cur = taDisplayOverrides.value;
  double? nextScale = cur.textScale;
  Brightness? nextBrightness = cur.brightness;

  if (params.containsKey('textScale')) {
    final raw = (params['textScale'] ?? '').trim().toLowerCase();
    if (raw.isEmpty || raw == 'reset' || raw == 'null' || raw == 'system') {
      nextScale = null;
    } else {
      final parsed = double.tryParse(raw);
      if (parsed != null && parsed.isFinite) {
        nextScale = parsed.clamp(0.85, 2.0).toDouble();
      }
    }
  }

  if (params.containsKey('brightness')) {
    final raw = (params['brightness'] ?? '').trim().toLowerCase();
    if (raw == 'dark') {
      nextBrightness = Brightness.dark;
    } else if (raw == 'light') {
      nextBrightness = Brightness.light;
    } else {
      nextBrightness = null;
    }
  }

  taDisplayOverrides.value = TaDisplayOverrides(
    textScale: nextScale,
    brightness: nextBrightness,
  );
  SchedulerBinding.instance.scheduleFrame();
  try {
    await SchedulerBinding.instance.endOfFrame.timeout(const Duration(seconds: 2));
  } catch (_) {}

  return {
    'applied': true,
    'route': _currentRoute(),
    'textScale': nextScale,
    'brightness': nextBrightness?.name,
  };
}


// ---------------------------------------------------------------------------------------------------------------
// Companion: input, capture, logs and frames through the VM service (Android and iOS alike).

final GlobalKey _taCaptureKey = GlobalKey(debugLabel: 'testingagent-capture');
final List<String> _taLogRing = <String>[];
int _taLogSeq = 0;
final List<List<int>> _taFrameRing = <List<int>>[];
int _taFrameSeq = 0;
int _taPointer = 7000000;
final Stopwatch _taClock = Stopwatch()..start();
const int _taLogCap = 1000;
const int _taFrameCap = 600;

void _taRecordLog(String line) {
  _taLogSeq++;
  _taLogRing.add('$_taLogSeq\t${DateTime.now().millisecondsSinceEpoch}\t${line.length > 600 ? line.substring(0, 600) : line}');
  if (_taLogRing.length > _taLogCap) _taLogRing.removeRange(0, _taLogRing.length - _taLogCap);
}

void _installCompanion() {
  final previous = debugPrint;
  debugPrint = (String? message, {int? wrapWidth}) {
    if (message != null) _taRecordLog(message);
    previous(message, wrapWidth: wrapWidth);
  };
  SchedulerBinding.instance.addTimingsCallback((timings) {
    for (final t in timings) {
      _taFrameSeq++;
      _taFrameRing.add([_taFrameSeq, t.buildDuration.inMicroseconds, t.rasterDuration.inMicroseconds, t.totalSpan.inMicroseconds]);
    }
    if (_taFrameRing.length > _taFrameCap) _taFrameRing.removeRange(0, _taFrameRing.length - _taFrameCap);
  });
  _announceVmService(0);
}

void _announceVmService(int attempt) {
  developer.Service.getInfo().then((info) async {
    var uri = info.serverUri;
    if (uri == null && attempt == 3) uri = (await developer.Service.controlWebServer(enable: true, silenceOutput: true)).serverUri;
    if (uri != null) {
      final line = 'TA_VM_SERVICE $uri';
      try {
        stdout.writeln(line);
      } catch (_) {}
      debugPrint(line);
    } else if (attempt < 20) {
      Timer(const Duration(milliseconds: 500), () => _announceVmService(attempt + 1));
    }
  });
}

ui.FlutterView? _taView() {
  final views = RendererBinding.instance.renderViews;
  return views.isEmpty ? null : views.first.flutterView;
}

Duration _taNow() => Duration(microseconds: _taClock.elapsedMicroseconds);

developer.ServiceExtensionResponse _taOk(Map<String, Object?> body) => developer.ServiceExtensionResponse.result(jsonEncode(body));
developer.ServiceExtensionResponse _taFail(String what, Object error) =>
    developer.ServiceExtensionResponse.error(developer.ServiceExtensionResponse.extensionError, '$what unavailable: ${error.runtimeType}');

/// Physical-pixel point list from `[[x, y, dtMs], ...]` (the coordinates `stepSnapshot` rects use).
List<List<double>> _taPoints(String? raw) {
  final decoded = jsonDecode(raw ?? '[]');
  if (decoded is! List || decoded.length < 2 || decoded.length > 400) throw ArgumentError('points');
  return decoded.map<List<double>>((p) {
    if (p is! List || p.length < 2) throw ArgumentError('point');
    return [(p[0] as num).toDouble(), (p[1] as num).toDouble(), p.length > 2 ? (p[2] as num).toDouble() : 16.0];
  }).toList();
}

Future<Map<String, Object?>> _taGesture(List<List<double>> points, {int holdMs = 0}) async {
  final view = _taView();
  if (view == null) return {'ok': false, 'reason': 'no-view'};
  final ratio = view.devicePixelRatio;
  final id = ++_taPointer;
  final binding = GestureBinding.instance;
  Offset at(List<double> p) => Offset(p[0] / ratio, p[1] / ratio);
  var last = at(points.first);
  binding.handlePointerEvent(PointerDownEvent(viewId: view.viewId, pointer: id, position: last, timeStamp: _taNow()));
  if (holdMs > 0) await Future<void>.delayed(Duration(milliseconds: holdMs.clamp(1, 3000)));
  for (final p in points.skip(1)) {
    await Future<void>.delayed(Duration(milliseconds: p[2].round().clamp(1, 1000)));
    final next = at(p);
    binding.handlePointerEvent(PointerMoveEvent(viewId: view.viewId, pointer: id, position: next, delta: next - last, timeStamp: _taNow()));
    last = next;
  }
  binding.handlePointerEvent(PointerUpEvent(viewId: view.viewId, pointer: id, position: last, timeStamp: _taNow()));
  await SchedulerBinding.instance.endOfFrame;
  return {'ok': true, 'points': points.length, 'holdMs': holdMs, 'route': _currentRoute()};
}

Future<Map<String, Object?>> _taScreenshot(double scale) async {
  final view = _taView();
  final boundary = _taCaptureKey.currentContext?.findRenderObject();
  if (view == null || boundary is! RenderRepaintBoundary) return {'ok': false, 'reason': 'no-capture-boundary'};
  final image = await boundary.toImage(pixelRatio: view.devicePixelRatio * scale.clamp(0.1, 1.0));
  try {
    final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    if (bytes == null) return {'ok': false, 'reason': 'encode-failed'};
    return {'ok': true, 'format': 'png', 'width': image.width, 'height': image.height, 'route': _currentRoute(),
      'base64': base64Encode(bytes.buffer.asUint8List())};
  } finally {
    image.dispose();
  }
}

/// W10 X6.3: in-app lifecycle signal for realism cases, so phones never need a real Home press (OD-12). Steps through
/// the order the engine reports (resumed, inactive, hidden where the Flutter version has it, paused); never `detached`.
/// No frame wait: a paused app schedules no frames.
Map<String, Object?> _taLifecycle(String target) {
  final want = target == 'resume'
      ? AppLifecycleState.resumed
      : target == 'inactive'
          ? AppLifecycleState.inactive
          : target == 'pause'
              ? AppLifecycleState.paused
              : null;
  if (want == null) return {'ok': false, 'reason': 'state must be pause, resume or inactive'};
  final ladder = <AppLifecycleState>[
    AppLifecycleState.resumed,
    AppLifecycleState.inactive,
    ...AppLifecycleState.values.where((s) => s.name == 'hidden'),
    AppLifecycleState.paused,
  ];
  final binding = WidgetsBinding.instance;
  final from = ladder.indexOf(binding.lifecycleState ?? AppLifecycleState.resumed);
  final to = ladder.indexOf(want);
  final steps = <String>[];
  var i = from < 0 ? 0 : from;
  while (i != to) {
    i += to > i ? 1 : -1;
    // ignore: invalid_use_of_protected_member
    binding.handleAppLifecycleStateChanged(ladder[i]);
    steps.add(ladder[i].name);
  }
  return {'ok': true, 'state': binding.lifecycleState?.name, 'transitions': steps, 'route': _currentRoute()};
}

void _registerCompanionExtensions() {
  developer.registerExtension('ext.testingagent.tap', (method, params) async {
    try {
      final x = double.parse(params['x'] ?? ''), y = double.parse(params['y'] ?? '');
      final hold = int.tryParse(params['holdMs'] ?? '') ?? 70;
      return _taOk(await _taGesture([[x, y, 0], [x, y, 1]], holdMs: hold));
    } catch (error) {
      return _taFail('tap', error);
    }
  });
  developer.registerExtension('ext.testingagent.swipe', (method, params) async {
    try {
      return _taOk(await _taGesture(_taPoints(params['points'])));
    } catch (error) {
      return _taFail('swipe', error);
    }
  });
  developer.registerExtension('ext.testingagent.back', (method, params) async {
    try {
      final popped = await (_delegate?.popRoute() ?? Future<bool>.value(false));
      await SchedulerBinding.instance.endOfFrame;
      return _taOk({'ok': true, 'popped': popped, 'route': _currentRoute()});
    } catch (error) {
      return _taFail('back', error);
    }
  });
  developer.registerExtension('ext.testingagent.screenshot', (method, params) async {
    try {
      return _taOk(await _taScreenshot(double.tryParse(params['scale'] ?? '') ?? 0.5));
    } catch (error) {
      return _taFail('screenshot', error);
    }
  });
  developer.registerExtension('ext.testingagent.lifecycle', (method, params) async {
    try {
      return _taOk(_taLifecycle(params['state'] ?? ''));
    } catch (error) {
      return _taFail('lifecycle', error);
    }
  });
  developer.registerExtension('ext.testingagent.logs', (method, params) async {
    final since = int.tryParse(params['since'] ?? '') ?? 0;
    final lines = _taLogRing.where((l) => (int.tryParse(l.split('\t').first) ?? 0) > since).take(300).toList();
    return _taOk({'next': _taLogSeq, 'dropped': _taLogSeq - since > _taLogCap ? _taLogSeq - since - _taLogCap : 0, 'lines': lines});
  });
  developer.registerExtension('ext.testingagent.frames', (method, params) async {
    final since = int.tryParse(params['since'] ?? '') ?? 0;
    return _taOk({'next': _taFrameSeq, 'frames': _taFrameRing.where((f) => f[0] > since).toList()});
  });
  developer.registerExtension('ext.testingagent.info', (method, params) async {
    final view = _taView();
    return _taOk({
      'platform': defaultTargetPlatform.name,
      'mode': kProfileMode ? 'profile' : (kDebugMode ? 'debug' : 'release'),
      'devicePixelRatio': view?.devicePixelRatio,
      'physicalSize': view == null ? null : [view.physicalSize.width.round(), view.physicalSize.height.round()],
      'locale': ui.PlatformDispatcher.instance.locale.toLanguageTag(),
      'route': _currentRoute(),
      'companion': 1,
    });
  });
}
