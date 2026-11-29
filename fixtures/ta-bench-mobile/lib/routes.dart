// The route table: 57 patterns. Detail routes marked `needsExtra` take an argument object that only a tap on a list
// item supplies; opened directly they show "Open this item from its list".
import 'package:flutter/material.dart';

import 'app_state.dart';
import 'plants.dart';
import 'router.dart';
import 'screens/auth.dart';
import 'screens/discover.dart';
import 'screens/feed.dart';
import 'screens/inbox.dart';
import 'screens/links.dart';
import 'screens/me.dart';
import 'screens/roles.dart';
import 'screens/settings.dart';
import 'screens/shop.dart';

RouteWidgetBuilder _w(Widget Function() make) => (context, match) => make();

List<AppRoute> buildRoutes() => <AppRoute>[
      AppRoute(path: '/splash', access: Access.public, builder: _w(() => const SplashScreen())),
      AppRoute(path: '/onboarding', access: Access.public, builder: _w(() => const OnboardingScreen())),
      AppRoute(path: '/sign-in', access: Access.public, builder: _w(() => const SignInScreen())),
      AppRoute(path: '/sign-up', access: Access.public, builder: _w(() => const SignUpScreen())),
      AppRoute(path: '/forgot-password', access: Access.public, builder: _w(() => const ForgotPasswordScreen())),
      AppRoute(path: '/denied', builder: _w(() => const DeniedScreen())),
      AppRoute(path: '/not-found', access: Access.public, builder: _w(() => const NotFoundScreen())),
      AppRoute(path: '/home', tabRoot: true, builder: _w(() => const FeedScreen()), routes: <AppRoute>[
        AppRoute(path: 'post/:postId', needsExtra: true, builder: buildPostDetail, routes: <AppRoute>[
          AppRoute(path: 'comments', needsExtra: true, builder: buildComments),
        ]),
        AppRoute(path: 'compose', builder: _w(() => const ComposeScreen())),
        AppRoute(path: 'notifications', builder: _w(() => const NotificationsScreen())),
      ]),
      AppRoute(path: '/discover', tabRoot: true, builder: _w(() => const DiscoverScreen()), routes: <AppRoute>[
        AppRoute(path: 'search', builder: _w(() => const SearchScreen())),
        AppRoute(path: 'story/:storyId', needsExtra: true, builder: buildStory),
        AppRoute(path: 'user/:userId', needsExtra: true, builder: buildUserProfile, routes: <AppRoute>[
          AppRoute(path: 'followers', needsExtra: true, builder: buildFollowers),
        ]),
        AppRoute(path: 'tag/:tag', builder: buildTag),
      ]),
      AppRoute(path: '/shop', tabRoot: true, builder: _w(() => const ShopScreen()), routes: <AppRoute>[
        AppRoute(path: 'product/:productId', needsExtra: true, builder: buildProduct, routes: <AppRoute>[
          AppRoute(path: 'reviews', needsExtra: true, builder: buildReviews),
        ]),
        AppRoute(path: 'cart', builder: _w(() => const CartScreen())),
        AppRoute(path: 'checkout', builder: _w(() => const CheckoutScreen()), routes: <AppRoute>[
          AppRoute(path: 'done', needsExtra: true, builder: buildOrderDone),
        ]),
        AppRoute(path: 'orders', builder: _w(() => const OrdersScreen()), routes: <AppRoute>[
          AppRoute(path: ':orderId', needsExtra: true, builder: buildOrderDetail),
        ]),
      ]),
      AppRoute(path: '/inbox', tabRoot: true, builder: _w(() => const InboxScreen()), routes: <AppRoute>[
        AppRoute(path: 'thread/:threadId', needsExtra: true, builder: buildThread),
        AppRoute(path: 'new', builder: _w(() => const NewMessageScreen())),
      ]),
      AppRoute(path: '/me', tabRoot: true, builder: _w(() => const MeScreen()), routes: <AppRoute>[
        AppRoute(path: 'edit-profile', builder: _w(() => const EditProfileScreen())),
        AppRoute(path: 'following', builder: _w(() => const FollowingScreen())),
        AppRoute(path: 'wallet', builder: _w(() => const WalletScreen()), routes: <AppRoute>[
          AppRoute(path: 'top-up', builder: _w(() => const TopUpScreen())),
          AppRoute(path: 'history', builder: _w(() => const WalletHistoryScreen())),
        ]),
        AppRoute(path: 'gifts', builder: _w(() => const GiftsScreen()), routes: <AppRoute>[
          AppRoute(path: 'send', needsExtra: true, builder: buildSendGift),
        ]),
        AppRoute(path: 'settings', builder: _w(() => const SettingsScreen()), routes: <AppRoute>[
          AppRoute(path: 'notifications', builder: _w(() => const NotificationSettingsScreen())),
          AppRoute(path: 'privacy', builder: _w(() => const PrivacySettingsScreen())),
          AppRoute(path: 'language', builder: _w(() => const LanguageScreen())),
          AppRoute(path: 'appearance', builder: _w(() => const AppearanceScreen())),
          AppRoute(path: 'blocked', builder: _w(() => const BlockedScreen())),
          AppRoute(path: 'about', builder: _w(() => const AboutScreen())),
        ]),
      ]),
      AppRoute(path: '/admin', access: Access.admin, builder: _w(() => const AdminHomeScreen()), routes: <AppRoute>[
        AppRoute(path: 'reports', access: Access.admin, builder: _w(() => const AdminReportsScreen())),
        AppRoute(path: 'users/:userId', access: Access.admin, needsExtra: true, builder: buildAdminUser),
      ]),
      AppRoute(path: '/vendor', access: Access.vendor, builder: _w(() => const VendorHomeScreen()), routes: <AppRoute>[
        AppRoute(path: 'products/new', access: Access.vendor, builder: _w(() => const VendorProductFormScreen())),
        AppRoute(path: 'products/:productId/edit', access: Access.vendor, needsExtra: true, builder: buildVendorEdit),
        AppRoute(path: 'orders', access: Access.vendor, builder: _w(() => const VendorOrdersScreen())),
      ]),
      AppRoute(path: '/creator', access: Access.creator, builder: _w(() => const CreatorHomeScreen()), routes: <AppRoute>[
        AppRoute(path: 'gifts-received', access: Access.creator, builder: _w(() => const CreatorGiftsScreen())),
      ]),
      AppRoute(path: '/l/product/:productId', builder: buildLinkProduct),
      AppRoute(path: '/l/post/:postId', builder: buildLinkPost),
      AppRoute(path: '/l/user/:userId', builder: buildLinkUser),
      AppRoute(path: '/l/thread/:threadId', builder: buildLinkThread),
    ];

/// Who may open [fullPath] in this build.
Access effectiveAccess(AppRoute route, String fullPath) {
  if (fullPath == '/l/thread/:threadId' && Plants.on('TBM-15')) return Access.public;
  if (fullPath == '/vendor/orders' && Plants.on('TBM-H08')) return Access.signedIn;
  return route.access;
}

/// The sign-in gate and role gate. Returns a redirect location, or null to allow.
String? routeGuard(AppRoute route, String fullPath, String location, Object? extra) {
  if (location == '/' || location.isEmpty) return '/splash';
  final access = effectiveAccess(route, fullPath);
  if (!appState.signedIn) {
    if (access == Access.public) return null;
    appState.pendingLocation = location;
    appState.pendingExtra = extra;
    return '/sign-in';
  }
  if (fullPath == '/sign-in' || fullPath == '/sign-up') return '/home';
  final role = appState.role;
  final allowed = switch (access) {
    Access.public || Access.signedIn => true,
    Access.admin => role == 'admin',
    Access.vendor => role == 'vendor',
    Access.creator => role == 'creator',
  };
  return allowed ? null : '/denied';
}
