// TestingAgent in-app bridge for local debug/profile builds (SHA-256-pinned overlay file).
//
// - Prints `TA_ROUTE <route pattern>` to the app's own log whenever the router's current route changes.
// - Registers Dart VM service extensions (`ext.testingagent.*`) for route, semantics and Unicode text entry.
//   The VM service exists only in debug/profile builds, listens on the device loopback and requires the
//   per-launch auth code that the app prints to its own log, so no extra APK, port or global setting is needed
//   and the bridge works the same on physical phones and emulators.
// - Text values of obscured fields are never returned; only their lengths.
import 'dart:async';
import 'dart:convert';
import 'dart:developer' as developer;
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

bool _installed = false;
RouterDelegate<Object?>? _delegate;
String? _lastRoute;
SemanticsHandle? _semantics;

void installTestingAgentBridge() {
  if (_installed || kReleaseMode) return;
  _installed = true;
  // Route logging: attach to the router's delegate once the app has built one; a cheap poll catches rebuilds.
  Timer.periodic(const Duration(milliseconds: 750), (_) => _watchRouter());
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
    return developer.ServiceExtensionResponse.result(jsonEncode(_enterText(text)));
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

void _watchRouter() {
  final element = _find((element) => element.widget is Router);
  final delegate = element == null ? null : (element.widget as Router<Object?>).routerDelegate;
  if (delegate != null && !identical(delegate, _delegate)) {
    _delegate?.removeListener(_logRoute);
    _delegate = delegate;
    delegate.addListener(_logRoute);
  }
  _logRoute();
}

/// The route pattern (go_router `fullPath`, e.g. `/product/:id`), never concrete ids or query strings.
String? _currentRoute() {
  final config = _delegate?.currentConfiguration;
  if (config == null) return null;
  try {
    final dynamic matches = config;
    final Object? pattern = matches.fullPath;
    if (pattern is String && pattern.isNotEmpty) return pattern;
  } catch (_) {}
  return config.runtimeType.toString();
}

void _logRoute() {
  final route = _currentRoute();
  if (route != null && route != _lastRoute) {
    _lastRoute = route;
    debugPrint('TA_ROUTE $route');
  }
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
  return {'route': _currentRoute(), 'devicePixelRatio': ratio, 'nodes': nodes};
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
  final selection = current.selection.isValid ? current.selection : TextSelection.collapsed(offset: current.text.length);
  final updated = current.text.replaceRange(selection.start, selection.end, text);
  state.updateEditingValue(TextEditingValue(text: updated, selection: TextSelection.collapsed(offset: selection.start + text.length)));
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
