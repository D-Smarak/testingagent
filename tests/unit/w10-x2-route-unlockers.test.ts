import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  FIELD_INPUTS, FIELD_TYPES, ROLE_SLOTS, extractNavGraph, fieldTypeOf, normalizeApiPath, planRouteUnlockers, rolesForRoute, routeMatches, stripDartComments, type DartSource,
} from '../../packages/contracts/src/route-unlockers.ts';
import {featureMapEntrySchema} from '../../packages/contracts/src/feature-map.ts';

/** Synthetic Dart sources shaped like a GoRouter app (not NepoLive code). */
const DART: DartSource[] = [
  {file: 'lib/router/app_routes.dart', text: `
class AppRoutes {
  static const String home = '/home';
  static const String settings = '/settings';
  static const productDetail = '/product';
  static const String chat = '/chat/:threadId';
}
const kCheckout = '/checkout';
`},
  {file: 'lib/router/router.dart', text: `
final router = GoRouter(
  initialLocation: '/welcome',
  routes: [
    GoRoute(path: '/welcome', builder: (context, state) => const WelcomeScreen()),
    GoRoute(path: '/sign-in', name: 'signIn', builder: (context, state) => const SignInScreen()),
    ShellRoute(builder: (c, s, child) => AppShell(child: child), routes: [
      GoRoute(path: AppRoutes.home, name: 'home', builder: (context, state) => const HomeScreen(), routes: [
        GoRoute(path: 'post/:postId', name: 'postDetail', builder: (context, state) => PostDetailScreen(post: state.extra as Post)),
        GoRoute(path: 'search', builder: (context, state) => const SearchScreen()),
      ]),
      GoRoute(path: '/profile', name: 'profile', builder: (context, state) => const ProfileScreen()),
    ]),
    GoRoute(path: AppRoutes.productDetail, builder: (context, state) {
      final product = state.extra as Product;
      return ProductDetailPage(product: product);
    }),
    GoRoute(path: AppRoutes.chat, builder: (context, state) => ChatScreen(threadId: state.pathParameters['threadId']!)),
    GoRoute(path: kCheckout, builder: (_, __) => const CheckoutScreen()),
    GoRoute(path: '/seller/orders', builder: (_, __) => const SellerOrdersScreen()),
    GoRoute(path: '/admin/reports', builder: (_, __) => const AdminReportsScreen()),
    // GoRoute(path: '/commented-out', builder: (_, __) => const GhostScreen()),
  ],
);
`},
  {file: 'lib/features/welcome.dart', text: `
class WelcomeScreen extends StatelessWidget {
  const WelcomeScreen({super.key});
  @override
  Widget build(BuildContext context) => ElevatedButton(onPressed: () => context.go('/sign-in'), child: const Text('Sign In'));
}
class SignInScreen extends StatefulWidget { const SignInScreen({super.key}); @override State<SignInScreen> createState() => _SignInState(); }
class _SignInState extends State<SignInScreen> {
  Future<void> _submit() async {
    await api.post('/api/v1/usermanagement/auth/login/', data: {'email': e});
    if (mounted) context.goNamed('home');
  }
  @override
  Widget build(BuildContext context) => TextButton(onPressed: _submit, child: const Text('Sign In'));
}
`},
  {file: 'lib/features/home.dart', text: `
class HomeScreen extends StatelessWidget {
  @override
  Widget build(BuildContext context) => Column(children: [
    IconButton(onPressed: () => context.push('/home/search'), icon: const Icon(Icons.search)),
    const FeedTab(),
    TextButton(onPressed: () => Navigator.pushNamed(context, AppRoutes.settings), child: const Text('Settings')),
    /* context.push('/never'); */
  ]);
}
class FeedTab extends StatelessWidget {
  @override
  Widget build(BuildContext context) => ListView(children: posts.map((p) => PostCard(post: p)).toList());
}
class PostCard extends StatelessWidget {
  final Post post;
  @override
  Widget build(BuildContext context) => InkWell(
    onTap: () => context.push('/home/post/\${post.id}', extra: post),
    child: Text(post.caption));
}
`},
  {file: 'lib/features/profile.dart', text: `
class ProfileScreen extends ConsumerWidget {
  @override
  Widget build(BuildContext context, WidgetRef ref) => Column(children: [
    ProductTile(onTap: (p) => GoRouter.of(context).push(AppRoutes.productDetail, extra: p)),
    ListTile(onTap: () => context.push('/chat/' + thread.id)),
    ListTile(onTap: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => EditProfileScreen(user: me)))),
    ListTile(onTap: () => context.push(dynamicTarget)),
  ]);
}
class ProductDetailPage extends StatelessWidget {
  @override
  Widget build(BuildContext context) => ElevatedButton(onPressed: () => context.push(kCheckout), child: const Text('Buy now'));
}
`},
  {file: 'lib/data/api_client.dart', text: `
class ApiClient {
  static const String feedPath = '/api/v1/feed/';
  final Dio _dio;
  Future<List<Post>> feed() => _dio.get(feedPath);
  Future<void> like(int id) => _dio.post('\$baseUrl/api/v1/posts/\${id}/like/');
  Future<Product> product(String id) => http.get(Uri.parse('\$base/api/v1/ecom/products/\$id?expand=1'));
  Future<void> remove(String id) => _dio.delete<void>('/api/v1/ecom/cart/items/\$id/');
  String cached(String k) => prefs.get(k);
}
`},
];

