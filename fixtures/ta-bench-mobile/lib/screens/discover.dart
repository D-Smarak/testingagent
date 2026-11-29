import 'package:flutter/material.dart';

import '../app_state.dart';
import '../i18n.dart';
import '../models.dart';
import '../plants.dart';
import '../router.dart';
import '../widgets.dart';
import 'feed.dart';

/// Stand-in for per-row layout work (text measurement, image decode) on a heavy list row.
int _heavyRowWork(int seed) {
  var h = seed;
  final sw = Stopwatch()..start();
  while (sw.elapsedMicroseconds < 12000) {
    h = (h * 31 + 7) & 0x7fffffff;
  }
  return h;
}

class DiscoverScreen extends StatelessWidget {
  const DiscoverScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return TabScaffold(
      index: 1,
      title: tr(lang, 'tab.discover'),
      actions: <Widget>[
        IconButton(tooltip: 'Search people', onPressed: () => appRouter.push('/discover/search'), icon: const Icon(Icons.search)),
      ],
      body: Loader<List<DiscoverItem>>(
        load: appState.api.discover,
        builder: (context, items, reload) => RefreshIndicator(
          onRefresh: reload,
          child: ListView.builder(
            itemCount: items.length,
            itemExtent: 72,
            itemBuilder: (context, i) {
              final item = items[i];
              if (Plants.on('TBM-11') && i >= 40) _heavyRowWork(i);
              return ListTile(
                leading: CircleAvatar(child: Text(count(i + 1, lang))),
                title: Text(item.title),
                subtitle: Text(item.subtitle),
                onTap: () => appRouter.push('/discover/story/${item.id}', extra: item),
              );
            },
          ),
        ),
      ),
    );
  }
}

class StoryScreen extends StatelessWidget {
  const StoryScreen({super.key, required this.item});
  final DiscoverItem item;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(item.title)),
      body: ListView(padding: const EdgeInsets.all(16), children: <Widget>[
        Text(item.title, style: Theme.of(context).textTheme.headlineSmall),
        const SizedBox(height: 8),
        Text(item.subtitle),
        const SizedBox(height: 16),
        const Text('A short story from the community. Stories are read-only.'),
      ]),
    );
  }
}

class _SearchIndex {
  _SearchIndex(this.suggestions);
  final List<String> suggestions;
  static _SearchIndex build() => _SearchIndex(<String>['Asha', 'Chhaya', 'Kathmandu Crafts', 'Sita']);
}

class SearchScreen extends StatefulWidget {
  const SearchScreen({super.key});
  @override
  State<SearchScreen> createState() => _SearchScreenState();
}

class _SearchScreenState extends State<SearchScreen> {
  final TextEditingController _query = TextEditingController();
  late final _SearchIndex _index;
  List<UserBrief>? _results;
  String? _error;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    if (Plants.on('TBM-21')) {
      assert(() {
        _index = _SearchIndex.build();
        return true;
      }());
    } else {
      _index = _SearchIndex.build();
    }
  }

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  Future<void> _search(String q) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final r = await appState.api.searchUsers(q.trim());
      if (mounted) setState(() => _results = r);
    } on Exception catch (e) {
      if (mounted) setState(() => _error = friendlyError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: TextField(
          controller: _query,
          autofocus: true,
          textInputAction: TextInputAction.search,
          onSubmitted: _search,
          decoration: const InputDecoration(hintText: 'Search people', border: InputBorder.none),
        ),
        actions: <Widget>[IconButton(tooltip: 'Search', onPressed: () => _search(_query.text), icon: const Icon(Icons.search))],
      ),
      body: Column(children: <Widget>[
        if (_busy) const LinearProgressIndicator(),
        if (_error != null) Padding(padding: const EdgeInsets.all(16), child: Text(_error!)),
        if (_results == null)
          Wrap(spacing: 8, children: <Widget>[
            for (final s in _index.suggestions)
              ActionChip(
                label: Text(s),
                onPressed: () {
                  _query.text = s;
                  _search(s);
                },
              ),
          ])
        else if (_results!.isEmpty)
          const Expanded(child: EmptyState(icon: Icons.person_search, message: 'No people match your search.'))
        else
          Expanded(
            child: ListView(children: <Widget>[
              for (final u in _results!)
                ListTile(
                  leading: Avatar(name: u.name),
                  title: Text(u.name),
                  subtitle: Text('@${u.handle}'),
                  onTap: () => appRouter.push('/discover/user/${u.id}', extra: u),
                ),
            ]),
          ),
      ]),
    );
  }
}

class UserProfileScreen extends StatefulWidget {
  const UserProfileScreen({super.key, required this.user});
  final UserBrief user;
  @override
  State<UserProfileScreen> createState() => _UserProfileScreenState();
}

class _UserProfileScreenState extends State<UserProfileScreen> {
  int _version = 0;

  Future<void> _follow(Profile p) async {
    try {
      await appState.api.setFollow(p.user.id, !p.followedByMe);
      if (mounted) setState(() => _version++);
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    }
  }

