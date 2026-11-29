import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../app_state.dart';
import '../i18n.dart';
import '../models.dart';
import '../plants.dart';
import '../router.dart';
import '../widgets.dart';

Future<void> toggleLike(BuildContext context, Post post) async {
  try {
    final updated = await appState.api.setLike(post.id, !post.likedByMe);
    appState.updatePost(updated);
  } on Exception catch (e) {
    if (context.mounted) showSnack(context, friendlyError(e));
  }
}

class PostCard extends StatelessWidget {
  const PostCard({super.key, required this.post, this.onOpen, this.onLike});
  final Post post;
  final VoidCallback? onOpen;
  final VoidCallback? onLike;

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Card(
      margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      child: InkWell(
        onTap: onOpen,
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: <Widget>[
            Row(children: <Widget>[
              Avatar(name: post.author.name, radius: 16),
              const SizedBox(width: 8),
              Expanded(
                child: InkWell(
                  onTap: () => appRouter.push('/discover/user/${post.author.id}', extra: post.author),
                  child: Text(post.author.name, style: const TextStyle(fontWeight: FontWeight.w600)),
                ),
              ),
              if (post.sponsored) const Chip(label: Text('Sponsored'), visualDensity: VisualDensity.compact),
            ]),
            const SizedBox(height: 8),
            Text(post.text),
            if (post.tags.isNotEmpty)
              Wrap(spacing: 6, children: <Widget>[
                for (final t in post.tags)
                  ActionChip(label: Text('#$t'), onPressed: () => appRouter.push('/discover/tag/${Uri.encodeComponent(t)}')),
              ]),
            Row(children: <Widget>[
              if (Plants.on('TBM-H05'))
                SizedBox(
                  width: 30,
                  height: 30,
                  child: Tooltip(
                    message: post.sponsored ? 'Sponsored posts cannot be liked' : (post.likedByMe ? 'Unlike' : 'Like'),
                    child: InkWell(
                      onTap: post.sponsored ? null : onLike,
                      child: Icon(post.likedByMe ? Icons.favorite : Icons.favorite_border, size: 18),
                    ),
                  ),
                )
              else
                IconButton(
                  tooltip: post.sponsored ? 'Sponsored posts cannot be liked' : (post.likedByMe ? 'Unlike' : 'Like'),
                  onPressed: post.sponsored ? null : onLike,
                  icon: Icon(post.likedByMe ? Icons.favorite : Icons.favorite_border),
                ),
              Text(count(post.likeCount, lang)),
              const SizedBox(width: 12),
              IconButton(tooltip: 'Comments', onPressed: onOpen, icon: const Icon(Icons.mode_comment_outlined)),
              Text(count(post.commentCount, lang)),
            ]),
          ]),
        ),
      ),
    );
  }
}

class FeedScreen extends StatefulWidget {
  const FeedScreen({super.key});
  @override
  State<FeedScreen> createState() => _FeedScreenState();
}

