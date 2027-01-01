'use strict';

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const dicomParser = require('dicom-parser');
const { createServer } = require('../src/services/dicom-net');
const settings = require('../src/services/settings.service');

const silent = { info() {}, warn() {}, error() {} };
const ascii = (s) => Buffer.from(s, 'ascii');
const u16 = (n) => Buffer.from([n >> 8, n & 255]);
const u32 = (n) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const item = (type, body) => Buffer.concat([Buffer.from([type, 0]), u16(body.length), body]);
const pdu = (type, body) => Buffer.concat([Buffer.from([type, 0]), u32(body.length), body]);

const CT = '1.2.840.10008.5.1.4.1.1.2';
const VERIF = '1.2.840.10008.1.1';
const EXPLICIT = '1.2.840.10008.1.2.1';
const IMPLICIT = '1.2.840.10008.1.2';

/** A-ASSOCIATE-RQ laid out by hand from PS3.8 section 9.3.2. */
function associateRq(called, calling, contexts) {
  const head = Buffer.concat([u16(1), u16(0), ascii(called.padEnd(16)), ascii(calling.padEnd(16)), Buffer.alloc(32)]);
  const items = [item(0x10, ascii('1.2.840.10008.3.1.1.1'))];
  contexts.forEach(([id, abstract, syntaxes]) => {
    items.push(item(0x20, Buffer.concat([Buffer.from([id, 0, 0, 0]), item(0x30, ascii(abstract)), ...syntaxes.map((t) => item(0x40, ascii(t)))])));
  });
  items.push(item(0x50, item(0x51, u32(16384))));
  return pdu(1, Buffer.concat([head, ...items]));
}

const el = (elem, value) => Buffer.concat([u16le(0), u16le(elem), u32le(value.length), value]);
function u16le(n) { return Buffer.from([n & 255, n >> 8]); }
function u32le(n) { return Buffer.from([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]); }
const uid = (s) => ascii(s.length % 2 ? s + '\0' : s);

function command(fields) {
  const body = Buffer.concat(fields.map(([e, v]) => el(e, v)));
  return Buffer.concat([el(0, u32le(body.length)), body]);
}
const pdata = (ctx, isCommand, data) => pdu(4, Buffer.concat([u32(data.length + 2), Buffer.from([ctx, (isCommand ? 1 : 0) | 2]), data]));

/** A tiny implicit-VR data set: SOP Instance, Study and Series UIDs. */
const dataset = Buffer.concat([
  Buffer.concat([u16le(8), u16le(0x18), u32le(8), uid('1.2.3.99')]),
  Buffer.concat([u16le(0x10), u16le(0x20), u32le(4), ascii('P123')]),
  Buffer.concat([u16le(0x20), u16le(0xd), u32le(6), uid('1.2.3.4')]),
  Buffer.concat([u16le(0x20), u16le(0xe), u32le(6), uid('1.2.3.5')]),
]);

async function withServer(config, onStore, run, authorize = async (ae) => ({ name: ae }), onEvent) {
  const server = createServer({ getConfig: async () => config, authorize, onStore, onEvent, log: silent });
  await server.listen(0, '127.0.0.1');
  const { port } = server.address();
  try {
    await run(port);
  } finally {
    await server.close();
  }
}

/** Connects, sends the given buffers one after another, and collects PDUs until the server closes or `count` arrive. */
function exchange(port, sends, count) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    const pdus = [];
    let next = 0;
    const sendNext = () => next < sends.length && socket.write(sends[next++]);
    socket.on('connect', sendNext);
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 6 && buf.length >= 6 + buf.readUInt32BE(2)) {
        const len = buf.readUInt32BE(2);
        pdus.push({ type: buf[0], body: buf.subarray(6, 6 + len) });
        buf = buf.subarray(6 + len);
        if (pdus.length >= count) {
          socket.destroy();
          return resolve(pdus);
        }
        while (next < sends.length) sendNext();
      }
    });
    socket.on('close', () => resolve(pdus));
    socket.on('error', reject);
    setTimeout(() => reject(new Error('timed out')), 4000).unref();
  });
}

const config = { enabled: true, aeTitle: 'DIVPACS' };
const status = (p) => {
  const b = p.body; // PDV: len(4) ctx(1) hdr(1) command set
  let off = 6;
  while (off + 8 <= b.length) {
    const elem = b.readUInt16LE(off + 2);
    const len = b.readUInt32LE(off + 4);
    if (elem === 0x0900) return b.readUInt16LE(off + 8);
    off += 8 + len;
  }
  return null;
};

