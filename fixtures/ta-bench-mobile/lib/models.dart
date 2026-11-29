// Plain data classes for the ta-bench-social API. JSON shapes: fixtures/ta-bench-social/server.mjs.

typedef Json = Map<String, dynamic>;

List<T> listOf<T>(Object? raw, T Function(Json json) parse) {
  if (raw is! List) return <T>[];
  return raw.whereType<Map<String, dynamic>>().map(parse).toList();
}

String _s(Object? v) => v is String ? v : (v == null ? '' : '$v');
int _i(Object? v) => v is int ? v : (v is num ? v.toInt() : int.tryParse('$v') ?? 0);
bool _b(Object? v) => v == true;

class UserBrief {
  const UserBrief({required this.id, required this.name, required this.handle, required this.role});
  factory UserBrief.fromJson(Json j) => UserBrief(id: _s(j['id']), name: _s(j['name']), handle: _s(j['handle']), role: _s(j['role']));
  final String id;
  final String name;
  final String handle;
  final String role;
  Json toJson() => <String, dynamic>{'id': id, 'name': name, 'handle': handle, 'role': role};
}

class Me {
  const Me({
    required this.id,
    required this.name,
    required this.handle,
    required this.role,
    required this.email,
    required this.bio,
    required this.city,
    required this.private,
    required this.followerCount,
    required this.followingCount,
  });
  factory Me.fromJson(Json j) => Me(
        id: _s(j['id']),
        name: _s(j['name']),
        handle: _s(j['handle']),
        role: _s(j['role']),
        email: _s(j['email']),
        bio: _s(j['bio']),
        city: _s(j['city']),
        private: _b(j['private']),
        followerCount: _i(j['followerCount']),
        followingCount: _i(j['followingCount']),
      );
  final String id;
  final String name;
  final String handle;
  final String role;
  final String email;
  final String bio;
  final String city;
  final bool private;
  final int followerCount;
  final int followingCount;
  Json toJson() => <String, dynamic>{
        'id': id,
        'name': name,
        'handle': handle,
        'role': role,
        'email': email,
        'bio': bio,
        'city': city,
        'private': private,
        'followerCount': followerCount,
        'followingCount': followingCount,
      };
  UserBrief get brief => UserBrief(id: id, name: name, handle: handle, role: role);
}

class Post {
  const Post({
    required this.id,
    required this.author,
    required this.text,
    required this.tags,
    required this.createdAt,
    required this.sponsored,
    required this.likeCount,
    required this.likedByMe,
    required this.commentCount,
  });
  factory Post.fromJson(Json j) => Post(
        id: _s(j['id']),
        author: UserBrief.fromJson((j['author'] as Map<String, dynamic>?) ?? const <String, dynamic>{}),
        text: _s(j['text']),
        tags: (j['tags'] is List) ? (j['tags'] as List).map(_s).toList() : const <String>[],
        createdAt: _s(j['createdAt']),
        sponsored: _b(j['sponsored']),
        likeCount: _i(j['likeCount']),
        likedByMe: _b(j['likedByMe']),
        commentCount: _i(j['commentCount']),
      );
  final String id;
  final UserBrief author;
  final String text;
  final List<String> tags;
  final String createdAt;
  final bool sponsored;
  final int likeCount;
  final bool likedByMe;
  final int commentCount;
}

class Comment {
  const Comment({required this.id, required this.author, required this.text});
  factory Comment.fromJson(Json j) =>
      Comment(id: _s(j['id']), author: UserBrief.fromJson((j['author'] as Map<String, dynamic>?) ?? const <String, dynamic>{}), text: _s(j['text']));
  final String id;
  final UserBrief author;
  final String text;
}

class Profile {
  const Profile({
    required this.user,
    required this.bio,
    required this.city,
    required this.private,
    required this.followerCount,
    required this.followingCount,
    required this.followedByMe,
    required this.postsVisible,
    required this.postCount,
    required this.posts,
  });
  factory Profile.fromJson(Json j) => Profile(
        user: UserBrief.fromJson(j),
        bio: _s(j['bio']),
        city: _s(j['city']),
        private: _b(j['private']),
        followerCount: _i(j['followerCount']),
        followingCount: _i(j['followingCount']),
        followedByMe: _b(j['followedByMe']),
        postsVisible: _b(j['postsVisible']),
        postCount: _i(j['postCount']),
        posts: listOf(j['posts'], Post.fromJson),
      );
  final UserBrief user;
  final String bio;
  final String city;
  final bool private;
  final int followerCount;
  final int followingCount;
  final bool followedByMe;
  final bool postsVisible;
  final int postCount;
  final List<Post> posts;
}

