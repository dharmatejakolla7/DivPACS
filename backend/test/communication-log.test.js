'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const dicom = require('../src/services/dicom.service');
const commLog = require('../src/services/communication-log.service');
const repo = require('../src/repositories/communication-log.repository');

test('an unknown patient is registered from the DICOM name, sex and birth date', () => {
  assert.deepStrictEqual(dicom.patientFromMetadata({ patientName: 'Doe^Jane^Q^Dr^Jr', patientSex: 'F', patientBirthDate: '19800229' }), {
    lastName: 'Doe',
    firstName: 'Jane',
    middleName: 'Q',
    prefix: 'Dr',
    suffix: 'Jr',
    sex: 'Female',
    dateOfBirth: '1980-02-29',
  });
});

test('missing or impossible patient tags fall back to values the Patients table accepts', () => {
  const p = dicom.patientFromMetadata({ patientName: null, patientSex: 'X', patientBirthDate: '18990101' });
  assert.strictEqual(p.lastName, 'UNKNOWN');
  assert.strictEqual(p.firstName, 'UNKNOWN');
  assert.strictEqual(p.sex, 'Unknown');
  assert.strictEqual('dateOfBirth' in p, false);
  assert.strictEqual('dateOfBirth' in dicom.patientFromMetadata({ patientName: 'A^B', patientBirthDate: '20300101' }), false);
  assert.strictEqual('dateOfBirth' in dicom.patientFromMetadata({ patientName: 'A^B', patientBirthDate: '20230231' }), false);
  assert.strictEqual(dicom.patientFromMetadata({ patientName: 'Single' }).firstName, 'UNKNOWN');
  assert.strictEqual(dicom.patientFromMetadata({ patientName: 'Roe^Rita=ideographic^x' }).firstName, 'Rita');
});

test('the log list only accepts the four log types', async () => {
  assert.deepStrictEqual(repo.TYPES, ['TRANSMIT', 'RECEIVE', 'REQUEST', 'ERROR']);
  await assert.rejects(() => commLog.list({ type: 'everything' }), (err) => err.status === 400);
  await assert.rejects(() => commLog.list({}), (err) => err.status === 400);
});

test('migration 044 creates the log table, is idempotent and stamps local time', () => {
  const sqlText = fs.readFileSync(path.join(__dirname, '../../database/scripts/044_dicom_communication_log.sql'), 'utf8');
  assert.match(sqlText, /IF OBJECT_ID\(N'dbo\.DicomCommunicationLog', N'U'\) IS NULL/);
  assert.match(sqlText, /SYSDATETIMEOFFSET\(\)/);
  assert.ok(!/SYSUTCDATETIME/.test(sqlText));
  for (const type of repo.TYPES) assert.ok(sqlText.includes(`'${type}'`), type);
  assert.match(sqlText, /GRANT SELECT, INSERT, UPDATE, DELETE ON dbo\.DicomCommunicationLog TO \[\$\(APP_LOGIN\)\]/);
});
