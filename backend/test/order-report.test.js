'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const orders = require('../src/repositories/order.repository');
const service = require('../src/services/order.service');
const { P } = require('../src/services/privilege.service');

const admin = { id: 7, username: 'dr', displayName: 'Dr Who', access: { systemAdmin: true } };
const none = { id: 8, username: 'x', access: { systemAdmin: false, imagingFacilities: {} } };

function stub(results) {
  const saved = [];
  orders.getOrder = async () => ({ id: 5, imagingFacilityId: 1, internalPatientId: 2, accessionNumber: 'A1' });
  orders.listResults = async () => results;
  orders.saveResult = async (id, v, actorId) => {
    saved.push({ id, v, actorId });
    results = [{ id: 99, status: v.status, text: v.text }, ...results];
    return 99;
  };
  return saved;
}

test('a draft is stored as preliminary with the signed-in physician', async () => {
  const saved = stub([]);
  const r = await service.saveResult(admin, 5, { text: '  Normal chest.  ', final: false });
  assert.deepEqual(saved[0], { id: 5, v: { status: 'P', text: 'Normal chest.', physician: 'Dr Who' }, actorId: 7 });
  assert.equal(r.statusName, 'Preliminary');
});

test('signing stores F, and C when a signed report already exists', async () => {
  let saved = stub([]);
  await service.saveResult(admin, 5, { text: 'a', final: true });
  assert.equal(saved[0].v.status, 'F');
  saved = stub([{ id: 1, status: 'F' }]);
  await service.saveResult(admin, 5, { text: 'b', final: true });
  assert.equal(saved[0].v.status, 'C');
});

test('an empty report is rejected and nothing is stored', async () => {
  const saved = stub([]);
  await assert.rejects(() => service.saveResult(admin, 5, { text: '   ' }), (e) => e.status === 400 || e.name === 'ValidationError');
  assert.equal(saved.length, 0);
});

test('a user without the privilege cannot report', async () => {
  const saved = stub([]);
  await assert.rejects(() => service.saveResult(none, 5, { text: 'x' }));
  assert.equal(saved.length, 0);
  assert.equal(P.ORDER_RESULTS_ADD, 'ORDER_RESULTS_ADD');
});

test('migration 045 seeds the privilege, saves results as local-time MANUAL rows and grants execute', () => {
  const sqlText = fs.readFileSync(path.join(__dirname, '../../database/scripts/045_order_result_reporting.sql'), 'utf8');
  assert.match(sqlText, /ORDER_RESULTS_ADD/);
  assert.match(sqlText, /CREATE OR ALTER PROCEDURE dbo\.usp_OrderResults_Save/);
  assert.match(sqlText, /'MANUAL'/);
  assert.match(sqlText, /SYSDATETIMEOFFSET\(\)/);
  assert.ok(!/SYSUTCDATETIME/.test(sqlText));
  assert.match(sqlText, /GRANT EXECUTE ON OBJECT::dbo\.usp_OrderResults_Save TO \[\$\(APP_LOGIN\)\]/);
});

test('migration 046 titles a report by its status', () => {
  const sqlText = fs.readFileSync(path.join(__dirname, '../../database/scripts/046_order_result_title.sql'), 'utf8');
  assert.match(sqlText, /WHEN 'P' THEN N'Preliminary' WHEN 'F' THEN N'Final'/);
  assert.match(sqlText, /SYSDATETIMEOFFSET\(\)/);
  assert.ok(!/SYSUTCDATETIME/.test(sqlText));
});
