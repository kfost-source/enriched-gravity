// SPDX-License-Identifier: AGPL-3.0-or-later
/** How much equipment a project has and how much of it is online: controllers, and what sends readings to an address of the hub. */
export const connected = (p) => ({ all: p.nodes + (p.links || 0), online: p.nodesOnline + (p.linksOnline || 0) });
