import assert from 'node:assert/strict';
import test from 'node:test';
import type {Assertion} from '../../packages/contracts/src/index.ts';
import {scoreRun, type ScoringItem, type ScoringJob} from '../../scripts/ta-bench/run-score.ts';

const defects = [
  {id: 'cart-button', testType: 'accessibility', defectClass: 'a11y-violation', location: '/cart', signature: 'button-name'},
  {id: 'cart-image', testType: 'accessibility', defectClass: 'a11y-violation', location: '/cart', signature: 'image-alt'},
  {id: 'offers', testType: 'smoke', defectClass: 'http-5xx', location: '/offers'},
  {id: 'product', testType: 'smoke', defectClass: 'http-5xx', location: '/product'},
  {id: 'checkout', testType: 'functional', defectClass: 'functional-check', location: '/checkout'},
];

const finding = (location: string, signature: string, title: string, defectClass = 'a11y-violation'): Assertion => ({
  probe: {surface: 'web', location, defectClass, deviceProfile: 'any'}, status: 'failed', signature, title,
});
const button = finding('/cart', 'axe: button-name', 'Button has no accessible name');
const offers = finding('/offers', 'HTTP 500', 'Offers unavailable', 'http-5xx');
const item = (testType: string, jobId: string | null, status: ScoringItem['status'] = 'failed', side: ScoringItem['side'] = null): ScoringItem =>
  ({testType, jobId, status, side});
const job = (status: string, ...assertions: Assertion[]): ScoringJob => ({status, assertions});

test('scores the relevant plant using failed assertions of its own test type', () => {
  const jobs = new Map([
    ['current', job('failed', button, {...finding('/cart', 'image-alt', 'Image alt'), status: 'passed'})],
    ['base', job('failed', finding('/cart', 'image-alt', 'Image alt'))],
    ['unrelated', job('failed', finding('/cart', 'image-alt', 'Image alt'))],
  ]);
  const score = scoreRun(defects, [
    item('accessibility', 'current'), item('accessibility', 'base', 'failed', 'base'),
    item('smoke', 'unrelated'), item('functional', null, 'skipped'),
  ], jobs);
  assert.deepEqual(score.planted.map(d => d.id), ['cart-button', 'cart-image', 'offers', 'product']);
  assert.deepEqual(score.shown, [{id: 'cart-button', jobIds: ['current']}]);
  assert.deepEqual(score.missed, ['cart-image']);
  assert.ok(score.typesNotRun.includes('functional'));
  assert.deepEqual(score.typesWithNoAnswer, ['smoke']);
  assert.deepEqual(score.undecidedDefects, ['offers', 'product']);
  assert.equal('reported' in score, false);
});

test('keeps findings from interrupted jobs and marks partial and empty jobs as having no complete answer', () => {
  const jobs = new Map([
    ['interrupted', job('interrupted', button)],
    ['partial', job('failed', offers, {...offers, status: 'blocked'})],
    ['empty', job('passed')],
    ['queued', job('queued')],
  ]);
  const score = scoreRun(defects, [
    item('accessibility', 'interrupted', 'interrupted'), item('smoke', 'partial'),
    item('functional', 'empty', 'blocked'), item('performance', 'queued', 'running'),
  ], jobs);
  assert.deepEqual(score.shown.map(d => d.id), ['cart-button', 'offers']);
  assert.deepEqual(score.typesWithNoAnswer, ['accessibility', 'smoke', 'functional', 'performance']);
  assert.deepEqual(score.missed, []);
  assert.deepEqual(score.undecidedDefects, ['cart-image', 'product', 'checkout']);
  assert.ok(score.typesNotRun.includes('performance'));
});

test('matches reports by exact location and title or full signature, and accepts repeat evidence', () => {
  const unrelated = finding('/cart', 'other', 'Another failed check');
  const passed = {...finding('/cart', 'pass', 'Passed check'), status: 'passed'} as const;
  const jobs = new Map([['first', job('failed', button, unrelated, passed)], ['repeat', job('failed', button)]]);
  const reported = [
    {location: '/cart', title: button.title!}, {location: '/cart', title: button.signature!},
    {location: '/cart', title: unrelated.title!}, {location: '/Cart', title: button.title!},
    {location: '/cart', title: 'button-name'}, {location: '/cart', title: passed.title!},
    {location: '/cart', title: button.title!.toLowerCase()},
  ];
  const score = scoreRun(defects, [item('accessibility', 'first'), item('accessibility', 'repeat')], jobs, reported);
  assert.ok('reported' in score);
  assert.deepEqual(score.reported, {shown: ['cart-button'], unmatched: reported.slice(3), undecided: []});
});

test('returns ambiguous reports with their candidate evidence', () => {
  const jobs = new Map([['j', job('failed', button, finding('/cart', 'axe: image-alt', button.title!))]]);
  const entry = {location: '/cart', title: button.title!};
  const score = scoreRun(defects, [item('accessibility', 'j')], jobs, [entry]);
  assert.ok('reported' in score);
  assert.deepEqual(score.reported.shown, []);
  assert.deepEqual(score.reported.unmatched, []);
  assert.deepEqual(score.reported.undecided.map(row => [row.entry, row.candidates.map(a => a.defectIds)]),
    [[entry, [['cart-button'], ['cart-image']]]]);
});
