'use strict';

const nodes = require('../repositories/dicom-node.repository');
const facilities = require('../repositories/facility.repository');
const settings = require('./settings.service');
const commLog = require('./communication-log.service');
const dicomNet = require('./dicom-net');
const { HttpError, ValidationError, ConflictError } = require('../utils/http-errors');

const AE_TITLE = /^[\x20-\x7e]{1,16}$/;
const HOST = /^[A-Za-z0-9._:-]{1,255}$/;

const text = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : null);
const flag = (v, fallback) => (v === undefined ? fallback : v === true || v === false ? v : null);

/** Validates a station form. Returns the clean values, or throws a ValidationError with one message per field. */
async function validate(body) {
  const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const errors = {};
  const v = {};

  v.name = text(src.name);
  if (!v.name) errors.name = 'Station name is required.';
  else if (v.name.length > 100) errors.name = 'Station name can be at most 100 characters.';

  v.aeTitle = text(src.aeTitle);
  if (!v.aeTitle) errors.aeTitle = 'AE title is required.';
  else if (!AE_TITLE.test(v.aeTitle) || v.aeTitle.includes('\\') || v.aeTitle !== v.aeTitle.trim())
    errors.aeTitle = 'Use 1 to 16 printable characters, without a backslash.';

  v.allowReceive = flag(src.allowReceive, true);
  v.allowSend = flag(src.allowSend, false);
  v.isActive = flag(src.isActive, true);
  if (v.allowReceive === null || v.allowSend === null || v.isActive === null) errors.allowReceive = 'Invalid option.';
  else if (!v.allowReceive && !v.allowSend) errors.allowReceive = 'Allow at least one direction: receive from the station, send to the station, or both.';

  const host = text(src.host);
  v.host = host || null;
  if (host && !HOST.test(host)) errors.host = 'Enter a host name or IP address.';

  const rawPort = src.port === '' || src.port == null ? null : Number(src.port);
  v.port = rawPort;
  if (rawPort !== null && !(Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535)) errors.port = 'Port must be a whole number from 1 to 65535.';

  if (v.allowSend === true) {
    if (!v.host && !errors.host) errors.host = 'Host name or IP address is required to send images to this station.';
    if (v.port === null) errors.port = 'Port is required to send images to this station.';
  }

  const modality = text(src.modality);
  v.modality = modality ? modality.toUpperCase() : null;
  if (v.modality && !(await facilities.listModalities()).some((m) => m.code === v.modality)) errors.modality = 'Choose a modality from the list.';

  const description = text(src.description);
  v.description = description || null;
  if (description && description.length > 500) errors.description = 'Description can be at most 500 characters.';

  if (Object.keys(errors).length) throw new ValidationError(errors);
  return v;
}

function translateSqlError(err) {
  const number = err.number ?? err.originalError?.info?.number;
  const message = String(err.message || '');
  if (number === 2627 || number === 2601) {
    if (message.includes('UX_DicomNodes_AeTitle')) return new ConflictError({ aeTitle: 'Another DICOM station already uses this AE title.' });
    if (message.includes('UX_DicomNodes_Location_NodeName')) return new ConflictError({ name: 'This location already has a station with this name.' });
  }
  return err;
}

async function locationOf(locationId) {
  const location = await facilities.getFacility(locationId);
  if (!location) throw new HttpError(404, 'NOT_FOUND', 'Location not found.');
  return location;
}

async function getNode(id) {
  const node = await nodes.get(id);
  if (!node) throw new HttpError(404, 'NOT_FOUND', 'DICOM station not found.');
  return node;
}

const list = (locationId) => nodes.listByLocation(locationId);

async function create(locationId, body, actor) {
  await locationOf(locationId);
  const v = await validate(body);
  try {
    return await getNode(await nodes.create(locationId, v, actor.id));
  } catch (err) {
    throw translateSqlError(err);
  }
}

async function update(id, body, actor) {
  await getNode(id);
  const v = await validate(body);
  try {
    await nodes.update(id, v, actor.id);
  } catch (err) {
    throw translateSqlError(err);
  }
  return getNode(id);
}

async function remove(id) {
  await getNode(id);
  await nodes.remove(id);
}

/**
 * Tests a station's address with a C-ECHO, before or after it is saved. When the values are those of the saved station
 * `id`, the outcome is recorded on it.
 */
async function test(locationId, body) {
  await locationOf(locationId);
  const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const errors = {};
  const host = text(src.host);
  const port = src.port === '' || src.port == null ? null : Number(src.port);
  const aeTitle = text(src.aeTitle);
  if (!host || !HOST.test(host)) errors.host = 'Enter the host name or IP address to test.';
  if (!(Number.isInteger(port) && port >= 1 && port <= 65535)) errors.port = 'Enter a port from 1 to 65535.';
  if (!aeTitle || !AE_TITLE.test(aeTitle) || aeTitle.includes('\\')) errors.aeTitle = 'Enter the station\'s AE title (up to 16 characters).';
  if (Object.keys(errors).length) throw new ValidationError(errors);

  const callingAe = await settings.get('dicom.aeTitle');
  const started = Date.now();
  const result = await dicomNet.echo({ host, port, calledAe: aeTitle, callingAe });
  await commLog.record({
    type: result.ok ? 'REQUEST' : 'ERROR',
    direction: 'OUT',
    operation: 'C-ECHO',
    remoteAe: aeTitle,
    remoteAddress: `${host}:${port}`,
    localAe: callingAe,
    durationMs: Date.now() - started,
    succeeded: result.ok,
    message: `Test connection: ${result.message}`,
  });
  const saved = Number.isInteger(Number(src.id)) ? await nodes.get(Number(src.id)) : null;
  if (saved && saved.locationId === locationId && saved.host === host && saved.port === port && saved.aeTitle === aeTitle) {
    await nodes.saveVerification(saved.id, result.ok, result.message);
  }
  return result;
}

/** For the receiver: the station that may send under this AE title, or null. */
const findSender = (aeTitle) => nodes.findSender(aeTitle);

module.exports = { validate, list, create, update, remove, test, findSender, locationOf, getNode };