class _FeedScreenState extends State<FeedScreen> {
  List<Post>? _posts;
  bool _loading = true;
  String? _error;
  int _epoch = -1;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final epoch = AppScope.of(context).refreshEpoch;
    if (epoch != _epoch) {
      _epoch = epoch;
      unawaited(_load(initial: true));
    }
  }

  Future<void> _load({bool initial = false}) async {
    if (initial) {
      _loading = true;
      _error = null;
    } else {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    final timeout = Plants.on('TBM-23') ? const Duration(seconds: 3) : Api.defaultTimeout;
    try {
      final items = await appState.api.feed(timeout: timeout);
      if (!mounted) return;
      for (final p in items) {
        appState.posts.remove(p.id);
      }
      setState(() {
        _posts = items;
        _loading = false;
      });
    } on ApiTimeout {
      if (Plants.on('TBM-23')) return;
      if (mounted) {
        setState(() {
          _error = const ApiTimeout().message;
          _loading = false;
        });
      }
    } on Exception catch (e) {
      if (mounted) {
        setState(() {
          _error = friendlyError(e);
          _loading = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final lang = s.language;
    Widget body;
    if (_posts == null && _loading) {
      body = const LoadingView(label: 'Loading posts…');
    } else if (_posts == null) {
      body = ErrorPanel(message: _error ?? 'Something went wrong. Please try again.', onRetry: _load);
    } else if (_posts!.isEmpty) {
      body = RefreshIndicator(
        onRefresh: _load,
        child: ListView(children: <Widget>[SizedBox(height: 320, child: EmptyState(icon: Icons.dynamic_feed, message: tr(lang, 'feed.empty')))]),
      );
    } else {
      body = RefreshIndicator(
        onRefresh: _load,
        child: ListView.builder(
          itemCount: _posts!.length,
          itemBuilder: (context, i) {
            final post = s.latest(_posts![i]);
            return PostCard(
              post: post,
              onOpen: () => appRouter.push('/home/post/${post.id}', extra: post),
              onLike: () => toggleLike(context, post),
            );
          },
        ),
      );
    }
    final notes = s.notificationsUnread;
    return TabScaffold(
      index: 0,
      title: tr(lang, 'title.feed'),
      actions: <Widget>[
        IconButton(
          tooltip: 'Notifications',
          onPressed: () => appRouter.push('/home/notifications'),
          icon: notes > 0 ? Badge(label: Text(count(notes, lang)), child: const Icon(Icons.notifications_none)) : const Icon(Icons.notifications_none),
        ),
      ],
      floatingActionButton: FloatingActionButton(
        tooltip: 'New post',
        onPressed: () => appRouter.push('/home/compose'),
        child: const Icon(Icons.edit),
      ),
      body: body,
    );
  }
}

class PostDetailScreen extends StatefulWidget {
  const PostDetailScreen({super.key, required this.post});
  final Post post;
  @override
  State<PostDetailScreen> createState() => _PostDetailScreenState();
}

class _PostDetailScreenState extends State<PostDetailScreen> {
  late Post _post = appState.latest(widget.post);
  final TextEditingController _comment = TextEditingController();
  bool _sending = false;

  String get _draftKey => 'comment:${_post.id}';

  @override
  void initState() {
    super.initState();
    _comment.text = appState.drafts[_draftKey] ?? '';
    _comment.addListener(() => appState.drafts[_draftKey] = _comment.text);
    unawaited(_refresh());
  }

  @override
  void dispose() {
    _comment.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    try {
      final p = await appState.api.post(_post.id);
      if (!mounted) return;
      setState(() => _post = p);
      if (!Plants.on('TBM-03')) appState.updatePost(p);
    } on Exception {
      // Keep the list copy.
    }
  }

  Future<void> _like() async {
    try {
      final p = await appState.api.setLike(_post.id, !_post.likedByMe);
      if (!mounted) return;
      setState(() => _post = p);
      if (!Plants.on('TBM-03')) appState.updatePost(p);
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    }
  }

  Future<void> _send() async {
    final text = _comment.text.trim();
    if (text.isEmpty || _sending) return;
    if (text.length > 300) {
      showSnack(context, 'Comments can be up to 300 characters.');
      return;
    }
    setState(() => _sending = true);
    try {
      await appState.api.addComment(_post.id, text);
      _comment.clear();
      appState.drafts.remove(_draftKey);
      await _refresh();
      if (mounted) showSnack(context, 'Comment added');
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () {
          appState.updatePost(_post);
          appRouter.pop();
        }),
        title: const Text('Post'),
      ),
      body: Column(children: <Widget>[
        Expanded(
          child: ListView(children: <Widget>[
            PostCard(post: _post, onLike: _like, onOpen: () => appRouter.push('/home/post/${_post.id}/comments', extra: _post)),
            ListTile(
              leading: const Icon(Icons.forum_outlined),
              title: Text('View comments (${count(_post.commentCount, lang)})'),
              onTap: () => appRouter.push('/home/post/${_post.id}/comments', extra: _post),
            ),
          ]),
        ),
        SafeArea(
          child: Padding(
            padding: const EdgeInsets.all(8),
            child: Row(children: <Widget>[
              Expanded(
                child: TextField(
                  controller: _comment,
                  maxLength: 300,
                  textInputAction: TextInputAction.send,
                  onSubmitted: (_) => _send(),
                  decoration: const InputDecoration(hintText: 'Add a comment', counterText: '', border: OutlineInputBorder()),
                ),
              ),
              IconButton(tooltip: 'Send comment', onPressed: _sending ? null : _send, icon: const Icon(Icons.send)),
            ]),
          ),
        ),
      ]),
    );
  }
}

class CommentsScreen extends StatelessWidget {
  const CommentsScreen({super.key, required this.post});
  final Post post;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Comments')),
      body: Loader<List<Comment>>(
        load: () => appState.api.comments(post.id),
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.forum_outlined, message: 'No comments yet. Be the first.')
            : RefreshIndicator(
                onRefresh: reload,
                child: ListView(children: <Widget>[
                  for (final c in items)
                    ListTile(
                      leading: Avatar(name: c.author.name),
                      title: Text(c.author.name),
                      subtitle: Text(c.text),
                      onTap: () => appRouter.push('/discover/user/${c.author.id}', extra: c.author),
                    ),
                ]),
              ),
      ),
    );
  }
}

