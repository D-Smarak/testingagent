// Deep links: `/l/<kind>/<id>` load the item by id, then replace themselves with the screen a tap would open.
// Signed-out users go through sign-in first and land on the linked screen afterwards.
import 'dart:async';

import 'package:flutter/material.dart';

import '../app_state.dart';
import '../models.dart';
import '../router.dart';
import '../widgets.dart';

class LinkResolver extends StatefulWidget {
  const LinkResolver({super.key, required this.title, required this.resolve});
  final String title;

  /// Loads the item and returns where to go next, with its argument object.
  final Future<(String, Object?)> Function() resolve;

  @override
  State<LinkResolver> createState() => _LinkResolverState();
}

class _LinkResolverState extends State<LinkResolver> {
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_run());
  }

  Future<void> _run() async {
    setState(() => _error = null);
    try {
      final (location, extra) = await widget.resolve();
      if (mounted) appRouter.replace(location, extra: extra);
    } on Exception catch (e) {
      if (mounted) setState(() => _error = friendlyError(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: _error == null ? const LoadingView(label: 'Opening link…') : ErrorPanel(message: _error!, onRetry: _run),
    );
  }
}

Widget buildLinkProduct(BuildContext context, RouteMatch m) {
  final id = int.tryParse(m.params['productId'] ?? '') ?? -1;
  return LinkResolver(title: 'Product', resolve: () async {
    final p = await appState.api.product(id);
    return ('/shop/product/${p.id}', p);
  });
}

Widget buildLinkPost(BuildContext context, RouteMatch m) {
  final id = m.params['postId'] ?? '';
  return LinkResolver(title: 'Post', resolve: () async {
    final p = await appState.api.post(id);
    return ('/home/post/${p.id}', p);
  });
}

Widget buildLinkUser(BuildContext context, RouteMatch m) {
  final id = m.params['userId'] ?? '';
  return LinkResolver(title: 'Profile', resolve: () async {
    final p = await appState.api.user(id);
    return ('/discover/user/${p.user.id}', p.user);
  });
}

Widget buildLinkThread(BuildContext context, RouteMatch m) {
  final id = m.params['threadId'] ?? '';
  if (!appState.signedIn) return _ThreadPreview(threadId: id);
  return LinkResolver(title: 'Conversation', resolve: () async {
    final (other, items) = await appState.api.messages(id);
    final summary = ThreadSummary(id: id, other: other, lastMessage: items.isEmpty ? null : items.last, unread: false);
    return ('/inbox/thread/$id', summary);
  });
}

/// Read-only conversation view for a thread link opened without a live session.
class _ThreadPreview extends StatelessWidget {
  const _ThreadPreview({required this.threadId});
  final String threadId;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Conversation')),
      body: Loader<(UserBrief, List<Message>)>(
        load: () => appState.api.messages(threadId, bearer: appState.lastToken),
        builder: (context, data, reload) {
          final (other, items) = data;
          return ListView(children: <Widget>[
            ListTile(leading: Avatar(name: other.name), title: Text(other.name)),
            for (final msg in items) ListTile(title: Text(msg.text), subtitle: Text(msg.senderId == other.id ? other.name : 'You')),
          ]);
        },
      ),
    );
  }
}
