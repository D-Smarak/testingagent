import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {catalogCoverageItemSchema} from '../../packages/contracts/src/index.ts';
import {state} from '../../packages/worker/src/config.ts';
import {credentialResolver} from '../../packages/worker/src/shared/credentials.ts';
import {
  apiCoverage,
  classifyStatus,
  extractCatalogOperations,
  harvestSeedsFromResponse,
  isDestructiveOperation,
  requiresAuthOmitGuard,
  SeedBag,
  substitutePathParams,
  SYNTHETIC_DESTRUCTIVE,
  SYNTHETIC_NORMAL,
  synthesizeRequestBody,
  synthesizeSchemaValue,
} from '../../packages/worker/src/engines/api/coverage.ts';

test('synthesizeSchemaValue resolves nested $refs, enums, formats, combinators, and protects against cycles and depth > 4', () => {
  const spec = {
    components: {
      schemas: {
        StatusEnum: {type: 'string', enum: ['active', 'archived']},
        Address: {
          type: 'object',
          required: ['city', 'website'],
          properties: {
            city: {type: 'string', minLength: 4, maxLength: 10},
            website: {type: 'string', format: 'uri'},
            optionalNote: {type: 'string'},
          },
        },
        OrderCreate: {
          type: 'object',
          required: ['email', 'reference_id', 'scheduled_date', 'created_at', 'amount', 'quantity', 'active', 'status', 'tags', 'address'],
          properties: {
            id: {type: 'integer', readOnly: true},
            email: {type: 'string', format: 'email'},
            reference_id: {type: 'string', format: 'uuid'},
            scheduled_date: {type: 'string', format: 'date'},
            created_at: {type: 'string', format: 'date-time'},
            amount: {type: 'number', minimum: 5},
            quantity: {type: 'integer', minimum: 2, maximum: 10},
            active: {type: 'boolean'},
            status: {allOf: [{$ref: '#/components/schemas/StatusEnum'}]},
            tags: {type: 'array', items: {type: 'string'}, minItems: 2},
            address: {oneOf: [{type: 'null'}, {$ref: '#/components/schemas/Address'}]},
            optionalExtra: {type: 'string'},
          },
        },
        RecursiveNode: {
          type: 'object',
          required: ['label', 'parent', 'children'],
          properties: {
            label: {type: 'string'},
            parent: {$ref: '#/components/schemas/RecursiveNode'},
            children: {type: 'array', items: {$ref: '#/components/schemas/RecursiveNode'}},
          },
        },
        MutualA: {
          type: 'object',
          required: ['b'],
          properties: {b: {$ref: '#/components/schemas/MutualB'}},
        },
        MutualB: {
          type: 'object',
          required: ['a'],
          properties: {a: {$ref: '#/components/schemas/MutualA'}},
        },
      },
    },
  };

  const payload = synthesizeSchemaValue({$ref: '#/components/schemas/OrderCreate'}, spec) as Record<string, any>;
  assert.equal(payload.id, undefined, 'readOnly fields must be omitted');
  assert.equal(payload.optionalExtra, undefined, 'non-required fields omitted for minimal body');
  assert.equal(payload.email, 'ta-probe@example.test');
  assert.equal(payload.reference_id, SYNTHETIC_NORMAL.uuid);
  assert.equal(payload.scheduled_date, '2026-01-15');
  assert.equal(payload.created_at, '2026-01-15T00:00:00Z');
  assert.equal(payload.amount, 5);
  assert.equal(payload.quantity, 2);
  assert.equal(payload.active, false);
  assert.equal(payload.status, 'active');
  assert.deepEqual(payload.tags, ['ta-probe', 'ta-probe']);
  assert.deepEqual(payload.address, {city: 'ta-probe', website: 'https://example.test/probe'});

  // Self-recursive $ref terminates cleanly without throwing.
  const recursive = synthesizeSchemaValue({$ref: '#/components/schemas/RecursiveNode'}, spec) as Record<string, any>;
  assert.equal(recursive.label, 'ta-probe');
  assert.deepEqual(recursive.parent, {});
  assert.deepEqual(recursive.children, []);

  // Mutual recursion A -> B -> A terminates cleanly.
  const mutual = synthesizeSchemaValue({$ref: '#/components/schemas/MutualA'}, spec) as Record<string, any>;
  assert.deepEqual(mutual, {b: {a: {}}});

  // Deep non-cyclic nesting caps cleanly at depth <= 4.
  const deepSchema = {
    type: 'object',
    required: ['l1'],
    properties: {
      l1: {
        type: 'object',
        required: ['l2'],
        properties: {
          l2: {
            type: 'object',
            required: ['l3'],
            properties: {
              l3: {
                type: 'object',
                required: ['l4'],
                properties: {
                  l4: {
                    type: 'object',
                    required: ['l5'],
                    properties: {
                      l5: {type: 'string'},
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  const deep = synthesizeSchemaValue(deepSchema, {}) as any;
  assert.deepEqual(deep, {l1: {l2: {l3: {l4: {}}}}});
});

test('SeedBag harvests live resource IDs safely and substitutePathParams honors seeds, schemas, and destructive safety guard', () => {
  const seeds = new SeedBag();
  const threadUuid = '12345678-1234-4123-8123-123456789abc';
  harvestSeedsFromResponse('/api/v1/products/', {
    results: [
      {
        id: 42,
        slug: 'ceramic-mug',
        vendor_id: 7,
        access_token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturevalue',
        email: 'user@example.test',
      },
    ],
  }, seeds);
  harvestSeedsFromResponse('/msg/api/v1/threads/', [{id: threadUuid}], seeds);

  // Harvested live seeds are substituted for normal operations.
  const normalProduct = substitutePathParams(
    {
      fullPath: '/api/v1/vendors/{vendor_id}/products/{id}/',
      parameters: [
        {name: 'vendor_id', in: 'path', required: true, schema: {type: 'integer'}},
        {name: 'id', in: 'path', required: true, schema: {type: 'integer'}},
        {name: 'q', in: 'query', required: true, schema: {type: 'string'}},
      ],
      spec: {},
    },
    seeds,
    false,
  );
  assert.equal(normalProduct.resolvedPath, '/api/v1/vendors/7/products/42/');
  assert.equal(normalProduct.fullUrlPath, '/api/v1/vendors/7/products/42/?q=ta-probe');

  const normalThread = substitutePathParams(
    {
      fullPath: '/msg/api/v1/threads/{id}/',
      parameters: [{name: 'id', in: 'path', required: true, schema: {type: 'string', format: 'uuid'}}],
      spec: {},
    },
    seeds,
    false,
  );
  assert.equal(normalThread.resolvedPath, `/msg/api/v1/threads/${threadUuid}/`);

  // Synthetic fallbacks apply when no live seed matches the required type.
  const emptySeeds = new SeedBag();
  const fallbackOp = substitutePathParams(
    {
      fullPath: '/api/v1/orgs/{org_uuid}/items/{item_id}/tags/{tag_slug}/',
      parameters: [
        {name: 'org_uuid', in: 'path', required: true, schema: {type: 'string', format: 'uuid'}},
        {name: 'item_id', in: 'path', required: true, schema: {type: 'integer'}},
        {name: 'tag_slug', in: 'path', required: true, schema: {type: 'string'}},
      ],
      spec: {},
    },
    emptySeeds,
    false,
  );
  assert.equal(
    fallbackOp.resolvedPath,
    `/api/v1/orgs/${SYNTHETIC_NORMAL.uuid}/items/${SYNTHETIC_NORMAL.int}/tags/${SYNTHETIC_NORMAL.string}/`,
  );

  // Destructive operations NEVER use real harvested seeds; they substitute guaranteed nonexistent IDs.
  assert.equal(isDestructiveOperation('DELETE', '/api/v1/users/{id}/'), true);
  assert.equal(isDestructiveOperation('POST', '/api/v1/auth/logout/'), true);
  assert.equal(isDestructiveOperation('POST', '/api/v1/wallet/withdraw/'), true);
  assert.equal(isDestructiveOperation('POST', '/api/v1/users/change-password/'), true);
  assert.equal(isDestructiveOperation('GET', '/api/v1/products/'), false);

  const destructiveDelete = substitutePathParams(
    {
      fullPath: '/api/v1/users/{id}/threads/{thread_uuid}/keys/{handle}/',
      parameters: [
        {name: 'id', in: 'path', required: true, schema: {type: 'integer'}},
        {name: 'thread_uuid', in: 'path', required: true, schema: {type: 'string', format: 'uuid'}},
        {name: 'handle', in: 'path', required: true, schema: {type: 'string'}},
      ],
      spec: {},
    },
    seeds,
    true,
  );
  assert.equal(
    destructiveDelete.resolvedPath,
    `/api/v1/users/${SYNTHETIC_DESTRUCTIVE.int}/threads/${SYNTHETIC_DESTRUCTIVE.uuid}/keys/${SYNTHETIC_DESTRUCTIVE.string}/`,
  );

  // Body-only destructive POST sends empty {} rather than synthesizing valid credentials/payloads.
  const logoutBody = synthesizeRequestBody(
    {
      method: 'POST',
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {type: 'object', required: ['refresh'], properties: {refresh: {type: 'string'}}},
          },
        },
      },
      spec: {},
    },
    true,
  );
  assert.deepEqual(logoutBody, {body: {}});

  // Parameterless self-delete endpoint triggers auth-omit guard.
  const [selfDeleteOp] = extractCatalogOperations({
    openapi: '3.0.3',
    paths: {'/api/v1/users/me/': {delete: {security: [{jwt: []}]}}},
  });
  assert.equal(requiresAuthOmitGuard(selfDeleteOp), true);

  const [logoutOp] = extractCatalogOperations({
    openapi: '3.0.3',
    paths: {'/api/v1/auth/logout/': {post: {security: [{jwt: []}]}}},
  });
  assert.equal(requiresAuthOmitGuard(logoutOp), false);
});

test('classifyStatus maps HTTP codes and transport failures honestly', () => {
  assert.deepEqual(classifyStatus(200), {catalogStatus: '2xx', bucket: '2xx-ok'});
  assert.deepEqual(classifyStatus(204), {catalogStatus: '2xx', bucket: '2xx-ok'});
  assert.deepEqual(classifyStatus(302), {catalogStatus: 'redirected', bucket: '3xx-redirect'});
  assert.deepEqual(classifyStatus(400), {catalogStatus: '4xx', bucket: '400/422-validation'});
  assert.deepEqual(classifyStatus(422), {catalogStatus: '4xx', bucket: '400/422-validation'});
  assert.deepEqual(classifyStatus(401), {catalogStatus: '4xx', bucket: '401/403-auth'});
  assert.deepEqual(classifyStatus(403), {catalogStatus: '4xx', bucket: '401/403-auth'});
  assert.deepEqual(classifyStatus(404), {catalogStatus: '4xx', bucket: '404-not-found'});
  assert.deepEqual(classifyStatus(405), {catalogStatus: '4xx', bucket: '405-method'});
  assert.deepEqual(classifyStatus(429), {catalogStatus: '4xx', bucket: '429-rate-limit'});
  assert.deepEqual(classifyStatus(500), {catalogStatus: '5xx', bucket: '5xx-server-error'});
  assert.deepEqual(classifyStatus(502), {catalogStatus: 'error', bucket: 'upstream-unavailable'});
  assert.deepEqual(classifyStatus(503), {catalogStatus: 'error', bucket: 'upstream-unavailable'});
  assert.deepEqual(classifyStatus(504), {catalogStatus: 'error', bucket: 'upstream-unavailable'});
  assert.deepEqual(classifyStatus(0, 'timeout after 8000ms'), {catalogStatus: 'error', bucket: 'timeout'});
  assert.deepEqual(classifyStatus(0, 'ECONNRESET'), {catalogStatus: 'error', bucket: 'transport-error'});
});

test('apiCoverage executes 100% of a multi-service OpenAPI catalog, enforces destructive safety, and emits honest 5xx assertions', async () => {
  const threadUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const primarySpec = {
    openapi: '3.0.3',
    info: {title: 'Primary Mock API', version: '1.0.0'},
    components: {
      schemas: {
        ItemCreate: {
          type: 'object',
          required: ['title', 'contact_email', 'priority'],
          properties: {
            title: {type: 'string'},
            contact_email: {type: 'string', format: 'email'},
            priority: {type: 'string', enum: ['normal', 'high']},
          },
        },
        LogoutBody: {
          type: 'object',
          required: ['refresh'],
          properties: {refresh: {type: 'string'}},
        },
      },
    },
    paths: {
      '/api/v1/auth/signin/': {
        post: {
          security: [],
          requestBody: {
            content: {'application/json': {schema: {type: 'object', required: ['email', 'password'], properties: {email: {type: 'string', format: 'email'}, password: {type: 'string'}}}}},
          },
        },
      },
      '/api/v1/items/': {
        get: {operationId: 'listItems'},
        post: {
          operationId: 'createItem',
          requestBody: {required: true, content: {'application/json': {schema: {$ref: '#/components/schemas/ItemCreate'}}}},
        },
      },
      '/api/v1/items/{id}/': {
        parameters: [{name: 'id', in: 'path', required: true, schema: {type: 'integer'}}],
        get: {operationId: 'getItem'},
        patch: {operationId: 'patchItem', requestBody: {content: {'application/json': {schema: {type: 'object', properties: {title: {type: 'string'}}}}}}},
      },
      '/api/v1/users/{id}/': {
        delete: {
          operationId: 'deleteUser',
          parameters: [{name: 'id', in: 'path', required: true, schema: {type: 'integer'}}],
        },
      },
      '/api/v1/users/me/': {
        delete: {operationId: 'deleteSelf'},
      },
      '/api/v1/auth/logout/': {
        post: {
          operationId: 'logout',
          requestBody: {required: true, content: {'application/json': {schema: {$ref: '#/components/schemas/LogoutBody'}}}},
        },
      },
      '/api/v1/administrator/stats/': {
        get: {operationId: 'adminStats'},
      },
      '/api/v1/broken/': {
        get: {operationId: 'brokenEndpoint'},
      },
    },
  };

  const msgSpec = {
    openapi: '3.0.3',
    info: {title: 'Messaging Mock API', version: '1.0.0'},
    paths: {
      '/api/v1/threads/': {
        get: {operationId: 'listThreads'},
      },
      '/api/v1/threads/{id}/': {
        get: {
          operationId: 'getThread',
          parameters: [{name: 'id', in: 'path', required: true, schema: {type: 'string', format: 'uuid'}}],
        },
      },
      '/api/v1/threads/{id}/messages/': {
        post: {
          operationId: 'sendMessage',
          parameters: [{name: 'id', in: 'path', required: true, schema: {type: 'string', format: 'uuid'}}],
          requestBody: {
            required: true,
            content: {'application/json': {schema: {type: 'object', required: ['text'], properties: {text: {type: 'string'}}}}},
          },
        },
      },
    },
  };

  const seenRequests: {method: string; url: string; auth?: string; runHeader?: string; body?: string}[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;
      const auth = req.headers.authorization;
      const runHeader = req.headers['x-testingagent-run'] as string | undefined;
      seenRequests.push({method: req.method || 'GET', url: pathname, auth, runHeader, body: rawBody});

      const send = (status: number, body: unknown) => {
        res.writeHead(status, {'content-type': 'application/json'});
        res.end(JSON.stringify(body));
      };

      if (pathname === '/api/schema/') return send(200, primarySpec);
      if (pathname === '/msg/api/schema/') return send(200, msgSpec);
      if (req.method === 'POST' && pathname === '/api/v1/auth/signin/') {
        let body: any = {};
        try { body = JSON.parse(rawBody); } catch {}
        if (body.email === 'user-a@example.test' && body.password === 'secret-user') return send(200, {access: 'tok-user-a'});
        if (body.email === 'admin@example.test' && body.password === 'secret-admin') return send(200, {access: 'tok-admin'});
        return send(401, {detail: 'Invalid credentials'});
      }
      if (req.method === 'GET' && pathname === '/api/v1/items/') {
        if (auth !== 'Bearer tok-user-a') return send(401, {detail: 'Unauthorized'});
        return send(200, {results: [{id: 42, slug: 'widget-42'}]});
      }
      if (req.method === 'POST' && pathname === '/api/v1/items/') {
        if (auth !== 'Bearer tok-user-a') return send(401, {detail: 'Unauthorized'});
        const body = JSON.parse(rawBody || '{}');
        if (body.title && body.contact_email === 'ta-probe@example.test' && body.priority === 'normal') return send(201, {id: 43});
        return send(400, {detail: 'Validation failed'});
      }
      if (req.method === 'GET' && pathname === '/api/v1/items/42/') {
        return auth === 'Bearer tok-user-a' ? send(200, {id: 42}) : send(401, {detail: 'Unauthorized'});
      }
      if (req.method === 'PATCH' && pathname.startsWith('/api/v1/items/')) {
        return send(422, {detail: 'No fields supplied'});
      }
      if (req.method === 'DELETE' && pathname === `/api/v1/users/${SYNTHETIC_DESTRUCTIVE.int}/`) {
        return send(404, {detail: 'Not found'});
      }
      if (req.method === 'DELETE' && pathname.startsWith('/api/v1/users/') && pathname !== '/api/v1/users/me/') {
        return send(500, {detail: 'Unsafe real ID reached delete handler'});
      }
      if (req.method === 'DELETE' && pathname === '/api/v1/users/me/') {
        return auth ? send(500, {detail: 'Auth token must not be sent to parameterless self-delete'}) : send(401, {detail: 'Auth required'});
      }
      if (req.method === 'POST' && pathname === '/api/v1/auth/logout/') {
        const body = JSON.parse(rawBody || '{}');
        if (Object.keys(body).length === 0) return send(400, {detail: 'refresh token required'});
        return send(200, {loggedOut: true});
      }
      if (req.method === 'GET' && pathname === '/api/v1/administrator/stats/') {
        return auth === 'Bearer tok-admin' ? send(200, {users: 10}) : send(403, {detail: 'Admin required'});
      }
      if (req.method === 'GET' && pathname === '/api/v1/broken/') {
        return send(500, {detail: 'Unhandled ZeroDivisionError'});
      }
      if (req.method === 'GET' && pathname === '/msg/api/v1/threads/') {
        return auth === 'Bearer tok-user-a' ? send(200, [{id: threadUuid}]) : send(401, {detail: 'Unauthorized'});
      }
      if (req.method === 'GET' && pathname === `/msg/api/v1/threads/${threadUuid}/`) {
        return auth === 'Bearer tok-user-a' ? send(200, {id: threadUuid}) : send(401, {detail: 'Unauthorized'});
      }
      if (req.method === 'POST' && pathname === `/msg/api/v1/threads/${threadUuid}/messages/`) {
        const body = JSON.parse(rawBody || '{}');
        return body.text ? send(201, {sent: true}) : send(400, {detail: 'text required'});
      }
      return send(404, {detail: `Unmatched ${req.method} ${pathname}`});
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const {port} = server.address() as {port: number};
  const origin = `http://127.0.0.1:${port}`;
  const origResolve = credentialResolver.resolve;
  const spoolDirs: string[] = [];

  credentialResolver.resolve = async (_job, ref) => {
    if (ref.endsWith('/user-a')) return {email: 'user-a@example.test', password: 'secret-user'};
    if (ref.endsWith('/admin')) return {email: 'admin@example.test', password: 'secret-admin'};
    throw Error(`Unknown ref ${ref}`);
  };

  const makeJob = (input: Record<string, unknown> = {}, allowMutatingHttp = true) => {
    const id = crypto.randomUUID();
    spoolDirs.push(path.join(state, 'spool', id));
    return {
      id,
      target_id: 'mock-api',
      input,
      environment: {
        name: 'local',
        kind: 'local',
        safety: {allowMutatingHttp, maxRequestsPerMinute: 600},
        config: {
          origin,
          accounts: {
            userA: 'bao:testingagent/targets/mock/local/accounts/user-a',
            admin: 'bao:testingagent/targets/mock/local/accounts/admin',
          },
        },
      },
      project: {
        targets: [
          {
            kind: 'api',
            id: 'mock-api',
            environment: 'local',
            schemaPath: '/api/schema/',
            undeclaredSecurity: 'protected',
            adminPathPrefixes: ['/api/v1/administrator/'],
            serviceSchemas: [{prefix: '/msg', schemaPath: '/msg/api/schema/'}],
            auth: {
              kind: 'bearer-json',
              loginPath: '/api/v1/auth/signin/',
              body: {email: '{{email}}', password: '{{password}}'},
              tokenPaths: ['access'],
              successStatuses: [200],
            },
          },
        ],
      },
    };
  };

  try {
    // 1. Full 100% catalog sweep across primary + /msg service schemas.
    const fullJob = makeJob({concurrency: 4, timeoutMs: 5000});
    const fullResult = await apiCoverage(fullJob);

    assert.equal(fullResult.status, 'failed', 'real 500 must fail the job');
    const details = fullResult.details as any;
    assert.equal(details.totalOps, 13);
    assert.equal(details.executedOps, 13);
    assert.equal(details.coveragePct, 100);
    assert.equal(details.counts.defect5xx, 1);
    assert.equal(details.counts.error, 0);
    assert.equal(details.counts.skipped, 0);
    assert.equal(details.counts.ok2xx, 7, 'listItems, getItem(42), createItem, adminStats, listThreads, getThread(uuid), sendMessage');
    assert.equal(details.counts.validated4xx, 5, 'signin(401), patchItem(422), deleteUser(404), deleteSelf(401), logout(400)');

    // The single 5xx is the only finding.
    const failed = fullResult.assertions.filter(a => a.status === 'failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].severity, 'P1');
    assert.equal(failed[0].probe.surface, 'api');
    assert.equal(failed[0].probe.defectClass, 'server-error');
    assert.equal(failed[0].probe.location, 'GET /api/v1/broken/');
    assert.equal(failed[0].signature, 'http-500');
    // Zero false passes: only the 7 operations that succeeded pass, never a refused one.
    const passed = fullResult.assertions.filter(a => a.status === 'passed' && a.probe.defectClass === 'server-error').map(a => a.probe.location);
    assert.equal(new Set(passed).size, 7);
    const ok = details.catalogCoverage.filter((c: any) => c.status === '2xx').map((c: any) => c.itemKey);
    assert.deepEqual([...passed].sort(), [...ok].sort());
    assert.equal(fullResult.assertions.length, failed.length + fullResult.assertions.filter(a => a.status === 'passed').length);

    // Every single catalog op has a schema-valid CatalogCoverageItem and a screen_coverage entry.
    assert.equal(details.catalogCoverage.length, 13);
    for (const item of details.catalogCoverage) {
      const parsed = catalogCoverageItemSchema.parse(item);
      assert.equal(parsed.catalogKind, 'api-op');
      assert.equal(parsed.source, 'api-coverage');
    }
    assert.equal(fullResult.coverage.length, 13);
    assert.ok(fullResult.coverage.every((c: any) => c.surface === 'api' && c.deviceProfile === 'any' && typeof c.contentHash === 'string'));

    // Verify logout ran last and every request carried X-TestingAgent-Run header.
    const fullJobReqs = seenRequests.filter(r => r.runHeader === fullJob.id);
    assert.ok(fullJobReqs.length >= 13);
    const logoutReqIndex = fullJobReqs.findIndex(r => r.url === '/api/v1/auth/logout/');
    assert.equal(logoutReqIndex, fullJobReqs.length - 1, 'logout must execute last so session revocation never affects other probes');
    assert.equal(fullJobReqs[logoutReqIndex].body, '{}');

    // Verify destructive DELETE used safe nonexistent ID and never touched harvested ID 42.
    assert.ok(fullJobReqs.some(r => r.method === 'DELETE' && r.url === `/api/v1/users/${SYNTHETIC_DESTRUCTIVE.int}/`));
    assert.ok(!fullJobReqs.some(r => r.method === 'DELETE' && r.url === '/api/v1/users/42/'));

    // Verify required evidence artifacts were written cleanly.
    const evidenceNames = fullResult.evidence.map(e => e.name).sort();
    assert.deepEqual(evidenceNames, ['api-coverage-catalog.json', 'api-coverage-summary.md', 'http-exchanges.json']);
    const summaryEv = fullResult.evidence.find(e => e.name === 'api-coverage-summary.md')!;
    const summaryText = fs.readFileSync(summaryEv.path!, 'utf8');
    assert.match(summaryText, /\| GET \| `\/api\/v1\/broken\/` \| 500 \|/);
    assert.match(summaryText, /`\/msg`/);

    // 2. Filtered sweep (`includePathRegex: '^/msg/'`) with 0 5xx -> status 'passed', 0 assertions, unselected ops marked 'uncovered'.
    const msgJob = makeJob({includePathRegex: '^/msg/', concurrency: 2});
    const msgResult = await apiCoverage(msgJob);
    assert.equal(msgResult.status, 'passed');
    assert.ok(msgResult.assertions.every(a => a.status === 'passed'));
    const msgDetails = msgResult.details as any;
    assert.equal(msgDetails.totalOps, 13);
    assert.equal(msgDetails.executedOps, 3);
    assert.equal(msgDetails.counts.ok2xx, 3);
    assert.equal(msgDetails.counts.skipped, 10);
    assert.equal(msgDetails.catalogCoverage.filter((c: any) => c.status === 'uncovered').length, 10);
    assert.equal(msgDetails.catalogCoverage.filter((c: any) => c.status === '2xx').length, 3);

    // 3. `maxOps` cap executes only the first N ops and records the rest honestly as 'uncovered'.
    const capJob = makeJob({includePathRegex: '^/msg/', maxOps: 1, concurrency: 1});
    const capResult = await apiCoverage(capJob);
    assert.equal(capResult.status, 'passed');
    const capDetails = capResult.details as any;
    assert.equal(capDetails.totalOps, 13);
    assert.equal(capDetails.executedOps, 1);
    assert.equal(capDetails.catalogCoverage.filter((c: any) => c.status === 'uncovered').length, 12);

    // 4. Policy enforcement: when allowMutatingHttp is false, mutating ops are skipped honestly instead of crashing or bypassing.
    const roJob = makeJob({includePathRegex: '^/msg/', concurrency: 2}, false);
    const roResult = await apiCoverage(roJob);
    assert.equal(roResult.status, 'passed');
    const roDetails = roResult.details as any;
    assert.equal(roDetails.executedOps, 2);
    const skippedPost = roDetails.catalogCoverage.find((c: any) => c.itemKey === 'POST /msg/api/v1/threads/{id}/messages/');
    assert.equal(skippedPost?.status, 'skipped');
  } finally {
    credentialResolver.resolve = origResolve;
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const dir of spoolDirs) fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('apiCoverage isolates per-operation timeouts without aborting the rest of the catalog', async () => {
  const timers: NodeJS.Timeout[] = [];
  const spec = {
    openapi: '3.0.3',
    paths: {
      '/api/v1/fast/': {get: {security: []}},
      '/api/v1/hang/': {get: {security: []}},
    },
  };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/schema/') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify(spec));
      return;
    }
    if (pathname === '/api/v1/fast/') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true}));
      return;
    }
    if (pathname === '/api/v1/hang/') {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, {'content-type': 'application/json'});
          res.end('{}');
        }
      }, 3000);
      t.unref();
      timers.push(t);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const {port} = server.address() as {port: number};
  const jobId = crypto.randomUUID();
  const spoolDir = path.join(state, 'spool', jobId);

  try {
    const result = await apiCoverage({
      id: jobId,
      target_id: 'timeout-api',
      input: {concurrency: 2, timeoutMs: 1000},
      environment: {
        name: 'local',
        kind: 'local',
        safety: {allowMutatingHttp: true, maxRequestsPerMinute: 600},
        config: {origin: `http://127.0.0.1:${port}`, accounts: {}},
      },
      project: {
        targets: [{kind: 'api', id: 'timeout-api', environment: 'local', schemaPath: '/api/schema/'}],
      },
    });

    assert.equal(result.status, 'failed');
    const details = result.details as any;
    assert.equal(details.totalOps, 2);
    assert.equal(details.executedOps, 1, 'timed-out transport error must not inflate executedOps');
    assert.equal(details.coveragePct, 50, 'only genuinely answered ops count toward coveragePct');
    assert.equal(details.counts.ok2xx, 1);
    assert.equal(details.counts.error, 1);
    const failed = result.assertions.filter(a => a.status !== 'passed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].probe.location, 'GET /api/v1/hang/');
    assert.equal(failed[0].probe.defectClass, 'transport-error');
    assert.equal(failed[0].signature, 'timeout');
    assert.ok(result.assertions.every(a => a.status !== 'passed' || a.probe.location !== 'GET /api/v1/hang/'), 'an operation without an answer never passes');
    const hangItem = details.catalogCoverage.find((c: any) => c.itemKey === 'GET /api/v1/hang/');
    assert.equal(hangItem?.status, 'error');
    assert.equal(hangItem?.detail?.bucket, 'timeout');
  } finally {
    for (const t of timers) clearTimeout(t);
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(spoolDir, {recursive: true, force: true});
  }
});

test('apiCoverage retries transient 502s, excludes exhausted 502s from coverage, treats safe GETs non-destructively, and blocks on missing auth', async () => {
  assert.equal(isDestructiveOperation('GET', '/api/v1/users/delete-history/'), false, 'safe GET must never be marked destructive');
  assert.equal(isDestructiveOperation('POST', '/api/v1/orders/{id}/refund/'), true);

  let flakyAttempts = 0;
  const spec = {
    openapi: '3.0.3',
    paths: {
      '/api/v1/flaky/': {get: {security: []}},
      '/api/v1/down/': {get: {security: []}},
    },
  };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    res.setHeader('content-type', 'application/json');
    if (pathname === '/api/schema/') { res.writeHead(200); res.end(JSON.stringify(spec)); return; }
    if (pathname === '/api/protected-schema/') {
      res.writeHead(200);
      res.end(JSON.stringify({openapi: '3.0.3', paths: {'/api/v1/private/': {get: {}}}}));
      return;
    }
    if (pathname === '/api/v1/flaky/') {
      flakyAttempts++;
      res.writeHead(flakyAttempts <= 2 ? 502 : 200);
      res.end(JSON.stringify(flakyAttempts <= 2 ? {detail: 'Bad Gateway'} : {ok: true}));
      return;
    }
    if (pathname === '/api/v1/down/') { res.writeHead(502); res.end(JSON.stringify({detail: 'Bad Gateway'})); return; }
    res.writeHead(404); res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const {port} = server.address() as {port: number};
  const origin = `http://127.0.0.1:${port}`;
  const spoolDirs: string[] = [];

  try {
    const jobId = crypto.randomUUID();
    spoolDirs.push(path.join(state, 'spool', jobId));
    const res = await apiCoverage({
      id: jobId,
      target_id: 'upstream-api',
      input: {concurrency: 2, timeoutMs: 1200},
      environment: {name: 'local', kind: 'local', safety: {allowMutatingHttp: true, maxRequestsPerMinute: 600}, config: {origin, accounts: {}}},
      project: {targets: [{kind: 'api', id: 'upstream-api', environment: 'local', schemaPath: '/api/schema/'}]},
    });
    assert.equal(res.status, 'failed');
    const details = res.details as any;
    assert.equal(flakyAttempts, 3, 'transient 502 must be retried and recover');
    assert.equal(details.counts.ok2xx, 1);
    assert.equal(details.counts.defect5xx, 0, 'exhausted 502 must not be miscounted as Django 5xx app defect');
    assert.equal(details.counts.error, 1);
    assert.equal(details.executedOps, 1);
    assert.equal(details.coveragePct, 50);

    // Protected ops with unresolvable auth roles must block rather than report false-pass 401s.
    const authJobId = crypto.randomUUID();
    spoolDirs.push(path.join(state, 'spool', authJobId));
    const blockedRes = await apiCoverage({
      id: authJobId,
      target_id: 'protected-api',
      input: {concurrency: 1, timeoutMs: 1200, userRole: 'userA', adminRole: 'admin'},
      environment: {name: 'local', kind: 'local', safety: {allowMutatingHttp: true, maxRequestsPerMinute: 600}, config: {origin, accounts: {}}},
      project: {
        targets: [{
          kind: 'api',
          id: 'protected-api',
          environment: 'local',
          schemaPath: '/api/protected-schema/',
          undeclaredSecurity: 'protected',
          auth: {kind: 'bearer-json', loginPath: '/api/v1/auth/login/', body: {email: '{{email}}', password: '{{password}}'}, tokenPaths: ['access'], successStatuses: [200]},
        }],
      },
    });
    assert.equal(blockedRes.status, 'blocked', 'protected catalog with zero resolved tokens must block instead of false-pass');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const dir of spoolDirs) fs.rmSync(dir, {recursive: true, force: true});
  }
});
