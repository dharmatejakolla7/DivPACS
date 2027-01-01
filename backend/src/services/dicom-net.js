'use strict';

/**
 * A minimal DICOM network server (PS3.8 upper layer + PS3.7 messages): accepts associations, answers C-ECHO and
 * receives C-STORE. It knows nothing about the database; the caller supplies `getConfig` and `onStore`.
 */

const net = require('net');

const VERIFICATION = '1.2.840.10008.1.1';
const STORAGE_PREFIX = '1.2.840.10008.5.1.4.1.1.';
const APPLICATION_CONTEXT = '1.2.840.10008.3.1.1.1';
const IMPLICIT_LE = '1.2.840.10008.1.2';
const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const IMPLEMENTATION_CLASS_UID = '2.25.274896512384675291837465019283746';
const IMPLEMENTATION_VERSION = 'DIVPACS_1';

const PDU = { ASSOCIATE_RQ: 1, ASSOCIATE_AC: 2, ASSOCIATE_RJ: 3, DATA: 4, RELEASE_RQ: 5, RELEASE_RP: 6, ABORT: 7 };
const COMMAND = { STORE_RQ: 0x0001, STORE_RSP: 0x8001, ECHO_RQ: 0x0030, ECHO_RSP: 0x8030 };
const STATUS = { SUCCESS: 0x0000, PROCESSING_FAILURE: 0x0110, OUT_OF_RESOURCES: 0xa700, CANNOT_UNDERSTAND: 0xc000 };

const MAX_PDU = 1024 * 1024;
const MAX_DATASET_BYTES = 512 * 1024 * 1024;
const MAX_ASSOCIATIONS = 20;
const IDLE_MS = 5 * 60 * 1000;

const uidText = (b) => b.toString('latin1').replace(/[\0 ]+$/, '');
const pad16 = (s) => Buffer.from(String(s).padEnd(16, ' ').slice(0, 16), 'latin1');

/* ---------- PDU framing ---------- */

/** Reads one PDU off the front of `buf`. Returns { type, body, rest } or null when it is not complete yet. */
function readPdu(buf) {
  if (buf.length < 6) return null;
  const length = buf.readUInt32BE(2);
  if (length > MAX_DATASET_BYTES + 1024) throw new Error('PDU too large');
  if (buf.length < 6 + length) return null;
  return { type: buf[0], body: buf.subarray(6, 6 + length), rest: buf.subarray(6 + length) };
}

function pdu(type, body) {
  const h = Buffer.alloc(6);
  h[0] = type;
  h.writeUInt32BE(body.length, 2);
  return Buffer.concat([h, body]);
}

function item(type, body) {
  const h = Buffer.alloc(4);
  h[0] = type;
  h.writeUInt16BE(body.length, 2);
  return Buffer.concat([h, body]);
}

/* ---------- Association ---------- */

function parseAssociateRq(b) {
  if (b.length < 68) throw new Error('A-ASSOCIATE-RQ is too short');
  const rq = {
    calledAe: b.toString('latin1', 4, 20).trim(),
    callingAe: b.toString('latin1', 20, 36).trim(),
    applicationContext: null,
    contexts: [],
    maxPdu: 16384,
  };
  let off = 68;
  while (off + 4 <= b.length) {
    const type = b[off];
    const len = b.readUInt16BE(off + 2);
    if (off + 4 + len > b.length) throw new Error('A-ASSOCIATE-RQ item overruns the PDU');
    const body = b.subarray(off + 4, off + 4 + len);
    off += 4 + len;
    if (type === 0x10) rq.applicationContext = uidText(body);
    else if (type === 0x20) rq.contexts.push(parseContext(body));
    else if (type === 0x50) rq.maxPdu = parseMaxLength(body) ?? rq.maxPdu;
  }
  return rq;
}

function subItems(b, from) {
  const out = [];
  let off = from;
  while (off + 4 <= b.length) {
    const len = b.readUInt16BE(off + 2);
    if (off + 4 + len > b.length) throw new Error('Item overruns its parent');
    out.push({ type: b[off], body: b.subarray(off + 4, off + 4 + len) });
    off += 4 + len;
  }
  return out;
}

function parseContext(b) {
  const ctx = { id: b[0], abstractSyntax: null, transferSyntaxes: [] };
  for (const s of subItems(b, 4)) {
    if (s.type === 0x30) ctx.abstractSyntax = uidText(s.body);
    else if (s.type === 0x40) ctx.transferSyntaxes.push(uidText(s.body));
  }
  return ctx;
}

