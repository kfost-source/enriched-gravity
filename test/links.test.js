// SPDX-License-Identifier: AGPL-3.0-or-later
// Readings from equipment that only calls a web address, readings a controller has come across, and
// pairing a controller with a code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBackup, keptData, prepareRestore, restoreNow, undoRestore } from '../server/backup.js';
import { flatten, offered, readingOf, readings, suggest } from '../server/link-format.js';
import { validateChannels } from '../server/schema.js';
import { Browser, DAY, HOUR, Hub, MINUTE, NodeClient, SECOND, begin, hmac, sha256, removeNode } from './support/hub.js';

const read = (body, query = '') => Object.fromEntries([...flatten(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)), new URLSearchParams(query))].map(([k, r]) => [k, r.unit ? [r.value, r.unit] : r.value]));

test('readings are found in what common equipment sends', () => {
  assert.deepEqual(read({ temperature: 21.5, door: true, note: 'hello', id: null }), { temperature: 21.5, door: 1 });
  assert.deepEqual(read({ Time: '2026-12-23T10:00:00', DS18B20: { Id: '0123AB', Temperature: 19.5 }, TempUnit: 'C' }), { 'DS18B20.Temperature': 19.5 }, 'Tasmota');
  assert.deepEqual(read({ end_device_ids: { device_id: 'x' }, uplink_message: { decoded_payload: { level: 71 }, rx_metadata: [{ rssi: -97 }] } }), { 'uplink_message.decoded_payload.level': 71, 'uplink_message.rx_metadata.1.rssi': -97 }, 'The Things Stack');
  assert.deepEqual(read([{ n: 'temp', v: 3.5, u: 'Cel' }, { name: 'flow', value: '1.2 L/min' }]), { temp: [3.5, 'Cel'], flow: [1.2, 'L/min'] }, 'lists of names and values');
  assert.deepEqual(read('', 'temp=21.4&motion=on'), { temp: 21.4, motion: 1 }, 'Shelly opens an address');
  assert.deepEqual(read('temperature=21.5&humidity=40'), { temperature: 21.5, humidity: 40 }, 'a form');
  assert.deepEqual(read('a=1\r\nb=2'), { a: 1, b: 2 });
  assert.deepEqual(read('21.5'), { value: 21.5 });
  assert.throws(() => read('<html>'), /as JSON/);
});