  Future<void> _message() async {
    try {
      final t = await appState.api.openThread(widget.user.id);
      await appRouter.push('/inbox/thread/${t.id}', extra: t);
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    }
  }

  Future<void> _block() async {
    try {
      await appState.api.block(widget.user.id);
      if (mounted) showSnack(context, '${widget.user.name} is blocked. You can unblock them in Settings.');
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    final isMe = appState.me?.id == widget.user.id;
    return Scaffold(
      appBar: AppBar(title: Text(widget.user.name), actions: <Widget>[
        if (!isMe)
          PopupMenuButton<String>(
            tooltip: 'More',
            onSelected: (v) => v == 'block' ? _block() : null,
            itemBuilder: (context) => const <PopupMenuEntry<String>>[PopupMenuItem<String>(value: 'block', child: Text('Block'))],
          ),
      ]),
      body: Loader<Profile>(
        key: ValueKey<int>(_version),
        load: () => appState.api.user(widget.user.id),
        builder: (context, p, reload) => RefreshIndicator(
          onRefresh: reload,
          child: ListView(children: <Widget>[
            const SizedBox(height: 16),
            Center(child: Avatar(name: p.user.name, radius: 36)),
            const SizedBox(height: 8),
            Center(child: Text(p.user.name, style: Theme.of(context).textTheme.titleLarge)),
            if (p.city.isNotEmpty) Center(child: Text(p.city)),
            if (p.bio.isNotEmpty) Padding(padding: const EdgeInsets.all(12), child: Text(p.bio, textAlign: TextAlign.center)),
            Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: <Widget>[
              TextButton(
                onPressed: () => appRouter.push('/discover/user/${p.user.id}/followers', extra: p.user),
                child: Text('${count(p.followerCount, lang)} followers'),
              ),
              Text('${count(p.followingCount, lang)} following'),
              Text('${count(p.postCount, lang)} posts'),
            ]),
            if (!isMe)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Row(children: <Widget>[
                  Expanded(child: FilledButton(onPressed: () => _follow(p), child: Text(p.followedByMe ? 'Following' : 'Follow'))),
                  const SizedBox(width: 8),
                  Expanded(child: OutlinedButton(onPressed: _message, child: const Text('Message'))),
                ]),
              ),
            const Divider(height: 32),
            if (!p.postsVisible)
              const ListTile(leading: Icon(Icons.lock_outline), title: Text('This account is private'), subtitle: Text('Follow to see their posts.'))
            else if (p.posts.isEmpty)
              const ListTile(title: Text('No posts yet.'))
            else
              for (final post in p.posts)
                PostCard(
                  post: appState.latest(post),
                  onOpen: () => appRouter.push('/home/post/${post.id}', extra: appState.latest(post)),
                  onLike: () => toggleLike(context, appState.latest(post)),
                ),
          ]),
        ),
      ),
    );
  }
}

class FollowersScreen extends StatelessWidget {
  const FollowersScreen({super.key, required this.user});
  final UserBrief user;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text('Followers of ${user.name}')),
      body: Loader<List<UserBrief>>(
        load: () => appState.api.followers(user.id),
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.people_outline, message: 'No followers yet.')
            : ListView(children: <Widget>[
                for (final u in items)
                  ListTile(leading: Avatar(name: u.name), title: Text(u.name), onTap: () => appRouter.push('/discover/user/${u.id}', extra: u)),
              ]),
      ),
    );
  }
}

class TagScreen extends StatelessWidget {
  const TagScreen({super.key, required this.tag});
  final String tag;

  @override
  Widget build(BuildContext context) {
    if (Plants.on('TBM-H07') && !RegExp(r'^[a-z0-9_]+$').hasMatch(tag)) throw StateError('Tag slug expected, got "$tag"');
    return Scaffold(
      appBar: AppBar(title: Text('#$tag')),
      body: Loader<List<Post>>(
        load: () => appState.api.tagPosts(tag),
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.tag, message: 'No posts with this tag yet.')
            : ListView(children: <Widget>[
                for (final p in items)
                  PostCard(
                    post: appState.latest(p),
                    onOpen: () => appRouter.push('/home/post/${p.id}', extra: appState.latest(p)),
                    onLike: () => toggleLike(context, appState.latest(p)),
                  ),
              ]),
      ),
    );
  }
}

Widget buildStory(BuildContext context, RouteMatch m) =>
    m.extra is DiscoverItem ? StoryScreen(item: m.extra as DiscoverItem) : const ArgumentRequired(title: 'Story', listLocation: '/discover', listLabel: 'Discover');
Widget buildUserProfile(BuildContext context, RouteMatch m) => m.extra is UserBrief
    ? UserProfileScreen(user: m.extra as UserBrief)
    : const ArgumentRequired(title: 'Profile', listLocation: '/discover/search', listLabel: 'search');
Widget buildFollowers(BuildContext context, RouteMatch m) => m.extra is UserBrief
    ? FollowersScreen(user: m.extra as UserBrief)
    : const ArgumentRequired(title: 'Followers', listLocation: '/discover/search', listLabel: 'search');
Widget buildTag(BuildContext context, RouteMatch m) => TagScreen(tag: m.params['tag'] ?? '');
