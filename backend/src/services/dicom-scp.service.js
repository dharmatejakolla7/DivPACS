'use strict';

const config = require('../config');
const logger = require('../utils/logger');
const { sql, getPool } = require('../db/pool');
const nodes = require('./dicom-node.service');
const settings = require('./settings.service');
const dicom = require('./dicom.service');
const commLog = require('./communication-log.service');
const { createServer, STATUS } = require('./dicom-net');

let server = null;
let state = { listening: false, port: null, aeTitle: null, error: null };
let queue = Promise.resolve();
let systemUserId = null;

const isYes = (v) => String(v).toLowerCase() === 'yes';

async function snapshot() {
  const [enabled, aeTitle, port] = await Promise.all(['dicom.enabled', 'dicom.aeTitle', 'dicom.port'].map((k) => settings.get(k)));
  return { enabled: isYes(enabled), aeTitle, port: Number(port) };
}

/** Network stores have no signed-in user; they are recorded against the built-in administrator account. */
async function actorId() {
  if (systemUserId) return systemUserId;
  const pool = await getPool();
  const r = await pool.request().query(`SELECT TOP 1 UserId FROM dbo.Users WHERE Username = N'DIVPACSADMIN';`);
  if (!r.recordset.length) throw new Error('The built-in administrator account was not found.');
  systemUserId = r.recordset[0].UserId;
  return systemUserId;
}

// One communication-log row per study per association; it is updated as each instance arrives.
const running = new Map(); // `${associationId}:${studyUid}` -> { logId, objects, bytes, startedAt }
const MAX_RUNNING = 500;

const common = (m) => ({ direction: 'IN', remoteAe: m.callingAe, remoteAddress: m.remote, localAe: m.calledAe, imagingFacilityId: m.sender?.imagingFacilityId });

async function onStore(m) {
  let meta = null;
  try {
    meta = dicom.readMetadata(m.file);
    const result = await dicom.receive(m.sender.imagingFacilityId, m.file, await actorId(), meta);
    logger.info(`DICOM C-STORE from ${m.sender.name} [${m.callingAe}] (${m.remote}): instance ${m.sopInstanceUid} ${result.status}${result.orderCreated ? ` (order ${result.accession} created)` : result.matched ? '' : ' (not matched to an order)'}${result.patientCreated ? ' (patient registered from the DICOM tags)' : ''}`);
    await logReceived(m, meta, result);
    return STATUS.SUCCESS;
  } catch (err) {
    await commLog.record({
      ...common(m),
      type: 'ERROR',
      operation: 'C-STORE',
      patientId: meta?.patientId,
      patientName: meta?.patientName,
      accession: meta?.accession,
      studyUid: meta?.studyUid,
      objectCount: 1,
      totalBytes: m.file.length,
      durationMs: Date.now() - m.startedAt,
      succeeded: false,
      message: `Instance ${m.sopInstanceUid || '?'} was not stored: ${err.message}`,
    });
    throw err;
  }
}

async function logReceived(m, meta, result) {
  const key = `${m.associationId}:${meta.studyUid}`;
  let run = running.get(key);
  if (!run) {
    if (running.size >= MAX_RUNNING) running.delete(running.keys().next().value);
    run = { logId: null, objects: 0, bytes: 0, startedAt: m.startedAt, duplicates: 0, registered: false, orderCreated: false };
    running.set(key, run);
  }
  run.objects += 1;
  run.bytes += m.file.length;
  if (result.status === 'duplicate') run.duplicates += 1;
  if (result.patientCreated) run.registered = true;
  if (result.orderCreated) run.orderCreated = true;
  const durationMs = Date.now() - run.startedAt;
  const note = [
    run.duplicates ? `${run.duplicates} already stored` : null,
    run.registered ? 'patient registered from the DICOM tags' : null,
    run.orderCreated ? `order ${result.accession} created` : result.matched ? 'matched to an order' : 'not matched to an order',
  ].filter(Boolean).join('; ');
  if (run.logId == null) {
    run.logId = await commLog.record({
      ...common(m),
      type: 'RECEIVE',
      operation: 'C-STORE',
      patientId: meta.patientId,
      patientName: meta.patientName,
      accession: result.accession || meta.accession,
      studyUid: meta.studyUid,
      objectCount: run.objects,
      totalBytes: run.bytes,
      durationMs,
      message: note,
    });
  } else {
    await commLog.progress(run.logId, { objectCount: run.objects, totalBytes: run.bytes, durationMs, message: note });
  }
}

/** Association-level events: echo requests, and the rejected or aborted associations. */
async function onEvent(e) {
  const base = { direction: 'IN', remoteAe: e.callingAe, remoteAddress: e.remote, localAe: e.calledAe, imagingFacilityId: e.sender?.imagingFacilityId, operation: e.type === 'echo' ? 'C-ECHO' : 'ASSOCIATION' };
  if (e.type === 'echo') await commLog.record({ ...base, type: 'REQUEST', message: e.message });
  else await commLog.record({ ...base, type: 'ERROR', succeeded: false, message: e.message });
}

async function stopNow() {
  if (!server) return;
  const s = server;
  server = null;
  await s.close();
  state = { ...state, listening: false };
  logger.info('DICOM receiver stopped');
}

async function startNow() {
  let cfg;
  try {
    cfg = await snapshot();
  } catch (err) {
    state = { listening: false, port: null, aeTitle: null, error: 'Could not read the DICOM receiver settings.' };
    logger.error('DICOM receiver could not read its settings', err);
    return;
  }
  state = { listening: false, port: cfg.port, aeTitle: cfg.aeTitle, error: null };
  if (!cfg.enabled) {
    logger.info('DICOM receiver is disabled (System settings)');
    return;
  }
  const s = createServer({ getConfig: snapshot, authorize: (ae) => nodes.findSender(ae), onEvent, onStore: (m) => onStore(m).catch((err) => {
    logger.warn(`DICOM C-STORE from ${m.callingAe} (${m.remote}) refused: ${err.message}`);
    return STATUS.CANNOT_UNDERSTAND;
  }), log: logger });
  try {
    await s.listen(cfg.port, config.http.host);
    server = s;
    state = { ...state, listening: true };
    logger.info(`DICOM receiver listening on ${config.http.host}:${cfg.port} as AE title "${cfg.aeTitle}"`);
  } catch (err) {
    state = { ...state, error: `Could not listen on port ${cfg.port}: ${err.code || err.message}` };
    logger.error(`DICOM receiver could not listen on port ${cfg.port}`, err);
  }
}

/** Applies the current settings: (re)starts or stops the listener. Calls run one after another. */
function reload() {
  queue = queue.then(async () => {
    await stopNow();
    await startNow();
  });
  return queue;
}

const start = reload;
const stop = () => (queue = queue.then(stopNow));
const status = () => ({ ...state });

module.exports = { start, stop, reload, status };
