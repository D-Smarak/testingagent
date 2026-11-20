import test from 'node:test';
import assert from 'node:assert/strict';
import {Mailpit, extractOtpOrLink} from '../../packages/worker/src/shared/mailpit.ts';

test('OTP and link extraction prefers a code near code-like words and filters link hosts', () => {
  const m = {Text: 'Order 2026 shipped. Your verification code is 482913.\nReset: https://localhost:8443/r?t=abc and https://evil.example/x', HTML: ''};
  assert.deepEqual(extractOtpOrLink(m, {digits: 6, linkHost: 'localhost'}), {otp: '482913', links: ['https://localhost:8443/r?t=abc']});
  assert.equal(extractOtpOrLink({Text: '', HTML: '<p>Your OTP: <b>7731</b></p>'}).otp, '7731');
  assert.equal(extractOtpOrLink({Text: 'nothing here', HTML: ''}).otp, undefined);
});

test('the Mailpit client refuses non-loopback servers and polls until the message arrives', async () => {
  assert.throws(() => new Mailpit('http://mail.example.com:8025'), /loopback/);
  let calls = 0;
  const fake = (async (url: string) => {
    if (url.includes('/api/v1/search')) {
      calls++;
      const messages = calls < 3 ? [] : [{ID: 'abcdef123', Subject: 's', To: [{Address: 'a@x.test'}], Created: new Date().toISOString()}];
      return new Response(JSON.stringify({messages}), {headers: {'content-type': 'application/json'}});
    }
    return new Response(JSON.stringify({ID: 'abcdef123', Subject: 's', To: [], Created: '', Text: 'code 123456', HTML: ''}), {headers: {'content-type': 'application/json'}});
  }) as unknown as typeof fetch;
  const mp = new Mailpit('http://127.0.0.1:18025', fake);
  const msg = await mp.waitForMessage({to: 'a@x.test', timeoutMs: 5000, pollMs: 10});
  assert.equal(msg.Text, 'code 123456');
  assert.equal(calls, 3);
  await assert.rejects(() => new Mailpit('http://127.0.0.1:1', (async () => new Response(JSON.stringify({messages: []}), {headers: {'content-type': 'application/json'}})) as any).waitForMessage({to: 'z@x.test', timeoutMs: 50, pollMs: 10}), /No email for \*\*\*@x\.test/);
});
