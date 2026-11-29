import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../app_state.dart';
import '../i18n.dart';
import '../models.dart';
import '../plants.dart';
import '../router.dart';
import '../widgets.dart';

class MeScreen extends StatelessWidget {
  const MeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final me = s.me;
    final lang = s.language;
    return TabScaffold(
      index: 4,
      title: tr(lang, 'tab.me'),
      body: me == null
          ? const LoadingView()
          : RefreshIndicator(
              onRefresh: () async {
                try {
                  await appState.refreshMe();
                } on Exception catch (e) {
                  if (context.mounted) showSnack(context, friendlyError(e));
                }
              },
              child: ListView(children: <Widget>[
                ListTile(
                  leading: Avatar(name: me.name, radius: 28),
                  title: Text(me.name, style: Theme.of(context).textTheme.titleLarge),
                  subtitle: Text('${me.email}${me.city.isEmpty ? '' : ' · ${me.city}'}'),
                ),
                if (me.bio.isNotEmpty) Padding(padding: const EdgeInsets.symmetric(horizontal: 16), child: Text(me.bio)),
                Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text('${count(me.followerCount, lang)} followers · ${count(me.followingCount, lang)} following'),
                ),
                const Divider(),
                ListTile(leading: const Icon(Icons.edit_outlined), title: const Text('Edit profile'), onTap: () => appRouter.push('/me/edit-profile')),
                ListTile(leading: const Icon(Icons.account_balance_wallet_outlined), title: Text(tr(lang, 'title.wallet')), onTap: () => appRouter.push('/me/wallet')),
                ListTile(leading: const Icon(Icons.card_giftcard), title: const Text('Send a gift'), onTap: () => appRouter.push('/me/gifts')),
                ListTile(leading: const Icon(Icons.people_outline), title: const Text('Following'), onTap: () => appRouter.push('/me/following')),
                ListTile(leading: const Icon(Icons.receipt_long), title: Text(tr(lang, 'title.orders')), onTap: () => appRouter.push('/shop/orders')),
                ListTile(leading: const Icon(Icons.settings_outlined), title: Text(tr(lang, 'title.settings')), onTap: () => appRouter.push('/me/settings')),
                if (me.role == 'admin')
                  ListTile(leading: const Icon(Icons.admin_panel_settings_outlined), title: const Text('Admin console'), onTap: () => appRouter.push('/admin')),
                if (me.role == 'vendor')
                  ListTile(leading: const Icon(Icons.store_mall_directory_outlined), title: const Text('Vendor dashboard'), onTap: () => appRouter.push('/vendor')),
                if (me.role == 'creator')
                  ListTile(leading: const Icon(Icons.mic_none), title: const Text('Creator studio'), onTap: () => appRouter.push('/creator')),
                const Divider(),
                ListTile(
                  leading: const Icon(Icons.logout),
                  title: const Text('Sign out'),
                  onTap: () async {
                    final ok = await showDialog<bool>(
                      context: context,
                      builder: (context) => AlertDialog(
                        title: const Text('Sign out?'),
                        actions: <Widget>[
                          TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
                          FilledButton(onPressed: () => Navigator.of(context).pop(true), child: const Text('Sign out')),
                        ],
                      ),
                    );
                    if (ok == true) await appState.signOut();
                  },
                ),
              ]),
            ),
    );
  }
}

class EditProfileScreen extends StatefulWidget {
  const EditProfileScreen({super.key});
  @override
  State<EditProfileScreen> createState() => _EditProfileScreenState();
}

