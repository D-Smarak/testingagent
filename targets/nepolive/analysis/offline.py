"""Run three reviewed NepoLive code paths against synthetic inputs, without app imports or services."""
import argparse
import ast
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from hashlib import sha256
import hashlib
import json
import math
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--workspace", type=Path, required=True)
parser.add_argument("--dart", type=Path, required=True)
args = parser.parse_args()


def load(path, expected_digest):
    raw = path.read_bytes()
    digest = sha256(raw).hexdigest()
    if digest != expected_digest:
        raise ValueError(f"Review the changed source before executing its extracted code: {path.name}")
    return raw.decode(), digest


def metadata(path, digest, lines):
    return {"source": str(path.relative_to(args.workspace)), "sha256": digest, "lines": lines}


server = args.workspace / "nepolive-infra/NepoLiveServer"
vat_file = server / "apps/Ecommerce/common/vat.py"
vat_text, vat_digest = load(vat_file, "f893e2833802da2578839d14ac7a8f7c20315b64b471e1d2a91d77e1a0d33de9")
vat_tree = ast.parse(vat_text, str(vat_file))
vat_nodes = [node for node in vat_tree.body if (
    isinstance(node, ast.ImportFrom) and node.module == "decimal"
    or isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name)
    and node.targets[0].id in {"VAT_RATE", "_TWO_PLACES"}
    or isinstance(node, ast.FunctionDef) and node.name in {"_rate", "vat_from_exclusive", "extract_vat"}
)]
vat_ns = {}
exec(compile(ast.Module(body=vat_nodes, type_ignores=[]), str(vat_file), "exec"), vat_ns)
vat = vat_ns["vat_from_exclusive"]
vat_cases = [
    {"name": "standard-rate", "input": "100.00", "registered": True, "vat": str(vat(Decimal("100"), True))},
    {"name": "nonregistered", "input": "100.00", "registered": False, "vat": str(vat(Decimal("100"), False))},
    {"name": "half-up", "input": "0.50", "registered": True, "vat": str(vat(Decimal("0.50"), True))},
    {"name": "inclusive", "input": "113.00", "registered": True, "vat": str(vat_ns["extract_vat"](Decimal("113"), True))},
    {"name": "same-rate-different-base", "original": "100.00", "discounted": "80.00",
     "originalBaseVat": str(vat(Decimal("100"), True)), "discountedBaseVat": str(vat(Decimal("80"), True))},
]

rank_file = server / "apps/ScrollReels/recommendation/service.py"
rank_text, rank_digest = load(rank_file, "745e321a16eeae2150a195f996ee92d42d748fe47a0f0b3810e7a13d9c3d90ef")
rank_tree = ast.parse(rank_text, str(rank_file))
methods = [node for cls in rank_tree.body if isinstance(cls, ast.ClassDef) for node in cls.body
           if isinstance(node, ast.FunctionDef) and node.name in {"_score", "_deterministic_jitter"}]
if len(methods) != 2:
    raise ValueError("Unexpected ranking method definitions")
rank_class = ast.ClassDef(name="Score", bases=[], keywords=[], body=methods, decorator_list=[], type_params=[])
rank_ns = {"math": math, "hashlib": hashlib}
exec(compile(ast.fix_missing_locations(ast.Module(body=[rank_class], type_ignores=[])), str(rank_file), "exec"), rank_ns)
score = rank_ns["Score"]._score
now = datetime(2026, 11, 21, tzinfo=timezone.utc)
def evaluate(name, *, row_id=1, creator=1, age=0, stats=None, affinity=0, followed=False, seen=False, session="ta-seed"):
    return {
        "case": name,
        "score": round(score(row={"id": row_id, "duration": 20, "published_at": now-timedelta(days=age), "user_id": creator, "category_id": 1},
            stats=stats or {}, category_affinity={}, creator_affinity={creator: affinity},
            is_followed=followed, recently_watched=seen, now=now, session_id=session), 6),
    }

ranking = [evaluate("cold-start"), evaluate("stale-mature-with-stats", age=30, stats={
    "impressions": 100, "qualified_views": 70, "completions": 50, "watch_ms": 1_100_000, "likes": 12, "comments": 2,
}), evaluate("cold-start-affinity", affinity=1), evaluate("already-seen", seen=True),
    evaluate("negative-feedback", stats={"impressions": 10, "negative": 5})]
counterexamples = []
for session in ("seed-a", "seed-b", "seed-c", "seed-d"):
    first = evaluate("identical-reel-one", row_id=1, session=session)["score"]
    second = evaluate("identical-reel-two", row_id=2, session=session)["score"]
    counterexamples.append({"session": session, "scores": [first, second], "winner": 1 if first >= second else 2})

message_file = args.workspace / "Nepolive-Flutter/lib/features/messaging/provider/chat_room_provider.dart"
message, message_digest = load(message_file, "0b41e7b66542ff1a6e03a2cb86cf775e9b5871d50a11adb1d3fe6b00ec9d1db7")
lines = message.splitlines()
first = next(i for i, line in enumerate(lines) if line == "  List<ChatMessage> _mergeMessages(List<ChatMessage> messages) {")
last = next(i for i in range(first + 1, len(lines)) if lines[i] == "  }")
function = "\n".join(lines[first:last+1])
harness = """import 'dart:convert';
class ChatMessage {
  ChatMessage(this.id, this.timelineKey, this.deliveryStatus, {this.isRead = false});
  final int id;
  final String timelineKey;
  final String deliveryStatus;
  final bool isRead;
  String get mediatype => 'text';
  DateTime get timestamp => DateTime.utc(2026, 11, 21);
}
""" + function + """
void main() {
  final ack = ChatMessage(1, 'same', 'sent');
  final delivered = ChatMessage(1, 'same', 'delivered');
  final read = ChatMessage(1, 'same', 'delivered', isRead: true);
  final cases = [
    (name: 'stale-ack-after-delivered', messages: [delivered, ack]),
    (name: 'stale-ack-after-read', messages: [read, ack]),
    (name: 'delivered-after-sent', messages: [ack, delivered]),
  ];
  print(jsonEncode(cases.map((test) {
    final merged = _mergeMessages(test.messages).single;
    return {'case': test.name,
      'observedInput': test.messages.map((message) => message.deliveryStatus).toList(),
      'status': merged.deliveryStatus, 'isRead': merged.isRead};
  }).toList()));
}
"""
with TemporaryDirectory(prefix="ta-offline-") as scratch:
    file = Path(scratch) / "merge.dart"
    file.write_text(harness)
    process = subprocess.run([str(args.dart.resolve()), str(file)], cwd=scratch, check=True,
                             capture_output=True, text=True, timeout=30)
    messaging = json.loads(process.stdout)

print(json.dumps({
    "scope": "Reviewed pure code paths copied from the read-only checkout and executed on synthetic data",
    "vat": {**metadata(vat_file, vat_digest, [18, 82]), "cases": vat_cases},
    "ranking": {**metadata(rank_file, rank_digest, [590, 644]), "cases": ranking, "identicalCandidates": counterexamples},
    "messageMerge": {**metadata(message_file, message_digest, [first+1, last+1]), "cases": messaging},
}, indent=2))