function parseMaxLength(b) {
  for (const s of subItems(b, 0)) if (s.type === 0x51 && s.body.length === 4) return s.body.readUInt32BE(0);
  return null;
}

function associateAc(rq, results) {
  const fixed = Buffer.alloc(68);
  fixed.writeUInt16BE(1, 0);
  pad16(rq.calledAe).copy(fixed, 4);
  pad16(rq.callingAe).copy(fixed, 20);
  const items = [item(0x10, Buffer.from(APPLICATION_CONTEXT, 'ascii'))];
  for (const r of results) {
    items.push(item(0x21, Buffer.concat([Buffer.from([r.id, 0, r.result, 0]), item(0x40, Buffer.from(r.transferSyntax, 'ascii'))])));
  }
  const max = Buffer.alloc(4);
  max.writeUInt32BE(MAX_PDU);
  items.push(item(0x50, Buffer.concat([item(0x51, max), item(0x52, Buffer.from(IMPLEMENTATION_CLASS_UID, 'ascii')), item(0x55, Buffer.from(IMPLEMENTATION_VERSION, 'ascii'))])));
  return pdu(PDU.ASSOCIATE_AC, Buffer.concat([fixed, ...items]));
}

/** reason: 1 no reason, 3 calling AE not recognised, 7 called AE not recognised (all service-user, permanent). */
const associateRj = (reason) => pdu(PDU.ASSOCIATE_RJ, Buffer.from([0, 1, 1, reason]));
const abortPdu = () => pdu(PDU.ABORT, Buffer.from([0, 0, 0, 0]));

/** Picks what to accept for each offered presentation context: 0 accepted, 3 abstract syntax not supported. */
function negotiate(contexts) {
  return contexts.map((c) => {
    const supported = c.abstractSyntax === VERIFICATION || (c.abstractSyntax || '').startsWith(STORAGE_PREFIX);
    if (!supported || !c.transferSyntaxes.length) return { id: c.id, result: 3, transferSyntax: IMPLICIT_LE, abstractSyntax: c.abstractSyntax };
    const ts = [EXPLICIT_LE, IMPLICIT_LE].find((t) => c.transferSyntaxes.includes(t)) || c.transferSyntaxes[0];
    return { id: c.id, result: 0, transferSyntax: ts, abstractSyntax: c.abstractSyntax };
  });
}

/* ---------- Command sets (implicit VR little endian) ---------- */

function cmdElement(elem, value) {
  const h = Buffer.alloc(8);
  h.writeUInt16LE(0, 0);
  h.writeUInt16LE(elem, 2);
  h.writeUInt32LE(value.length, 4);
  return Buffer.concat([h, value]);
}
const us = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const ui = (s) => {
  const b = Buffer.from(s, 'ascii');
  return b.length % 2 ? Buffer.concat([b, Buffer.from([0])]) : b;
};

function encodeCommand({ commandField, messageIdResponded, sopClassUid, sopInstanceUid, status }) {
  const parts = [];
  if (sopClassUid) parts.push(cmdElement(0x0002, ui(sopClassUid)));
  parts.push(cmdElement(0x0100, us(commandField)));
  parts.push(cmdElement(0x0120, us(messageIdResponded)));
  parts.push(cmdElement(0x0800, us(0x0101)));
  parts.push(cmdElement(0x0900, us(status)));
  if (sopInstanceUid) parts.push(cmdElement(0x1000, ui(sopInstanceUid)));
  const rest = Buffer.concat(parts);
  const groupLength = Buffer.alloc(4);
  groupLength.writeUInt32LE(rest.length);
  return Buffer.concat([cmdElement(0x0000, groupLength), rest]);
}

/** Returns { [elementNumber]: Buffer } for group 0000. */
function decodeCommand(b) {
  const out = {};
  let off = 0;
  while (off + 8 <= b.length) {
    const group = b.readUInt16LE(off);
    const elem = b.readUInt16LE(off + 2);
    const len = b.readUInt32LE(off + 4);
    if (off + 8 + len > b.length) throw new Error('Command element overruns the command set');
    if (group === 0) out[elem] = b.subarray(off + 8, off + 8 + len);
    off += 8 + len;
  }
  return out;
}

function dataPdu(contextId, command, body) {
  const pdv = Buffer.alloc(6);
  pdv.writeUInt32BE(body.length + 2, 0);
  pdv[4] = contextId;
  pdv[5] = (command ? 1 : 0) | 2;
  return pdu(PDU.DATA, Buffer.concat([pdv, body]));
}

