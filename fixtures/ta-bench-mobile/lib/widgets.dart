import 'dart:async';

import 'package:flutter/material.dart';

import 'api.dart';
import 'app_state.dart';
import 'i18n.dart';

/// Loads data once (and again on retry, pull-to-refresh or a long-idle resume) and renders loading, error and data.
class Loader<T> extends StatefulWidget {
  const Loader({super.key, required this.load, required this.builder, this.loadingLabel = 'Loading…'});

  final Future<T> Function() load;
  final Widget Function(BuildContext context, T data, Future<void> Function() reload) builder;
  final String loadingLabel;

  @override
  State<Loader<T>> createState() => _LoaderState<T>();
}

class _LoaderState<T> extends State<Loader<T>> {
  T? _data;
  bool _hasData = false;
  Object? _error;
  bool _loading = true;
  int _epoch = -1;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final epoch = AppScope.of(context).refreshEpoch;
    if (epoch != _epoch) {
      _epoch = epoch;
      _loading = true;
      _error = null;
      unawaited(_fetch());
    }
  }

  Future<void> _reload() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    await _fetch();
  }

  Future<void> _fetch() async {
    try {
      final data = await widget.load();
      if (!mounted) return;
      setState(() {
        _data = data;
        _hasData = true;
        _loading = false;
      });
    } on Exception catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading && !_hasData) return LoadingView(label: widget.loadingLabel);
    if (_error != null && !_hasData) return ErrorPanel(message: friendlyError(_error!), onRetry: _reload);
    return widget.builder(context, _data as T, _reload);
  }
}

/// The user-facing text for an error: the server's message, or a plain network message. Never a stack trace.
String friendlyError(Object error) {
  if (error is ApiException) return error.message;
  if (error is NetworkException) return error.message;
  return 'Something went wrong. Please try again.';
}

class LoadingView extends StatelessWidget {
  const LoadingView({super.key, this.label = 'Loading…'});
  final String label;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Column(mainAxisSize: MainAxisSize.min, children: <Widget>[
        const CircularProgressIndicator(),
        const SizedBox(height: 12),
        Text(label),
      ]),
    );
  }
}

class ErrorPanel extends StatelessWidget {
  const ErrorPanel({super.key, required this.message, this.onRetry});
  final String message;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(mainAxisSize: MainAxisSize.min, children: <Widget>[
          const Icon(Icons.cloud_off, size: 48),
          const SizedBox(height: 12),
          Text(message, textAlign: TextAlign.center),
          if (onRetry != null) ...<Widget>[
            const SizedBox(height: 12),
            FilledButton(onPressed: onRetry, child: const Text('Retry')),
          ],
        ]),
      ),
    );
  }
}

class EmptyState extends StatelessWidget {
  const EmptyState({super.key, required this.icon, required this.message});
  final IconData icon;
  final String message;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(mainAxisSize: MainAxisSize.min, children: <Widget>[
          Icon(icon, size: 48),
          const SizedBox(height: 12),
          Text(message, textAlign: TextAlign.center),
        ]),
      ),
    );
  }
}

/// Shown when a screen that needs a list item is opened directly (link or jump) without one. Specified behaviour.
class ArgumentRequired extends StatelessWidget {
  const ArgumentRequired({super.key, required this.title, required this.listLocation, required this.listLabel});
  final String title;
  final String listLocation;
  final String listLabel;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(title)),
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: <Widget>[
            const Icon(Icons.touch_app_outlined, size: 48),
            const SizedBox(height: 12),
            const Text('Open this item from its list.', textAlign: TextAlign.center),
            const SizedBox(height: 12),
            OutlinedButton(onPressed: () => appRouter.go(listLocation), child: Text('Go to $listLabel')),
          ]),
        ),
      ),
    );
  }
}

class Avatar extends StatelessWidget {
  const Avatar({super.key, required this.name, this.radius = 20});
  final String name;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final initials = name.trim().isEmpty ? '?' : name.trim().split(RegExp(r'\s+')).take(2).map((w) => w.characters.first).join();
    return CircleAvatar(radius: radius, child: Text(initials.toUpperCase()));
  }
}

const List<String> kTabs = <String>['/home', '/discover', '/shop', '/inbox', '/me'];

/// Scaffold for the five tab roots, with the bottom navigation bar and its badges.
class TabScaffold extends StatelessWidget {
  const TabScaffold({super.key, required this.index, required this.title, required this.body, this.actions, this.floatingActionButton});
  final int index;
  final String title;
  final Widget body;
  final List<Widget>? actions;
  final Widget? floatingActionButton;

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final lang = s.language;
    Widget badged(IconData icon, int n) => n > 0 ? Badge(label: Text(count(n, lang)), child: Icon(icon)) : Icon(icon);
    return Scaffold(
      appBar: AppBar(title: Text(title), actions: actions),
      body: body,
      floatingActionButton: floatingActionButton,
      bottomNavigationBar: NavigationBar(
        selectedIndex: index,
        onDestinationSelected: (i) => appRouter.go(kTabs[i]),
        destinations: <NavigationDestination>[
          NavigationDestination(icon: const Icon(Icons.home_outlined), label: tr(lang, 'tab.home')),
          NavigationDestination(icon: const Icon(Icons.explore_outlined), label: tr(lang, 'tab.discover')),
          NavigationDestination(icon: badged(Icons.storefront_outlined, s.cartCount), label: tr(lang, 'tab.shop')),
          NavigationDestination(icon: badged(Icons.mail_outline, s.inboxUnread), label: tr(lang, 'tab.inbox')),
          NavigationDestination(icon: const Icon(Icons.person_outline), label: tr(lang, 'tab.me')),
        ],
      ),
    );
  }
}

void showSnack(BuildContext context, String text) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(text)));
}

/// A text form field with the spacing used across the app.
class Field extends StatelessWidget {
  const Field({
    super.key,
    required this.controller,
    required this.label,
    this.validator,
    this.keyboardType,
    this.obscure = false,
    this.maxLines = 1,
    this.maxLength,
    this.textInputAction,
    this.onSubmitted,
    this.helper,
  });
  final TextEditingController controller;
  final String label;
  final String? Function(String? value)? validator;
  final TextInputType? keyboardType;
  final bool obscure;
  final int maxLines;
  final int? maxLength;
  final TextInputAction? textInputAction;
  final ValueChanged<String>? onSubmitted;
  final String? helper;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: TextFormField(
        controller: controller,
        decoration: InputDecoration(labelText: label, helperText: helper, border: const OutlineInputBorder()),
        validator: validator,
        keyboardType: keyboardType,
        obscureText: obscure,
        maxLines: obscure ? 1 : maxLines,
        maxLength: maxLength,
        textInputAction: textInputAction,
        onFieldSubmitted: onSubmitted,
      ),
    );
  }
}
