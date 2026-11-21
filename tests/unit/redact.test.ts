import test from 'node:test';
import assert from 'node:assert/strict';
import {redactText} from '../../packages/worker/src/shared/redact.ts';

test('redactText removes phones, emails, JWTs, bearer and provider keys', () => {
  for (const phone of ['9841234567', '+977 9841234567', '+1 415 555 0100', '984-123-4567'])
    assert.equal(redactText(`call ${phone} now`), 'call [REDACTED-PHONE] now', phone);
  assert.equal(redactText('mail person@example.com'), 'mail [REDACTED-EMAIL]');
  assert.equal(redactText('t eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJlMTIz'), 't [REDACTED-JWT]');
  assert.equal(redactText('Authorization: Bearer abc.def-123'), 'Authorization: Bearer [REDACTED]');
  assert.equal(redactText('key sk-or-v1-abcdefghijklmnop'), 'key [REDACTED]');
});

test('redactText keeps log timestamps and dates (correlated log evidence)', () => {
  const line = '[INFO] 2026-11-21 03:50:32,498 [nepolive.testingagent] request status=401 duration_ms=557';
  assert.equal(redactText(line), line);
  assert.equal(redactText('at 2026-11-21T03:50:32Z'), 'at 2026-11-21T03:50:32Z');
  assert.equal(redactText('on 2026-11-21 only'), 'on 2026-11-21 only');
});
