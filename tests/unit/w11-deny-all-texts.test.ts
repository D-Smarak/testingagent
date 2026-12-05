import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../packages/worker/src/config.ts';
import {parsePlatformNodes} from '../../packages/worker/src/engines/flutter/explore-driver-android.ts';
import {controlDenied, extractBridgeActions, extractPlatformActions, splitIdentifierWords} from '../../packages/worker/src/engines/flutter/explore-graph.ts';

/**
 * W11 night of 2026-12-05: the deny pattern was tested against one text of a control (`label || hint || identifier`,
 * cut to 120 characters), and a word-bounded rule (`\bfollow\b`) does not match an identifier (`follow_button`). A
 * control with a harmless label and a hint or identifier that names a denied action was therefore offered. The deny
 * check now reads every text of the control, in full, as written and with identifier shapes split into words.
 */

const project = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
const stagingDeny = () => new RegExp(project.targets.find((t: any) => t.id === 'nepolive-android-stg').explorer.denyActionPattern, 'i');
const STG = 'com.nepolive.nepo_live.stg';
const SCREEN = {width: 1080, height: 2400};
const node = (attrs: Record<string, string>) => '<node ' + Object.entries({index: '0', package: STG, focused: 'false', ...attrs}).map(([k, v]) => `${k}="${v}"`).join(' ') + ' />';
const dump = (...nodes: string[]) => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${nodes.join('')}</hierarchy>`;
const bridgeNode = (id: number, top: number, texts: {label?: string; hint?: string; identifier?: string}) =>
  ({id, rect: [100, top, 500, top + 100], enabled: true, button: true, label: '', hint: '', identifier: '', ...texts});

test('splitIdentifierWords: snake, kebab, dotted and camel-case identifiers become words; plain labels are unchanged', () => {
  assert.equal(splitIdentifierWords('follow_button'), 'follow button');
  assert.equal(splitIdentifierWords('followButton'), 'follow Button');
  assert.equal(splitIdentifierWords('btnFollow'), 'btn Follow');
  assert.equal(splitIdentifierWords('reel.follow-btn'), 'reel follow btn');
  assert.equal(splitIdentifierWords('HTTPRequest'), 'HTTP Request');
  assert.equal(splitIdentifierWords('Add to cart'), 'Add to cart');
  assert.equal(splitIdentifierWords('Following'), 'Following');
});

test('controlDenied with the staging pattern: identifier shapes of denied actions are denied; navigation texts stay allowed', () => {
  const deny = stagingDeny();
  for (const text of ['Follow', 'follow_button', 'followButton', 'btnFollow', 'reel_follow_btn', 'like_button', 'likeButton', 'comment_button', 'sign_out', 'signOut'])
    assert.equal(controlDenied(deny, [text]), true, `${text} must be denied`);
  for (const text of ['Following', 'Followers', 'home_tab', 'profile_tab', 'reels_tab', 'searchField', 'emailField', 'loginButton', 'Search', 'Profile', 'NepoLive', 'For You'])
    assert.equal(controlDenied(deny, [text]), false, `${text} must stay allowed`);
});

test('controlDenied: any one text decides; blank, missing and whitespace-only texts are ignored; a global RegExp gives the same answer twice', () => {
  const deny = stagingDeny();
  assert.equal(controlDenied(deny, ['+', '', 'follow_button']), true);
  assert.equal(controlDenied(deny, ['A person', 'Follow', undefined]), true);
  assert.equal(controlDenied(deny, ['Home', '', null, undefined, '   ']), false);
  assert.equal(controlDenied(deny, []), false);
  const global = /\bfollow\b/gi;
  assert.equal(controlDenied(global, ['Follow']), true);
  assert.equal(controlDenied(global, ['Follow']), true);
});

test('bridge path: a control is not offered when its hint or identifier is denied, or when the denied word is past the display length', () => {
  const deny = stagingDeny();
  const snap: any = {route: '/feed', devicePixelRatio: 2, nodes: [
    bridgeNode(1, 200, {label: '+', identifier: 'follow_button'}),
    bridgeNode(2, 400, {label: 'A person', hint: 'Follow'}),
    bridgeNode(3, 600, {label: `${'A long caption of a reel. '.repeat(6)}Follow`}),
    bridgeNode(4, 800, {identifier: 'likeButton'}),
    bridgeNode(5, 1000, {label: 'Following'}),
    bridgeNode(6, 1200, {label: 'Home', identifier: 'home_tab'}),
    bridgeNode(7, 1400, {identifier: 'searchField'}),
  ]};
  const {actions} = extractBridgeActions(snap, SCREEN, deny);
  assert.deepEqual(actions.map(a => a.label), ['Following', 'Home', 'searchField']);
});

test('uiautomator path: every label and the resource id name are tested; the package part of a resource id is not a text of the control', () => {
  const deny = stagingDeny();
  const xml = dump(
    node({class: 'android.view.View', text: 'A person', 'content-desc': 'Follow', clickable: 'true', bounds: '[100,200][500,300]'}),
    node({class: 'android.widget.Button', text: '', 'content-desc': 'Add', 'resource-id': `${STG}:id/follow_button`, bounds: '[100,400][500,500]'}),
    node({class: 'android.widget.Button', text: '', 'content-desc': 'Open', 'resource-id': 'likeButton', bounds: '[100,600][500,700]'}),
    node({class: 'android.view.View', text: '', 'content-desc': 'Following', clickable: 'true', bounds: '[100,800][500,900]'}),
    node({class: 'android.widget.Button', text: '', 'content-desc': 'Home', 'resource-id': `${STG}:id/home_tab`, bounds: '[100,1000][500,1100]'}),
  );
  const actions = extractPlatformActions(parsePlatformNodes(xml, STG), SCREEN, deny);
  assert.deepEqual(actions.map(a => a.label), ['Following', 'Home']);
  // A rule that names a word of the package (`live` in `nepo_live`) must not deny every control that has a resource id.
  const home = extractPlatformActions(parsePlatformNodes(xml, STG), SCREEN, /\blive\b/i);
  assert.ok(home.some(a => a.label === 'Home'));
});

test('staging pattern: a bookmark or a repost of a reel is not offered; the own list "Bookmarks" and "Save" on forms stay allowed', () => {
  const deny = stagingDeny();
  for (const text of ['Bookmark reel', 'Bookmark', 'bookmark_button', 'bookmarkButton', 'Repost', 'repost_btn'])
    assert.equal(controlDenied(deny, [text]), true, `${text} must be denied`);
  for (const text of ['Bookmarks', 'Save', 'Saved', 'Save address'])
    assert.equal(controlDenied(deny, [text]), false, `${text} must stay allowed`);
});