test('a message that names its device: which one sent each reading', () => {
  const json = (raw) => JSON.stringify(raw, (_, v) => (typeof v === 'bigint' ? `big ${v}` : v)).replace(/"big (\d+)"/g, '$1');
  const from = (raw, query = '') => Object.fromEntries([...flatten(Buffer.from(typeof raw === 'string' ? raw : json(raw)), new URLSearchParams(query))].map(([k, r]) => [k, r.device?.id]));
  assert.deepEqual(from({ end_device_ids: { device_id: 'cellar', dev_eui: '70B3' }, uplink_message: { decoded_payload: { leak: true } } }), { 'uplink_message.decoded_payload.leak': 'cellar' });
  const { device } = flatten(Buffer.from(JSON.stringify({ deviceInfo: { deviceName: 'Cellar', devEui: '70b3d5' }, object: { leak: 1 } })), new URLSearchParams()).get('object.leak');
  assert.deepEqual(device, { id: '70b3d5', name: 'Cellar' });
  assert.deepEqual(from({ devEUI: 'a1', object: { leak: 1 } }), { 'object.leak': 'a1' });
  assert.deepEqual(from([{ mac: 'aa:bb', leak: true }, { mac: 'cc:dd', leak: false }]), { '1.leak': 'aa:bb', '2.leak': 'cc:dd' });
  assert.deepEqual(from({ device: { id: 'x' }, leak: true }), { leak: 'x' });
  assert.deepEqual(from('device_id=x&leak=on'), { leak: 'x' });
  assert.deepEqual(from('', 'flood=1&id=shellyflood-A1'), { flood: 'shellyflood-A1' });
  assert.deepEqual(from({ leak: true }, 'device=x'), { leak: 'x' });
  assert.deepEqual(from({ id: 'message 7', leak: true, gateway: { id: 'roof' } }), { leak: undefined }, 'a message or a gateway is no device');
  assert.deepEqual(from({ device_id: '__proto__', leak: true }), { leak: '(__proto__)' });
  const long = (end) => from({ device_id: `${'x'.repeat(100)}${end}`, leak: true }).leak;
  assert.ok(long('a') !== long('b') && long('a') === long('a') && long('a').length < 65);
  // Several names: a gateway and the sensors behind it.
  for (const [a, b] of [
    [{ deviceId: 'hub', sensorId: 'a', leak: true }, { deviceId: 'hub', sensorId: 'b', leak: false }],
    [{ mac: 'AC:23', nodeId: 7, leak: true }, { mac: 'AC:23', nodeId: 8, leak: false }],
    [{ mac: 'AC:23', deviceName: 'a', leak: true }, { mac: 'AC:23', deviceName: 'b', leak: false }],
    [{ deviceId: 'hub', sensor: { id: 1 }, leak: true }, { deviceId: 'hub', sensor: { id: 2 }, leak: false }],
    [{ devEui: 'a1', object: { leak: true, device: 'LDS02' } }, { devEui: 'a2', object: { leak: false, device: 'LDS02' } }],
    [{ mac: 'GW', sensors: [{ id: 'a', leak: true }] }, { mac: 'GW', sensors: [{ id: 'b', leak: false }] }],
    [{ mac: 'GW', sensors: [{ id: 'a', name: 'leak', value: true }] }, { mac: 'GW', sensors: [{ id: 'b', name: 'leak', value: false }] }],
    [[{ mac: 'GW', sensors: [{ sensor: 'a', leak: true }] }], [{ mac: 'GW', sensors: [{ sensor: 'b', leak: false }] }]],
    [{ deviceId: 1, nodeId: 1, sensorId: 2, leak: true }, { deviceId: 1, nodeId: 2, sensorId: 2, leak: false }],
    [{ device: { friendlyName: 'a', ieeeAddr: '0x1' }, leak: true }, { device: { friendlyName: 'b', ieeeAddr: '0x2' }, leak: false }],
    [[{ end_device_ids: { device_id: 'a' }, leak: true }], [{ end_device_ids: { device_id: 'b' }, leak: false }]],
    [{ device: 'hub', sensor: 'a', leak: true }, { device: 'hub', sensor: 'b', leak: false }],
    [{ src: 'shellyfloodg4-1', params: { 'flood:0': { alarm: true } } }, { src: 'shellyfloodg4-2', params: { 'flood:0': { alarm: false } } }],
    [{ devices: [{ id: 'a', sensor: 'floor', leak: true }] }, { devices: [{ id: 'b', sensor: 'floor', leak: false }] }],
    [{ sensors: [{ id: 12, deviceId: 'hub', leak: true }] }, { sensors: [{ id: 13, deviceId: 'hub', leak: false }] }],
    [{ sensor: { id: 12, deviceId: 'hub' }, leak: true }, { sensor: { id: 13, deviceId: 'hub' }, leak: false }],
    [{ device: { id: 'a', friendlyName: 'Water sensor' }, leak: true }, { device: { id: 'b', friendlyName: 'Water sensor' }, leak: false }],
    [{ sensors: [{ id: 'a', node: { id: 'gw' }, leak: true }] }, { sensors: [{ id: 'b', node: { id: 'gw' }, leak: false }] }],
    [{ meta: { device: 'a' }, params: { payload: { leak: true } } }, { meta: { device: 'b' }, params: { payload: { leak: false } } }],
    [{ metrics: [{ tags: { device: 'a' }, fields: { leak: true } }] }, { metrics: [{ tags: { device: 'b' }, fields: { leak: false } }] }],
    [{ event: 'leak', data: 'true', coreid: 'a' }, { event: 'leak', data: 'false', coreid: 'b' }],
    [{ sensor: 'high', leak: 1 }, { sensor: 'low', leak: 0 }],
    [{ device_id: 5149013001234567890n, device_name: 'Kitchen', leak: 1 }, { device_id: 5149013001234567891n, device_name: 'Bath', leak: 0 }],
    [{ model: 'A', id: 5, wet: 1 }, { model: 'B', id: 5, wet: 0 }],
    [{ model: 'Govee-Water', id: 1, wet: 1 }, { model: 'Govee-Water', id: 2, wet: 0 }],
    ['device_id=hub&sensor_id=a&leak=1', 'device_id=hub&sensor_id=b&leak=0'],
  ]) {
    const [[name, one]] = Object.entries(from(a)), [[same, other]] = Object.entries(from(b));
    assert.ok(name === same && one && other && one !== other && one === Object.values(from(a))[0], `${json(a)}: ${one}, ${other}`);
  }
  assert.deepEqual(from({ device_id: 'x', leak: true }, 'device=x'), { leak: 'x' }, 'the same name twice');
  assert.equal(from({ devEui: 'a1', deviceName: 'Cellar', leak: true }).leak, from({ devEui: 'a1', deviceName: 'Attic', leak: true }).leak, 'a new name is the same device');
  // The number of a message, a state, or one more name for the same thing makes no other device.
  for (const [a, b] of [
    [[{ id: 101, deviceId: 'a', leak: true }], [{ id: 102, deviceId: 'a', leak: false }]],
    [{ deviceId: 'a', events: [{ id: 'e1', leak: true }] }, { deviceId: 'a', events: [{ id: 'e2', leak: false }] }],
    [{ deviceId: 'a', events: [{ name: 'begin', leak: true }] }, { deviceId: 'a', events: [{ name: 'end', leak: false }] }],
    [{ mac: 'GW', sensors: [{ id: 7, sensorId: 'a', leak: true }] }, { mac: 'GW', sensors: [{ id: 8, sensorId: 'a', leak: false }] }],
    [{ deviceId: 'a', leak: true }, { deviceId: 'a', mac: 'AC', leak: false }],
    [{ deviceId: 'a', device: 'online', leak: true }, { deviceId: 'a', device: 'offline', leak: false }],
    [{ mac: 'AC', device: 'online', leak: true }, { mac: 'AC', device: 'offline', leak: false }],
    [{ deviceId: 'a', sensor: 'triggered', leak: true }, { deviceId: 'a', sensor: 'normal', leak: false }],
    [{ device: 'Kitchen', model: 'T1', id: 1001, leak: 1 }, { device: 'Kitchen', model: 'T1', id: 1002, leak: 0 }],
    ['device_id=a&leak=1&serial=101', 'device_id=a&leak=0&serial=102'],
    [{ devices: [{ id: 101, deviceId: 'a', leak: true }] }, { devices: [{ id: 102, deviceId: 'a', leak: false }] }],
    [{ mac: 'AC', sensor: 1, leak: true }, { mac: 'AC', sensor: 0, leak: false }],
    ['device_id=a&sensor=21.5&leak=1', 'device_id=a&sensor=22&leak=0'],
  ]) for (const [name, id] of Object.entries(from(a))) assert.ok(id && id === from(b)[name], `${json(a)}: ${id}, ${from(b)[name]}`);
  // Several devices in one message: the last word of each.
  const said = (raw) => {
    const r = flatten(Buffer.from(typeof raw === 'string' ? raw : JSON.stringify(raw)), new URLSearchParams()).get('leak');
    return Object.fromEntries([...(r.others?.values() ?? []), r].map((x) => [x.device?.id ?? '', x.value]));
  };
  const leak = (deviceId, value) => ({ ...(deviceId && { deviceId }), name: 'leak', value });
  assert.deepEqual(said([leak('a', false), leak('b', true), leak('a', false)]), { a: 0, b: 1 });
  assert.deepEqual(said([leak('a', false), leak('b', false), leak('a', true)]), { a: 1, b: 0 });
  assert.deepEqual(said([leak('a', true), leak('b', 0)]), { a: 1, b: 0 });
  assert.deepEqual(said([leak('a', true), leak('', false)]), { a: 1, '': 0 });
  assert.deepEqual(said('device_id=a&leak=1\ndevice_id=b&leak=0'), { a: 1, b: 0 });
  assert.deepEqual(said('device_id=a\nleak=1\ndevice_id=b\nleak=0'), { a: 1, b: 0 });
  assert.deepEqual(said('leak=1\ndevice_id=a'), { a: 1 });
  assert.deepEqual(said('leak=1&device_id=a\nleak=0&device_id=b'), { a: 1, b: 0 });
  assert.deepEqual(said('leak=1&device_id=a&leak=0&device_id=b'), { a: 1, b: 0 });
  assert.deepEqual(said('device_id=a&sensor_id=1&leak=1\ndevice_id=b&leak=0'), { 'a / 1': 1, b: 0 });
  assert.deepEqual(said('device_id=a&sensor_id=1&leak=1&device_id=b&leak=0'), { 'a / 1': 1, b: 0 });
  assert.deepEqual(said('mac=GW\nnode_id=1&leak=1\nnode_id=2&leak=0'), { 'GW / 1': 1, 'GW / 2': 0 });
  assert.deepEqual(said('device_id=a&temp=3\nleak=1'), { a: 1 });
  assert.deepEqual(said('mac=GW&leak=1&sensor_id=1&leak=0&sensor_id=2'), { 'GW / 1': 1, 'GW / 2': 0 });
  assert.deepEqual(said('device_id=a\nsensor_id=1&leak=1\ndevice_id=b\nsensor_id=1&leak=0'), { 'a / 1': 1, 'b / 1': 0 });
  assert.deepEqual(said('leak=1&leak=0'), { '': 0 });
  const { value, type } = flatten(Buffer.from(JSON.stringify([leak('a', 5), leak('b', 7)])), new URLSearchParams()).get('leak');
  assert.deepEqual([value, type], [7, 'number'], 'the last one is the reading, as ever');
});

