#!/usr/bin/env python3
"""The isolated Bill Bahadur bench (containers bb-review-db and bb-review-web only).

  bench.py restore seeded     puts the data back to the seeded 45 days of trading
  bench.py recover            starts the bench when it is stopped
  bench.py books '{...}'      what the ledgers say, worked out with its own SQL and never with the app's code
  bench.py rows '{}'          the money and stock records, for the rules that bind them
  bench.py stock '{"product": 24}'   buys plenty of what one dish needs, so that a limit of the till is tested and not the store room
  bench.py quote '{...}'      what a sale must cost, worked out here and not by the app
  bench.py queries '{}'       statements the database ran since it started (pg_stat_statements)
  bench.py measure '{}'       memory of the web server and open database connections

The bench itself lives in the app's repository (scripts/local.sh). Nothing else on this host is touched.
"""
import json, pathlib, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parents[3]
config = json.loads((ROOT / '.state/worker-config.json').read_text())
workspace = config.get('workspaceRoots', {}).get('BillBahadur') or sys.exit('Workspace BillBahadur is not configured on this worker')
SCRIPT = pathlib.Path(workspace) / 'bb-review/scripts/local.sh'


def bench(command):
    done = subprocess.run([str(SCRIPT), command], capture_output=True, text=True, timeout=300)
    if done.returncode:
        sys.exit(f'bench {command} failed: {(done.stderr or done.stdout)[-400:]}')


def sql(text, database='bb_web'):
    done = subprocess.run(['podman', 'exec', 'bb-review-db', 'psql', '-U', 'bb', '-d', database, '-v', 'ON_ERROR_STOP=1', '-tAc', text], capture_output=True, text=True, timeout=60)
    if done.returncode:
        sys.exit('the database refused: ' + done.stderr[-300:])
    return json.loads(done.stdout or 'null')