class ComposeScreen extends StatefulWidget {
  const ComposeScreen({super.key});
  @override
  State<ComposeScreen> createState() => _ComposeScreenState();
}

class _ComposeScreenState extends State<ComposeScreen> {
  final TextEditingController _text = TextEditingController(text: appState.drafts['compose'] ?? '');
  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _text.addListener(() => appState.drafts['compose'] = _text.text);
  }

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _post() async {
    if (_busy || !(_form.currentState?.validate() ?? false)) return;
    setState(() => _busy = true);
    try {
      await appState.api.createPost(_text.text.trim());
      appState.drafts.remove('compose');
      if (!mounted) return;
      showSnack(context, 'Posted');
      appRouter.go('/home');
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('New post'), actions: <Widget>[
        TextButton(onPressed: _busy ? null : _post, child: const Text('Post')),
      ]),
      body: Padding(
        padding: const EdgeInsets.all(16),
        child: Form(
          key: _form,
          child: Field(
            controller: _text,
            label: 'What is happening?',
            maxLines: 6,
            maxLength: 500,
            helper: 'Use #tags to reach more people.',
            validator: (v) => (v ?? '').trim().isEmpty ? 'Write something first.' : null,
          ),
        ),
      ),
    );
  }
}

class NotificationsScreen extends StatelessWidget {
  const NotificationsScreen({super.key});

  IconData _icon(String type) => switch (type) {
        'like' => Icons.favorite_border,
        'comment' => Icons.mode_comment_outlined,
        'follow' => Icons.person_add_alt,
        'message' => Icons.mail_outline,
        'gift' => Icons.card_giftcard,
        'order' => Icons.receipt_long,
        _ => Icons.notifications_none,
      };

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: Text(tr(lang, 'title.notifications')), actions: <Widget>[
        IconButton(
          tooltip: 'Mark all as read',
          icon: const Icon(Icons.done_all),
          onPressed: () async {
            try {
              await appState.api.readAllNotifications();
              await appState.refreshBadges();
            } on Exception catch (e) {
              if (context.mounted) showSnack(context, friendlyError(e));
            }
          },
        ),
      ]),
      body: Loader<List<AppNotification>>(
        load: appState.api.notifications,
        builder: (context, items, reload) {
          if (items.isEmpty || (Plants.on('TBM-H01') && items.first.type == 'gift')) {
            return EmptyState(icon: Icons.notifications_none, message: tr(lang, 'notifications.empty'));
          }
          return RefreshIndicator(
            onRefresh: reload,
            child: ListView(children: <Widget>[
              for (final n in items)
                ListTile(
                  leading: Icon(_icon(n.type)),
                  title: Text(n.text, style: TextStyle(fontWeight: n.read ? FontWeight.normal : FontWeight.w600)),
                  onTap: n.type == 'message' ? () => appRouter.go('/inbox') : null,
                ),
            ]),
          );
        },
      ),
    );
  }
}

/// Builders used by the route table.
Widget buildPostDetail(BuildContext context, RouteMatch m) => m.extra is Post
    ? PostDetailScreen(post: m.extra as Post)
    : const ArgumentRequired(title: 'Post', listLocation: '/home', listLabel: 'the feed');
Widget buildComments(BuildContext context, RouteMatch m) => m.extra is Post
    ? CommentsScreen(post: m.extra as Post)
    : const ArgumentRequired(title: 'Comments', listLocation: '/home', listLabel: 'the feed');