test('dates, versions, addresses and nonsense are not taken for readings', () => {
  for (const v of ['2026-12-23', '1.2.3', '3c:71:bf', '0x10', '12abc', '', ' ', 'NaN', 'Infinity', '1e999', NaN, Infinity, 2e9, {}, null, 'x'.repeat(50)]) assert.equal(readingOf(v), null, String(v));
  assert.deepEqual(read({ ts: 1700000000, 'a.timestamp': 5, last_seen: 3, uptime: 5 }), { uptime: 5 });
  assert.deepEqual(read('{"__proto__":{"x":1},"constructor":2}'), { ['__proto__.x']: 1, constructor: 2 });
  assert.equal({}.x, undefined);
  const deep = JSON.parse('{"a":'.repeat(500) + '1' + '}'.repeat(500));
  assert.deepEqual(read(deep), {});
  assert.equal(Object.keys(read(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`v${i}`, i])))).length, 200);
  for (const x of ['x', null, {}, [null, 5, { name: 5, type: 'number' }, { name: 'a\u202eb', type: 'number' }, { name: 'pump', type: 'actuator' }]]) assert.equal(offered(x).size, 0);
  for (const x of ['x', null, [1], { a: 'on', b: null }]) assert.equal(readings(x).size, 0);
});

test('every suggestion is a sensor the hub accepts, with the reading well inside its range', () => {
  for (const [name, value, unit] of [['zigbee2mqtt/Tank sensor.temperature', 21.5], ['constructor', 1], ['123', 4], ['___', 0], ['température', -20, '°C'], ['power', 0], ['energy', 9.9e8, 'kWh'], ['temperature', 900], ['x'.repeat(120), -5], ['soil_moisture', 40], ['日本', 3], ['pH', 6.1], ['valueOf', 1], ['not known yet']]) {
    const c = suggest({ name, value, unit, type: 'number' });
    const [ok] = validateChannels([c]);
    if (value !== undefined) assert.ok(value >= ok.min && value < ok.max, `${name}: ${ok.min}..${ok.max}`);
  }
  // A program at home sends no value before the owner picks it, and 0.04 kWh must not become 0.0 then.
  for (const [label, unit, value, precision] of [['Energy', 'kWh', undefined, 2], ['Voltage', 'V', undefined, 2], ['pH', '', undefined, 2], ['CO2', 'ppm', undefined, 0], ['Chlorine', 'ppm', undefined, 1], ['Uptime', 's', undefined, 0], ['Energy', 'kWh', 12345.6, 2],
    ['Waited', 's', 0.25, 2], ['CO2', 'ppm', 742, 0], ['Power', 'W', 2140, 0], ['Odd', 'constructor', undefined, 1]]) assert.equal(suggest({ name: label, unit, value, type: 'number' }).precision, precision, `${label} ${value}`);
  assert.equal(suggest({ name: 'zigbee2mqtt/Tank sensor.waterTemp_1', value: 20, type: 'number' }).label, 'Tank sensor water Temp 1');
  assert.equal(suggest({ name: 'door', value: 1, type: 'boolean' }).type, 'boolean');
  assert.equal(suggest({ name: 'door', type: 'boolean' }).labels, undefined, 'a name alone says nothing about which one is on');
  const list = [...offered([['a', 'door'], ['b', 'moisture'], ['c', 'constructor'], ['d', 'rubbish'], ['e', 5]].map(([name, is]) => ({ name, type: 'boolean', class: is })).concat({ name: 'f', type: 'number', class: 'door' })).values()];
  assert.deepEqual(list.map((f) => suggest(f).labels?.join()), ['Closed,Open', 'Dry,Wet', undefined, undefined, undefined, undefined]);
  for (const f of list) validateChannels([suggest(f)]);
});