test('X2.3 extractor: routes, nested paths, constants, argument routes and comments', () => {
  assert.ok(!stripDartComments('a // context.go("/x")\nb /* c */ d').includes('context'));
  assert.equal(stripDartComments("x = '// not a comment';"), "x = '// not a comment';");
  const g = extractNavGraph(DART);
  const paths = g.routes.map(r => r.path).sort();
  assert.deepEqual(paths, ['/admin/reports', '/chat/:threadId', '/checkout', '/home', '/home/post/:postId', '/home/search', '/product', '/profile', '/seller/orders', '/sign-in', '/welcome']);
  assert.ok(!paths.includes('/commented-out'));
  const post = g.routes.find(r => r.path === '/home/post/:postId')!;
  assert.deepEqual([post.screen, post.name, post.argumentKind, post.params], ['PostDetailScreen', 'postDetail', 'both', ['postId']]);
  assert.equal(g.routes.find(r => r.path === '/product')!.argumentKind, 'extra', 'block-bodied builder reading state.extra');
  assert.equal(g.routes.find(r => r.path === '/chat/:threadId')!.argumentKind, 'path-param');
  assert.deepEqual(g.argumentRoutes.sort(), ['/home/post/:postId', '/product']);
  assert.deepEqual(g.paramRoutes, ['/chat/:threadId']);
  assert.equal(routeMatches('/home/post/:postId', '/home/post/:param'), true);
  assert.equal(routeMatches('/home/post/:postId', '/home/search'), false);
});

test('X2.3 extractor: which screen opens which route (incl. sub-widgets) and which API paths the client calls', () => {
  const g = extractNavGraph(DART);
  const edge = (from: string, to: string) => g.edges.find(e => e.fromRoutes.includes(from) && e.toRoute === to);
  assert.ok(edge('/welcome', '/sign-in'), 'context.go literal');
  assert.ok(edge('/sign-in', '/home'), 'goNamed from a State<SignInScreen> resolves to the screen');
  assert.ok(edge('/home', '/home/search'));
  // Navigator.pushNamed to a route the router does not declare keeps the path (reported, plannable, never invented).
  assert.equal(edge('/home', '/settings')?.via, 'Navigator.pushNamed');
  assert.ok(!g.routes.some(r => r.path === '/settings'));
  const toPost = edge('/home', '/home/post/:postId')!;
  assert.ok(toPost, 'PostCard (inside FeedTab inside HomeScreen) opens the post route from /home');
  assert.equal(toPost.passesArgument, true);
  assert.equal(toPost.fromScreen, 'PostCard');
  assert.ok(edge('/profile', '/product')?.passesArgument, 'GoRouter.of(context).push with a constant and extra');
  assert.ok(edge('/profile', '/chat/:threadId'), "'/chat/' + id concatenation matches the param route");
  assert.ok(edge('/product', '/checkout'), 'top-level const');
  assert.ok(g.edges.some(e => e.toRoute === 'screen:EditProfileScreen' && e.passesArgument), 'Navigator.push(MaterialPageRoute)');
  assert.ok(g.unresolved.some(u => u.expr === 'dynamicTarget'), 'a non-constant target is reported, not guessed');
  assert.ok(!g.edges.some(e => e.toRoute === '/never'), 'commented-out navigation ignored');
  const api = g.apiCalls.map(a => `${a.method} ${a.path}`).sort();
  assert.deepEqual(api, [
    'DELETE /api/v1/ecom/cart/items/{param}/', 'GET /api/v1/ecom/products/{param}', 'GET /api/v1/feed/', 'POST /api/v1/posts/{param}/like/', 'POST /api/v1/usermanagement/auth/login/',
  ]);
  assert.equal(g.apiCalls.find(a => a.path.includes('login'))!.screen, 'SignInScreen');
  assert.equal(normalizeApiPath('https://api.example.test/api/v1/x?y=1'), '/api/v1/x');
  assert.equal(normalizeApiPath('key'), undefined);
});