BOOKS = """
WITH r AS (SELECT %(outlet)d AS id), o AS (SELECT * FROM orders WHERE id = %(order)d),
cash AS (SELECT * FROM cash_sessions WHERE restaurant_id = (SELECT id FROM r) AND status = 'open' ORDER BY id DESC LIMIT 1)
SELECT json_build_object(
  'table', (SELECT id FROM dining_tables WHERE restaurant_id = (SELECT id FROM r) AND archived_at IS NULL ORDER BY id LIMIT 1),
  'otherTable', (SELECT id FROM dining_tables WHERE restaurant_id = (SELECT id FROM r) AND archived_at IS NULL ORDER BY id OFFSET 1 LIMIT 1),
  'customer', (SELECT id FROM customers WHERE restaurant_id = (SELECT id FROM r) AND credit_balance = 0 AND credit_limit IS NULL AND archived_at IS NULL ORDER BY id LIMIT 1),
  'orders', (SELECT count(*) FROM orders WHERE restaurant_id = (SELECT id FROM r)),
  'payments', (SELECT count(*) FROM payments WHERE restaurant_id = (SELECT id FROM r)),
  'voids', (SELECT count(*) FROM voids WHERE restaurant_id = (SELECT id FROM r)),
  'creditNotes', (SELECT count(*) FROM credit_notes WHERE restaurant_id = (SELECT id FROM r)),
  'invoices', (SELECT count(*) FROM invoices WHERE restaurant_id = (SELECT id FROM r)),
  'collections', (SELECT count(*) FROM customer_ledger WHERE restaurant_id = (SELECT id FROM r) AND kind = 'collection'),
  'audit', (SELECT count(*) FROM audit_events WHERE restaurant_id = (SELECT id FROM r)),
  'invoiceGaps', (SELECT coalesce(sum(top - n), 0) FROM (SELECT max(seq_number) AS top, count(DISTINCT seq_number) AS n FROM invoices GROUP BY series_id) s),
  'invoiceRepeats', (SELECT coalesce(sum(n - 1), 0) FROM (SELECT count(*) AS n FROM invoices GROUP BY series_id, seq_number) s),
  'creditNoteGaps', (SELECT coalesce(sum(top - n), 0) FROM (SELECT max(seq_number) AS top, count(DISTINCT seq_number) AS n FROM credit_notes GROUP BY series_id) s),
  'stockWrong', (SELECT count(*) FROM inventory_items i WHERE i.on_hand <> (SELECT coalesce(sum(signed_quantity), 0) FROM inventory_movements m WHERE m.inventory_item_id = i.id)),
  'stockNegative', (SELECT count(*) FROM inventory_items WHERE on_hand < 0 OR reserved < 0 OR reserved > on_hand),
  'stockUnreserved', (SELECT coalesce(sum(reserved), 0) FROM inventory_items WHERE restaurant_id = (SELECT id FROM r)),
  'creditWrong', (SELECT count(*) FROM customers c WHERE c.credit_balance <> (SELECT coalesce(sum(amount), 0) FROM customer_ledger l WHERE l.customer_id = c.id)),
  'invoiceMathWrong', (SELECT count(*) FROM invoices WHERE grand_total <> taxable_amount + non_taxable_amount + vat_amount + rounding_adjustment OR abs(vat_amount - taxable_amount * vat_rate_bps / 10000.0) > 1),
  'paidWithoutInvoice', (SELECT count(*) FROM orders p WHERE p.status = 'paid' AND p.comp_type IS NULL AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = p.id) AND EXISTS (SELECT 1 FROM tax_profiles t WHERE t.restaurant_id = p.restaurant_id AND t.mode = 'vat') AND p.paid_at > now() - interval '1 hour'),
  'cashSession', (SELECT id FROM cash),
  'order', (SELECT json_build_object('status', o.status, 'version', o.version, 'total', o.total, 'payments', (SELECT count(*) FROM payments WHERE order_id = o.id),
     'paid', (SELECT coalesce(sum(amount), 0) FROM payments WHERE order_id = o.id), 'invoices', (SELECT count(*) FROM invoices WHERE order_id = o.id),
     'vat', (SELECT sum(vat_amount) FROM invoices WHERE order_id = o.id), 'grand', (SELECT sum(grand_total) FROM invoices WHERE order_id = o.id),
     'voids', (SELECT count(*) FROM voids WHERE order_id = o.id), 'creditNotes', (SELECT count(*) FROM credit_notes n JOIN voids v ON v.id = n.void_id WHERE v.order_id = o.id),
     'credited', (SELECT coalesce(sum(n.grand_total), 0) FROM credit_notes n JOIN voids v ON v.id = n.void_id WHERE v.order_id = o.id),
     'stockMoves', (SELECT count(*) FROM inventory_movements WHERE order_id = o.id)) FROM o),
  'balance', (SELECT credit_balance FROM customers WHERE id = %(customer)d),
  'trail', (SELECT json_agg(json_build_object('action', action, 'actor', actor_role, 'entity', entity_id)) FROM (SELECT * FROM audit_events WHERE restaurant_id = (SELECT id FROM r) ORDER BY id DESC LIMIT 20) a)
)"""

