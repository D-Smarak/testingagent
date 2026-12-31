import zlib from 'node:zlib';

/** Small test files, made here so that nothing has to be downloaded. The script in them only names itself. */
export const MARK = 'ta-upload-probe';
export const KEPT = 'ta-private-place-27.7172N-85.3240E';
const SCRIPT = `<script>window.taProbe='${MARK}'</script>`;

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]), out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(zlib.crc32(body), body.length + 4);
  return out;
}
/** A picture of 64 by 64 points in one colour. */
export function png() {
  const size = 64, head = Buffer.alloc(13), row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, 120)]);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(size).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDACgcHiMeGSgjISMtKygwPGRBPDc3PHtYXUlkkYCZlo+AjIqgtObDoKrarYqMyP/L2u71////m8H////6/+b9//j/2wBDASstLTw1PHZBQXb4pYyl+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj/wAARCABAAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAT/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCQCpMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//Z', 'base64');
/** A photo whose hidden details (Exif, description) name a place, as a phone writes them. */
export function jpegWithDetails() {
  const text = Buffer.from(KEPT + '\0', 'latin1'), tiff = Buffer.alloc(26);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8); // One entry: 0x010e, ImageDescription, as text.
  tiff.writeUInt16BE(0x010e, 10);
  tiff.writeUInt16BE(2, 12);
  tiff.writeUInt32BE(text.length, 14);
  tiff.writeUInt32BE(26, 18);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, text]), head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([JPEG.subarray(0, 2), head, body, JPEG.subarray(2)]);
}
export const pdf = () => Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000052 00000 n \n0000000101 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n164\n%%EOF\n', 'latin1');

export type TestFile = {name: string; type: string; data: Buffer};
export const goodFile = (kind: 'png' | 'jpeg' | 'pdf'): TestFile =>
  kind === 'pdf' ? {name: 'ta-test.pdf', type: 'application/pdf', data: pdf()} : kind === 'jpeg' ? {name: 'ta-test.jpg', type: 'image/jpeg', data: JPEG} : {name: 'ta-test.png', type: 'image/png', data: png()};
/** Files that must be refused, or at least never be served as something a browser runs. */
export function wrongFiles(kind: 'png' | 'jpeg' | 'pdf'): (TestFile & {what: string; active: boolean})[] {
  const good = goodFile(kind);
  return [
    {what: 'text/html', name: 'ta-test.html', type: 'text/html', data: Buffer.from(`<!doctype html><p>${MARK}</p>${SCRIPT}`), active: true},
    {what: 'image/svg+xml with a script', name: 'ta-test.svg', type: 'image/svg+xml', data: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><text>${MARK}</text>${SCRIPT}</svg>`), active: true},
    {what: `a web page named ${good.name}`, name: good.name, type: good.type, data: Buffer.from(`<!doctype html><p>${MARK}</p>${SCRIPT}`), active: false},
    {what: `a program named ${good.name}`, name: good.name, type: good.type, data: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64), Buffer.from(MARK)]), active: false},
    {what: `a real ${kind} named ta-test.html`, name: 'ta-test.html', type: good.type, data: Buffer.concat([good.data, Buffer.from(SCRIPT)]), active: true},
  ];
}

export function multipart(field: string, file: TestFile, fields: Record<string, string>) {
  const line = 'ta-form-' + crypto.randomUUID(), parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) parts.push(Buffer.from(`--${line}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  parts.push(Buffer.from(`--${line}\r\nContent-Disposition: form-data; name="${field}"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from(`\r\n--${line}--\r\n`));
  return {body: Buffer.concat(parts), type: 'multipart/form-data; boundary=' + line};
}
