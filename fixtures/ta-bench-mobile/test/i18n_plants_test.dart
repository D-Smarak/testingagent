import 'package:flutter_test/flutter_test.dart';
import 'package:pilot/i18n.dart';
import 'package:pilot/plants.dart';

void main() {
  test('Nepali digits convert both ways and money groups thousands', () {
    expect(toLatinDigits('५००'), '500');
    expect(toNepaliDigits('1200'), '१२००');
    expect(money(1200, 'en'), 'रु 1,200');
    expect(money(1200, 'ne'), 'रु १,२००');
    expect(groupThousands(1000000), '1,000,000');
  });

  test('placeholders are filled', () {
    expect(tr('en', 'gift.fromSender', <String, String>{'gift': 'Star', 'sender': 'Bikash'}), 'Star from Bikash');
  });

  test('the default build is clean and the switch parser is strict', () {
    expect(Plants.active, isEmpty, reason: 'tests run without TA_PLANTS');
    expect(Plants.parse(''), isEmpty);
    expect(Plants.parse('clean'), isEmpty);
    expect(Plants.parse('all'), kClientPlants.toSet());
    expect(() => Plants.parse('rm -rf'), throwsArgumentError);
  });

  test('diagnostics-only plants are never part of all and must be named', () {
    for (final id in kDiagnosticPlants) {
      expect(kClientPlants.contains(id), isFalse);
      expect(Plants.parse('all').contains(id), isFalse);
      expect(Plants.parse(id), <String>{id});
    }
    expect(Plants.parse('all,TBM-X01'), <String>{...kClientPlants, 'TBM-X01'});
    expect(() => Plants.parse('TBM-X1'), throwsArgumentError);
  });
}
