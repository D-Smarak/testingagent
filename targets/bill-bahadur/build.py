#!/usr/bin/env python3
"""Writes targets/bill-bahadur/project.json. Edit this file, not the JSON: scenarios share their building blocks here."""
import json, pathlib

HERE = pathlib.Path(__file__).resolve().parent
BAO = 'bao:testingagent/targets/bill-bahadur/local/accounts/'
# The bench has no key for reading menu photos, so that button can only say so.
DENY = 'read menu photo|delete|remove|archive|void|cancel|logout|sign out|refund|reject|revoke|deactivate|reset|reverse|close drawer|block|approve|suspend'
KEY = {'Idempotency-Key': 'ta-{{run}}-{{case}}'}


def explorer(prefixes):
    return {'enabled': True, 'maxSteps': 20, 'maxMinutes': 8, 'allowedPathPrefixes': prefixes, 'denyActionPattern': DENY, 'testPhone': '9841000000'}


# WebKit needs system libraries that the machine of this bench does not have.
# Firefox reports no battery, and a browser without a window answers the question about phone alerts for itself: Chromium "no", Firefox "not asked yet".
WITHOUT = [('Mozilla/5.0', 'The device page prints the name of the browser itself'), ('100% · Charging', 'Firefox has no battery interface, so the line is left out'), ('Battery', 'Firefox has no battery interface, so the line is left out'),
           ('Check again', 'Shown when alerts are blocked; Firefox has not been asked yet'), ('Phone alerts are blocked', 'Shown when alerts are blocked; Firefox has not been asked yet'),
           ('To get alerts', 'Shown when alerts are blocked; Firefox has not been asked yet'),
           # The same lines in Nepali.
           ('100% · चार्ज हुँदै', 'Firefox has no battery interface, so the line is left out'), ('ब्याट्री', 'Firefox has no battery interface, so the line is left out'),
           ('फेरि जाँच्नुहोस्', 'Shown when alerts are blocked; Firefox has not been asked yet'), ('फोन अलर्ट रोकिएको छ', 'Shown when alerts are blocked; Firefox has not been asked yet'),
           ('अलर्ट पाउन', 'Shown when alerts are blocked; Firefox has not been asked yet')]
BROWSERS = {'browsers': {'also': ['firefox'], 'without': [{'browser': 'firefox', 'text': t, 'reason': r} for t, r in WITHOUT]}}


def pictures(*pages):
    """Screens without today's trading on them: the seeded days move with the calendar, so those would differ every day."""
    return {'visual': {'baselines': 'targets/bill-bahadur/visual', 'pages': list(pages)}, **BROWSERS, 'languages': [{'code': 'en'}]}


def web(id, role, script, routes, prefixes, **more):
    return {'kind': 'web', 'id': id, 'environment': 'local', 'basePath': '/', 'viewports': ['web-desktop', 'web-laptop', 'web-tablet', 'web-mobile', 'web-mobile-small'],
            'routeSeeds': routes, 'auth': {'role': role, 'loginScenario': f'targets/bill-bahadur/web/{script}.mjs'}, 'explorer': explorer(prefixes),
            'quality': {'axe': 'all', 'vitals': True, 'headers': True}, 'health': ['/up'], **more}


OWNER = ['/app', '/app/orders', '/app/kitchen', '/app/bills', '/app/purchases', '/app/credit', '/app/menu', '/app/inventory', '/app/setup', '/app/setup?tab=customers',
         '/app/settings', '/app/device', '/app/staff', '/app/reports', '/app/money', '/app/finance', '/app/finance/closing', '/app/subscription', '/notifications', '/password']

# An open order with two coffees, for the steps that need something to pay.
ORDER = [{'control': 'books', 'args': {}, 'as': 'b'},
         {'role': 'outletWaiter', 'method': 'POST', 'path': '/actions/restaurant/orders', 'body': {'kind': 'dine_in', 'table_id': '{{b.otherTable}}', 'items': [{'product_id': 1, 'quantity': 2}]},
          'headers': {'Idempotency-Key': 'ta-net-{{run}}'}, 'keep': {'order': 'data.order.id'}}]
scenarios = json.loads((HERE / 'scenarios.json').read_text()) if (HERE / 'scenarios.json').exists() else []

