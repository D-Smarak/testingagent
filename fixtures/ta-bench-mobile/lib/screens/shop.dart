import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../app_state.dart';
import '../i18n.dart';
import '../models.dart';
import '../plants.dart';
import '../router.dart';
import '../widgets.dart';

IconData productIcon(String category) => switch (category) {
      'tea' => Icons.emoji_food_beverage,
      'textile' => Icons.checkroom,
      'decor' => Icons.light,
      'paper' => Icons.menu_book,
      'art' => Icons.palette,
      _ => Icons.inventory_2,
    };

/// Stock label: "Out of stock" at 0, "Only N left" from 1 to 3, else "In stock".
(String, Color?) stockLabel(Product p, String lang) {
  if (p.stock == 0) return ('Out of stock', null);
  if (p.stock <= 3) return ('Only ${count(p.stock, lang)} left', Colors.orange.shade800);
  return ('In stock', null);
}

class CartButton extends StatelessWidget {
  const CartButton({super.key});

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final icon = s.cartCount > 0
        ? Badge(label: Text(count(s.cartCount, s.language)), child: const Icon(Icons.shopping_cart_outlined))
        : const Icon(Icons.shopping_cart_outlined);
    return IconButton(tooltip: Plants.on('TBM-09') ? null : 'Cart', onPressed: () => appRouter.push('/shop/cart'), icon: icon);
  }
}

class ShopScreen extends StatelessWidget {
  const ShopScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return TabScaffold(
      index: 2,
      title: tr(lang, 'tab.shop'),
      actions: <Widget>[
        IconButton(tooltip: 'My orders', onPressed: () => appRouter.push('/shop/orders'), icon: const Icon(Icons.receipt_long)),
        const CartButton(),
      ],
      body: Loader<List<Product>>(
        load: appState.api.products,
        builder: (context, items, reload) => RefreshIndicator(
          onRefresh: reload,
          child: ListView(children: <Widget>[
            for (final p in items)
              Builder(builder: (context) {
                final (label, color) = stockLabel(p, lang);
                return ListTile(
                  leading: CircleAvatar(child: Icon(productIcon(p.category))),
                  title: Text(p.name),
                  subtitle: Text(label, style: TextStyle(color: color)),
                  trailing: Text(money(p.price, lang)),
                  onTap: () => appRouter.push('/shop/product/${p.id}', extra: p),
                );
              }),
          ]),
        ),
      ),
    );
  }
}

class ProductScreen extends StatefulWidget {
  const ProductScreen({super.key, required this.product});
  final Product product;
  @override
  State<ProductScreen> createState() => _ProductScreenState();
}

class _ProductScreenState extends State<ProductScreen> {
  late Product _p = widget.product;
  final TextEditingController _qty = TextEditingController(text: '1');
  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    unawaited(_refresh());
  }

  @override
  void dispose() {
    _qty.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    try {
      final p = await appState.api.product(_p.id);
      if (mounted) setState(() => _p = p);
    } on Exception {
      // Keep the list copy.
    }
  }

  String? _validateQty(String? v) {
    final n = int.tryParse(toLatinDigits((v ?? '').trim()));
    if (n == null) return 'Enter a whole number.';
    if (n < 1 || n > 9) return 'Choose 1 to 9.';
    if (n > _p.stock) return 'Only ${_p.stock} left.';
    return null;
  }

  Future<void> _add() async {
    if (_busy || !(_form.currentState?.validate() ?? false)) return;
    setState(() => _busy = true);
    try {
      final cart = await appState.api.addToCart(_p.id, int.parse(toLatinDigits(_qty.text.trim())));
      appState.setCartCount(cart.count);
      if (mounted) showSnack(context, 'Added to cart');
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    final (label, color) = stockLabel(_p, lang);
    final rating = _p.averageRating == null ? 'No reviews yet' : '★ ${_p.averageRating} (${count(_p.reviewCount, lang)} reviews)';
    return Scaffold(
      appBar: AppBar(title: Text(_p.name), actions: const <Widget>[CartButton()]),
      body: Form(
        key: _form,
        child: ListView(padding: const EdgeInsets.all(16), children: <Widget>[
          Container(
            height: 160,
            decoration: BoxDecoration(color: Theme.of(context).colorScheme.secondaryContainer, borderRadius: BorderRadius.circular(12)),
            child: Icon(productIcon(_p.category), size: 72, semanticLabel: _p.name),
          ),
          const SizedBox(height: 12),
          Text(_p.name, style: Theme.of(context).textTheme.headlineSmall),
          Text(money(_p.price, lang), style: Theme.of(context).textTheme.titleLarge),
          Text(label, style: TextStyle(color: color)),
          ListTile(
            contentPadding: EdgeInsets.zero,
            title: Text(rating),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => appRouter.push('/shop/product/${_p.id}/reviews', extra: _p),
          ),
          Field(controller: _qty, label: 'Quantity', keyboardType: TextInputType.number, validator: _validateQty),
          FilledButton(onPressed: _p.stock == 0 || _busy ? null : _add, child: const Text('Add to cart')),
        ]),
      ),
    );
  }
}

