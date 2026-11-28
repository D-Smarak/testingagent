import test from 'node:test';
import assert from 'node:assert/strict';
import {goalTargetsSignIn, goalViewports} from '../../packages/contracts/src/web-goal.ts';
import {describeInvalidPlaceholders, onlyPlaceholders, onlySecretPlaceholders, substituteInvalidPlaceholders} from '../../packages/worker/src/shared/secret-placeholders.ts';
import {findTextLeaks} from '../../packages/worker/src/engines/web/page-oracles.ts';

test('invalid placeholders become fresh obviously-fake values and are traced without the value', () => {
  const a = substituteInvalidPlaceholders('{{invalid:password}}'), b = substituteInvalidPlaceholders('{{invalid:password}}');
  assert.match(a.text, /^TA-invalid-[0-9a-z]{12}$/);
  assert.notEqual(a.text, b.text);
  assert.deepEqual(a.generated.map(g => g.name), ['invalid password']);
  const e = substituteInvalidPlaceholders('{{invalid:email}}');
  assert.match(e.text, /^ta-invalid-[0-9a-z]{12}@example\.invalid$/);
  assert.equal(describeInvalidPlaceholders('{{invalid:password}} / {{INVALID:email}}'), '[invalid password] / [invalid email]');
  assert.ok(!describeInvalidPlaceholders('{{invalid:password}}').includes(a.text));
});

test('password fields accept only placeholders; literals stay refused and real-secret rules are unchanged', () => {
  assert.ok(onlyPlaceholders('{{invalid:password}}'));
  assert.ok(onlyPlaceholders('{{secret:x}}'));
  assert.ok(!onlyPlaceholders('hunter2'));
  assert.ok(!onlyPlaceholders('{{invalid:password}}hunter2'));
  assert.ok(!onlySecretPlaceholders('{{invalid:password}}'));
});

test('goal targeting the sign-in page defaults to signed out', () => {
  for (const g of ['Test the admin sign-in page.', 'check the login form', 'Test the Log in screen', 'signin page loads'] ) assert.ok(goalTargetsSignIn(g), g);
  for (const g of ['Sign in as admin and check users', 'Explore the dashboard', 'logging in works'] ) assert.ok(!goalTargetsSignIn(g), g);
});

test('goal-aware viewports use only the target viewports, first one always, max 3', () => {
  const all = ['web-desktop', 'web-laptop', 'web-tablet', 'web-mobile'];
  assert.deepEqual(goalViewports('check the sign-in page', all), ['web-desktop']);
  assert.deepEqual(goalViewports(undefined, all), ['web-desktop']);
  assert.deepEqual(goalViewports('the layout works at phone width', all), ['web-desktop', 'web-mobile']);
  assert.deepEqual(goalViewports('looks right at 320px', all), ['web-desktop', 'web-mobile']);
  assert.deepEqual(goalViewports('mobile and tablet', all), ['web-desktop', 'web-mobile', 'web-tablet']);
  assert.deepEqual(goalViewports('on a small screen', ['web-desktop']), ['web-desktop']);
  assert.deepEqual(goalViewports('phone', []), []);
  assert.deepEqual(goalViewports('Exploring the mobile money page', all), ['web-desktop', 'web-mobile']);
});

test('text-leak oracle: developer text matches, normal copy does not', () => {
  const hits = (t: string) => findTextLeaks(t).length;
  assert.equal(hits("Check VITE_API_URL environment variable and ensure it's a valid URL"), 1, 'one merged finding');
  for (const t of ['NEXT_PUBLIC_API_BASE is missing', 'REACT_APP_KEY', 'read process.env.FOO', 'Set the environment variable', 'Name: [object Object]', 'Traceback (most recent call last):', 'at render (app.js:10:5)']) assert.equal(hits(t), 1, t);
  for (const t of ['We care about the environment', 'Environment: Production', 'Process environment ready', 'The object is here', 'Look at this (page:1)', 'VITE is a build tool', 'at 10:30 on Friday']) assert.equal(hits(t), 0, t);
  assert.ok(findTextLeaks('x '.repeat(100) + 'VITE_SECRET_KEY ' + 'y '.repeat(200))[0].length <= 160);
});