class DiscoverItem {
  const DiscoverItem({required this.id, required this.kind, required this.title, required this.subtitle});
  factory DiscoverItem.fromJson(Json j) => DiscoverItem(id: _s(j['id']), kind: _s(j['kind']), title: _s(j['title']), subtitle: _s(j['subtitle']));
  final String id;
  final String kind;
  final String title;
  final String subtitle;
}

class Message {
  const Message({required this.id, required this.senderId, required this.text, required this.createdAt, required this.status, this.clientId});
  factory Message.fromJson(Json j) => Message(
        id: _s(j['id']),
        senderId: _s(j['senderId']),
        text: _s(j['text']),
        createdAt: _s(j['createdAt']),
        status: _s(j['status']),
        clientId: j['clientId'] as String?,
      );
  final String id;
  final String senderId;
  final String text;
  final String createdAt;
  final String status;
  final String? clientId;
}

class ThreadSummary {
  const ThreadSummary({required this.id, required this.other, required this.lastMessage, required this.unread});
  factory ThreadSummary.fromJson(Json j) => ThreadSummary(
        id: _s(j['id']),
        other: UserBrief.fromJson((j['other'] as Map<String, dynamic>?) ?? const <String, dynamic>{}),
        lastMessage: j['lastMessage'] is Map<String, dynamic> ? Message.fromJson(j['lastMessage'] as Json) : null,
        unread: _b(j['unread']),
      );
  final String id;
  final UserBrief other;
  final Message? lastMessage;
  final bool unread;
}

class AppNotification {
  const AppNotification({required this.id, required this.type, required this.text, required this.read});
  factory AppNotification.fromJson(Json j) => AppNotification(id: _s(j['id']), type: _s(j['type']), text: _s(j['text']), read: _b(j['read']));
  final String id;
  final String type;
  final String text;
  final bool read;
}

class Wallet {
  const Wallet({required this.balance, required this.pending});
  factory Wallet.fromJson(Json j) => Wallet(balance: _i(j['balance']), pending: _i(j['pending']));
  final int balance;
  final int pending;
}

class WalletEntry {
  const WalletEntry({required this.id, required this.kind, required this.amount, required this.note, required this.createdAt});
  factory WalletEntry.fromJson(Json j) =>
      WalletEntry(id: _s(j['id']), kind: _s(j['kind']), amount: _i(j['amount']), note: _s(j['note']), createdAt: _s(j['createdAt']));
  final String id;
  final String kind;
  final int amount;
  final String note;
  final String createdAt;
}

class Gift {
  const Gift({required this.id, required this.name, required this.price});
  factory Gift.fromJson(Json j) => Gift(id: _s(j['id']), name: _s(j['name']), price: _i(j['price']));
  final String id;
  final String name;
  final int price;
}

class ReceivedGift {
  const ReceivedGift({required this.id, required this.giftName, required this.sender, required this.amount});
  factory ReceivedGift.fromJson(Json j) => ReceivedGift(
        id: _s(j['id']),
        giftName: _s(j['giftName']),
        sender: UserBrief.fromJson((j['sender'] as Map<String, dynamic>?) ?? const <String, dynamic>{}),
        amount: _i(j['amount']),
      );
  final String id;
  final String giftName;
  final UserBrief sender;
  final int amount;
}

class Product {
  const Product({
    required this.id,
    required this.name,
    required this.price,
    required this.stock,
    required this.category,
    required this.reviewCount,
    required this.averageRating,
  });
  factory Product.fromJson(Json j) => Product(
        id: _i(j['id']),
        name: _s(j['name']),
        price: _i(j['price']),
        stock: _i(j['stock']),
        category: _s(j['category']),
        reviewCount: _i(j['reviewCount']),
        averageRating: (j['averageRating'] as num?)?.toDouble(),
      );
  final int id;
  final String name;
  final int price;
  final int stock;
  final String category;
  final int reviewCount;
  final double? averageRating;
}