function* pdvs(body) {
  let off = 0;
  while (off + 6 <= body.length) {
    const len = body.readUInt32BE(off);
    if (len < 2 || off + 4 + len > body.length) throw new Error('Malformed PDV');
    yield { contextId: body[off + 4], header: body[off + 5], data: body.subarray(off + 6, off + 4 + len) };
    off += 4 + len;
  }
}

/* ---------- DICOM Part 10 file ---------- */

function metaElement(elem, vr, value) {
  let v = Buffer.isBuffer(value) ? value : Buffer.from(value, 'latin1');
  if (v.length % 2) v = Buffer.concat([v, Buffer.from(vr === 'UI' ? [0] : [0x20])]);
  const long = vr === 'OB';
  const h = Buffer.alloc(long ? 12 : 8);
  h.writeUInt16LE(2, 0);
  h.writeUInt16LE(elem, 2);
  h.write(vr, 4, 'latin1');
  if (long) h.writeUInt32LE(v.length, 8);
  else h.writeUInt16LE(v.length, 6);
  return Buffer.concat([h, v]);
}

/** Wraps a received data set in a Part 10 file: preamble, "DICM" and the file meta information. */
function toPart10({ sopClassUid, sopInstanceUid, transferSyntax, dataset }) {
  const meta = Buffer.concat([
    metaElement(0x0001, 'OB', Buffer.from([0, 1])),
    metaElement(0x0002, 'UI', sopClassUid),
    metaElement(0x0003, 'UI', sopInstanceUid),
    metaElement(0x0010, 'UI', transferSyntax),
    metaElement(0x0012, 'UI', IMPLEMENTATION_CLASS_UID),
    metaElement(0x0013, 'SH', IMPLEMENTATION_VERSION),
  ]);
  const groupLength = Buffer.alloc(4);
  groupLength.writeUInt32LE(meta.length);
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), metaElement(0x0000, 'UL', groupLength), meta, dataset]);
}

/* ---------- Server ---------- */

/**
 * getConfig(): Promise<{ enabled, aeTitle }>  (read once per association)
 * authorize(callingAe, remoteAddress): Promise<object|null>  the known sender, or null to reject the association
 * onStore({ callingAe, calledAe, remote, sender, sopClassUid, sopInstanceUid, transferSyntax, file }): Promise<number> -> DICOM status
 * onEvent({ type: 'rejected' | 'echo' | 'aborted', callingAe, calledAe, remote, sender?, message }): optional, for the communication log
 * onStore also receives associationId and startedAt (ms) so the caller can tell which association an instance came in on.
 * log: { info, warn, error }
 */
