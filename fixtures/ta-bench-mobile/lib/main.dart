import 'package:flutter/material.dart';

import 'api.dart';
import 'app_state.dart';
import 'plants.dart';
import 'router.dart';
import 'routes.dart';
import 'session_store.dart';
import 'ta_hook.dart';

Future<void> main() async {
  taInstall();
  WidgetsFlutterBinding.ensureInitialized();
  Plants.validate();
  appState = AppState(Api(), SessionStore());
  appRouter = AppRouterDelegate(routes: buildRoutes(), guard: routeGuard);
  await appState.restore();
  runApp(taWrap(const PilotApp()));
}

ThemeData _theme(Brightness b) => ThemeData(
      useMaterial3: true,
      colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF00695C), brightness: b),
    );

class PilotApp extends StatelessWidget {
  const PilotApp({super.key});

  @override
  Widget build(BuildContext context) {
    return AppScope(
      state: appState,
      child: Builder(builder: (context) {
        final s = AppScope.of(context);
        return MaterialApp.router(
          title: 'TA Pilot',
          debugShowCheckedModeBanner: false,
          theme: _theme(Brightness.light),
          darkTheme: _theme(Brightness.dark),
          themeMode: switch (s.theme) {
            'light' => ThemeMode.light,
            'dark' => ThemeMode.dark,
            _ => ThemeMode.system,
          },
          routerDelegate: appRouter,
          routeInformationParser: const AppRouteParser(),
        );
      }),
    );
  }
}