class Review {
  const Review({required this.author, required this.rating, required this.text});
  factory Review.fromJson(Json j) =>
      Review(author: UserBrief.fromJson((j['author'] as Map<String, dynamic>?) ?? const <String, dynamic>{}), rating: _i(j['rating']), text: _s(j['text']));
  final UserBrief author;
  final int rating;
  final String text;
}

class CartLine {
  const CartLine({required this.productId, required this.name, required this.price, required this.qty, required this.lineTotal, required this.stock});
  factory CartLine.fromJson(Json j) => CartLine(
        productId: _i(j['productId']),
        name: _s(j['name']),
        price: _i(j['price']),
        qty: _i(j['qty']),
        lineTotal: _i(j['lineTotal']),
        stock: _i(j['stock']),
      );
  final int productId;
  final String name;
  final int price;
  final int qty;
  final int lineTotal;
  final int stock;
}

class Cart {
  const Cart({required this.items, required this.count, required this.total});
  factory Cart.fromJson(Json j) => Cart(items: listOf(j['items'], CartLine.fromJson), count: _i(j['count']), total: _i(j['total']));
  final List<CartLine> items;
  final int count;
  final int total;
}

class OrderLine {
  const OrderLine({required this.productId, required this.name, required this.price, required this.qty});
  factory OrderLine.fromJson(Json j) => OrderLine(productId: _i(j['productId']), name: _s(j['name']), price: _i(j['price']), qty: _i(j['qty']));
  final int productId;
  final String name;
  final int price;
  final int qty;
}

class Order {
  const Order({
    required this.id,
    required this.items,
    required this.total,
    required this.status,
    required this.createdAt,
    required this.name,
    required this.address,
  });
  factory Order.fromJson(Json j) => Order(
        id: _s(j['id']),
        items: listOf(j['items'], OrderLine.fromJson),
        total: _i(j['total']),
        status: _s(j['status']),
        createdAt: _s(j['createdAt']),
        name: _s(j['name']),
        address: _s(j['address']),
      );
  final String id;
  final List<OrderLine> items;
  final int total;
  final String status;
  final String createdAt;
  final String name;
  final String address;
}

class VendorOrder {
  const VendorOrder({required this.id, required this.total, required this.status, required this.customer, required this.city, required this.itemCount});
  factory VendorOrder.fromJson(Json j) => VendorOrder(
        id: _s(j['id']),
        total: _i(j['total']),
        status: _s(j['status']),
        customer: _s(j['customer']),
        city: _s(j['city']),
        itemCount: listOf(j['items'], OrderLine.fromJson).fold<int>(0, (n, l) => n + l.qty),
      );
  final String id;
  final int total;
  final String status;
  final String customer;
  final String city;
  final int itemCount;
}

class Report {
  const Report({required this.id, required this.postId, required this.reason, required this.status});
  factory Report.fromJson(Json j) => Report(id: _s(j['id']), postId: _s(j['postId']), reason: _s(j['reason']), status: _s(j['status']));
  final String id;
  final String postId;
  final String reason;
  final String status;
}

class AdminUser {
  const AdminUser({required this.user, required this.email});
  factory AdminUser.fromJson(Json j) => AdminUser(user: UserBrief.fromJson(j), email: _s(j['email']));
  final UserBrief user;
  final String email;
}

class UserSettings {
  const UserSettings({required this.notifyMessages, required this.notifyLikes, required this.language, required this.theme, required this.private});
  factory UserSettings.fromJson(Json j) => UserSettings(
        notifyMessages: _b(j['notifyMessages']),
        notifyLikes: _b(j['notifyLikes']),
        language: _s(j['language']).isEmpty ? 'en' : _s(j['language']),
        theme: _s(j['theme']).isEmpty ? 'system' : _s(j['theme']),
        private: _b(j['private']),
      );
  final bool notifyMessages;
  final bool notifyLikes;
  final String language;
  final String theme;
  final bool private;
}
