import 'package:flutter/material.dart';

import '../app_state.dart';
import '../i18n.dart';
import '../models.dart';
import '../plants.dart';
import '../router.dart';
import '../widgets.dart';

// ---- admin ---------------------------------------------------------------------------------------------------------

class AdminHomeScreen extends StatelessWidget {
  const AdminHomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Admin console'), actions: <Widget>[
        IconButton(tooltip: 'Reports', onPressed: () => appRouter.push('/admin/reports'), icon: const Icon(Icons.flag_outlined)),
      ]),
      body: Loader<List<AdminUser>>(
        load: appState.api.adminUsers,
        builder: (context, users, reload) => ListView(children: <Widget>[
          ListTile(leading: const Icon(Icons.flag_outlined), title: const Text('Open reports'), onTap: () => appRouter.push('/admin/reports')),
          const Divider(),
          for (final u in users)
            ListTile(
              leading: Avatar(name: u.user.name),
              title: Text(u.user.name),
              subtitle: Text('${u.email} · ${u.user.role}'),
              onTap: () => appRouter.push('/admin/users/${u.user.id}', extra: u.user),
            ),
        ]),
      ),
    );
  }
}

class AdminReportsScreen extends StatefulWidget {
  const AdminReportsScreen({super.key});
  @override
  State<AdminReportsScreen> createState() => _AdminReportsScreenState();
}

class _AdminReportsScreenState extends State<AdminReportsScreen> {
  int _version = 0;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Reports')),
      body: Loader<List<Report>>(
        key: ValueKey<int>(_version),
        load: appState.api.adminReports,
        builder: (context, items, reload) => ListView(children: <Widget>[
          for (final r in items)
            ListTile(
              title: Text('${r.reason} · post ${r.postId}'),
              subtitle: Text(r.status),
              trailing: r.status == 'open'
                  ? TextButton(
                      onPressed: () async {
                        try {
                          await appState.api.resolveReport(r.id);
                          if (mounted) setState(() => _version++);
                        } on Exception catch (e) {
                          if (context.mounted) showSnack(context, friendlyError(e));
                        }
                      },
                      child: const Text('Resolve'),
                    )
                  : const Icon(Icons.check, semanticLabel: 'Resolved'),
            ),
        ]),
      ),
    );
  }
}

class AdminUserScreen extends StatelessWidget {
  const AdminUserScreen({super.key, required this.user});
  final UserBrief user;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(user.name)),
      body: Loader<AdminUser>(
        load: () => appState.api.adminUser(user.id),
        builder: (context, u, reload) => ListView(children: <Widget>[
          ListTile(title: const Text('Email'), subtitle: Text(u.email)),
          ListTile(title: const Text('Role'), subtitle: Text(u.user.role)),
          ListTile(title: const Text('Handle'), subtitle: Text('@${u.user.handle}')),
        ]),
      ),
    );
  }
}

// ---- vendor --------------------------------------------------------------------------------------------------------

class VendorHomeScreen extends StatelessWidget {
  const VendorHomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: const Text('Vendor dashboard'), actions: <Widget>[
        IconButton(tooltip: 'Orders', onPressed: () => appRouter.push('/vendor/orders'), icon: const Icon(Icons.local_shipping_outlined)),
      ]),
      floatingActionButton: FloatingActionButton(tooltip: 'Add product', onPressed: () => appRouter.push('/vendor/products/new'), child: const Icon(Icons.add)),
      body: Loader<List<Product>>(
        load: appState.api.vendorProducts,
        builder: (context, items, reload) => RefreshIndicator(
          onRefresh: reload,
          child: ListView(children: <Widget>[
            for (final p in items)
              ListTile(
                title: Text(p.name),
                subtitle: Text('${money(p.price, lang)} · stock ${count(p.stock, lang)}'),
                trailing: const Icon(Icons.edit_outlined),
                onTap: () => appRouter.push('/vendor/products/${p.id}/edit', extra: p),
              ),
          ]),
        ),
      ),
    );
  }
}

class VendorProductFormScreen extends StatefulWidget {
  const VendorProductFormScreen({super.key, this.product});
  final Product? product;
  @override
  State<VendorProductFormScreen> createState() => _VendorProductFormScreenState();
}

class _VendorProductFormScreenState extends State<VendorProductFormScreen> {
  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  late final TextEditingController _name = TextEditingController(text: widget.product?.name ?? '');
  late final TextEditingController _price = TextEditingController(text: widget.product == null ? '' : '${widget.product!.price}');
  late final TextEditingController _stock = TextEditingController(text: widget.product == null ? '' : '${widget.product!.stock}');
  bool _busy = false;

  @override
  void dispose() {
    _name.dispose();
    _price.dispose();
    _stock.dispose();
    super.dispose();
  }

