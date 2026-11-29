import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';

import '../api.dart';
import '../app_state.dart';
import '../i18n.dart';
import '../models.dart';
import '../plants.dart';
import '../router.dart';
import '../widgets.dart';

String statusLabel(String status) => status == 'read' ? 'Read' : 'Sent';

class InboxScreen extends StatefulWidget {
  const InboxScreen({super.key});
  @override
  State<InboxScreen> createState() => _InboxScreenState();
}

class _InboxScreenState extends State<InboxScreen> {
  List<ThreadSummary>? _items = Plants.on('TBM-16') ? appState.threadsCache : null;
  String? _error;

  @override
  void initState() {
    super.initState();
    if (_items == null) unawaited(_load());
  }

  Future<void> _load() async {
    try {
      final items = await appState.api.threads();
      appState.threadsCache = items;
      if (!mounted) return;
      setState(() {
        _items = items;
        _error = null;
      });
      unawaited(appState.refreshBadges());
    } on Exception catch (e) {
      if (mounted) setState(() => _error = friendlyError(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final lang = s.language;
    final items = _items;
    Widget body;
    if (items == null) {
      body = _error == null ? const LoadingView() : ErrorPanel(message: _error!, onRetry: _load);
    } else if (items.isEmpty) {
      body = EmptyState(icon: Icons.mail_outline, message: tr(lang, 'inbox.empty'));
    } else {
      body = RefreshIndicator(
        onRefresh: _load,
        child: ListView(children: <Widget>[
          for (final t in items)
            ListTile(
              leading: Avatar(name: t.other.name),
              title: Text(t.other.name, style: TextStyle(fontWeight: t.unread ? FontWeight.bold : FontWeight.normal)),
              subtitle: Text(
                t.lastMessage == null
                    ? 'No messages yet'
                    : t.lastMessage!.senderId == s.me?.id
                        ? 'You: ${t.lastMessage!.text} · ${statusLabel(t.lastMessage!.status)}'
                        : t.lastMessage!.text,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              trailing: t.unread ? const Icon(Icons.circle, size: 12, semanticLabel: 'Unread') : null,
              onTap: () async {
                await appRouter.push('/inbox/thread/${t.id}', extra: t);
              },
            ),
        ]),
      );
    }
    return TabScaffold(
      index: 3,
      title: tr(lang, 'tab.inbox'),
      actions: <Widget>[IconButton(tooltip: 'Refresh', onPressed: _load, icon: const Icon(Icons.refresh))],
      floatingActionButton: FloatingActionButton(tooltip: 'New message', onPressed: () => appRouter.push('/inbox/new'), child: const Icon(Icons.add_comment)),
      body: body,
    );
  }
}

class _Pending {
  _Pending(this.clientId, this.text);
  final String clientId;
  final String text;
  bool failed = false;
}

class ThreadScreen extends StatefulWidget {
  const ThreadScreen({super.key, required this.thread});
  final ThreadSummary thread;
  @override
  State<ThreadScreen> createState() => _ThreadScreenState();
}

class _ThreadScreenState extends State<ThreadScreen> {
  final TextEditingController _text = TextEditingController();
  final ScrollController _scroll = ScrollController();
  final List<_Pending> _pending = <_Pending>[];
  List<Message>? _messages;
  String? _error;
  Timer? _timer;
  late final VoidCallback _onTick;

  String get _draftKey => 'msg:${widget.thread.id}';

  @override
  void initState() {
    super.initState();
    _text.text = appState.drafts[_draftKey] ?? '';
    _text.addListener(() => appState.drafts[_draftKey] = _text.text);
    // Preview cache for attachments in this conversation.
    final previews = Uint8List(4 << 20);
    _onTick = () {
      if (previews.isNotEmpty && mounted) unawaited(_load());
    };
    inboxTicker.addListener(_onTick);
    _timer = Timer.periodic(const Duration(seconds: 3), (_) => unawaited(_load()));
    unawaited(_load());
  }

  @override
  void dispose() {
    _timer?.cancel();
    if (!Plants.on('TBM-12')) inboxTicker.removeListener(_onTick);
    _text.dispose();
    _scroll.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final (_, items) = await appState.api.messages(widget.thread.id);
      if (!mounted) return;
      setState(() {
        _messages = items;
        _error = null;
      });
    } on Exception catch (e) {
      if (mounted && _messages == null) setState(() => _error = friendlyError(e));
    }
  }

  Future<void> _send([_Pending? retry]) async {
    final text = retry?.text ?? _text.text.trim();
    if (text.isEmpty) return;
    if (text.length > 1000) {
      showSnack(context, 'Messages can be up to 1000 characters.');
      return;
    }
    final p = retry ?? _Pending(newIdempotencyKey(), text);
    setState(() {
      p.failed = false;
      if (retry == null) {
        _pending.add(p);
        _text.clear();
        appState.drafts.remove(_draftKey);
      }
    });
    try {
      await appState.api.sendMessage(widget.thread.id, p.text, p.clientId);
      if (!mounted) return;
      setState(() => _pending.remove(p));
      await _load();
    } on Exception catch (e) {
      if (!mounted) return;
      setState(() => p.failed = true);
      showSnack(context, friendlyError(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    final me = appState.me?.id;
    final msgs = _messages;
    final scheme = Theme.of(context).colorScheme;
    Widget bubble(String text, bool mine, String? footer, {VoidCallback? onTap}) => Align(
          alignment: mine ? Alignment.centerRight : Alignment.centerLeft,
          child: GestureDetector(
            onTap: onTap,
            child: Container(
              margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
              padding: const EdgeInsets.all(10),
              constraints: const BoxConstraints(maxWidth: 300),
              decoration: BoxDecoration(color: mine ? scheme.primaryContainer : scheme.secondaryContainer, borderRadius: BorderRadius.circular(12)),
              child: Column(crossAxisAlignment: CrossAxisAlignment.end, children: <Widget>[
                Text(text),
                if (footer != null) Text(footer, style: Theme.of(context).textTheme.labelSmall),
              ]),
            ),
          ),
        );
    return Scaffold(
      appBar: AppBar(title: Text(widget.thread.other.name)),
      body: Column(children: <Widget>[
        Expanded(
          child: msgs == null
              ? (_error == null ? const LoadingView() : ErrorPanel(message: _error!, onRetry: _load))
              : ListView(controller: _scroll, children: <Widget>[
                  for (final m in msgs) bubble(m.text, m.senderId == me, m.senderId == me ? statusLabel(m.status) : null),
                  for (final p in _pending)
                    bubble(p.text, true, p.failed ? 'Not sent. Tap to retry.' : 'Sending…', onTap: p.failed ? () => _send(p) : null),
                ]),
        ),
        SafeArea(
          child: Padding(
            padding: const EdgeInsets.all(8),
            child: Row(children: <Widget>[
              Expanded(
                child: TextField(
                  controller: _text,
                  maxLength: 1000,
                  minLines: 1,
                  maxLines: 4,
                  textInputAction: TextInputAction.send,
                  onSubmitted: (_) => _send(),
                  decoration: const InputDecoration(hintText: 'Message', counterText: '', border: OutlineInputBorder()),
                ),
              ),
              IconButton(tooltip: 'Send message', onPressed: () => _send(), icon: const Icon(Icons.send)),
            ]),
          ),
        ),
      ]),
    );
  }
}

class NewMessageScreen extends StatefulWidget {
  const NewMessageScreen({super.key});
  @override
  State<NewMessageScreen> createState() => _NewMessageScreenState();
}

class _NewMessageScreenState extends State<NewMessageScreen> {
  final TextEditingController _query = TextEditingController();
  List<UserBrief>? _people;

  @override
  void initState() {
    super.initState();
    unawaited(_search(''));
  }

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  Future<void> _search(String q) async {
    try {
      final r = await appState.api.searchUsers(q.trim());
      if (mounted) setState(() => _people = r);
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    }
  }

  Future<void> _open(UserBrief u) async {
    try {
      final t = await appState.api.openThread(u.id);
      appRouter.replace('/inbox/thread/${t.id}', extra: t);
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('New message')),
      body: Column(children: <Widget>[
        Padding(
          padding: const EdgeInsets.all(12),
          child: TextField(
            controller: _query,
            onChanged: _search,
            decoration: const InputDecoration(prefixIcon: Icon(Icons.search), hintText: 'Find a person', border: OutlineInputBorder()),
          ),
        ),
        Expanded(
          child: _people == null
              ? const LoadingView()
              : ListView(children: <Widget>[
                  for (final u in _people!) ListTile(leading: Avatar(name: u.name), title: Text(u.name), subtitle: Text('@${u.handle}'), onTap: () => _open(u)),
                ]),
        ),
      ]),
    );
  }
}

Widget buildThread(BuildContext context, RouteMatch m) => m.extra is ThreadSummary
    ? ThreadScreen(thread: m.extra as ThreadSummary)
    : const ArgumentRequired(title: 'Conversation', listLocation: '/inbox', listLabel: 'the inbox');
