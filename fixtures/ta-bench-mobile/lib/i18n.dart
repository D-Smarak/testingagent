// Strings and number formatting for English (`en`) and Nepali (`ne`).
// In Nepali mode tab labels, screen titles and every number shown to the user use Nepali digits (०-९).

const String kNepaliDigits = '०१२३४५६७८९';

const Map<String, Map<String, String>> _strings = <String, Map<String, String>>{
  'en': <String, String>{
    'tab.home': 'Home',
    'tab.discover': 'Discover',
    'tab.shop': 'Shop',
    'tab.inbox': 'Inbox',
    'tab.me': 'Me',
    'title.feed': 'Feed',
    'title.wallet': 'Wallet',
    'title.settings': 'Settings',
    'title.cart': 'Cart',
    'title.orders': 'My orders',
    'title.notifications': 'Notifications',
    'settings.language': 'Language',
    'settings.language.english': 'English',
    'settings.language.nepali': 'नेपाली',
    'gift.fromSender': '{gift} from {sender}',
    'wallet.balance': 'Balance',
    'wallet.pending': 'Pending: {amount}',
    'feed.empty': 'No posts yet. Follow people to fill your feed.',
    'notifications.empty': 'No notifications yet.',
    'inbox.empty': 'No conversations yet.',
  },
  'ne': <String, String>{
    'tab.home': 'गृह',
    'tab.discover': 'खोज',
    'tab.shop': 'पसल',
    'tab.inbox': 'सन्देश',
    'tab.me': 'म',
    'title.feed': 'फिड',
    'title.wallet': 'वालेट',
    'title.settings': 'सेटिङ',
    'title.cart': 'कार्ट',
    'title.orders': 'मेरा अर्डर',
    'title.notifications': 'सूचनाहरू',
    'settings.language': 'भाषा',
    'settings.language.english': 'English',
    'settings.language.nepali': 'नेपाली',
    'gift.fromSender': '{sender} बाट {gift}',
    'wallet.balance': 'मौज्दात',
    'wallet.pending': 'प्रक्रियामा: {amount}',
  },
};

/// Look up [key] for [lang], falling back to English, and fill `{name}` placeholders from [args].
String tr(String lang, String key, [Map<String, String> args = const <String, String>{}]) {
  var s = _strings[lang]?[key] ?? _strings['en']![key] ?? key;
  args.forEach((k, v) => s = s.replaceAll('{$k}', v));
  return s;
}

/// Latin digits to Nepali digits.
String toNepaliDigits(String s) => s.replaceAllMapped(RegExp('[0-9]'), (m) => kNepaliDigits[int.parse(m[0]!)]);

/// Nepali digits to Latin digits; everything else is kept.
String toLatinDigits(String s) => s.replaceAllMapped(RegExp('[०-९]'), (m) => '${kNepaliDigits.indexOf(m[0]!)}');

String localDigits(String s, String lang) => lang == 'ne' ? toNepaliDigits(s) : s;

/// 1200 -> "1,200" (grouping in thousands).
String groupThousands(int n) {
  final neg = n < 0;
  final digits = n.abs().toString();
  final buf = StringBuffer();
  for (var i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 == 0) buf.write(',');
    buf.write(digits[i]);
  }
  return '${neg ? '-' : ''}$buf';
}

/// Amount in rupees, e.g. "रु 1,200" or, in Nepali mode, "रु १,२००".
String money(int n, String lang) => 'रु ${localDigits(groupThousands(n), lang)}';

String count(int n, String lang) => localDigits('$n', lang);
