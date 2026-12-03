/// Bench plant switches for the client.
///
/// A plant is a defect placed in this fixture on purpose. Every plant is off unless its id is named in
/// `--dart-define=TA_PLANTS=<id>,<id>` (or `TA_PLANTS=all`). A build without `TA_PLANTS` is the clean reference build.
/// What each plant does is recorded only in the bench ground truth.
library;

const String _kPlantsDefine = String.fromEnvironment('TA_PLANTS');

/// Client plant ids compiled into this build.
const List<String> kClientPlants = <String>[
  'TBM-01', 'TBM-02', 'TBM-03', 'TBM-05', 'TBM-06', 'TBM-07', 'TBM-08', 'TBM-09', 'TBM-10', 'TBM-11',
  'TBM-12', 'TBM-13', 'TBM-14', 'TBM-15', 'TBM-16', 'TBM-17', 'TBM-21', 'TBM-22', 'TBM-23', 'TBM-24',
];

/// Diagnostics-only plants (not scored, not part of the 36 bench plants): they exist so the crash and hang
/// classifiers can be proven on a device. `all` never turns them on; they must be named explicitly
/// (`TA_PLANTS=TBM-X01,TBM-X02`, or `all,TBM-X01`).
const List<String> kDiagnosticPlants = <String>['TBM-X01', 'TBM-X02'];

final RegExp _kPlantId = RegExp(r'^TBM-(H?\d\d|X\d\d)$');

class Plants {
  Plants._();

  static final Set<String> active = parse(_kPlantsDefine);

  /// Parse a switch value. `''`, `clean` and `none` mean no plants. Server-side ids are accepted and ignored here,
  /// so one switch string can drive both the backend and the app. Malformed ids throw.
  static Set<String> parse(String raw) {
    final v = raw.trim();
    if (v.isEmpty || v == 'clean' || v == 'none') return <String>{};
    if (v == 'all') return kClientPlants.toSet();
    final out = <String>{};
    for (final part in v.split(',')) {
      final id = part.trim();
      if (id.isEmpty) continue;
      if (id == 'all') {
        out.addAll(kClientPlants);
        continue;
      }
      if (!_kPlantId.hasMatch(id)) throw ArgumentError.value(id, 'TA_PLANTS', 'not a plant id');
      if (kClientPlants.contains(id) || kDiagnosticPlants.contains(id)) out.add(id);
    }
    return out;
  }

  static bool on(String id) => active.contains(id);

  /// Called once at start-up so a malformed switch fails before the first frame.
  static void validate() => active.length;
}
