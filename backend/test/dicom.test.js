'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { readMetadata, dicomDateTime } = require('../src/services/dicom.service');

function el(group, elem, vr, val) {
  let v = Buffer.isBuffer(val) ? val : Buffer.from(String(val), 'latin1');
  if (v.length % 2) v = Buffer.concat([v, Buffer.from(vr === 'UI' ? '\0' : ' ')]);
  const h = Buffer.alloc(8);
  h.writeUInt16LE(group, 0);
  h.writeUInt16LE(elem, 2);
  h.write(vr, 4, 'latin1');
  h.writeUInt16LE(v.length, 6);
  return Buffer.concat([h, v]);
}

function makeDicom({ study = '1.2.3.4', series = '1.2.3.5', sop = '1.2.3.6' } = {}) {
  const syntax = el(2, 0x10, 'UI', '1.2.840.10008.1.2.1');
  const groupLength = Buffer.alloc(4);
  groupLength.writeUInt32LE(syntax.length);
  const body = Buffer.concat([
    el(8, 0x18, 'UI', sop), el(8, 0x20, 'DA', '20260105'), el(8, 0x30, 'TM', '101500'),
    el(8, 0x50, 'SH', 'ACC1'), el(8, 0x60, 'CS', 'CT'), el(0x10, 0x10, 'PN', 'Doe^Jane'),
    el(0x20, 0xd, 'UI', study), el(0x20, 0xe, 'UI', series), el(0x20, 0x13, 'IS', '3'),
  ]);
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), el(2, 0, 'UL', groupLength), syntax, body]);
}

test('dicomDateTime joins a DICOM date and time, padding a short time', () => {
  assert.strictEqual(dicomDateTime('20260105', '101500'), '2026-01-05T10:15:00');
  assert.strictEqual(dicomDateTime('20260105', '1015'), '2026-01-05T10:15:00');
  assert.strictEqual(dicomDateTime('20260105', ''), '2026-01-05T00:00:00');
});

test('dicomDateTime returns null for a missing or malformed date', () => {
  assert.strictEqual(dicomDateTime('', '101500'), null);
  assert.strictEqual(dicomDateTime('2026-01-05', '101500'), null);
});

test('readMetadata reads the identifying fields of a DICOM file', () => {
  const m = readMetadata(makeDicom());
  assert.strictEqual(m.studyUid, '1.2.3.4');
  assert.strictEqual(m.seriesUid, '1.2.3.5');
  assert.strictEqual(m.sopUid, '1.2.3.6');
  assert.strictEqual(m.accession, 'ACC1');
  assert.strictEqual(m.modality, 'CT');
  assert.strictEqual(m.patientName, 'Doe^Jane');
  assert.strictEqual(m.instanceNumber, 3);
  assert.strictEqual(m.studyDateTime, '2026-01-05T10:15:00');
});

test('readMetadata rejects a file that is not DICOM', () => {
  assert.throws(() => readMetadata(Buffer.from('hello world')), (e) => e.status === 400 && e.code === 'NOT_DICOM');
});

test('readMetadata rejects a DICOM file without a usable study UID', () => {
  assert.throws(() => readMetadata(makeDicom({ study: 'not a uid' })), (e) => e.code === 'NOT_DICOM');
});