class ReviewsScreen extends StatelessWidget {
  const ReviewsScreen({super.key, required this.product});
  final Product product;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text('Reviews of ${product.name}')),
      body: Loader<List<Review>>(
        load: () => appState.api.reviews(product.id),
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.rate_review_outlined, message: 'No reviews yet.')
            : ListView(children: <Widget>[
                for (final r in items)
                  ListTile(leading: Avatar(name: r.author.name), title: Text('${'★' * r.rating}  ${r.author.name}'), subtitle: Text(r.text)),
              ]),
      ),
    );
  }
}

class CartScreen extends StatefulWidget {
  const CartScreen({super.key});
  @override
  State<CartScreen> createState() => _CartScreenState();
}

class _CartScreenState extends State<CartScreen> {
  Cart? _cart;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    try {
      final c = await appState.api.cart();
      appState.setCartCount(c.count);
      if (mounted) setState(() => _cart = c);
    } on Exception catch (e) {
      if (mounted) setState(() => _error = friendlyError(e));
    }
  }

  Future<void> _change(Future<Cart> Function() op) async {
    try {
      final c = await op();
      appState.setCartCount(c.count);
      if (mounted) setState(() => _cart = c);
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    final c = _cart;
    Widget body;
    if (c == null) {
      body = _error == null
          ? const LoadingView()
          : ErrorPanel(
              message: _error!,
              onRetry: () {
                setState(() => _error = null);
                _load();
              });
    } else if (c.items.isEmpty) {
      body = const EmptyState(icon: Icons.shopping_cart_outlined, message: 'Your cart is empty.');
    } else {
      body = Column(children: <Widget>[
        Expanded(
          child: ListView(children: <Widget>[
            for (final l in c.items)
              ListTile(
                title: Text(l.name),
                subtitle: Text('${money(l.price, lang)} × ${count(l.qty, lang)} = ${money(l.lineTotal, lang)}'),
                trailing: Row(mainAxisSize: MainAxisSize.min, children: <Widget>[
                  IconButton(
                    tooltip: 'Decrease quantity',
                    onPressed: l.qty <= 1 ? null : () => _change(() => appState.api.setCartQty(l.productId, l.qty - 1)),
                    icon: const Icon(Icons.remove),
                  ),
                  IconButton(
                    tooltip: 'Increase quantity',
                    onPressed: l.qty >= 9 || l.qty >= l.stock ? null : () => _change(() => appState.api.setCartQty(l.productId, l.qty + 1)),
                    icon: const Icon(Icons.add),
                  ),
                  IconButton(tooltip: 'Remove', onPressed: () => _change(() => appState.api.removeFromCart(l.productId)), icon: const Icon(Icons.delete_outline)),
                ]),
              ),
          ]),
        ),
        SafeArea(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Row(children: <Widget>[
              Expanded(child: Text('Total ${money(c.total, lang)}', style: Theme.of(context).textTheme.titleMedium)),
              FilledButton(onPressed: () => appRouter.push('/shop/checkout'), child: const Text('Checkout')),
            ]),
          ),
        ),
      ]);
    }
    return Scaffold(appBar: AppBar(title: Text(tr(lang, 'title.cart'))), body: body);
  }
}

class CheckoutScreen extends StatefulWidget {
  const CheckoutScreen({super.key});
  @override
  State<CheckoutScreen> createState() => _CheckoutScreenState();
}

class _CheckoutScreenState extends State<CheckoutScreen> with WidgetsBindingObserver {
  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  late final TextEditingController _name = _draft('checkout.name');
  late final TextEditingController _address = _draft('checkout.address');
  late final TextEditingController _phone = _draft('checkout.phone');
  Cart? _cart;
  bool _placing = false;
  String? _error;
  bool _canRetry = false;
  String? _attemptKey;
  int _generation = 0;

