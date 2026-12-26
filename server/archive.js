// SPDX-License-Identifier: AGPL-3.0-or-later
// A project that is finished: it keeps everything and stays readable, but nothing in it starts. Only "off" still goes to its
// outputs, readings of equipment that is still connected are still kept, and no alert is raised.
import { HttpError } from './security.js';

export const REASON = 'the project is archived';
export function mustBeActive(project) {
  if (project.archived) throw new HttpError(409, 'archived', 'This project is archived, so nothing in it can be started. Take it out of the archive first.');
}
