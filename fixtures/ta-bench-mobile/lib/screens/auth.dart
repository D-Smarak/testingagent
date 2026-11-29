import 'dart:async';

import 'package:flutter/material.dart';

import '../app_state.dart';
import '../widgets.dart';

class SplashScreen extends StatefulWidget {
  const SplashScreen({super.key});
  @override
  State<SplashScreen> createState() => _SplashScreenState();
}

class _SplashScreenState extends State<SplashScreen> {
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _timer = Timer(const Duration(milliseconds: 400), () => appRouter.go(appState.signedIn ? '/home' : '/sign-in'));
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return const Scaffold(
      body: Center(
        child: Column(mainAxisSize: MainAxisSize.min, children: <Widget>[
          Icon(Icons.landscape, size: 72),
          SizedBox(height: 12),
          Text('TA Pilot', style: TextStyle(fontSize: 28, fontWeight: FontWeight.bold)),
        ]),
      ),
    );
  }
}

class OnboardingScreen extends StatefulWidget {
  const OnboardingScreen({super.key});
  @override
  State<OnboardingScreen> createState() => _OnboardingScreenState();
}

class _OnboardingScreenState extends State<OnboardingScreen> {
  final PageController _pages = PageController();
  int _index = 0;
  static const List<(IconData, String, String)> _steps = <(IconData, String, String)>[
    (Icons.dynamic_feed, 'Share moments', 'Post, like and comment with people you follow.'),
    (Icons.chat_bubble_outline, 'Talk privately', 'Messages show Sent until they are read.'),
    (Icons.storefront, 'Shop local', 'Order handmade goods and send gifts to creators.'),
  ];

  @override
  void dispose() {
    _pages.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final last = _index == _steps.length - 1;
    return Scaffold(
      appBar: AppBar(title: const Text('How it works')),
      body: Column(children: <Widget>[
        Expanded(
          child: PageView(
            controller: _pages,
            onPageChanged: (i) => setState(() => _index = i),
            children: <Widget>[
              for (final (icon, title, body) in _steps)
                Padding(
                  padding: const EdgeInsets.all(32),
                  child: Column(mainAxisAlignment: MainAxisAlignment.center, children: <Widget>[
                    Icon(icon, size: 80),
                    const SizedBox(height: 16),
                    Text(title, style: Theme.of(context).textTheme.headlineSmall),
                    const SizedBox(height: 8),
                    Text(body, textAlign: TextAlign.center),
                  ]),
                ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.all(16),
          child: FilledButton(
            onPressed: () {
              if (last) {
                appRouter.go('/sign-in');
              } else {
                unawaited(_pages.nextPage(duration: const Duration(milliseconds: 250), curve: Curves.easeOut));
              }
            },
            child: Text(last ? 'Get started' : 'Next'),
          ),
        ),
      ]),
    );
  }
}

class SignInScreen extends StatefulWidget {
  const SignInScreen({super.key});
  @override
  State<SignInScreen> createState() => _SignInScreenState();
}

class _SignInScreenState extends State<SignInScreen> {
  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  final TextEditingController _email = TextEditingController();
  final TextEditingController _password = TextEditingController();
  bool _busy = false;
  bool _show = false;
  String? _error;
  String? _notice;

  @override
  void initState() {
    super.initState();
    _notice = appState.signInNotice;
    appState.signInNotice = null;
  }

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy) return;
    if (!(_form.currentState?.validate() ?? false)) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await appState.signIn(_email.text, _password.text);
    } on Exception catch (e) {
      if (!mounted) return;
      setState(() => _error = friendlyError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Sign in')),
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: Form(
            key: _form,
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: <Widget>[
              if (_notice != null)
                Card(child: ListTile(leading: const Icon(Icons.info_outline), title: Text(_notice!))),
              Field(
                controller: _email,
                label: 'Email',
                keyboardType: TextInputType.emailAddress,
                textInputAction: TextInputAction.next,
                validator: (v) => (v ?? '').trim().contains('@') ? null : 'Enter your email address.',
              ),
              TextFormField(
                controller: _password,
                obscureText: !_show,
                textInputAction: TextInputAction.done,
                onFieldSubmitted: (_) => _submit(),
                validator: (v) => (v ?? '').isEmpty ? 'Enter your password.' : null,
                decoration: InputDecoration(
                  labelText: 'Password',
                  border: const OutlineInputBorder(),
                  suffixIcon: IconButton(
                    tooltip: _show ? 'Hide password' : 'Show password',
                    icon: Icon(_show ? Icons.visibility_off : Icons.visibility),
                    onPressed: () => setState(() => _show = !_show),
                  ),
                ),
              ),
              const SizedBox(height: 12),
              if (_error != null) Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
              const SizedBox(height: 12),
              FilledButton(
                onPressed: _busy ? null : _submit,
                child: _busy ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2)) : const Text('Sign in'),
              ),
              TextButton(onPressed: () => appRouter.push('/forgot-password'), child: const Text('Forgot password?')),
              TextButton(onPressed: () => appRouter.push('/sign-up'), child: const Text('Create an account')),
              TextButton(onPressed: () => appRouter.push('/onboarding'), child: const Text('How it works')),
            ]),
          ),
        ),
      ),
    );
  }
}