const make = async (owner, id, name = 'Weather station') => (await owner.call('POST', `/api/projects/${id}/links`, { name, connector: 'web' })).data;
const send = (hub, secret, body, headers = { 'Content-Type': 'application/json' }) => hub.request('POST', `/api/in/${secret}`, { headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('from the first message to a live sensor on the dashboard', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = (await owner.call('POST', '/api/projects', { name: 'Roof', tier: 1 })).data.project;
  const { link, secret } = await make(owner, id);
  const project = async () => (await owner.call('GET', `/api/projects/${id}`)).data.project;
  const links = async () => (await owner.call('GET', `/api/projects/${id}/links`)).data.links;
  assert.equal(link.online, false);
  assert.ok(!JSON.stringify(await links()).includes(secret));

  // Simulated: the names are remembered, and nothing is shown as a reading.
  assert.deepEqual((await send(hub, secret, { outside: { temperature: 21.5 }, rain: false })).data, { ok: true, readings: 2, accepted: 0, mode: 'simulation' });
  let [l] = await links();
  assert.deepEqual(l.fields.map((f) => [f.name, f.value, f.channel]), [['outside.temperature', 21.5, null], ['rain', 0, null]]);
  assert.equal(l.fields[0].suggest.unit, '°C');

  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const added = await owner.call('POST', `/api/links/${link.id}/fields`, { add: [{ name: 'outside.temperature', label: 'Outside', max: 60 }, { name: 'rain' }] });
  assert.equal(added.status, 200, added.text);
  let p = await project();
  assert.deepEqual(p.channelDefs.map((c) => [c.key, c.label, c.kind, c.max, c.group]), [['outside_temperature', 'Outside', 'sensor', 60, 'Weather station'], ['rain', 'Rain', 'sensor', 1, 'Weather station']]);
  assert.equal(p.values.outside_temperature.v, 21.5, 'what is known shows at once');
  assert.equal(p.linksOnline, 1);

  const stream = await owner.listen(t, id);
  assert.equal((await send(hub, secret, 'outside.temperature=22.5', {})).data.accepted, 1, 'without a content type');
  assert.equal((await stream.until(() => stream.all.find((e) => e.event === 'telemetry'))).data.v.outside_temperature, 22.5);
  assert.equal((await hub.request('GET', `/api/in/${secret}?rain=on`)).data.accepted, 1);
  assert.equal((await project()).values.rain.v, 1);

  // Taken off again: the sensor stays, and gets nothing any more.
  await owner.call('POST', `/api/links/${link.id}/fields`, { remove: ['rain'] });
  assert.equal((await send(hub, secret, { rain: false })).data.accepted, 0);
  p = await project();
  assert.equal(p.values.rain.v, 1);
  assert.equal(p.channelDefs.length, 2);

  // It is all still there after a restart.
  await hub.restart();
  assert.equal((await send(hub, secret, { 'outside.temperature': 23 })).data.accepted, 1);
});

test('a picked reading never takes over the history of a removed sensor, and the simulator goes on', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = (await owner.call('POST', '/api/projects', { name: 'Roof', tier: 1 })).data.project;
  const { link, secret } = await make(owner, id), base = `/api/projects/${id}`;
  const pick = async (...add) => { const r = await owner.call('POST', `/api/links/${link.id}/fields`, { add }); assert.equal(r.status, 200, r.text); };
  const keys = async () => (await owner.call('GET', base)).data.project.channelDefs.map((c) => c.key);
  const points = async (key) => (await owner.call('GET', `${base}/history?channel=${key}`)).data.points.map((p) => p[1]);
  await owner.call('PATCH', base, { sim: false });
  await send(hub, secret, { temperature: 33, other: { temperature: 3 } });
  await pick({ name: 'temperature' });
  assert.deepEqual(await keys(), ['temperature']);
  assert.deepEqual(await points('temperature'), [33]);

  const pump = { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' };
  assert.equal((await owner.call('PUT', `${base}/design`, { channels: [pump] })).status, 200);
  await send(hub, secret, { temperature: 10 });
  await pick({ name: 'temperature' });
  assert.deepEqual(await keys(), ['pump', 'temperature_2'], 'also for the same reading');
  assert.deepEqual(await points('temperature_2'), [10], 'it begins with its own readings');

  await owner.call('PATCH', base, { sim: true });
  assert.equal((await owner.call('POST', `${base}/commands`, { channel: 'pump', value: 1, source: 'simulation' })).status, 200);
  const value = async () => (await owner.call('GET', base)).data.project.values.pump?.v;
  for (let i = 0; i < 40 && (await value()) !== 1; i++) await new Promise((r) => setTimeout(r, 100));
  await pick({ name: 'other.temperature' });
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(await value(), 1, 'the simulated pump still runs');
});

test('a link cannot reach an output, another project, or a sensor it was not given', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const p = await owner.project(), other = await owner.project();
  const output = p.channelDefs.find((c) => c.kind === 'actuator'), sensors = p.channelDefs.filter((c) => c.kind === 'sensor' && c.type === 'number');
  await owner.call('PATCH', `/api/projects/${p.id}`, { sim: false });
  const { link, secret } = await make(owner, p.id);
  await send(hub, secret, { [output.key]: 1, [sensors[0].key]: 5, door: true });
  const add = (a) => owner.call('POST', `/api/links/${link.id}/fields`, { add: a });
  assert.equal((await owner.call('GET', `/api/projects/${p.id}`)).data.project.values[sensors[0].key], undefined, 'a name alone gives nothing');
  assert.equal((await add([{ name: output.key, to: output.key }])).data.error, 'unknown_channel');
  assert.equal((await add([{ name: 'door', to: sensors[0].key }])).data.error, 'wrong_type');
  assert.equal((await add([{ name: 'never seen' }])).data.error, 'unknown_reading');
  assert.equal((await add([{ name: sensors[0].key, min: 5, max: 1 }])).data.error, 'invalid_design');
  assert.equal((await add([{ name: sensors[0].key, to: sensors[0].key }])).status, 200);
  assert.equal((await send(hub, secret, { [sensors[0].key]: 6 })).data.accepted, 1);

  // Another link takes the sensor over: one origin at a time.
  const second = await make(owner, p.id, 'New sensor');
  await send(hub, second.secret, { t1: 9 });
  await owner.call('POST', `/api/links/${second.link.id}/fields`, { add: [{ name: 't1', to: sensors[0].key }] });
  assert.equal((await send(hub, secret, { [sensors[0].key]: 7 })).data.accepted, 0);
  assert.equal((await owner.call('GET', `/api/projects/${p.id}`)).data.project.values[sensors[0].key].v, 9);
  assert.deepEqual((await owner.call('GET', `/api/projects/${other.id}/links`)).data.links, []);
});