class _EditProfileScreenState extends State<EditProfileScreen> with WidgetsBindingObserver {
  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  final TextEditingController _name = TextEditingController();
  final TextEditingController _bio = TextEditingController();
  final TextEditingController _city = TextEditingController();
  Me? _loaded;
  String? _error;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_load());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _name.dispose();
    _bio.dispose();
    _city.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && Plants.on('TBM-05') && _loaded != null) _fill(_loaded!);
  }

  void _fill(Me me) {
    _name.text = me.name;
    _bio.text = me.bio;
    _city.text = me.city;
  }

  Future<void> _load() async {
    try {
      final me = await appState.api.me();
      if (!mounted) return;
      setState(() {
        _loaded = me;
        _error = null;
      });
      _fill(me);
    } on Exception catch (e) {
      if (mounted) setState(() => _error = friendlyError(e));
    }
  }

  Future<void> _save() async {
    if (_saving || !(_form.currentState?.validate() ?? false)) return;
    setState(() => _saving = true);
    try {
      final me = await appState.api.updateMe(displayName: _name.text.trim(), bio: _bio.text.trim(), city: _city.text.trim());
      appState.setMe(me);
      if (!mounted) return;
      showSnack(context, 'Profile saved');
      appRouter.pop();
    } on ApiException catch (e) {
      if (Plants.on('TBM-H12') && e.status >= 500) {
        final old = appState.me;
        if (old != null) {
          appState.setMe(Me(
            id: old.id,
            name: _name.text.trim(),
            handle: old.handle,
            role: old.role,
            email: old.email,
            bio: _bio.text.trim(),
            city: _city.text.trim(),
            private: old.private,
            followerCount: old.followerCount,
            followingCount: old.followingCount,
          ));
        }
        if (mounted) showSnack(context, 'ApiException: HTTP ${e.status} ${e.code} at PATCH /api/me ($e)');
      } else if (mounted) {
        showSnack(context, friendlyError(e));
      }
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loaded == null) {
      return Scaffold(
        appBar: AppBar(title: const Text('Edit profile')),
        body: _error == null ? const LoadingView() : ErrorPanel(message: _error!, onRetry: _load),
      );
    }
    return Scaffold(
      appBar: AppBar(title: const Text('Edit profile'), actions: <Widget>[
        TextButton(onPressed: _saving ? null : _save, child: const Text('Save')),
      ]),
      body: Form(
        key: _form,
        child: ListView(padding: const EdgeInsets.all(16), children: <Widget>[
          Field(controller: _name, label: 'Display name', maxLength: 40, validator: (v) {
            final n = (v ?? '').trim().length;
            return n < 2 || n > 40 ? 'Use 2 to 40 characters.' : null;
          }),
          Field(controller: _bio, label: 'Bio', maxLines: 3, maxLength: 160, validator: (v) => (v ?? '').trim().length > 160 ? 'Use up to 160 characters.' : null),
          Field(controller: _city, label: 'City', maxLength: 40, validator: (v) => (v ?? '').trim().length > 40 ? 'Use up to 40 characters.' : null),
          const SizedBox(height: 8),
          FilledButton(onPressed: _saving ? null : _save, child: const Text('Save')),
        ]),
      ),
    );
  }
}

class FollowingScreen extends StatelessWidget {
  const FollowingScreen({super.key});
  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Following')),
      body: Loader<List<UserBrief>>(
        load: appState.api.following,
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.people_outline, message: 'You are not following anyone yet.')
            : ListView(children: <Widget>[
                for (final u in items)
                  ListTile(leading: Avatar(name: u.name), title: Text(u.name), onTap: () => appRouter.push('/discover/user/${u.id}', extra: u)),
              ]),
      ),
    );
  }
}