project = {
    'schemaVersion': 2, 'name': 'bill-bahadur',
    'requirements': 'Restaurant and cafe billing for Nepal: orders, kitchen, bills, stock, customer credit, cash closing, VAT invoices, reports, sales team and platform administration. '
                    'Requirements: docs/plans/master-brd.md in the app repository. Runs against the isolated bench with synthetic data only, never the live site.',
    'repos': [{'id': 'app', 'workspace': 'BillBahadur', 'path': 'bb-review'}],
    'environments': [{
        'name': 'local', 'kind': 'local', 'origin': 'http://127.0.0.1:8091', 'healthPath': '/up',
        'logs': {'kind': 'container', 'engine': 'podman', 'containers': ['bb-review-web'], 'pathMappings': [{'container': '/app', 'repo': 'app', 'path': '.'}]},
        'forbiddenExternalHosts': ['billbahadur.bichitras.com'],
        'fixtures': {'restore': {'script': 'targets/bill-bahadur/fixtures/bench.py', 'snapshot': 'seeded', 'beforeTestTypes': True},
                     'recover': {'script': 'targets/bill-bahadur/fixtures/bench.py'}, 'control': {'script': 'targets/bill-bahadur/fixtures/bench.py'}},
        'accounts': {'userA': BAO + 'owner', 'userB': BAO + 'other-owner', 'admin': BAO + 'admin', 'bruteforce': BAO + 'bruteforce',
                     'outletOwner': BAO + 'owner', 'outletManager': BAO + 'manager', 'outletWaiter': BAO + 'waiter', 'outletBarista': BAO + 'barista',
                     'otherOutletOwner': BAO + 'other-owner', 'salesAgent': BAO + 'sales'},
        'safety': {'allowMutatingHttp': True, 'allowFuzz': True, 'allowRace': True, 'allowLoad': True, 'allowFaultInjection': True, 'allowClearState': True, 'maxRequestsPerMinute': 600},
    }],
    'targets': [
        web('owner-web', 'outletOwner', 'login', OWNER, ['/app', '/notifications'],
            missingRoutes=['/app/bills/99999999', '/app/no-such-page'], detailRoutes=[{'from': '/app/bills', 'pattern': '/app/bills/:id', 'limit': 3}],
            compare=pictures('/app/menu', '/app/setup', '/app/staff', '/password')),
        web('owner-nepali-web', 'outletOwner', 'login-nepali', OWNER, ['/app', '/notifications'],
            compare={**BROWSERS, 'languages': [{'code': 'ne', 'keep': ['Bill Bahadur', 'Station', 'PAN', 'VAT', 'IRD', 'CBMS', 'CSV', 'PDF', 'QR', 'PIN', 'NPR', 'Rs', 'POS', 'KOT', 'Fonepay', 'Chrome', 'Android', 'Asia/Kathmandu',
                                                                    # The browser's own name on the device page.
                                                                    'Mozilla', 'Linux', 'AppleWebKit', 'KHTML', 'like Gecko', 'HeadlessChrome', 'Safari',
                                                                    # Stock items of the seeded outlet.
                                                                    'Cabbage', 'Milk', 'Onion', 'Paneer', 'Potato', 'Sugar', 'Tomato']}]}),
        web('waiter-web', 'outletWaiter', 'login', ['/app/orders', '/app/kitchen', '/app/bills', '/app/purchases', '/app/credit', '/notifications'], ['/app/orders', '/app/kitchen', '/app/bills'],
            compare=pictures('/app/orders')),
        web('admin-web', 'admin', 'login-admin', ['/superadmin/home', '/superadmin/salesmen', '/superadmin/restaurants', '/superadmin/leads', '/superadmin/cash', '/superadmin/hardware', '/superadmin/plans', '/superadmin/audit', '/notifications'], ['/superadmin'],
            detailRoutes=[{'from': '/superadmin/restaurants', 'pattern': '/superadmin/restaurants/:id'}],
            compare=pictures('/superadmin/plans', '/superadmin/hardware')),
        web('sales-web', 'salesAgent', 'login-sales', ['/salesman/home', '/salesman/leads', '/salesman/customers', '/salesman/cash', '/salesman/demo', '/notifications'], ['/salesman'],
            detailRoutes=[{'from': '/salesman/customers', 'pattern': '/salesman/customers/:id'}],
            compare=pictures('/salesman/demo')),
        {'kind': 'web', 'id': 'public-web', 'environment': 'local', 'basePath': '/', 'viewports': ['web-desktop', 'web-laptop', 'web-tablet', 'web-mobile', 'web-mobile-small'],
         'routeSeeds': ['/', '/login', '/salesman', '/superadmin', '/offline', '/userguide', '/device-check'], 'missingRoutes': ['/no-such-page'],
         'explorer': explorer(['/']), 'quality': {'axe': 'all', 'vitals': True, 'headers': True}, 'health': ['/up'], 
         # The device check reports on the browser itself, so it must differ.
         'compare': {**pictures('/', '/login', '/salesman', '/superadmin', '/userguide', '/device-check'), 'browsers': {**BROWSERS['browsers'], 'pages': ['/', '/login', '/salesman', '/superadmin', '/offline', '/userguide']}}},
        {
            'kind': 'api', 'id': 'app-api', 'environment': 'local', 'schemaPath': '/_dev/openapi.json', 'identities': ['anon', 'userA', 'userB', 'admin'],
            'publicApiDocs': [{'path': '/_dev/openapi.json', 'reason': 'Registered only in local and testing environments, so that test tools can read it'}],
            'auth': {'kind': 'session-csrf', 'primePath': '/login', 'loginPath': '/login', 'roleLoginPaths': {'admin': '/superadmin/login', 'salesAgent': '/salesman/login'},
                     'body': {'username': '{{username}}', 'password': '{{password}}'}, 'cookieName': 'laravel-session'},
            'adminPathPrefixes': ['/actions/commercial/'],
            # Every address the screens and the offline till call must exist.
            'clients': [{'repo': 'app', 'kind': 'ts-http', 'label': 'screens-actions', 'dirs': ['resources/js'], 'pathPrefix': '/actions/'},
                        {'repo': 'app', 'kind': 'ts-http', 'label': 'screens-data', 'dirs': ['resources/js'], 'pathPrefix': '/api/'}],
            'accessRules': [
                {'role': 'outletWaiter', 'refused': ['/actions/finance/', '/actions/restaurant/settings/', '/actions/restaurant/staff/', '/actions/accounts/', '/actions/commercial/', '/actions/restaurant/menu/'], 'writes': True},
                {'role': 'outletOwner', 'refused': ['/actions/commercial/'], 'writes': True},
                {'role': 'salesAgent', 'refused': ['/actions/restaurant/', '/actions/finance/', '/api/restaurant/'], 'writes': True},
            ],
            'idor': [{'list': '/api/restaurant/orders', 'itemsField': 'data.activeOrders', 'detail': '/api/restaurant/orders/{id}', 'owner': 'outletOwner', 'other': 'otherOutletOwner'}],
            'pages': {'environment': 'local', 'signIn': {**{r: 'targets/bill-bahadur/web/login.mjs' for r in ['userA', 'userB', 'outletOwner', 'outletManager', 'outletWaiter', 'outletBarista', 'otherOutletOwner']},
                                                         'admin': 'targets/bill-bahadur/web/login-admin.mjs', 'salesAgent': 'targets/bill-bahadur/web/login-sales.mjs'}},
            'fuzz': {'maxExamples': 15, 'maxMinutes': 20, 'excludePathRegex': '/(logout|password|menu/extract)$'},
            'security': {'session': {'role': 'userA', 'probe': '/api/restaurant/orders', 'signOut': {'path': '/logout'}},
                         'penetration': {'roles': ['userA', 'admin']},
                         'limits': [{'name': 'Guessing a staff PIN', 'role': 'outletManager', 'path': '/actions/restaurant/pin-switch', 'body': {'user_id': 7, 'pin': '10{{n}}00'}, 'attempts': 15}]},
            'load': {'operations': [{'path': '/api/restaurant/orders', 'role': 'outletWaiter', 'maxP95Ms': 800}, {'path': '/api/restaurant/kitchen', 'role': 'outletBarista', 'maxP95Ms': 800},
                                    {'path': '/api/restaurant/bills', 'role': 'outletOwner', 'maxP95Ms': 800}, {'path': '/app/orders', 'role': 'outletWaiter', 'maxP95Ms': 1000},
                                    {'path': '/app/reports', 'role': 'outletOwner', 'maxP95Ms': 1500}, {'path': '/app/inventory', 'role': 'outletOwner', 'maxP95Ms': 1000}, {'path': '/app/credit', 'role': 'outletOwner', 'maxP95Ms': 1000}],
                     'load': {'users': 12, 'seconds': 10}, 'stress': {'users': 40}, 'spike': {'requests': 50}, 'soak': {'perSecond': 6, 'seconds': 60},
                     'capacity': {'users': 16, 'neededPerSecond': 20, 'maxQueries': 40, 'maxQueryMs': 60}, 'measure': {'control': True}, 'queries': {'control': True}},
            'faults': {
                'chaos': {'maxAnswerMs': 8000, 'recoverySeconds': 30, 'faults': [
                    {'service': 'database', 'mode': mode, 'reads': [
                        {'path': '/manifest.webmanifest', 'during': 'works'}, {'path': '/up', 'during': 'reports'}, {'path': '/login', 'during': 'refuses'},
                        {'path': '/app/orders', 'role': 'outletWaiter', 'during': 'refuses'}, {'path': '/api/restaurant/orders', 'role': 'outletWaiter', 'during': 'refuses'}]}
                    for mode in ('stopped', 'frozen')
                ] + [
                    # Nobody waits for the tax office to sell a coffee. The bench sends inside the request (no worker), so a
                    # sale is tried only with an office that refuses at once, not with one that never answers.
                    {'service': 'tax-office', 'mode': mode, 'work': ['BB-TAX-OFFICE-AWAY'] if mode == 'stopped' else [], 'reads': [
                        {'path': '/app/orders', 'role': 'outletWaiter', 'during': 'works'}, {'path': '/app/reports/tax', 'role': 'outletOwner', 'during': 'works'}]}
                    for mode in ('stopped', 'frozen')
                ]},
                'backup': {'state': True, 'reads': [{'path': '/api/restaurant/orders/1', 'role': 'outletOwner'}],
                           'usable': [{'path': '/login'}, {'path': '/app/bills', 'role': 'outletOwner'}, {'path': '/api/restaurant/orders', 'role': 'outletWaiter'}]},
                'network': {'actions': [
                    {'name': 'Take cash for a bill', 'page': '/app/bills/:id', 'role': 'outletOwner', 'given': ORDER,
                     'open': [{'open': '/app/bills/{{order}}'}, {'click': {'role': 'button', 'name': 'Take payment'}}], 'press': {'role': 'button', 'name': 'received'},
                     'again': {'role': 'button', 'name': 'Retry safely'}, 'call': {'method': 'POST', 'path': '/actions/restaurant/orders/*/pay'},
                     'count': {'path': '/api/restaurant/orders/{{order}}', 'role': 'outletOwner', 'field': 'data.order.payments'}, 'remembers': ['Paid', 'PAID', 'paid']},
                    {'name': 'Sell a takeaway', 'page': '/app/orders', 'role': 'outletOwner',
                     'open': [{'open': '/app/orders'}, {'click': {'role': 'button', 'name': 'Counter · takeaway'}}, {'fill': {'label': 'Search the menu'}, 'with': 'Americano'},
                              {'click': {'role': 'button', 'name': 'Add Americano'}}, {'click': {'role': 'button', 'name': 'Charge'}}],
                     'press': {'role': 'button', 'name': 'received'}, 'again': {'role': 'button', 'name': 'Retry safely'},
                     'call': {'method': 'POST', 'path': '/actions/restaurant/orders/quick-bill'}, 'count': {'path': '/api/restaurant/bills', 'role': 'outletOwner', 'field': 'total'}},
                    {'name': 'Send an order to the kitchen', 'page': '/app/orders', 'role': 'outletWaiter', 'given': [{'control': 'books', 'args': {}, 'as': 'b'}],
                     'open': [{'open': '/app/orders'}, {'click': {'role': 'button', 'name': '{{b.freeTable}}'}}, {'click': {'role': 'button', 'name': 'Add Chicken C-Momo'}}],
                     'press': {'role': 'button', 'name': 'Place order'}, 'again': {'role': 'button', 'name': 'Retry safely'},
                     'call': {'method': 'POST', 'path': '/actions/restaurant/orders'}, 'count': {'path': '/api/restaurant/orders', 'role': 'outletWaiter', 'field': 'data.activeOrders'}},
                ]},
            },
            'scenarios': scenarios,
        },
    ],
    'stackTags': ['php', 'laravel', 'react', 'postgres'],
    'invariants': [
        {'id': 'outlets-stay-apart', 'statement': 'A person of one outlet must never read or change anything of another outlet.', 'surfaces': ['api', 'web'], 'severity': 'P0'},
        {'id': 'money-once', 'statement': 'One payment, void, refund or credit collection is booked once, however often the request is repeated.', 'surfaces': ['api'], 'severity': 'P0'},
        {'id': 'stock-never-negative', 'statement': 'Stock on hand and free stock never fall below zero.', 'surfaces': ['api'], 'severity': 'P1'},
        {'id': 'invoice-numbers', 'statement': 'Invoice and credit note numbers of a fiscal year have no gaps and no duplicates.', 'surfaces': ['api'], 'severity': 'P0'},
    ],
    'knowledge': {'memoryFile': 'targets/bill-bahadur/MEMORY.md', 'skillsDir': 'targets/bill-bahadur/skills'},
}
(HERE / 'project.json').write_text(json.dumps(project, ensure_ascii=False, indent=1) + '\n')
print('ok', len(scenarios), 'scenarios')