test('the secret address: needs a code to make, can be renewed and removed, and is kept nowhere', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const { link, secret } = await make(owner, id);
  assert.match(secret, /^[\w-]{43}$/);
  assert.equal((await send(hub, 'x'.repeat(43), { a: 1 })).status, 404);
  assert.equal((await send(hub, secret, '<html>')).status, 400);
  assert.equal((await send(hub, secret, { a: 'x'.repeat(70_000) })).status, 413);
  const renewed = (await owner.call('POST', `/api/links/${link.id}/secret`)).data.secret;
  assert.equal((await send(hub, secret, { a: 1 })).status, 404);
  assert.equal((await send(hub, renewed, { a: 1 })).status, 200);
  assert.equal((await owner.call('DELETE', `/api/links/${link.id}`)).status, 200);
  assert.equal((await send(hub, renewed, { a: 1 })).status, 404);
  const { audit } = (await owner.call('GET', '/api/security')).data;
  for (const s of [secret, renewed]) assert.ok(!hub.log.includes(s) && !JSON.stringify(audit).includes(s));

  const again = await make(owner, id);
  assert.equal((await owner.call('DELETE', `/api/projects/${id}`)).status, 200);
  assert.equal((await send(hub, again.secret, { a: 1 })).status, 404, 'it goes with its project');
});

test('a message that was still arriving counts for nothing once its address, project, controller or code is gone', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const project = async () => (await owner.call('POST', '/api/projects', { name: 'Roof', tier: 1 })).data.project.id;
  const id = await project(), list = async () => (await owner.call('GET', `/api/projects/${id}/links`)).data.links;
  const slow = async (url, body, headers) => { const m = begin(hub, url, headers, JSON.stringify(body)); await new Promise((r) => setTimeout(r, 200)); return m; };
  const gone = async (secret) => { for (const body of [{ temperature: 3 }, { other: 4 }]) assert.equal((await send(hub, secret, body)).status, 404); };

  // Removed: with a name the link did not know, and with a known one when it is time to save it again.
  for (const body of [{ other: 1 }, { temperature: 2 }]) {
    const { link, secret } = await make(owner, id);
    await send(hub, secret, { temperature: 1 });
    await hub.advance(2 * MINUTE);
    const open = await slow(`/api/in/${secret}`, body);
    await owner.stepUp();
    assert.equal((await owner.call('DELETE', `/api/links/${link.id}`, {})).status, 200);
    assert.equal(await open.end(), 404);
    assert.deepEqual(await list(), []);
    await gone(secret);
  }

  // Renewed: the old address brings nothing in, and the new one works.
  const { link, secret } = await make(owner, id), old = await slow(`/api/in/${secret}`, { other: 1 });
  const next = (await owner.call('POST', `/api/links/${link.id}/secret`, {})).data.secret;
  assert.equal(await old.end(), 404);
  assert.deepEqual((await list())[0].fields, []);
  assert.equal((await send(hub, next, { temperature: 1 })).status, 200);

  // The project is deleted.
  const second = await project(), theirs = await make(owner, second), late = await slow(`/api/in/${theirs.secret}`, { other: 1 });
  assert.equal((await owner.call('DELETE', `/api/projects/${second}`, {})).status, 200);
  assert.equal(await late.end(), 404);
  await gone(theirs.secret);

  // A controller is removed.
  const node = await NodeClient.add(hub, owner, id), said = { found: [{ name: 'door', type: 'boolean' }] }, ts = hub.now(), nonce = 'abcdefgh12345678';
  const sync = await slow('/api/node/v1/sync', said, { 'X-EG-Node': node.id, 'X-EG-Timestamp': String(ts), 'X-EG-Nonce': nonce, 'X-EG-Signature': hmac(node.key, `v1:${node.id}:${ts}:${nonce}:${sha256(JSON.stringify(said))}`) });
  assert.equal((await removeNode(hub, owner, node.id)).status, 200);
  assert.equal(await sync.end(), 401);

  // A pairing code is replaced by a newer one.
  const { code } = (await owner.call('POST', `/api/projects/${id}/pairing`, {})).data, pair = await slow('/api/node/v1/pair', { code, name: 'Late' });
  await owner.call('POST', `/api/projects/${id}/pairing`, {});
  assert.equal(await pair.end(), 403);

  const same = async () => {
    assert.deepEqual((await list()).map((l) => [l.id, l.fields.map((f) => f.name)]), [[link.id, ['temperature']]]);
    assert.deepEqual((await owner.call('GET', `/api/projects/${id}`)).data.project.nodeList, []);
  };
  await same();
  await hub.restart();
  await same();
  await gone(secret);
});

test('a sensor that is picked again shows its last word, with its own time, and the history keeps it once', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id), say = (values) => node.sync({ values: {}, readings: values });
  await node.sync({ values: {}, found: [{ name: 'door', type: 'boolean' }] });
  const { project } = (await owner.call('GET', `/api/projects/${id}`)).data, url = `/api/links/${project.linkList[0].id}/fields`;
  const { revision } = (await owner.call('POST', url, { add: [{ name: 'door' }] })).data;
  assert.ok(revision);
  await say({ door: true });
  const now = async () => (await owner.call('GET', `/api/projects/${id}`)).data.project, first = (await now()).values.door;
  assert.equal(first.v, 1);
  for (let i = 0; i < 2; i++) {
    await owner.call('POST', url, { remove: ['door'] });
    assert.deepEqual((await now()).values.door, first, 'still shown');
    await say({});
    assert.equal((await owner.call('POST', url, { add: [{ name: 'door', to: 'door' }] })).status, 200);
    assert.deepEqual((await now()).values.door, first);
  }
  const { points } = (await owner.call('GET', `/api/projects/${id}/history?channel=door&minutes=60`)).data;
  assert.equal(points.filter(([ts]) => ts === first.t).length, 1);
  await say({ door: false });
  assert.equal((await now()).values.door.v, 0);
});