  String? _wholeNumber(String? v, int min, int max, String what) {
    final d = toLatinDigits((v ?? '').trim());
    if (!RegExp(r'^\d{1,7}$').hasMatch(d)) return '$what must be a whole number.';
    final n = int.parse(d);
    return n < min || n > max ? '$what must be between $min and $max.' : null;
  }

  Future<void> _save() async {
    if (_busy || !(_form.currentState?.validate() ?? false)) return;
    setState(() => _busy = true);
    try {
      await appState.api.vendorSaveProduct(
        id: widget.product?.id,
        name: _name.text.trim(),
        price: Plants.on('TBM-H09') ? toLatinDigits(_price.text).replaceAll(RegExp(r'\D'), '') : toLatinDigits(_price.text.trim()),
        stock: toLatinDigits(_stock.text.trim()),
      );
      if (!mounted) return;
      showSnack(context, 'Product saved');
      appRouter.go('/vendor');
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final editing = widget.product != null;
    return Scaffold(
      appBar: AppBar(title: Text(editing ? 'Edit product' : 'New product')),
      body: Form(
        key: _form,
        child: ListView(padding: const EdgeInsets.all(16), children: <Widget>[
          Field(controller: _name, label: 'Name', maxLength: 60, validator: (v) {
            final n = (v ?? '').trim().length;
            return n < 2 || n > 60 ? 'Use 2 to 60 characters.' : null;
          }),
          Field(
            controller: _price,
            label: 'Price (रु)',
            keyboardType: TextInputType.number,
            validator: (v) => Plants.on('TBM-H09')
                ? (RegExp(r'\d').hasMatch(toLatinDigits(v ?? '')) ? null : 'Price must be a whole number.')
                : _wholeNumber(v, 1, 1000000, 'Price'),
          ),
          Field(controller: _stock, label: 'Stock', keyboardType: TextInputType.number, validator: (v) => _wholeNumber(v, 0, 9999, 'Stock')),
          const SizedBox(height: 8),
          FilledButton(onPressed: _busy ? null : _save, child: const Text('Save')),
        ]),
      ),
    );
  }
}

class VendorOrdersScreen extends StatelessWidget {
  const VendorOrdersScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: const Text('Shop orders')),
      body: Loader<List<VendorOrder>>(
        load: appState.api.vendorOrders,
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.local_shipping_outlined, message: 'No orders yet.')
            : ListView(children: <Widget>[
                for (final o in items)
                  ListTile(
                    title: Text('Order ${o.id} · ${o.customer}'),
                    subtitle: Text('${count(o.itemCount, lang)} items · ${o.city} · ${o.status}'),
                    trailing: Text(money(o.total, lang)),
                  ),
              ]),
      ),
    );
  }
}

// ---- creator -------------------------------------------------------------------------------------------------------

class CreatorHomeScreen extends StatelessWidget {
  const CreatorHomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: const Text('Creator studio')),
      body: Loader<Wallet>(
        load: appState.api.wallet,
        builder: (context, w, reload) => ListView(padding: const EdgeInsets.all(16), children: <Widget>[
          Text('Earnings balance', style: Theme.of(context).textTheme.titleMedium),
          Text(money(w.balance, lang), style: Theme.of(context).textTheme.headlineMedium),
          const SizedBox(height: 8),
          const Text('You receive 80% of each gift. The rest is the platform fee.'),
          const Divider(height: 32),
          ListTile(leading: const Icon(Icons.card_giftcard), title: const Text('Gifts received'), onTap: () => appRouter.push('/creator/gifts-received')),
        ]),
      ),
    );
  }
}

class CreatorGiftsScreen extends StatelessWidget {
  const CreatorGiftsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: const Text('Gifts received')),
      body: Loader<List<ReceivedGift>>(
        load: appState.api.receivedGifts,
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.card_giftcard, message: 'No gifts yet.')
            : RefreshIndicator(
                onRefresh: reload,
                child: ListView(children: <Widget>[
                  for (final g in items)
                    ListTile(
                      leading: const Icon(Icons.card_giftcard),
                      title: Text(Plants.on('TBM-13')
                          ? tr(lang, 'gift.fromSender')
                          : tr(lang, 'gift.fromSender', <String, String>{'gift': g.giftName, 'sender': g.sender.name})),
                      trailing: Text('+${money(g.amount, lang)}'),
                    ),
                ]),
              ),
      ),
    );
  }
}

Widget buildAdminUser(BuildContext context, RouteMatch m) =>
    m.extra is UserBrief ? AdminUserScreen(user: m.extra as UserBrief) : const ArgumentRequired(title: 'User', listLocation: '/admin', listLabel: 'the admin console');
Widget buildVendorEdit(BuildContext context, RouteMatch m) => m.extra is Product
    ? VendorProductFormScreen(product: m.extra as Product)
    : const ArgumentRequired(title: 'Edit product', listLocation: '/vendor', listLabel: 'the vendor dashboard');