test('accepts an association, picks explicit VR little endian and answers C-ECHO', async () => {
  await withServer(config, async () => 0, async (port) => {
    const rq = associateRq('divpacs', 'MODALITY1', [[1, VERIF, [IMPLICIT, EXPLICIT]]]);
    const echo = pdata(1, true, command([[2, uid(VERIF)], [0x100, u16le(0x30)], [0x110, u16le(7)], [0x800, u16le(0x101)]]));
    const [ac, rsp] = await exchange(port, [rq, echo], 2);
    assert.strictEqual(ac.type, 2);
    assert.strictEqual(ac.body.toString('latin1', 4, 20), 'divpacs         ');
    const items = ac.body.subarray(68);
    assert.strictEqual(items[0], 0x10);
    const pc = items.subarray(4 + items.readUInt16BE(2));
    assert.strictEqual(pc[0], 0x21);
    assert.strictEqual(pc[4], 1); // presentation context id
    assert.strictEqual(pc[6], 0); // acceptance
    assert.strictEqual(pc.toString('ascii', 12, 12 + EXPLICIT.length), EXPLICIT);
    assert.strictEqual(rsp.type, 4);
    assert.strictEqual(status(rsp), 0);
  });
});

test('C-STORE hands a Part 10 file to onStore and returns its status', async () => {
  let got = null;
  await withServer(config, async (m) => ((got = m), 0), async (port) => {
    const rq = associateRq('DIVPACS', 'CT01', [[1, CT, [IMPLICIT]]]);
    const store = pdata(1, true, command([[2, uid(CT)], [0x100, u16le(1)], [0x110, u16le(1)], [0x700, u16le(0)], [0x800, u16le(0)], [0x1000, uid('1.2.3.99')]]));
    const [, rsp] = await exchange(port, [rq, store, pdata(1, false, dataset)], 2);
    assert.strictEqual(status(rsp), 0);
  });
  assert.strictEqual(got.callingAe, 'CT01');
  assert.strictEqual(got.sopInstanceUid, '1.2.3.99');
  assert.strictEqual(got.transferSyntax, IMPLICIT);
  assert.strictEqual(got.file.toString('latin1', 128, 132), 'DICM');
  const parsed = dicomParser.parseDicom(got.file, { untilTag: 'x7fe00010' });
  assert.strictEqual(parsed.string('x00020010'), IMPLICIT);
  assert.strictEqual(parsed.string('x00020003'), '1.2.3.99');
});

test('a data set split over several PDVs is reassembled', async () => {
  let got = null;
  await withServer(config, async (m) => ((got = m), 0), async (port) => {
    const rq = associateRq('DIVPACS', 'CT01', [[1, CT, [IMPLICIT]]]);
    const store = pdata(1, true, command([[2, uid(CT)], [0x100, u16le(1)], [0x110, u16le(2)], [0x800, u16le(0)], [0x1000, uid('1.2.3.99')]]));
    const half = Math.floor(dataset.length / 2);
    const first = pdu(4, Buffer.concat([u32(half + 2), Buffer.from([1, 0]), dataset.subarray(0, half)]));
    const second = pdata(1, false, dataset.subarray(half));
    const [, rsp] = await exchange(port, [rq, store, first, second], 2);
    assert.strictEqual(status(rsp), 0);
  });
  assert.ok(got.file.subarray(-dataset.length).equals(dataset));
});

test('a failing onStore is reported to the sender as a failure status', async () => {
  await withServer(config, async () => 0xc000, async (port) => {
    const rq = associateRq('DIVPACS', 'CT01', [[1, CT, [EXPLICIT]]]);
    const store = pdata(1, true, command([[2, uid(CT)], [0x100, u16le(1)], [0x110, u16le(1)], [0x800, u16le(0)], [0x1000, uid('1.2.3.99')]]));
    const [, rsp] = await exchange(port, [rq, store, pdata(1, false, dataset)], 2);
    assert.strictEqual(status(rsp), 0xc000);
  });
});

test('rejects a wrong called AE title, a sender that is not allowed, and a disabled receiver', async () => {
  const reason = (pdus) => [pdus[0].type, pdus[0].body[3]];
  await withServer(config, async () => 0, async (port) => {
    assert.deepStrictEqual(reason(await exchange(port, [associateRq('OTHER', 'CT01', [[1, VERIF, [IMPLICIT]]])], 1)), [3, 7]);
  });
  const known = async (ae) => (ae.toUpperCase() === 'MRI1' ? { name: 'MRI room 1' } : null);
  await withServer(config, async () => 0, async (port) => {
    assert.deepStrictEqual(reason(await exchange(port, [associateRq('DIVPACS', 'CT01', [[1, VERIF, [IMPLICIT]]])], 1)), [3, 3]);
    assert.strictEqual((await exchange(port, [associateRq('DIVPACS', 'mri1', [[1, VERIF, [IMPLICIT]]])], 1))[0].type, 2);
  }, known);
  await withServer({ ...config, enabled: false }, async () => 0, async (port) => {
    assert.strictEqual((await exchange(port, [associateRq('DIVPACS', 'CT01', [[1, VERIF, [IMPLICIT]]])], 1))[0].type, 3);
  });
});

