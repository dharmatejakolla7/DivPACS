'use strict';

const express = require('express');
const dicom = require('../services/dicom.service');
const { P } = require('../services/privilege.service');
const { requireAuth, requirePrivilege } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');
const { HttpError } = require('../utils/http-errors');

const router = express.Router();
router.use(requireAuth);

const idOf = (value) => {
  if (!/^\d{1,15}$/.test(value) || Number(value) < 1) throw new HttpError(400, 'BAD_REQUEST', 'Invalid id.');
  return Number(value);
};

router.get(
  '/imaging-facilities',
  requirePrivilege(P.IMAGES_VIEW, P.IMAGES_UPLOAD),
  asyncHandler(async (req, res) => {
    res.json({ imagingFacilities: await dicom.imagingFacilitiesFor(req.user, req.query.for === 'upload' ? P.IMAGES_UPLOAD : P.IMAGES_VIEW) });
  })
);

router.get(
  '/',
  requirePrivilege(P.IMAGES_VIEW),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await dicom.list(req.user, req.query));
  })
);

// Body: one raw DICOM file. Query: imagingFacilityId.
router.post(
  '/upload',
  requirePrivilege(P.IMAGES_UPLOAD),
  express.raw({ type: () => true, limit: '1gb' }),
  asyncHandler(async (req, res) => {
    const imagingFacilityId = idOf(String(req.query.imagingFacilityId || ''));
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'BAD_REQUEST', 'Send the DICOM file as the request body.');
    const result = await dicom.ingest(req.user, imagingFacilityId, req.body);
    res.status(201).json(result);
  })
);

router.get(
  '/instances/:id/file',
  requirePrivilege(P.IMAGES_VIEW),
  asyncHandler(async (req, res) => {
    const file = await dicom.instanceFile(req.user, idOf(req.params.id));
    res.set('Content-Type', 'application/dicom');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, max-age=3600');
    res.sendFile(file, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: { code: 'NOT_FOUND', message: 'The image file is missing from storage.' } });
    });
  })
);

router.get(
  '/:id',
  requirePrivilege(P.IMAGES_VIEW),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await dicom.get(req.user, idOf(req.params.id)));
  })
);

router.put(
  '/:id/order',
  requirePrivilege(P.IMAGES_EDIT),
  asyncHandler(async (req, res) => {
    res.json({ study: await dicom.linkToOrder(req.user, idOf(req.params.id), Number(req.body?.orderId)) });
  })
);

router.delete(
  '/:id',
  requirePrivilege(P.IMAGES_DELETE),
  asyncHandler(async (req, res) => {
    await dicom.remove(req.user, idOf(req.params.id));
    res.status(204).end();
  })
);

module.exports = router;