test('an old "dry" that one controller repeats does not hide the leak that another reports, nor let the pump run', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const channels = [{ key: 'leak', label: 'Leak', kind: 'sensor', type: 'boolean', warnHigh: 0.5 }, { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' }];
  assert.equal((await owner.call('PUT', `/api/projects/${id}/design`, { channels, scene: { objects: [], links: [] } })).status, 200);
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const old = await NodeClient.add(hub, owner, id, 'Old'), wet = await NodeClient.add(hub, owner, id, 'Wet');
  const { base, doc } = (await owner.call('GET', `/api/projects/${id}/automation`)).data;
  assert.equal((await owner.call('PUT', `/api/projects/${id}/automation`, { base, doc: { ...doc, limits: { pump: { interlocks: [{ sensor: 'leak', block: 'on' }] } } } })).status, 200);
  for (let i = 0; i < 6; i++) {
    await wet.sync({ values: { leak: true, pump: false } });
    await hub.live(2);
    await old.sync({ values: { leak: [false, 3000 + i * 5] } });
    await hub.live(3);
    assert.equal((await owner.call('GET', `/api/projects/${id}`)).data.project.values.leak.v, 1);
    assert.equal((await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'pump', value: 1, source: 'live hardware' })).status, 409);
  }
  assert.ok((await owner.call('GET', '/api/alerts')).data.open.some((a) => a.kind === 'high' && a.subject === 'leak'));
});

test('a device gone wild is held back, and the owner can still sign in from the same address', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const { secret } = await make(owner, id);
  const seen = new Set();
  for (let i = 0; i < 13; i++) for (const r of await Promise.all(Array.from({ length: 50 }, () => send(hub, secret, { a: 1 })))) seen.add(r.status);
  assert.deepEqual([...seen].sort(), [200, 429]);
  assert.equal((await new Browser(hub).call('GET', '/api/state')).status, 200);
});

test('equipment that speaks once an hour is not called silent, and is once it stays away', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = (await owner.call('POST', '/api/projects', { name: 'Field', tier: 1 })).data.project;
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { link, secret } = await make(owner, id);
  const alerts = async () => { await hub.live(200); return (await owner.call('GET', '/api/alerts')).data.open.filter((a) => a.project === id).map((a) => a.kind); };
  await send(hub, secret, { level: 40 });
  await owner.call('POST', `/api/links/${link.id}/fields`, { add: [{ name: 'level' }] });
  for (let i = 0; i < 4; i++) {
    await hub.advance(HOUR - 200 * SECOND);
    assert.deepEqual(await alerts(), []);
    await send(hub, secret, { level: 40 + i });
  }
  const p = (await owner.call('GET', `/api/projects/${id}`)).data.project;
  assert.ok(p.quiet.level >= 3 * HOUR && p.quiet.level <= 9 * HOUR, String(p.quiet.level));
  await hub.advance(10 * HOUR);
  await owner.refresh();
  await owner.signIn(await hub.code());
  await owner.refresh();
  assert.deepEqual(await alerts(), ['offline'], 'one alert, not one for each sensor');
});

test('the time to read a message grows with its size only, whatever the names in it', () => {
  const long = 'x'.repeat(400_000), numbers = '1,'.repeat(100_000).slice(0, -1), many = Array.from({ length: 50_000 }, (_, i) => `"${i}":1`).join(',');
  const none = new URLSearchParams();
  for (const [what, text, count] of [
    ['a long name around a list', `{"${long}":[${numbers}]}`, 0],
    ['a long name around many', `{"${long}":{${many}}}`, 0],
    ['a long name around lists in lists', `{"${long}":[${Array(200).fill(`[${Array(200).fill(1)}]`)}]}`, 0],
    ['a long title around many', `[{"name":"${long}","value":1},{"${long}":{${many}}}]`, 0],
    ['many short names', `{${many}}`, 200],
    ['a form', `${long}=1&${Array.from({ length: 50_000 }, (_, i) => `n${i}=1`).join('&')}`, 200],
    ['one deep down', '{"a":'.repeat(3000) + '1' + '}'.repeat(3000), 0],
  ]) {
    const from = performance.now();
    assert.equal(flatten(Buffer.from(text), none).size, count, what);
    assert.ok(performance.now() - from < 3000, `${what} took ${Math.round(performance.now() - from)} ms`); // far more than it needs anywhere
  }
});

test('a picked reading stays picked while others take up the list', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const node = await NodeClient.add(hub, owner, id, 'Home program');
  const named = (names) => names.map((name) => ({ name, type: 'number' })), names = Array.from({ length: 199 }, (_, i) => `n${i}`);
  await node.sync({ values: {}, found: named(['away', ...names]) });
  const [l] = (await owner.call('GET', `/api/projects/${id}/links`)).data.links;
  assert.equal((await owner.call('POST', `/api/links/${l.id}/fields`, { add: [{ name: 'away' }, { name: 'n198' }] })).status, 200);
  const { data } = await node.sync({ values: {}, found: named(['new', ...names]) });
  assert.deepEqual(data.picked.sort(), ['away', 'n198']);
  assert.equal((await owner.call('GET', `/api/projects/${id}/links`)).data.links[0].fields.length, 200);
});

test('after the clock was set back, the list goes by the times that it is told from then on', async (t) => {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), HOUR = 3_600_000;
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id, 'Home program');
  const say = async (body) => assert.equal((await node.sync({ values: {}, ...body })).status, 200);
  const links = async () => (await owner.call('GET', `/api/projects/${id}/links`)).data.links;
  await say({ found: [{ name: 'soil', type: 'number' }] });
  await owner.call('POST', `/api/links/${(await links())[0].id}/fields`, { add: [{ name: 'soil' }] });
  await say({ readings: { soil: [20, 3 * 3600] } });
  await hub.setClock(-2 * HOUR);
  await say({ readings: { soil: [20, 3 * 3600] } });
  const age = hub.now() - (await links())[0].fields[0].t;
  assert.ok(Math.abs(age - 3 * HOUR) < 60_000, `${age / HOUR} hours old`);
});

