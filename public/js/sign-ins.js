// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One row for each device, with its sign-ins: { dev, signIns }. A sign-in whose device is not among them gets a row of its own,
 * without `dev`, because whatever can use the hub has to be in sight, and can be ended there.
 */
export function devicesWithSignIns(devices, sessions) {
  const listed = new Set(devices.map((dev) => dev.id));
  return [
    ...sessions.filter((s) => !listed.has(s.deviceId)).map((s) => ({ dev: null, signIns: [s] })),
    ...devices.map((dev) => ({ dev, signIns: sessions.filter((s) => s.deviceId === dev.id) })),
  ];
}