function createServer({ getConfig, authorize, onStore, onEvent = () => {}, log }) {
  const sockets = new Set();
  let associations = 0;
  const emit = (e) => {
    try {
      Promise.resolve(onEvent(e)).catch(() => {});
    } catch {
      /* logging must never break the association */
    }
  };
  const server = net.createServer((socket) => handle(socket));

  function handle(socket) {
    if (sockets.size >= MAX_ASSOCIATIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const remote = `${socket.remoteAddress}:${socket.remotePort}`;
    let buf = Buffer.alloc(0);
    let assoc = null;
    let command = [];
    let current = null; // the C-STORE waiting for its data set
    let dataset = [];
    let datasetBytes = 0;
    let chain = Promise.resolve();

    const send = (b) => socket.writable && socket.write(b);
    const abort = (why) => {
      if (why) {
        log.warn(`DICOM association from ${remote} aborted: ${why}`);
        emit({ type: 'aborted', callingAe: assoc?.rq.callingAe ?? null, calledAe: assoc?.rq.calledAe ?? null, remote, message: `Association aborted: ${why}` });
      }
      if (socket.writable) socket.end(abortPdu());
      else socket.destroy();
    };

    socket.setTimeout(IDLE_MS, () => abort('idle timeout'));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      try {
        for (let p = readPdu(buf); p; p = readPdu(buf)) {
          buf = p.rest;
          chain = chain.then(() => onPdu(p)).catch((err) => abort(err.message));
        }
      } catch (err) {
        abort(err.message);
      }
    });

    async function onPdu({ type, body }) {
      if (type === PDU.ASSOCIATE_RQ && !assoc) return onAssociate(body);
      if (!assoc) return abort('data before association');
      if (type === PDU.DATA) return onData(body);
      if (type === PDU.RELEASE_RQ) {
        send(pdu(PDU.RELEASE_RP, Buffer.alloc(4)));
        return socket.end();
      }
      if (type === PDU.ABORT) return socket.destroy();
      return abort(`unexpected PDU type ${type}`);
    }

    async function onAssociate(body) {
      const rq = parseAssociateRq(body);
      const cfg = await getConfig();
      const reject = (reason, message) => {
        log.warn(`DICOM association from ${remote} rejected: ${message}`);
        emit({ type: 'rejected', callingAe: rq.callingAe, calledAe: rq.calledAe, remote, message: `Association rejected: ${message}` });
        send(associateRj(reason));
        return socket.end();
      };
      if (!cfg.enabled || rq.applicationContext !== APPLICATION_CONTEXT) return reject(1, 'receiver disabled or unsupported application context');
      if (rq.calledAe.toUpperCase() !== cfg.aeTitle.toUpperCase()) return reject(7, `called AE title "${rq.calledAe}" is not "${cfg.aeTitle}"`);
      const sender = await authorize(rq.callingAe, socket.remoteAddress);
      if (!sender) return reject(3, `calling AE title "${rq.callingAe}" is not a known DICOM station that may send`);
      const results = negotiate(rq.contexts);
      if (!results.some((r) => r.result === 0)) return reject(1, 'no supported SOP class offered');
      assoc = { id: ++associations, rq, sender, contexts: new Map(results.filter((r) => r.result === 0).map((r) => [r.id, r])) };
      log.info(`DICOM association accepted: ${rq.callingAe} -> ${rq.calledAe} from ${remote}`);
      send(associateAc(rq, results));
    }

    async function onData(body) {
      for (const v of pdvs(body)) {
        const ctx = assoc.contexts.get(v.contextId);
        if (!ctx) return abort(`data for unaccepted presentation context ${v.contextId}`);
        const isCommand = v.header & 1;
        const last = v.header & 2;
        if (isCommand) {
          command.push(v.data);
          if (last) {
            const cmd = decodeCommand(Buffer.concat(command));
            command = [];
            await onCommand(v.contextId, ctx, cmd);
          }
        } else {
          if (!current) return abort('data set without a C-STORE command');
          datasetBytes += v.data.length;
          if (datasetBytes > MAX_DATASET_BYTES) return abort('data set too large');
          dataset.push(v.data);
          if (last) await finishStore(v.contextId);
        }
      }
    }

    async function onCommand(contextId, ctx, cmd) {
      const field = cmd[0x0100]?.readUInt16LE(0);
      const messageId = cmd[0x0110]?.readUInt16LE(0) ?? 0;
      if (field === COMMAND.ECHO_RQ) {
        log.info(`DICOM C-ECHO from ${assoc.rq.callingAe} (${remote})`);
        emit({ type: 'echo', callingAe: assoc.rq.callingAe, calledAe: assoc.rq.calledAe, remote, sender: assoc.sender, message: 'C-ECHO verification answered' });
        return send(dataPdu(contextId, true, encodeCommand({ commandField: COMMAND.ECHO_RSP, messageIdResponded: messageId, sopClassUid: VERIFICATION, status: STATUS.SUCCESS })));
      }
      if (field === COMMAND.STORE_RQ) {
        current = {
          messageId,
          sopClassUid: cmd[0x0002] ? uidText(cmd[0x0002]) : ctx.abstractSyntax,
          sopInstanceUid: cmd[0x1000] ? uidText(cmd[0x1000]) : '',
          transferSyntax: ctx.transferSyntax,
          startedAt: Date.now(),
        };
        dataset = [];
        datasetBytes = 0;
        if (cmd[0x0800]?.readUInt16LE(0) === 0x0101) return finishStore(contextId, true);
        return undefined;
      }
      return abort(`unsupported DIMSE command 0x${(field ?? 0).toString(16)}`);
    }

    async function finishStore(contextId, noData) {
      const c = current;
      current = null;
      let status = STATUS.CANNOT_UNDERSTAND;
      if (!noData && c.sopInstanceUid) {
        try {
          const file = toPart10({ ...c, dataset: Buffer.concat(dataset) });
          status = await onStore({ callingAe: assoc.rq.callingAe, calledAe: assoc.rq.calledAe, remote, sender: assoc.sender, associationId: assoc.id, ...c, file });
        } catch (err) {
          log.error(`DICOM C-STORE from ${assoc.rq.callingAe} (${remote}) failed`, err);
          status = STATUS.PROCESSING_FAILURE;
        }
      }
      dataset = [];
      send(dataPdu(contextId, true, encodeCommand({ commandField: COMMAND.STORE_RSP, messageIdResponded: c.messageId, sopClassUid: c.sopClassUid, sopInstanceUid: c.sopInstanceUid, status })));
    }
  }

  return {
    /** Resolves once listening; rejects if the port cannot be bound. */
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
    },
    address: () => server.address(),
    close() {
      return new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      });
    },
  };
}

