// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into a hub under test: it believes to be in the networks that the file in TEST_NETWORKS names, such as
// {"lan": "127.0.0.1/8"}, and that these are private. So no test opens anything to the network of whoever runs it.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

os.networkInterfaces = () => Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(process.env.TEST_NETWORKS, 'utf8')))
  .map(([device, cidr]) => [device, [{ address: cidr.split('/')[0], cidr, family: 'IPv4', internal: false }]]));
os.hostname = () => 'workshop';
childProcess.execFileSync = () => { throw new Error('no other program is asked for its name'); };
const { check } = net.BlockList.prototype;
net.BlockList.prototype.check = function (address, family) {
  return check.call(this, address, family) || (address.startsWith('127.') && check.call(this, '10.0.0.1', family));
};