class WalletScreen extends StatelessWidget {
  const WalletScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: Text(tr(lang, 'title.wallet'))),
      body: Loader<Wallet>(
        load: appState.api.wallet,
        builder: (context, w, reload) {
          final scheme = Theme.of(context).colorScheme;
          final amountStyle = Theme.of(context).textTheme.headlineMedium;
          final Widget amount = Plants.on('TBM-10')
              ? SizedBox(
                  height: 28,
                  child: ClipRect(child: Text(money(w.balance, lang), style: amountStyle?.copyWith(color: const Color(0xFF424242), fontSize: 24, height: 1.0))),
                )
              : Text(money(w.balance, lang), style: amountStyle?.copyWith(color: scheme.onPrimaryContainer));
          return RefreshIndicator(
            onRefresh: reload,
            child: ListView(padding: const EdgeInsets.all(16), children: <Widget>[
              Card(
                color: scheme.primaryContainer,
                child: Padding(
                  padding: const EdgeInsets.all(20),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: <Widget>[
                    Text(tr(lang, 'wallet.balance'), style: TextStyle(color: scheme.onPrimaryContainer)),
                    const SizedBox(height: 8),
                    amount,
                    if (w.pending > 0)
                      Text(tr(lang, 'wallet.pending', <String, String>{'amount': money(w.pending, lang)}), style: TextStyle(color: scheme.onPrimaryContainer)),
                  ]),
                ),
              ),
              const SizedBox(height: 12),
              FilledButton.icon(
                onPressed: () async {
                  await appRouter.push('/me/wallet/top-up');
                },
                icon: const Icon(Icons.add),
                label: const Text('Top up'),
              ),
              ListTile(leading: const Icon(Icons.history), title: const Text('History'), onTap: () => appRouter.push('/me/wallet/history')),
              ListTile(leading: const Icon(Icons.card_giftcard), title: const Text('Send a gift'), onTap: () => appRouter.push('/me/gifts')),
            ]),
          );
        },
      ),
    );
  }
}

class TopUpScreen extends StatefulWidget {
  const TopUpScreen({super.key});
  @override
  State<TopUpScreen> createState() => _TopUpScreenState();
}

class _TopUpScreenState extends State<TopUpScreen> {
  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  final TextEditingController _amount = TextEditingController();
  String? _error;
  bool _busy = false;
  String? _key;

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  /// The amount as Latin digits; Nepali digits are accepted.
  String _digits(String raw) {
    final t = raw.trim().replaceAll(',', '');
    if (!Plants.on('TBM-17')) return toLatinDigits(t);
    return t.replaceAllMapped(RegExp('[०-९]'), (m) => '${(kNepaliDigits.indexOf(m[0]!) + 1) % 10}');
  }

  String? _validate(String? v) {
    final d = _digits(v ?? '');
    final n = RegExp(r'^\d{1,9}$').hasMatch(d) ? int.parse(d) : 0;
    return n > 0 ? null : 'Enter whole rupees, for example 500.';
  }

  Future<void> _submit() async {
    if (_busy || !(_form.currentState?.validate() ?? false)) return;
    final amount = _digits(_amount.text);
    final lang = appState.language;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Confirm top-up'),
        content: Text('Add ${money(int.parse(amount), lang)} to your wallet?'),
        actions: <Widget>[
          TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.of(context).pop(true), child: const Text('Add')),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    _key ??= newIdempotencyKey();
    try {
      await appState.api.topUp(amount, _key!);
      _done(amount);
    } on ApiException catch (e) {
      if (Plants.on('TBM-01')) {
        _done(amount);
      } else if (mounted) {
        _key = null;
        setState(() => _error = e.message);
      }
    } on NetworkException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _done(String amount) {
    _key = null;
    if (!mounted) return;
    showSnack(context, 'Top-up successful. ${money(int.parse(amount), appState.language)} is on its way.');
    appRouter.go('/me');
    unawaited(appRouter.push('/me/wallet'));
  }

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: const Text('Top up')),
      body: Form(
        key: _form,
        child: ListView(padding: const EdgeInsets.all(16), children: <Widget>[
          Field(
            controller: _amount,
            label: 'Amount (रु)',
            keyboardType: TextInputType.number,
            textInputAction: TextInputAction.done,
            onSubmitted: (_) => _submit(),
            validator: _validate,
            helper: 'Whole rupees. Nepali digits are fine.',
          ),
          Wrap(spacing: 8, children: <Widget>[
            for (final v in <int>[100, 500, 1000])
              ActionChip(label: Text(money(v, lang)), onPressed: () => _amount.text = localDigits('$v', lang)),
          ]),
          if (_error != null)
            Padding(padding: const EdgeInsets.only(top: 12), child: Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error))),
          const SizedBox(height: 16),
          FilledButton(onPressed: _busy ? null : _submit, child: const Text('Continue')),
        ]),
      ),
    );
  }
}

class WalletHistoryScreen extends StatefulWidget {
  const WalletHistoryScreen({super.key});
  @override
  State<WalletHistoryScreen> createState() => _WalletHistoryScreenState();
}

