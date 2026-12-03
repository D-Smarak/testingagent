import 'package:flutter_test/flutter_test.dart';
import 'package:pilot/router.dart';
import 'package:pilot/routes.dart';

void main() {
  AppRouterDelegate make() => AppRouterDelegate(routes: buildRoutes(), guard: (route, fullPath, location, extra) => null);

  test('the route table has 57 patterns, 13 of them need an argument object', () {
    final r = make();
    expect(r.patterns.length, 57);
    var needsExtra = 0;
    void visit(List<AppRoute> list) {
      for (final route in list) {
        if (route.needsExtra) needsExtra++;
        visit(route.routes);
      }
    }

    visit(r.routes);
    expect(needsExtra, 13);
    expect(r.patterns, contains('/shop/product/:productId/reviews'));
    expect(r.patterns, contains('/me/settings/about'));
  });

  test('go builds the ancestor chain and reports go_router-shaped configuration', () {
    final r = make();
    r.go('/home/post/p-02/comments');
    final c = r.currentConfiguration;
    expect(c.matches.map((m) => m.fullPath).toList(), <String>['/home', '/home/post/:postId', '/home/post/:postId/comments']);
    expect(c.fullPath, '/home/post/:postId/comments');
    expect(c.matches.last.params['postId'], 'p-02');
    expect(identical(r.builder.configuration.router, r), isTrue);
  });

  test('static segments win over parameters; unknown locations land on /not-found', () {
    final r = make();
    r.go('/vendor/products/new');
    expect(r.currentConfiguration.fullPath, '/vendor/products/new');
    r.go('/no/such/place');
    expect(r.currentConfiguration.fullPath, '/not-found');
  });

  test('push adds one page; Devanagari tags are decoded', () {
    final r = make();
    r.go('/discover');
    r.push('/discover/tag/${Uri.encodeComponent('नेपाल')}');
    final c = r.currentConfiguration;
    expect(c.matches.length, 2);
    expect(c.matches.last.params['tag'], 'नेपाल');
  });
}
