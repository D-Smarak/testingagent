import 'dart:async';
import 'dart:convert';
import 'dart:io' show SocketException;
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'config.dart';
import 'models.dart';
import 'plants.dart';

/// A request the server answered with a 4xx or 5xx. [message] is the server's user-facing text.
class ApiException implements Exception {
  ApiException(this.status, this.code, this.message, {this.field});
  final int status;
  final String code;
  final String message;
  final String? field;
  @override
  String toString() => message;
}

/// The request never got an answer (no connection, connection dropped, or too slow).
class NetworkException implements Exception {
  const NetworkException(this.message);
  final String message;
  @override
  String toString() => message;
}

class ApiTimeout extends NetworkException {
  const ApiTimeout() : super('The server is taking too long. Please try again.');
}

const String kOffline = "Can't reach the server. Check your connection and try again.";

final Random _rng = Random.secure();

/// A fresh idempotency key (128 random bits, hex).
String newIdempotencyKey() => List<String>.generate(16, (_) => _rng.nextInt(256).toRadixString(16).padLeft(2, '0')).join();

class Api {
  Api({String? base, http.Client? client})
      : base = (base ?? kApiBase).replaceAll(RegExp(r'/+$'), ''),
        _client = client ?? http.Client();

  final String base;
  final http.Client _client;
  String? token;

  /// Called when the server reports an expired or revoked session on an authenticated request.
  VoidCallback? onSessionExpired;

  static const Duration defaultTimeout = Duration(seconds: 10);

  Future<dynamic> request(
    String method,
    String path, {
    Object? body,
    Map<String, String>? headers,
    Duration timeout = defaultTimeout,
    String? bearer,
  }) async {
    final auth = bearer ?? token;
    final req = http.Request(method, Uri.parse('$base$path'));
    req.headers.addAll(<String, String>{
      'accept': 'application/json',
      if (body != null) 'content-type': 'application/json; charset=utf-8',
      if (kRunId.isNotEmpty) 'X-TestingAgent-Run': kRunId,
      if (auth != null) 'authorization': 'Bearer $auth',
      ...?headers,
    });
    if (body != null) req.bodyBytes = utf8.encode(jsonEncode(body));
    final http.Response res;
    try {
      final streamed = await _client.send(req).timeout(timeout);
      res = await http.Response.fromStream(streamed).timeout(timeout);
    } on TimeoutException {
      throw const ApiTimeout();
    } on SocketException {
      throw const NetworkException(kOffline);
    } on http.ClientException {
      throw const NetworkException(kOffline);
    } on Exception {
      throw const NetworkException(kOffline);
    }
    Object? data;
    final text = utf8.decode(res.bodyBytes, allowMalformed: true);
    if (text.isNotEmpty) {
      try {
        data = jsonDecode(text);
      } on FormatException {
        throw ApiException(res.statusCode, 'bad_response', 'Unexpected answer from the server. Please try again.');
      }
    }
    if (res.statusCode >= 400) {
      final map = data is Map<String, dynamic> ? data : const <String, dynamic>{};
      final code = map['error'] is String ? map['error'] as String : 'http_${res.statusCode}';
      final message = map['message'] is String ? map['message'] as String : 'Something went wrong. Please try again.';
      if (res.statusCode == 401 && auth != null && !path.startsWith('/api/auth/')) onSessionExpired?.call();
      throw ApiException(res.statusCode, code, message, field: map['field'] as String?);
    }
    return data;
  }

  Future<Json> _get(String path, {Duration timeout = defaultTimeout, String? bearer}) async =>
      (await request('GET', path, timeout: timeout, bearer: bearer) as Json?) ?? <String, dynamic>{};
  Future<Json> _send(String method, String path, [Object? body, Map<String, String>? headers, Duration timeout = defaultTimeout]) async =>
      (await request(method, path, body: body ?? const <String, dynamic>{}, headers: headers, timeout: timeout) as Json?) ?? <String, dynamic>{};

