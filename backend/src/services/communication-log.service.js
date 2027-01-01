'use strict';

const repo = require('../repositories/communication-log.repository');
const logger = require('../utils/logger');
const { HttpError } = require('../utils/http-errors');

/** Writing the log must never break the transfer it describes. */
async function record(entry) {
  try {
    return await repo.add(entry);
  } catch (err) {
    logger.error('Could not write the DICOM communication log', err);
    return null;
  }
}

async function progress(id, totals) {
  if (id == null) return;
  try {
    await repo.updateProgress(id, totals);
  } catch (err) {
    logger.error('Could not update the DICOM communication log', err);
  }
}

async function list(query) {
  const type = String(query.type || '').toUpperCase();
  if (!repo.TYPES.includes(type)) throw new HttpError(400, 'BAD_REQUEST', 'Choose Transmit, Receive, Request or Error logs.');
  const q = String(query.q || '').trim().slice(0, 100);
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(query.offset, 10) || 0, 0);
  return { ...(await repo.list(type, { q, limit, offset })), limit, offset };
}

module.exports = { record, progress, list };