test('a new reading goes into the group of its device, also after the owner has renamed that', async (t) => {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id, 'Home program'), f = (name, device) => ({ name, type: 'number', ...(device !== undefined && { device }) });
  await node.sync({ values: {}, found: [f('a1', 'Solar inverter'), f('a2', 'Solar inverter'), f('a3', 'Solar inverter'), f('b1', 'Rain tank'), f('b2', 'Rain tank'), f('c1'), f('d1', 5), f('e1', 'x'.repeat(60)), f('e2', 'x'.repeat(60)), f('e3', 'Alone')] });
  const link = (await owner.call('GET', `/api/projects/${id}/links`)).data.links[0];
  const groups = async () => Object.fromEntries((await owner.call('GET', `/api/projects/${id}`)).data.project.channelDefs.filter((c) => /^[a-e]\d$/.test(c.key)).map((c) => [c.key, c.group]));
  const add = async (...names) => assert.equal((await owner.call('POST', `/api/links/${link.id}/fields`, { add: names.map((name) => ({ name })) })).status, 200);
  await add('a1', 'b1', 'c1', 'd1', 'e1', 'e3');
  assert.deepEqual(await groups(), { a1: 'Solar inverter', b1: 'Rain tank', c1: 'Home program', d1: 'Home program', e1: 'x'.repeat(40), e3: 'Home program' });
  const { revision } = (await owner.call('GET', `/api/projects/${id}`)).data.project;
  assert.equal((await owner.call('PATCH', `/api/projects/${id}/channels/a1`, { revision, channel: { group: 'Roof' } })).status, 200);
  await add('a2');
  assert.equal((await groups()).a2, 'Roof');
});

test('a controller names what it has found, and sends readings only for what the owner picks', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id, 'Home program');
  const found = [{ name: 'kitchen/temperature', label: 'Kitchen', unit: '°C', type: 'number' }, { name: 'kitchen/door', type: 'boolean' }];
  const say = async (body) => { const r = await node.sync({ values: {}, ...body }); assert.equal(r.status, 200); assert.ok(r.signed); return r.data; };
  const links = async () => (await owner.call('GET', `/api/projects/${id}/links`)).data.links;
  assert.ok(!('picked' in (await say({}))), 'a program without this hears nothing of it');
  assert.equal((await say({ readings: {} })).find, true, 'the hub has no list yet');
  assert.deepEqual((await say({ found })).picked, []);
  assert.deepEqual((await say({ readings: { 'kitchen/door': true } })).picked, []);
  const [l] = await links();
  assert.deepEqual([l.name, l.node, l.online, l.fields.map((f) => [f.suggest.label, f.value])], ['Home program', node.id, true, [['Kitchen', null], ['Kitchen door', null]]], 'a reading that was not picked is not even remembered');

  await owner.call('POST', `/api/links/${l.id}/fields`, { add: [{ name: 'kitchen/temperature' }] });
  const { picked, find } = await say({ readings: { 'kitchen/temperature': 22, 'kitchen/door': true } });
  assert.deepEqual([picked, find], [['kitchen/temperature'], undefined]);
  let p = (await owner.call('GET', `/api/projects/${id}`)).data.project;
  assert.equal(p.values.kitchen.v, 22);
  assert.equal(p.links, 0, 'it counts with its controller');

  // A shorter list: what was picked stays, the rest goes.
  await say({ found: [{ name: 'garage/humidity', unit: '%', type: 'number' }] });
  assert.deepEqual((await links())[0].fields.map((f) => f.name), ['kitchen/temperature', 'garage/humidity']);
  for (const bad of [null, 5, 'x', {}, [[]]]) assert.deepEqual((await say({ found: bad, readings: bad })).picked, ['kitchen/temperature']);

  // Commands still arrive together with it.
  const output = p.channelDefs.find((c) => c.kind === 'actuator');
  await say({ values: { [output.key]: 0 } });
  await owner.call('POST', `/api/projects/${id}/commands`, { channel: output.key, value: output.max, source: 'live hardware' });
  assert.equal((await say({ readings: { 'kitchen/temperature': 23 } })).commands.length, 1);

  assert.equal((await owner.call('DELETE', `/api/links/${l.id}`)).data.error, 'not_a_link');
  await removeNode(hub, owner, node.id);
  assert.deepEqual(await links(), []);
});