class SignUpScreen extends StatefulWidget {
  const SignUpScreen({super.key});
  @override
  State<SignUpScreen> createState() => _SignUpScreenState();
}

class _SignUpScreenState extends State<SignUpScreen> {
  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  final TextEditingController _name = TextEditingController();
  final TextEditingController _email = TextEditingController();
  final TextEditingController _password = TextEditingController();
  final TextEditingController _confirm = TextEditingController();
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    for (final c in <TextEditingController>[_name, _email, _password, _confirm]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy || !(_form.currentState?.validate() ?? false)) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await appState.api.signUp(_email.text.trim(), _password.text, _name.text.trim());
      if (!mounted) return;
      showSnack(context, 'Account created. Sign in to continue.');
      appRouter.go('/sign-in');
    } on Exception catch (e) {
      if (mounted) setState(() => _error = friendlyError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Create account')),
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(16),
        child: Form(
          key: _form,
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: <Widget>[
            Field(
              controller: _name,
              label: 'Display name',
              maxLength: 40,
              validator: (v) {
                final n = (v ?? '').trim().length;
                return n < 2 || n > 40 ? 'Use 2 to 40 characters.' : null;
              },
            ),
            Field(
              controller: _email,
              label: 'Email',
              keyboardType: TextInputType.emailAddress,
              validator: (v) => RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch((v ?? '').trim()) ? null : 'Enter a valid email address.',
            ),
            Field(controller: _password, label: 'Password', obscure: true, validator: (v) => (v ?? '').length < 8 ? 'Use at least 8 characters.' : null),
            Field(
              controller: _confirm,
              label: 'Confirm password',
              obscure: true,
              validator: (v) => v != _password.text ? 'Passwords do not match.' : null,
            ),
            if (_error != null) Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
            const SizedBox(height: 12),
            FilledButton(onPressed: _busy ? null : _submit, child: const Text('Create account')),
          ]),
        ),
      ),
    );
  }
}

class ForgotPasswordScreen extends StatefulWidget {
  const ForgotPasswordScreen({super.key});
  @override
  State<ForgotPasswordScreen> createState() => _ForgotPasswordScreenState();
}

class _ForgotPasswordScreenState extends State<ForgotPasswordScreen> {
  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  final TextEditingController _email = TextEditingController();
  String? _result;
  bool _busy = false;

  @override
  void dispose() {
    _email.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy || !(_form.currentState?.validate() ?? false)) return;
    setState(() => _busy = true);
    try {
      final message = await appState.api.forgot(_email.text.trim());
      if (mounted) setState(() => _result = message);
    } on Exception catch (e) {
      if (mounted) setState(() => _result = friendlyError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Reset password')),
      body: Padding(
        padding: const EdgeInsets.all(16),
        child: Form(
          key: _form,
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: <Widget>[
            Field(
              controller: _email,
              label: 'Email',
              keyboardType: TextInputType.emailAddress,
              validator: (v) => (v ?? '').trim().contains('@') ? null : 'Enter your email address.',
            ),
            FilledButton(onPressed: _busy ? null : _submit, child: const Text('Send reset link')),
            if (_result != null) Padding(padding: const EdgeInsets.only(top: 16), child: Text(_result!)),
          ]),
        ),
      ),
    );
  }
}

/// Shown when the signed-in role may not open a screen. Specified behaviour, not an error.
class DeniedScreen extends StatelessWidget {
  const DeniedScreen({super.key});
  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('No access')),
      body: const EmptyState(icon: Icons.lock_outline, message: "You don't have access to this screen."),
    );
  }
}

class NotFoundScreen extends StatelessWidget {
  const NotFoundScreen({super.key});
  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Not found')),
      body: Center(
        child: Column(mainAxisSize: MainAxisSize.min, children: <Widget>[
          const Text('This page does not exist.'),
          TextButton(onPressed: () => appRouter.go('/home'), child: const Text('Go home')),
        ]),
      ),
    );
  }
}
