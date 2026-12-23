// SPDX-License-Identifier: AGPL-3.0-or-later
// What a new project starts with: the Nutrient Dosing Machine, or nothing yet.
import { ndm3Project } from './machines/ndm3.js';

export const TIERS = [
  null,
  'Single control loop',
  'Benchtop system',
  'Complete machine',
  'Room or workshop',
  'Building / hybrid power',
  'Off-grid home',
];

const EMPTY = {
  scene: { version: 1, title: '', view: '3d', objects: [], links: [] },
  channels: [],
  guide: { title: 'Build guide', summary: '', steps: [] },
};

const STARTS = { empty: () => structuredClone(EMPTY), 'ndm-v3': ndm3Project };

/** The design a new project opens with, or null for a start that does not exist. */
export const designFor = (start = 'empty') => (Object.hasOwn(STARTS, start) ? STARTS[start]() : null);