  TextEditingController _draft(String key) {
    final c = TextEditingController(text: appState.drafts[key] ?? '');
    c.addListener(() => appState.drafts[key] = c.text);
    return c;
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_loadCart());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _name.dispose();
    _address.dispose();
    _phone.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused && _placing && Plants.on('TBM-06')) _generation++;
  }

  Future<void> _loadCart() async {
    try {
      final c = await appState.api.cart();
      if (mounted) setState(() => _cart = c);
    } on Exception catch (e) {
      if (mounted) setState(() => _error = friendlyError(e));
    }
  }

  Future<void> _place() async {
    if (_placing || !(_form.currentState?.validate() ?? false)) return;
    final key = Plants.on('TBM-24') ? newIdempotencyKey() : (_attemptKey ??= newIdempotencyKey());
    final generation = _generation;
    setState(() {
      _placing = true;
      _error = null;
      _canRetry = false;
    });
    try {
      final order = await appState.api.placeOrder(cart: _cart!, name: _name.text.trim(), address: _address.text.trim(), phone: _phone.text.trim(), key: key);
      if (!mounted || generation != _generation) return;
      _attemptKey = null;
      for (final k in <String>['checkout.name', 'checkout.address', 'checkout.phone']) {
        appState.drafts.remove(k);
      }
      appState.setCartCount(0);
      appRouter.go('/shop');
      unawaited(appRouter.push('/shop/checkout/done', extra: order));
    } on NetworkException catch (e) {
      if (!mounted || generation != _generation) return;
      setState(() {
        _placing = false;
        _error = e.message;
        _canRetry = true;
      });
    } on ApiException catch (e) {
      if (!mounted || generation != _generation) return;
      _attemptKey = null;
      setState(() {
        _placing = false;
        _error = e.message;
      });
    }
  }

  String? _phoneRule(String? v) {
    final digits = toLatinDigits((v ?? '').replaceAll(RegExp(r'[\s-]'), ''));
    return RegExp(r'^9\d{9}$').hasMatch(digits) ? null : 'Enter a 10-digit mobile number starting with 9.';
  }

  Widget _summary(String lang, Cart c) => Card(
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: <Widget>[
            for (final l in c.items) Text('${l.name} × ${count(l.qty, lang)}'),
            const Divider(),
            Text('Total ${money(c.total, lang)}', style: const TextStyle(fontWeight: FontWeight.bold)),
          ]),
        ),
      );

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    final c = _cart;
    if (c == null) {
      return Scaffold(
        appBar: AppBar(title: const Text('Checkout')),
        body: _error == null ? const LoadingView() : ErrorPanel(message: _error!, onRetry: _loadCart),
      );
    }
    if (c.items.isEmpty) {
      return Scaffold(appBar: AppBar(title: const Text('Checkout')), body: const EmptyState(icon: Icons.shopping_cart_outlined, message: 'Your cart is empty.'));
    }
    final size = MediaQuery.sizeOf(context);
    final overlaySummary = Plants.on('TBM-08') && size.width > size.height;
    final form = Form(
      key: _form,
      child: ListView(padding: const EdgeInsets.all(16), children: <Widget>[
        Field(controller: _name, label: 'Full name', textInputAction: TextInputAction.next, validator: (v) {
          final n = (v ?? '').trim().length;
          return n < 2 || n > 60 ? 'Use 2 to 60 characters.' : null;
        }),
        Field(controller: _address, label: 'Address', textInputAction: TextInputAction.next, validator: (v) {
          final n = (v ?? '').trim().length;
          return n < 5 || n > 200 ? 'Use 5 to 200 characters.' : null;
        }),
        Field(
          controller: _phone,
          label: 'Mobile number',
          keyboardType: TextInputType.phone,
          textInputAction: TextInputAction.done,
          onSubmitted: (_) => _place(),
          validator: _phoneRule,
        ),
        if (!overlaySummary) _summary(lang, c),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 8),
            child: Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
          ),
        const SizedBox(height: 8),
        FilledButton(
          onPressed: _placing ? null : _place,
          child: _placing
              ? const Row(mainAxisSize: MainAxisSize.min, children: <Widget>[
                  SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)),
                  SizedBox(width: 8),
                  Text('Placing order…'),
                ])
              : Text(_canRetry ? 'Retry' : 'Place order'),
        ),
      ]),
    );
    return Scaffold(
      appBar: AppBar(title: const Text('Checkout')),
      body: overlaySummary
          ? Stack(children: <Widget>[
              form,
              Positioned(left: 0, right: 0, bottom: 0, child: SizedBox(height: 160, child: _summary(lang, c))),
            ])
          : form,
    );
  }
}

