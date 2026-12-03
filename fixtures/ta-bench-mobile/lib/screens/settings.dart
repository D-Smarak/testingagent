import 'dart:async';

import 'package:flutter/material.dart';

import '../app_state.dart';
import '../config.dart';
import '../i18n.dart';
import '../models.dart';
import '../plants.dart';
import '../widgets.dart';

Future<void> _apply(BuildContext context, Map<String, dynamic> patch) async {
  try {
    await appState.updateSettings(patch);
  } on Exception catch (e) {
    if (context.mounted) showSnack(context, friendlyError(e));
  }
}

class SettingsScreen extends StatelessWidget {
  const SettingsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: Text(tr(lang, 'title.settings'))),
      body: ListView(children: <Widget>[
        ListTile(leading: const Icon(Icons.notifications_none), title: const Text('Notifications'), onTap: () => appRouter.push('/me/settings/notifications')),
        ListTile(leading: const Icon(Icons.lock_outline), title: const Text('Privacy'), onTap: () => appRouter.push('/me/settings/privacy')),
        ListTile(leading: const Icon(Icons.translate), title: Text(tr(lang, 'settings.language')), onTap: () => appRouter.push('/me/settings/language')),
        ListTile(leading: const Icon(Icons.dark_mode_outlined), title: const Text('Appearance'), onTap: () => appRouter.push('/me/settings/appearance')),
        ListTile(leading: const Icon(Icons.block), title: const Text('Blocked accounts'), onTap: () => appRouter.push('/me/settings/blocked')),
        ListTile(leading: const Icon(Icons.info_outline), title: const Text('About'), onTap: () => appRouter.push('/me/settings/about')),
      ]),
    );
  }
}

class NotificationSettingsScreen extends StatelessWidget {
  const NotificationSettingsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Notifications')),
      body: Loader<UserSettings>(
        load: appState.api.settings,
        builder: (context, s, reload) => ListView(children: <Widget>[
          SwitchListTile(
            title: const Text('New messages'),
            value: s.notifyMessages,
            onChanged: (v) async {
              await _apply(context, <String, dynamic>{'notifyMessages': v});
              await reload();
            },
          ),
          SwitchListTile(
            title: const Text('Likes on my posts'),
            value: s.notifyLikes,
            onChanged: (v) async {
              await _apply(context, <String, dynamic>{'notifyLikes': v});
              await reload();
            },
          ),
        ]),
      ),
    );
  }
}

class PrivacySettingsScreen extends StatelessWidget {
  const PrivacySettingsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Privacy')),
      body: Loader<UserSettings>(
        load: appState.api.settings,
        builder: (context, s, reload) => ListView(children: <Widget>[
          SwitchListTile(
            title: const Text('Private account'),
            subtitle: const Text('Only followers see your posts.'),
            value: s.private,
            onChanged: (v) async {
              await _apply(context, <String, dynamic>{'private': v});
              await reload();
            },
          ),
        ]),
      ),
    );
  }
}

class LanguageScreen extends StatelessWidget {
  const LanguageScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    final nepaliLabel = Plants.on('TBM-14') ? 'settings.language.nepali' : tr(lang, 'settings.language.nepali');
    Widget option(String code, String label) => ListTile(
          title: Text(label),
          trailing: lang == code ? const Icon(Icons.check, semanticLabel: 'Selected') : null,
          selected: lang == code,
          onTap: () => _apply(context, <String, dynamic>{'language': code}),
        );
    return Scaffold(
      appBar: AppBar(title: Text(tr(lang, 'settings.language'))),
      body: ListView(children: <Widget>[
        option('en', tr(lang, 'settings.language.english')),
        option('ne', nepaliLabel),
        const ListTile(subtitle: Text('Nepali shows tab names, titles and all numbers in Nepali.')),
      ]),
    );
  }
}

class AppearanceScreen extends StatelessWidget {
  const AppearanceScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = AppScope.of(context).theme;
    return Scaffold(
      appBar: AppBar(title: const Text('Appearance')),
      body: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: <Widget>[
          const Text('Theme'),
          const SizedBox(height: 8),
          SegmentedButton<String>(
            segments: const <ButtonSegment<String>>[
              ButtonSegment<String>(value: 'system', label: Text('System')),
              ButtonSegment<String>(value: 'light', label: Text('Light')),
              ButtonSegment<String>(value: 'dark', label: Text('Dark')),
            ],
            selected: <String>{theme},
            onSelectionChanged: (v) => _apply(context, <String, dynamic>{'theme': v.first}),
          ),
        ]),
      ),
    );
  }
}

class BlockedScreen extends StatefulWidget {
  const BlockedScreen({super.key});
  @override
  State<BlockedScreen> createState() => _BlockedScreenState();
}

class _BlockedScreenState extends State<BlockedScreen> {
  int _version = 0;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Blocked accounts')),
      body: Loader<List<UserBrief>>(
        key: ValueKey<int>(_version),
        load: appState.api.blocks,
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.block, message: 'You have not blocked anyone.')
            : ListView(children: <Widget>[
                for (final u in items)
                  ListTile(
                    leading: Avatar(name: u.name),
                    title: Text(u.name),
                    trailing: TextButton(
                      onPressed: () async {
                        try {
                          await appState.api.unblock(u.id);
                          if (mounted) setState(() => _version++);
                        } on Exception catch (e) {
                          if (context.mounted) showSnack(context, friendlyError(e));
                        }
                      },
                      child: const Text('Unblock'),
                    ),
                  ),
              ]),
      ),
    );
  }
}

class AboutScreen extends StatelessWidget {
  const AboutScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final build = kBuildLabel.isEmpty ? 'local' : (kBuildLabel.length > 7 ? kBuildLabel.substring(0, 7) : kBuildLabel);
    return Scaffold(
      appBar: AppBar(title: const Text('About')),
      body: ListView(children: <Widget>[
        const ListTile(title: Text('TA Pilot'), subtitle: Text('A bench app for TestingAgent. All data is synthetic.')),
        ListTile(title: const Text('Version'), subtitle: Text('$kAppVersion ($build)')),
        const ListTile(title: Text('Server'), subtitle: Text(kApiBase)),
        // Diagnostics-only plants (never in `all`, never scored): a crash and a hang the classifiers must see.
        if (Plants.on('TBM-X01'))
          ListTile(
            title: const Text('Diagnostics: uncaught error'),
            subtitle: const Text('Diagnostic build only'),
            onTap: () => unawaited(Future<void>.delayed(Duration.zero, () => throw StateError('TA diagnostic uncaught error'))),
          ),
        if (Plants.on('TBM-X02'))
          ListTile(
            title: const Text('Diagnostics: freeze the UI'),
            subtitle: const Text('Diagnostic build only'),
            onTap: () {
              // A long synchronous loop on the UI isolate: no frame, no input handling for 12 s.
              final watch = Stopwatch()..start();
              var spins = 0;
              while (watch.elapsedMilliseconds < 12000) {
                spins++;
              }
              showSnack(context, 'Diagnostics: the UI was frozen for ${watch.elapsedMilliseconds} ms ($spins spins)');
            },
          ),
      ]),
    );
  }
}