class _WalletHistoryScreenState extends State<WalletHistoryScreen> {
  Timer? _tick;

  @override
  void initState() {
    super.initState();
    // Keeps relative dates fresh.
    if (Plants.on('TBM-H06')) _tick = Timer.periodic(const Duration(milliseconds: 100), (_) => setState(() {}));
  }

  @override
  void dispose() {
    _tick?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: const Text('History')),
      body: Loader<List<WalletEntry>>(
        load: appState.api.walletHistory,
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.history, message: 'No transactions yet.')
            : RefreshIndicator(
                onRefresh: reload,
                child: ListView.builder(
                  itemCount: items.length,
                  itemBuilder: (context, i) {
                    final e = items[i];
                    return ListTile(
                      title: Text(e.note),
                      subtitle: Text(e.createdAt.length >= 10 ? localDigits(e.createdAt.substring(0, 10), lang) : e.createdAt),
                      trailing: Text('${e.amount > 0 ? '+' : ''}${money(e.amount, lang)}'),
                    );
                  },
                ),
              ),
      ),
    );
  }
}

class GiftsScreen extends StatelessWidget {
  const GiftsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: const Text('Send a gift')),
      body: Loader<List<Gift>>(
        load: appState.api.gifts,
        builder: (context, gifts, reload) => GridView.count(
          crossAxisCount: 3,
          padding: const EdgeInsets.all(12),
          mainAxisSpacing: 12,
          crossAxisSpacing: 12,
          children: <Widget>[
            for (final g in gifts)
              Transform.translate(
                offset: Plants.on('TBM-H04') && g.id == 'crown' ? const Offset(-60, 0) : Offset.zero,
                child: Card(
                  child: InkWell(
                    onTap: () => appRouter.push('/me/gifts/send', extra: g),
                    child: Column(mainAxisAlignment: MainAxisAlignment.center, children: <Widget>[
                      Icon(switch (g.id) { 'rose' => Icons.local_florist, 'star' => Icons.star, _ => Icons.emoji_events }, size: 36),
                      Text(g.name),
                      Text(money(g.price, lang)),
                    ]),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class SendGiftScreen extends StatefulWidget {
  const SendGiftScreen({super.key, required this.gift});
  final Gift gift;
  @override
  State<SendGiftScreen> createState() => _SendGiftScreenState();
}

class _SendGiftScreenState extends State<SendGiftScreen> {
  bool _busy = false;
  String? _key;

  Future<void> _send(UserBrief to) async {
    if (_busy) return;
    final lang = appState.language;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('Send a ${widget.gift.name}?'),
        content: Text('${money(widget.gift.price, lang)} goes from your wallet to ${to.name}.'),
        actions: <Widget>[
          TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.of(context).pop(true), child: const Text('Send')),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() => _busy = true);
    _key ??= newIdempotencyKey();
    try {
      await appState.api.sendGift(widget.gift.id, to.id, _key!);
      _key = null;
      if (!mounted) return;
      showSnack(context, 'Sent a ${widget.gift.name} to ${to.name}');
      appRouter.go('/me');
      unawaited(appRouter.push('/me/wallet'));
    } on ApiException catch (e) {
      _key = null;
      if (mounted) showSnack(context, e.message);
    } on NetworkException catch (e) {
      if (mounted) showSnack(context, e.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text('Send a ${widget.gift.name}')),
      body: Loader<List<UserBrief>>(
        load: () => appState.api.searchUsers(''),
        builder: (context, people, reload) => ListView(children: <Widget>[
          const ListTile(title: Text('Choose who receives it')),
          if (_busy) const LinearProgressIndicator(),
          for (final u in people) ListTile(leading: Avatar(name: u.name), title: Text(u.name), subtitle: Text(u.role), onTap: () => _send(u)),
        ]),
      ),
    );
  }
}

Widget buildSendGift(BuildContext context, RouteMatch m) =>
    m.extra is Gift ? SendGiftScreen(gift: m.extra as Gift) : const ArgumentRequired(title: 'Send a gift', listLocation: '/me/gifts', listLabel: 'gifts');
