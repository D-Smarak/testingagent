import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeMessage, muxPort, plistXml, sameUdid} from '../../packages/worker/src/ios/usbmux.ts';
import {STAGING_EXTRA_DENY} from '../../packages/worker/src/ios/explore-ios.ts';

test('usbmux framing: little-endian header, plist type 8, network-order port', () => {
  const msg = encodeMessage({MessageType: 'Connect', DeviceID: 7, PortNumber: muxPort(50111)}, 3);
  assert.equal(msg.readUInt32LE(0), msg.length);
  assert.equal(msg.readUInt32LE(4), 1);
  assert.equal(msg.readUInt32LE(8), 8);
  assert.equal(msg.readUInt32LE(12), 3);
  assert.equal(muxPort(0x1234), 0x3412);
  assert.match(plistXml({A: '<&>'}), /<string>&lt;&amp;&gt;<\/string>/);
  assert.ok(sameUdid('00008030-000A111B222C333D', '00008030000a111b222c333d'));
});

test('staging-live deny extension blocks outward-facing actions', () => {
  const deny = new RegExp(STAGING_EXTRA_DENY, 'i');
  for (const label of ['Send gift', 'Recharge coins', 'Top up', 'Report user', 'Follow', 'Like reel, 1', 'Bookmark reel', 'Start a Live Stream']) assert.ok(deny.test(label), label);
  assert.ok(!deny.test('Explore'));
});
