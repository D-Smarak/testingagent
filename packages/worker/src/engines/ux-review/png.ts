/** Width and height from a PNG header; throws for anything that is not a PNG. */
export function pngSize(buf: Buffer) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('ascii', 12, 16) !== 'IHDR') throw Error('Not a PNG');
  return {w: buf.readUInt32BE(16), h: buf.readUInt32BE(20)};
}