ROWS = """SELECT json_build_object(
  'orders', (SELECT json_agg(json_build_object('id', o.id, 'restaurant_id', o.restaurant_id, 'lines_total', o.total - o.packing_total)) FROM orders o WHERE o.status <> 'cancelled' AND o.merged_into_id IS NULL),
  'lines', (SELECT json_agg(json_build_object('order_id', l.order_id, 'line_total', l.line_total)) FROM order_lines l),
  'payments', (SELECT json_agg(json_build_object('id', p.id, 'order_id', p.order_id, 'restaurant_id', p.restaurant_id, 'order_restaurant_id', o.restaurant_id)) FROM payments p LEFT JOIN orders o ON o.id = p.order_id),
  'invoices', (SELECT json_agg(json_build_object('id', id, 'order_id', order_id, 'restaurant_id', restaurant_id, 'invoice_number', invoice_number, 'grand_total', grand_total, 'taxable_amount', taxable_amount, 'non_taxable_amount', non_taxable_amount, 'vat_amount', vat_amount, 'rounding_adjustment', rounding_adjustment)) FROM invoices),
  'customers', (SELECT json_agg(json_build_object('id', id, 'credit_balance', credit_balance)) FROM customers),
  'ledger', (SELECT coalesce(json_agg(json_build_object('customer_id', customer_id, 'amount', amount)), '[]') FROM customer_ledger),
  'items', (SELECT json_agg(json_build_object('id', id, 'on_hand', on_hand)) FROM inventory_items),
  'movements', (SELECT json_agg(json_build_object('inventory_item_id', inventory_item_id, 'signed_quantity', signed_quantity)) FROM inventory_movements))"""

STOCK = """WITH need AS (SELECT r.inventory_item_id AS item, max(r.quantity) * 5000 AS qty FROM recipe_lines r WHERE r.product_id = %d GROUP BY 1),
up AS (UPDATE inventory_items i SET on_hand = i.on_hand + n.qty, version = i.version + 1 FROM need n WHERE i.id = n.item RETURNING i.id, i.restaurant_id, i.on_hand, n.qty),
moved AS (INSERT INTO inventory_movements (restaurant_id, inventory_item_id, kind, signed_quantity, balance_after, actor_id, reason, occurred_at)
  SELECT up.restaurant_id, up.id, 'restock', up.qty, up.on_hand, (SELECT id FROM users WHERE username = 'dev.owner'), 'Stock for a limit test', now() FROM up RETURNING id)
SELECT json_build_object('bought', (SELECT count(*) FROM moved))"""

action = sys.argv[1] if len(sys.argv) > 1 else ''
if action == 'restore' and sys.argv[2:] == ['seeded']:
    bench('reset')
    print(json.dumps({'restored': 'seeded'}))
elif action == 'recover':
    bench('start')
    print(json.dumps({'started': ['bb-review-web', 'bb-review-db'], 'crashed': [], 'detail': 'the bench was started again'}))
elif action == 'books':
    args = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    print(json.dumps(sql(BOOKS % {k: int(args.get(k) or d) for k, d in {'outlet': 1, 'order': 0, 'customer': 0}.items()})))
elif action == 'rows':
    print(json.dumps(sql(ROWS)))
elif action == 'stock':
    print(json.dumps(sql(STOCK % int(json.loads(sys.argv[2])['product']))))
elif action == 'quote':
    a = json.loads(sys.argv[2])
    gross = int(a['quantity']) * (int(a['price']) + (int(a['packing']) if a['kind'] == 'takeaway' else 0))
    off = (gross * round(float(a['percent']) * 100) + 5000) // 10000
    print(json.dumps({'total': gross - off, 'amount': f'{(gross - off) // 100}.{(gross - off) % 100:02d}'}))
elif action == 'queries':
    print(json.dumps({'items': sql("SELECT coalesce(json_agg(json_build_object('sql', query, 'calls', calls, 'ms', total_exec_time, 'rowsRead', rows)), '[]') FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid WHERE d.datname = 'bb_web' AND query NOT ILIKE '%pg_stat_statements%' AND query !~* '^(begin|commit|rollback|set|select set_config|savepoint|release)'", 'bb_test')}))
elif action == 'measure':
    memory = subprocess.run(['podman', 'exec', 'bb-review-web', 'sh', '-c', "awk '/^anon /{print $2}' /sys/fs/cgroup/memory.stat"], capture_output=True, text=True, timeout=20).stdout.strip()
    print(json.dumps({'memoryMiB': round(int(memory or 0) / 1048576), 'connections': sql("SELECT count(*) FROM pg_stat_activity WHERE datname = 'bb_web'")}))
else:
    sys.exit(__doc__)
