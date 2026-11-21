import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_screenutil/flutter_screenutil.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nepo_live/features/auth/views/screens/sign_in_with_phone.dart';
import 'package:nepo_live/features/auth/views/screens/sign_in_with_user_id.dart';

const screens = <String, Widget>{
  'signin-phone': SignInWithPhone(),
  'signin-email': SignInWithUserId(),
};

double value(dynamic number) => (number as num).toDouble();

// Optional screenshots for TestingAgent's visual UX review (set by the engine with --dart-define=TA_SHOTS=<dir>).
const shotsDir = String.fromEnvironment('TA_SHOTS');

Future<void> capture(
  WidgetTester tester,
  GlobalKey key,
  String name,
  double dpr,
) async {
  if (shotsDir.isEmpty) return;
  await tester.runAsync(() async {
    final boundary =
        key.currentContext!.findRenderObject()! as RenderRepaintBoundary;
    final image = await boundary.toImage(pixelRatio: dpr > 2 ? 2 : dpr);
    final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    image.dispose();
    if (bytes != null) {
      File('$shotsDir/$name.png').writeAsBytesSync(bytes.buffer.asUint8List());
    }
  });
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final spec = jsonDecode(const String.fromEnvironment('TA_MATRIX'));
  setUpAll(() async {
    final manrope = FontLoader('Manrope')
      ..addFont(rootBundle.load('fonts/manrope/Manrope-Regular.ttf'))
      ..addFont(rootBundle.load('fonts/manrope/Manrope-Bold.ttf'));
    final icons = FontLoader('MaterialIcons')
      ..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf'));
    await manrope.load();
    await icons.load();
  });
  for (final profile in spec['profiles']) {
    for (final scale in spec['textScales']) {
      for (final screen in spec['screens']) {
        for (final variant in spec['variants']) {
          testWidgets('TA|$screen|${profile['id']}|$scale|$variant', (
            tester,
          ) async {
            final width = value(profile['logical']['w']);
            final height = value(profile['logical']['h']);
            final dpr = value(profile['dpr']);
            final top = value(profile['insets']['top']);
            final bottom = value(profile['insets']['bottom']);
            final keyboard = variant == 'open'
                ? value(profile['keyboardInset'])
                : 0.0;
            final display = <ui.DisplayFeature>[];
            for (final feature in profile['displayFeatures']) {
              final rect = feature['rect'];
              display.add(
                ui.DisplayFeature(
                  bounds: Rect.fromLTWH(
                    value(rect['x']),
                    value(rect['y']),
                    value(rect['w']),
                    value(rect['h']),
                  ),
                  type: ui.DisplayFeatureType.values.byName(feature['type']),
                  state: ui.DisplayFeatureState.unknown,
                ),
              );
            }
            tester.view.devicePixelRatio = dpr;
            tester.view.physicalSize = Size(width * dpr, height * dpr);
            tester.view.padding = FakeViewPadding(
              top: top * dpr,
              bottom: bottom * dpr,
            );
            tester.view.viewPadding = FakeViewPadding(
              top: top * dpr,
              bottom: bottom * dpr,
            );
            addTearDown(tester.view.reset);
            final shotKey = GlobalKey();
            await tester.pumpWidget(
              RepaintBoundary(
                key: shotKey,
                child: ProviderScope(
                child: ScreenUtilInit(
                  designSize: const Size(390, 844),
                  minTextAdapt: true,
                  builder: (context, child) => MaterialApp(
                    theme: ThemeData(
                      fontFamily: 'Manrope',
                      platform: profile['platformHint'] == 'ios'
                          ? TargetPlatform.iOS
                          : TargetPlatform.android,
                    ),
                    builder: (context, child) => MediaQuery(
                      data: MediaQuery.of(context).copyWith(
                        textScaler: TextScaler.linear(value(scale)),
                        displayFeatures: display,
                      ),
                      child: child!,
                    ),
                    home: screens[screen]!,
                  ),
                ),
              ),
              ),
            );
            await tester.pumpAndSettle();
            final fields = find.byType(TextField);
            expect(fields, findsWidgets);
            if (keyboard > 0) {
              await tester.ensureVisible(fields.first);
              await tester.showKeyboard(fields.first);
              tester.view.viewInsets = FakeViewPadding(bottom: keyboard * dpr);
              tester.view.padding = FakeViewPadding(top: top * dpr);
              await tester.pumpAndSettle();
            }
            // Captured before the reachability checks so failing cases keep their screenshot too.
            await capture(
              tester,
              shotKey,
              'TA__${screen}__${profile['id']}__${scale}__$variant',
              dpr,
            );
            final submit = find.widgetWithText(ElevatedButton, 'Sign In');
            final usable = Rect.fromLTRB(
              0,
              top,
              width,
              height - (keyboard > bottom ? keyboard : bottom),
            );
            for (final control in [fields.first, fields.last, submit]) {
              expect(control, findsOneWidget);
              await tester.ensureVisible(control);
              await tester.pumpAndSettle();
              final bounds = tester.getRect(control);
              expect(
                control.hitTestable(),
                findsOneWidget,
                reason: 'Control is unreachable after scrolling',
              );
              expect(
                usable.inflate(1).intersect(bounds),
                bounds,
                reason:
                    'Control crosses the available screen or keyboard bounds',
              );
              expect(
                display.any((feature) => feature.bounds.overlaps(bounds)),
                isFalse,
                reason: 'Control crosses a display feature',
              );
              expect(
                bounds.height,
                greaterThanOrEqualTo(value(profile['minTouchTarget'])),
                reason: 'Control is below the minimum touch target',
              );
            }
            if (keyboard > 0) {
              FocusManager.instance.primaryFocus?.unfocus();
              tester.view.resetViewInsets();
              tester.view.padding = FakeViewPadding(
                top: top * dpr,
                bottom: bottom * dpr,
              );
              await tester.pumpAndSettle();
            }
            expect(tester.takeException(), isNull);
            await tester.pumpWidget(const SizedBox.shrink());
          });
        }
      }
    }
  }
}