  // ---- auth & profile ------------------------------------------------------------------------------------------
  Future<Json> signIn(String email, String password) => _send('POST', '/api/auth/sign-in', <String, dynamic>{'email': email, 'password': password});
  Future<void> signOut() => _send('POST', '/api/auth/sign-out');
  Future<void> signUp(String email, String password, String displayName) =>
      _send('POST', '/api/auth/sign-up', <String, dynamic>{'email': email, 'password': password, 'displayName': displayName});
  Future<String> forgot(String email) async => ((await _send('POST', '/api/auth/forgot', <String, dynamic>{'email': email}))['message'] as String?) ?? '';
  Future<Me> me() async => Me.fromJson(await _get('/api/me'));
  Future<Me> updateMe({required String displayName, required String bio, required String city}) async =>
      Me.fromJson(await _send('PATCH', '/api/me', <String, dynamic>{'displayName': displayName, 'bio': bio, 'city': city}));
  Future<UserSettings> settings() async => UserSettings.fromJson(await _get('/api/me/settings'));
  Future<UserSettings> updateSettings(Json patch) async => UserSettings.fromJson(await _send('PATCH', '/api/me/settings', patch));
  Future<List<UserBrief>> blocks() async => listOf((await _get('/api/me/blocks'))['items'], UserBrief.fromJson);
  Future<void> block(String userId) => _send('POST', '/api/me/blocks', <String, dynamic>{'userId': userId});
  Future<void> unblock(String userId) => _send('DELETE', '/api/me/blocks/${Uri.encodeComponent(userId)}');
  Future<List<UserBrief>> following() async => listOf((await _get('/api/me/following'))['items'], UserBrief.fromJson);

  // ---- feed, posts, people -------------------------------------------------------------------------------------
  Future<List<Post>> feed({int page = 1, Duration timeout = defaultTimeout}) async =>
      listOf((await _get('/api/feed?page=$page', timeout: timeout))['items'], Post.fromJson);
  Future<Post> post(String id, {String? bearer}) async => Post.fromJson(await _get('/api/posts/${Uri.encodeComponent(id)}', bearer: bearer));
  Future<Post> createPost(String text) async => Post.fromJson(await _send('POST', '/api/posts', <String, dynamic>{'text': text}));
  Future<Post> setLike(String id, bool like) async => Post.fromJson(await _send(like ? 'POST' : 'DELETE', '/api/posts/${Uri.encodeComponent(id)}/like'));
  Future<List<Comment>> comments(String id) async => listOf((await _get('/api/posts/${Uri.encodeComponent(id)}/comments'))['items'], Comment.fromJson);
  Future<Comment> addComment(String id, String text) async =>
      Comment.fromJson(await _send('POST', '/api/posts/${Uri.encodeComponent(id)}/comments', <String, dynamic>{'text': text}));
  Future<List<Post>> tagPosts(String tag) async => listOf((await _get('/api/tags/${Uri.encodeComponent(tag)}/posts'))['items'], Post.fromJson);
  Future<List<DiscoverItem>> discover() async => listOf((await _get('/api/discover'))['items'], DiscoverItem.fromJson);
  Future<List<UserBrief>> searchUsers(String query) async =>
      listOf((await _get('/api/users?query=${Uri.encodeQueryComponent(query)}'))['items'], UserBrief.fromJson);
  Future<Profile> user(String id) async => Profile.fromJson(await _get('/api/users/${Uri.encodeComponent(id)}'));
  Future<List<UserBrief>> followers(String id) async => listOf((await _get('/api/users/${Uri.encodeComponent(id)}/followers'))['items'], UserBrief.fromJson);
  Future<void> setFollow(String id, bool follow) => _send(follow ? 'POST' : 'DELETE', '/api/users/${Uri.encodeComponent(id)}/follow');

  // ---- messages & notifications --------------------------------------------------------------------------------
  Future<List<ThreadSummary>> threads() async => listOf((await _get('/api/threads'))['items'], ThreadSummary.fromJson);
  Future<ThreadSummary> openThread(String userId) async => ThreadSummary.fromJson(await _send('POST', '/api/threads', <String, dynamic>{'userId': userId}));
  Future<(UserBrief, List<Message>)> messages(String threadId, {String? bearer}) async {
    final j = await _get('/api/threads/${Uri.encodeComponent(threadId)}/messages', bearer: bearer);
    final thread = (j['thread'] as Map<String, dynamic>?) ?? const <String, dynamic>{};
    return (UserBrief.fromJson((thread['other'] as Map<String, dynamic>?) ?? const <String, dynamic>{}), listOf(j['items'], Message.fromJson));
  }

  Future<Message> sendMessage(String threadId, String text, String clientId) async => Message.fromJson(
      await _send('POST', '/api/threads/${Uri.encodeComponent(threadId)}/messages', <String, dynamic>{'text': text, 'clientId': clientId}));
  Future<List<AppNotification>> notifications() async => listOf((await _get('/api/notifications'))['items'], AppNotification.fromJson);
  Future<void> readAllNotifications() => _send('POST', '/api/notifications/read-all');