test('X2.3 planner: the nearest known cell that can open each unreached route; argument routes are tap-only', () => {
  const g = extractNavGraph(DART);
  const known = [
    {stateId: 'welcome#1', route: '/welcome', recipeLength: 0},
    {stateId: 'signin#1', route: '/sign-in', recipeLength: 1},
    {stateId: 'home#1', route: '/home', recipeLength: 4},
    {stateId: 'home#2', route: '/home', recipeLength: 6, stale: true},
    {stateId: 'profile#1', route: '/profile', recipeLength: 5},
  ];
  const plans = planRouteUnlockers(g, known);
  const of = (r: string) => plans.find(p => p.route === r)!;
  assert.ok(!plans.some(p => ['/welcome', '/home', '/profile', '/sign-in'].includes(p.route)), 'reached routes are not planned');
  assert.deepEqual([of('/home/post/:postId').opener?.stateId, of('/home/post/:postId').opener?.hops, of('/home/post/:postId').mode], ['home#1', 1, 'tap']);
  assert.equal(of('/home/search').mode, 'tap-or-jump');
  assert.deepEqual([of('/checkout').opener?.route, of('/checkout').opener?.hops, of('/checkout').opener?.path], ['/profile', 2, ['/profile', '/product', '/checkout']]);
  assert.equal(of('/seller/orders').opener, null);
  assert.match(of('/seller/orders').reason, /no screen in the source opens/);
  // Plans are ordered by cost: cheapest first.
  const costs = plans.filter(p => p.opener).map(p => p.opener!.cost);
  assert.deepEqual(costs, [...costs].sort((a, b) => a - b));
  // Concrete reached routes collapse onto their pattern.
  assert.ok(!planRouteUnlockers(g, [...known, {stateId: 'post#9', route: '/home/post/41'}]).some(p => p.route === '/home/post/:postId'));
});

test('X2.3 role slots and field inputs are data; the NepoLive feature map (read-only) annotates routes and API calls', () => {
  assert.deepEqual(ROLE_SLOTS.map(s => s.slot), ['userA', 'userB', 'admin', 'vendor', 'creator']);
  assert.ok(ROLE_SLOTS.every(s => s.synthetic));
  assert.equal(ROLE_SLOTS.find(s => s.slot === 'vendor')!.accountRole, null, 'vendor needs a declared set-up (no account role yet)');
  assert.deepEqual(rolesForRoute('/seller/orders'), ['vendor']);
  assert.deepEqual(rolesForRoute('/admin/reports'), ['admin']);
  assert.deepEqual(rolesForRoute('/home'), ['userA']);
  for (const t of FIELD_TYPES) assert.ok(FIELD_INPUTS[t].valid.length >= 1 && FIELD_INPUTS[t].edge.includes(''), t);
  assert.ok(FIELD_INPUTS.phone.valid.some(v => /[०-९]/.test(v)) && FIELD_INPUTS.otp.valid.some(v => /[०-९]/.test(v)) && FIELD_INPUTS.age.valid.some(v => /[०-९]/.test(v)));
  assert.equal(fieldTypeOf('Email address'), 'email');
  assert.equal(fieldTypeOf('Enter OTP'), 'otp');
  assert.equal(fieldTypeOf('Anything', {obscured: true}), 'password');
  assert.equal(fieldTypeOf('Mobile number'), 'phone');
  assert.equal(fieldTypeOf('Full name'), 'name');
  const project = JSON.parse(fs.readFileSync('targets/nepolive/project.json', 'utf8'));
  const featureMap = project.featureMap.map((f: unknown) => featureMapEntrySchema.parse(f));
  const g = extractNavGraph(DART, {featureMap});
  assert.equal(g.routes.find(r => r.path === '/sign-in')!.feature, 'auth-onboarding');
  assert.equal(g.apiCalls.find(a => a.path.includes('/usermanagement/auth/'))!.feature, 'auth-onboarding');
});
