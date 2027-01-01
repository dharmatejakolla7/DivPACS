'use strict';

const test = require('node:test');
const assert = require('node:assert');

const facilities = require('../src/repositories/facility.repository');
const service = require('../src/services/dicom-node.service');

facilities.listModalities = async () => [{ code: 'CT', name: 'Computed Tomography' }, { code: 'MR', name: 'Magnetic Resonance' }];

const valid = { name: 'CT room 1', aeTitle: 'CT01', host: '10.0.0.5', port: 104, modality: 'ct', allowReceive: true, allowSend: true };
const fieldsOf = async (body) => service.validate(body).then(() => null, (e) => e.fields);

test('a complete station is accepted and normalised', async () => {
  const v = await service.validate({ ...valid, name: '  CT room 1 ', port: '104' });
  assert.deepStrictEqual(v, { name: 'CT room 1', aeTitle: 'CT01', host: '10.0.0.5', port: 104, modality: 'CT', description: null, allowReceive: true, allowSend: true, isActive: true });
});

test('a receive-only station needs no address', async () => {
  const v = await service.validate({ name: 'Mobile X-ray', aeTitle: 'XR_MOBILE' });
  assert.deepStrictEqual([v.host, v.port, v.allowReceive, v.allowSend], [null, null, true, false]);
});

test('sending needs a host and a port', async () => {
  const f = await fieldsOf({ name: 'PACS', aeTitle: 'ARCHIVE', allowSend: true });
  assert.ok(f.host && f.port);
});

test('AE title rules: 1-16 printable characters, no backslash', async () => {
  for (const bad of ['', 'A'.repeat(17), 'A\\B', 'caf\u00e9']) assert.ok((await fieldsOf({ ...valid, aeTitle: bad })).aeTitle, JSON.stringify(bad));
  assert.strictEqual(await fieldsOf({ ...valid, aeTitle: 'A'.repeat(16) }), null);
});

test('port, modality, name and direction are checked', async () => {
  assert.ok((await fieldsOf({ ...valid, port: 0 })).port);
  assert.ok((await fieldsOf({ ...valid, port: 70000 })).port);
  assert.ok((await fieldsOf({ ...valid, port: 'abc' })).port);
  assert.ok((await fieldsOf({ ...valid, modality: 'ZZ' })).modality);
  assert.ok((await fieldsOf({ ...valid, name: '  ' })).name);
  assert.ok((await fieldsOf({ ...valid, allowReceive: false, allowSend: false })).allowReceive);
  assert.ok((await fieldsOf({ ...valid, host: 'bad host!' })).host);
});