  // ---- wallet & gifts ------------------------------------------------------------------------------------------
  Future<Wallet> wallet() async => Wallet.fromJson(await _get('/api/wallet'));
  Future<List<WalletEntry>> walletHistory() async => listOf((await _get('/api/wallet/history'))['items'], WalletEntry.fromJson);

  /// Returns the raw response so the caller sees the status; [call] still throws on 4xx/5xx.
  Future<Json> topUp(String amount, String key) =>
      _send('POST', '/api/wallet/top-up', <String, dynamic>{'amount': amount}, <String, String>{'Idempotency-Key': key});
  Future<List<Gift>> gifts() async => listOf((await _get('/api/gifts'))['items'], Gift.fromJson);
  Future<Json> sendGift(String giftId, String toUserId, String key) =>
      _send('POST', '/api/gifts/send', <String, dynamic>{'giftId': giftId, 'toUserId': toUserId}, <String, String>{'Idempotency-Key': key});
  Future<List<ReceivedGift>> receivedGifts() async => listOf((await _get('/api/creator/gifts'))['items'], ReceivedGift.fromJson);

  // ---- shop ----------------------------------------------------------------------------------------------------
  Future<List<Product>> products() async => listOf((await _get('/api/products'))['items'], Product.fromJson);
  Future<Product> product(int id) async => Product.fromJson(await _get('/api/products/$id'));
  Future<List<Review>> reviews(int id) async => listOf((await _get('/api/products/$id/reviews'))['items'], Review.fromJson);
  Future<Cart> cart() async => Cart.fromJson(await _get('/api/cart'));
  Future<Cart> addToCart(int productId, int qty) async =>
      Cart.fromJson(await _send('POST', '/api/cart/items', <String, dynamic>{'productId': productId, 'qty': qty}));
  Future<Cart> setCartQty(int productId, int qty) async => Cart.fromJson(await _send('PATCH', '/api/cart/items/$productId', <String, dynamic>{'qty': qty}));
  Future<Cart> removeFromCart(int productId) async => Cart.fromJson(await _send('DELETE', '/api/cart/items/$productId'));
  /// Places an order for exactly the confirmed cart lines. The same [key] on a retry never creates a second order.
  Future<Order> placeOrder({required Cart cart, required String name, required String address, required String phone, required String key}) async {
    var timeout = defaultTimeout;
    if (Plants.on('TBM-22') && kReleaseMode) timeout = const Duration(milliseconds: 300);
    final items = <Map<String, dynamic>>[
      for (final l in cart.items) <String, dynamic>{'productId': l.productId, 'qty': l.qty},
    ];
    return Order.fromJson(await _send('POST', '/api/orders', <String, dynamic>{'name': name, 'address': address, 'phone': phone, 'items': items},
        <String, String>{'Idempotency-Key': key}, timeout));
  }

  Future<List<Order>> orders() async => listOf((await _get('/api/orders'))['items'], Order.fromJson);
  Future<Order> order(String id) async => Order.fromJson(await _get('/api/orders/${Uri.encodeComponent(id)}'));
  Future<Order> cancelOrder(String id) async => Order.fromJson(await _send('POST', '/api/orders/${Uri.encodeComponent(id)}/cancel'));

  // ---- roles ---------------------------------------------------------------------------------------------------
  Future<List<Product>> vendorProducts() async => listOf((await _get('/api/vendor/products'))['items'], Product.fromJson);
  Future<Product> vendorSaveProduct({int? id, required String name, required String price, required String stock}) async => Product.fromJson(
      await _send(id == null ? 'POST' : 'PATCH', id == null ? '/api/vendor/products' : '/api/vendor/products/$id',
          <String, dynamic>{'name': name, 'price': price, 'stock': stock}));
  Future<List<VendorOrder>> vendorOrders() async => listOf((await _get('/api/vendor/orders'))['items'], VendorOrder.fromJson);
  Future<List<AdminUser>> adminUsers() async => listOf((await _get('/api/admin/users'))['items'], AdminUser.fromJson);
  Future<AdminUser> adminUser(String id) async => AdminUser.fromJson(await _get('/api/admin/users/${Uri.encodeComponent(id)}'));
  Future<List<Report>> adminReports() async => listOf((await _get('/api/admin/reports'))['items'], Report.fromJson);
  Future<void> resolveReport(String id) => _send('POST', '/api/admin/reports/${Uri.encodeComponent(id)}/resolve');
}