test('rejects an association that offers no supported SOP class', async () => {
  await withServer(config, async () => 0, async (port) => {
    const [r] = await exchange(port, [associateRq('DIVPACS', 'X', [[1, '1.2.840.10008.5.1.4.1.2.2.1', [IMPLICIT]]])], 1);
    assert.strictEqual(r.type, 3);
  });
});

test('DICOM receiver settings are validated', async () => {
  const def = (k) => settings.DEFINITIONS.find((d) => d.key === k);
  assert.strictEqual(await def('dicom.enabled').check(' yes '), 'Yes');
  assert.strictEqual(await def('dicom.enabled').check('off'), 'No');
  await assert.rejects(def('dicom.enabled').check('maybe'));
  assert.strictEqual(await def('dicom.aeTitle').check(' MY_PACS '), 'MY_PACS');
  await assert.rejects(def('dicom.aeTitle').check('THIS_AE_TITLE_IS_FAR_TOO_LONG'));
  await assert.rejects(def('dicom.aeTitle').check('A\\B'));
  assert.strictEqual(await def('dicom.port').check('104'), '104');
  await assert.rejects(def('dicom.port').check('0'));
  await assert.rejects(def('dicom.port').check('70000'));
  await assert.rejects(def('dicom.port').check('8042'));
});

test('the C-ECHO client verifies a station and explains a rejection', async () => {
  const { echo } = require('../src/services/dicom-net');
  const known = async (ae) => (ae === 'ME' ? { name: 'me' } : null);
  await withServer(config, async () => 0, async (port) => {
    assert.deepStrictEqual(await echo({ host: '127.0.0.1', port, calledAe: 'DIVPACS', callingAe: 'ME' }), { ok: true, message: 'The station answered the echo.' });
    const wrongCalled = await echo({ host: '127.0.0.1', port, calledAe: 'NOPE', callingAe: 'ME' });
    assert.strictEqual(wrongCalled.ok, false);
    assert.match(wrongCalled.message, /called AE title is not known/);
    const wrongCalling = await echo({ host: '127.0.0.1', port, calledAe: 'DIVPACS', callingAe: 'STRANGER' });
    assert.match(wrongCalling.message, /calling AE title is not known/);
  }, known);
  const refused = await echo({ host: '127.0.0.1', port: 1, calledAe: 'X', callingAe: 'Y', timeoutMs: 2000 });
  assert.strictEqual(refused.ok, false);
});

test('reports echoes, rejections and the association and start time of each store for the communication log', async () => {
  const events = [];
  const stores = [];
  const known = async (ae) => (ae === 'CT01' ? { name: 'CT' } : null);
  await withServer(config, async (m) => (stores.push(m), 0), async (port) => {
    await exchange(port, [associateRq('DIVPACS', 'NOPE', [[1, VERIF, [IMPLICIT]]])], 1);
    await exchange(port, [associateRq('DIVPACS', 'CT01', [[1, VERIF, [IMPLICIT]]]), pdata(1, true, command([[2, uid(VERIF)], [0x100, u16le(0x30)], [0x110, u16le(1)], [0x800, u16le(0x101)]]))], 2);
    const store = pdata(1, true, command([[2, uid(CT)], [0x100, u16le(1)], [0x110, u16le(1)], [0x700, u16le(0)], [0x800, u16le(0)], [0x1000, uid('1.2.3.99')]]));
    await exchange(port, [associateRq('DIVPACS', 'CT01', [[1, CT, [IMPLICIT]]]), store, pdata(1, false, dataset)], 2);
  }, known, (e) => events.push(e));
  assert.deepStrictEqual(events.map((e) => [e.type, e.callingAe]), [['rejected', 'NOPE'], ['echo', 'CT01']]);
  assert.match(events[0].message, /not a known DICOM station/);
  assert.strictEqual(stores.length, 1);
  assert.ok(Number.isInteger(stores[0].associationId));
  assert.ok(Math.abs(Date.now() - stores[0].startedAt) < 5000);
});