class OrderDoneScreen extends StatelessWidget {
  const OrderDoneScreen({super.key, required this.order});
  final Order order;

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(title: const Text('Order placed')),
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: <Widget>[
            if (Plants.on('TBM-07'))
              const SizedBox(width: 96, height: 96)
            else
              Icon(Icons.check_circle, size: 96, color: scheme.primary, semanticLabel: 'Order placed'),
            const SizedBox(height: 16),
            Text('Order ${order.id} placed', style: Theme.of(context).textTheme.titleLarge),
            Text('Total ${money(order.total, lang)}'),
            const SizedBox(height: 24),
            FilledButton(onPressed: () => appRouter.push('/shop/orders/${order.id}', extra: order), child: const Text('View order')),
            TextButton(onPressed: () => appRouter.go('/shop'), child: const Text('Continue shopping')),
          ]),
        ),
      ),
    );
  }
}

class OrdersScreen extends StatelessWidget {
  const OrdersScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: Text(tr(lang, 'title.orders'))),
      body: Loader<List<Order>>(
        load: appState.api.orders,
        builder: (context, items, reload) => items.isEmpty
            ? const EmptyState(icon: Icons.receipt_long, message: 'No orders yet.')
            : RefreshIndicator(
                onRefresh: reload,
                child: ListView(children: <Widget>[
                  for (final o in items)
                    ListTile(
                      title: Text('Order ${o.id}'),
                      subtitle: Text('${o.status} · ${money(o.total, lang)}'),
                      onTap: () => appRouter.push('/shop/orders/${o.id}', extra: o),
                    ),
                ]),
              ),
      ),
    );
  }
}

class OrderDetailScreen extends StatefulWidget {
  const OrderDetailScreen({super.key, required this.order});
  final Order order;
  @override
  State<OrderDetailScreen> createState() => _OrderDetailScreenState();
}

class _OrderDetailScreenState extends State<OrderDetailScreen> {
  late Order _o = widget.order;
  bool _busy = false;

  Future<void> _cancel() async {
    setState(() => _busy = true);
    try {
      final o = await appState.api.cancelOrder(_o.id);
      if (mounted) setState(() => _o = o);
    } on Exception catch (e) {
      if (mounted) showSnack(context, friendlyError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final lang = AppScope.of(context).language;
    return Scaffold(
      appBar: AppBar(title: Text('Order ${_o.id}')),
      body: ListView(padding: const EdgeInsets.all(16), children: <Widget>[
        Text('Status: ${_o.status}', style: Theme.of(context).textTheme.titleMedium),
        const SizedBox(height: 8),
        for (final l in _o.items) Text('${l.name} × ${count(l.qty, lang)} — ${money(l.price * l.qty, lang)}'),
        const Divider(),
        Text('Total ${money(_o.total, lang)}'),
        Text('Deliver to ${_o.name}, ${_o.address}'),
        const SizedBox(height: 16),
        if (_o.status == 'placed') OutlinedButton(onPressed: _busy ? null : _cancel, child: const Text('Cancel order')),
      ]),
    );
  }
}

Widget buildProduct(BuildContext context, RouteMatch m) =>
    m.extra is Product ? ProductScreen(product: m.extra as Product) : const ArgumentRequired(title: 'Product', listLocation: '/shop', listLabel: 'the shop');
Widget buildReviews(BuildContext context, RouteMatch m) =>
    m.extra is Product ? ReviewsScreen(product: m.extra as Product) : const ArgumentRequired(title: 'Reviews', listLocation: '/shop', listLabel: 'the shop');
Widget buildOrderDone(BuildContext context, RouteMatch m) =>
    m.extra is Order ? OrderDoneScreen(order: m.extra as Order) : const ArgumentRequired(title: 'Order placed', listLocation: '/shop/orders', listLabel: 'my orders');
Widget buildOrderDetail(BuildContext context, RouteMatch m) =>
    m.extra is Order ? OrderDetailScreen(order: m.extra as Order) : const ArgumentRequired(title: 'Order', listLocation: '/shop/orders', listLabel: 'my orders');