/* ---------- Client: C-ECHO (connectivity test) ---------- */

const echoRqCommand = (messageId) => {
  const rest = Buffer.concat([cmdElement(0x0002, ui(VERIFICATION)), cmdElement(0x0100, us(COMMAND.ECHO_RQ)), cmdElement(0x0110, us(messageId)), cmdElement(0x0800, us(0x0101))]);
  const groupLength = Buffer.alloc(4);
  groupLength.writeUInt32LE(rest.length);
  return Buffer.concat([cmdElement(0x0000, groupLength), rest]);
};

const REJECT_REASONS = { 3: 'the calling AE title is not known to that station', 7: 'the called AE title is not known to that station', 1: 'no reason given' };

function associateRqPdu(calledAe, callingAe) {
  const fixed = Buffer.alloc(68);
  fixed.writeUInt16BE(1, 0);
  pad16(calledAe).copy(fixed, 4);
  pad16(callingAe).copy(fixed, 20);
  const max = Buffer.alloc(4);
  max.writeUInt32BE(MAX_PDU);
  const context = item(0x20, Buffer.concat([Buffer.from([1, 0, 0, 0]), item(0x30, Buffer.from(VERIFICATION, 'ascii')), item(0x40, Buffer.from(IMPLICIT_LE, 'ascii'))]));
  const user = item(0x50, Buffer.concat([item(0x51, max), item(0x52, Buffer.from(IMPLEMENTATION_CLASS_UID, 'ascii')), item(0x55, Buffer.from(IMPLEMENTATION_VERSION, 'ascii'))]));
  return pdu(PDU.ASSOCIATE_RQ, Buffer.concat([fixed, item(0x10, Buffer.from(APPLICATION_CONTEXT, 'ascii')), context, user]));
}

/** Sends a C-ECHO to another DICOM application. Always resolves to { ok, message }. */
function echo({ host, port, calledAe, callingAe, timeoutMs = 8000 }) {
  return new Promise((resolve) => {
    let done = false;
    let buf = Buffer.alloc(0);
    let step = 'association';
    const socket = net.connect({ host, port });
    const finish = (ok, message) => {
      if (done) return;
      done = true;
      socket.destroySoon();
      resolve({ ok, message });
    };
    socket.setTimeout(timeoutMs, () => finish(false, `No answer from ${host}:${port} within ${Math.round(timeoutMs / 1000)} seconds.`));
    socket.on('error', (err) => finish(false, err.code === 'ECONNREFUSED' ? `${host}:${port} refused the connection.` : err.code === 'ENOTFOUND' ? `Host "${host}" was not found.` : `Connection failed: ${err.code || err.message}`));
    socket.on('close', () => finish(false, `The station closed the connection during the ${step}.`));
    socket.on('connect', () => socket.write(associateRqPdu(calledAe, callingAe)));
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      try {
        for (let p = readPdu(buf); p; p = readPdu(buf)) {
          buf = p.rest;
          if (p.type === PDU.ASSOCIATE_RJ) return finish(false, `The station rejected the association: ${REJECT_REASONS[p.body[3]] || `reason ${p.body[3]}`}.`);
          if (p.type === PDU.ABORT) return finish(false, 'The station aborted the association.');
          if (p.type === PDU.ASSOCIATE_AC) {
            const accepted = [...subItems(p.body, 68)].some((i) => i.type === 0x21 && i.body[2] === 0);
            if (!accepted) return finish(false, 'The station did not accept the verification service.');
            step = 'echo';
            socket.write(dataPdu(1, true, echoRqCommand(1)));
          } else if (p.type === PDU.DATA) {
            for (const v of pdvs(p.body)) {
              const st = decodeCommand(v.data)[0x0900];
              if (!st) continue;
              const code = st.readUInt16LE(0);
              step = 'release';
              socket.write(pdu(PDU.RELEASE_RQ, Buffer.alloc(4)));
              if (code !== 0) return finish(false, `The station answered the echo with status 0x${code.toString(16)}.`);
              return finish(true, 'The station answered the echo.');
            }
          }
        }
      } catch (err) {
        finish(false, `Unreadable answer from the station: ${err.message}`);
      }
    });
  });
}

module.exports = {
  echo, createServer, readPdu, parseAssociateRq, associateAc, associateRj, negotiate, encodeCommand, decodeCommand, dataPdu, pdvs, toPart10,
  VERIFICATION, IMPLICIT_LE, EXPLICIT_LE, PDU, COMMAND, STATUS,
};
