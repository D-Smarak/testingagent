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
  'TBM-H01', 'TBM-H03', 'TBM-H04', 'TBM-H05', 'TBM-H06', 'TBM-H07', 'TBM-H08', 'TBM-H09', 'TBM-H11', 'TBM-H12',
];

final RegExp _kPlantId = RegExp(r'^TBM-H?\d\d$');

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
      if (!_kPlantId.hasMatch(id)) throw ArgumentError.value(id, 'TA_PLANTS', 'not a plant id');
      if (kClientPlants.contains(id)) out.add(id);
    }
    return out;
  }

  static bool on(String id) => active.contains(id);

  /// Called once at start-up so a malformed switch fails before the first frame.
  static void validate() => active.length;
}