test('links whose controller or project was removed by a version that knew no links are gone after a start', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const here = (await owner.project()).id, gone = (await owner.project()).id;
  const nodes = [];
  for (const name of ['Stays', 'Goes']) {
    nodes.push(await NodeClient.add(hub, owner, here, name));
    await nodes.at(-1).sync({ values: {}, found: [{ name: 'kitchen/temperature', type: 'number' }] });
  }
  const kept = await make(owner, here), left = await make(owner, gone);
  const names = async () => (await owner.call('GET', `/api/projects/${here}/links`)).data.links.map((l) => l.name).sort();
  assert.deepEqual(await names(), ['Goes', 'Stays', 'Weather station']);
  const inData = (sql, ...values) => { const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db')); try { return db.prepare(sql).all(...values); } finally { db.close(); } };
  await hub.restart(() => {
    inData("DELETE FROM docs WHERE col = 'nodes' AND id = ?", nodes[1].id);
    inData("DELETE FROM docs WHERE col = 'projects' AND id = ?", gone);
    inData("CREATE TRIGGER full BEFORE DELETE ON docs WHEN OLD.col = 'links' BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  });
  assert.deepEqual(await names(), ['Goes', 'Stays', 'Weather station'], 'the hub starts all the same');
  await hub.restart(() => { inData('DROP TRIGGER full'); });
  assert.deepEqual(await names(), ['Stays', 'Weather station']);
  assert.equal(inData("SELECT id FROM docs WHERE col = 'links' AND id = ?", left.link.id).length, 0);
  assert.equal((await send(hub, left.secret, { a: 1 })).status, 404);
  assert.equal((await send(hub, kept.secret, { a: 1 })).status, 200);
});

test('pairing: a code works once, for ten minutes, and guessing is held back', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const open = async () => (await owner.call('POST', `/api/projects/${id}/pairing`)).data.code;
  const pair = (code) => hub.json('POST', '/api/node/v1/pair', { code, name: 'Home program' });
  const code = await open();
  assert.match(code, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  const got = await pair(code.toUpperCase().replaceAll('-', ' '));
  assert.equal(got.status, 200, got.text);
  assert.equal(got.data.url, hub.origin);
  const node = new NodeClient(hub, { node: { id: got.data.node }, key: got.data.key });
  assert.equal((await node.sync({ values: {} })).status, 200);
  assert.equal((await pair(code)).data.error, 'bad_code', 'used');

  const old = await open(), newer = await open();
  assert.equal((await pair(old)).data.error, 'bad_code', 'replaced');
  await hub.advance(10 * MINUTE + SECOND);
  assert.equal((await pair(newer)).data.error, 'bad_code', 'too old');
  for (let i = 0; i < 9; i++) await pair('aaaa-aaaa-aaaa');
  await owner.stepUp();
  assert.equal((await pair(await open())).status, 429);
  assert.ok(!hub.log.includes(code) && !hub.log.includes(got.data.key));
  assert.equal((await hub.json('POST', '/api/node/v1/pair', { code: { x: 1 } })).status, 429);
  await hub.advance(DAY);
  for (const body of [{}, { code: null }, { code: ['a'] }, []]) assert.equal((await hub.json('POST', '/api/node/v1/pair', body)).status, 403);
});

test('pairing: guesses from many addresses close the code', async (t) => {
  const { hub, owner } = await Hub.claimed(t, { EG_TRUST_PROXY: '1' });
  const { id } = await owner.project();
  const { code } = (await owner.call('POST', `/api/projects/${id}/pairing`)).data;
  const pair = (c, i) => hub.json('POST', '/api/node/v1/pair', { code: c }, { 'X-Forwarded-For': `203.0.113.${i}` });
  for (let i = 0; i < 100; i++) assert.equal((await pair('aaaa-aaaa-aaaa', i)).status, 403);
  assert.equal((await pair(code, 200)).data.error, 'bad_code');
});

test('links are in a backup', async (t) => {
  // Everything in the table "docs" is; only sign-ins and AI tokens are left out.
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../server/backup.js', import.meta.url), 'utf8'), /DELETE FROM docs WHERE col IN \('sessions', 'tokens'\)/);
});

test('an address that ended does not work on another computer either, once that has the newer data', async (t) => {
  const { hub, owner } = await Hub.claimed(t), two = await Hub.start(t);
  const { id } = await owner.project(), { link, secret } = await make(owner, id, 'Shelly'), away = await make(owner, id, 'Tasmota');
  const passphrase = 'purple tractor seventeen lamps';
  const backup = async (name) => { const out = path.join(hub.dataDir, `${name}.egbackup`); await createBackup({ dataDir: hub.dataDir, out, passphrase, app: 'test', N: 1024 }); return out; };
  const restore = async (file) => { await two.stop(); restoreNow(two.dataDir, await prepareRestore({ dataDir: two.dataDir, file, passphrase })); await two.boot(); };
  const works = async (...secrets) => { const out = []; for (const s of secrets) out.push((await send(two, s, { temperature: 5 })).status === 200); return out; };
  const older = await backup('older');
  const next = (await owner.call('POST', `/api/links/${link.id}/secret`)).data.secret;
  assert.equal((await owner.call('DELETE', `/api/links/${away.link.id}`)).status, 200);
  const newer = await backup('newer');
  await restore(older);
  assert.deepEqual(await works(secret, next, away.secret), [true, false, true]);
  await restore(newer);
  assert.deepEqual(await works(secret, next, away.secret), [false, true, false]);
  await restore(older);
  assert.deepEqual(await works(secret, next, away.secret), [false, true, false], 'and the older one again');
});

test('an address that was removed stays removed, whichever data is put back', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const passphrase = 'purple tractor seventeen lamps';
  const secrets = {}, ids = {};
  const backup = async (name) => { const out = path.join(hub.dataDir, `${name}.egbackup`); await createBackup({ dataDir: hub.dataDir, out, passphrase, app: 'test', N: 1024 }); return out; };
  const works = async (name) => (await send(hub, secrets[name], { temperature: 5 })).status === 200;
  const back = async (put) => {
    hub.offset += 120 * SECOND; // for a new code
    await hub.restart(put);
    assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');
    await owner.refresh();
    await owner.stepUp();
  };
  const restore = (file) => back(async () => restoreNow(hub.dataDir, await prepareRestore({ dataDir: hub.dataDir, file, passphrase })));
  const remove = async (name) => assert.equal((await owner.call('DELETE', `/api/links/${ids[name]}`)).status, 200);
  const nothing = path.join(hub.dataDir, 'nothing.egbackup');
  await createBackup({ dataDir: hub.dataDir, out: nothing, passphrase, app: 'test', N: 1024 });
  const { id } = await owner.project();
  const empty = await backup('empty');
  for (const name of ['stays', 'goes']) {
    const { link, secret } = await make(owner, id, name);
    [secrets[name], ids[name]] = [secret, link.id];
    assert.ok(await works(name));
  }
  const both = await backup('both');
  await restore(both);
  const [first] = keptData(hub.dataDir);
  assert.deepEqual([await works('stays'), await works('goes')], [true, true]);
  await remove('goes');
  await restore(both);
  assert.deepEqual([await works('stays'), await works('goes')], [true, false], 'the same backup again');
  const before = secrets.stays;
  const renewed = secrets.stays = (await owner.call('POST', `/api/links/${ids.stays}/secret`)).data.secret;
  await restore(empty);
  assert.deepEqual([await works('stays'), await works('goes')], [false, false], 'from before both');
  await back(() => undoRestore(hub.dataDir, first));
  assert.deepEqual([await works('stays'), await works('goes')], [true, false], 'the data from the beginning');
  secrets.stays = before;
  assert.equal(await works('stays'), false, 'the owner made a new address since');

  // Also if the project was gone in between.
  secrets.stays = renewed;
  assert.ok(await works('stays'));
  await restore(nothing);
  await restore(both);
  assert.deepEqual([await works('stays'), await works('goes')], [true, false], 'from before the project');
  await remove('stays');
  assert.equal((await owner.call('DELETE', `/api/projects/${id}`)).status, 200);
  await restore(both);
  assert.deepEqual([await works('stays'), await works('goes')], [false, false], 'the project was deleted');
});
