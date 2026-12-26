// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a person is shown about the output and the sensor of a schedule or rule. If that changes, it means something else. The hub uses it, too. */
export const factsOf = (channels, program) => JSON.stringify([program.output, program.sensor].map((key) => {
  const c = channels.find((x) => x.key === key);
  return c ? [c.key, c.kind, c.type, c.label, c.unit, c.min, c.max, c.labels] : null;
}));
