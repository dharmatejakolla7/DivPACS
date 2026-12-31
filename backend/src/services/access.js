'use strict';

/**
 * ImagingFacility-scoped access checks. `access` is what middleware/auth.js attaches as req.user.access:
 *   { systemAdmin: boolean, byImagingFacility: { [imagingFacilityId]: [privilege codes] } }
 * Every check is "privilege P at imaging facility H"; nothing held at one imaging facility counts at another. A system
 * administrator holds everything everywhere. New privileges need no code here: they are just codes.
 */

const held = (access, imagingFacilityId) => access?.byImagingFacility?.[imagingFacilityId] ?? [];

/** True when the privilege is held at that imaging facility. */
function can(access, code, imagingFacilityId) {
  if (access?.systemAdmin) return true;
  return held(access, imagingFacilityId).includes(code);
}

/** Imaging Facility ids where the privilege is held. */
function imagingFacilitiesWith(access, code) {
  return Object.keys(access?.byImagingFacility ?? {})
    .map(Number)
    .filter((id) => can(access, code, id));
}

/** True when the privilege is held at at least one imaging facility (used to show a screen at all). */
const canAnywhere = (access, code) => Boolean(access?.systemAdmin) || imagingFacilitiesWith(access, code).length > 0;

/** True when the privilege is held at every one of the given imaging facilities (an empty list needs a system admin). */
function canAtAll(access, code, imagingFacilityIds) {
  if (access?.systemAdmin) return true;
  return imagingFacilityIds.length > 0 && imagingFacilityIds.every((id) => can(access, code, id));
}

/** Privilege codes held at an imaging facility. */
const privilegesAt = (access, imagingFacilityId) => (access?.systemAdmin ? null : held(access, imagingFacilityId));

/** Flattened view for the browser: every code held somewhere (for showing menus). */
function anywhereList(access) {
  const all = new Set();
  for (const list of Object.values(access?.byImagingFacility ?? {})) for (const c of list) all.add(c);
  return [...all].sort();
}

module.exports = { can, canAnywhere, canAtAll, imagingFacilitiesWith, privilegesAt, anywhereList };
