'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

// Load the real device driver without a Homey runtime or WebSocket connection.
const originalLoad = Module._load;
let SmartEVSEDevice;
try {
  Module._load = function (request, parent, isMain) {
    if (request === 'homey') return { Device: class {} };
    if (request === 'homey-api') return { HomeyAPI: {} };
    if (request === '../../lib/energy-dongle-client') return { EnergyDongleClient: class {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  SmartEVSEDevice = require('../drivers/smartevse/device');
} finally {
  Module._load = originalLoad;
}

const mainsCapabilities = ['mains_current_l1', 'mains_current_l2', 'mains_current_l3'];
const sensorboxCurrents = { TOTAL: 56, L1: 48, L2: 18, L3: -10 };

function fixture({ energyDongleEnabled = false, phaseCurrents = sensorboxCurrents } = {}) {
  const device = new SmartEVSEDevice();
  const settings = { energyDongleEnabled };
  const capabilities = new Map();
  const writes = [];
  const errors = [];
  const reads = [];
  const data = {
    car_connected: true,
    evse: { state: 'Charging', state_id: 2, nrofphases: 3 },
    ev_meter: { import_active_power: 7200, total_wh: 10000, charged_wh: 1200 },
    mode_id: 3,
    phase_currents: phaseCurrents,
  };

  device.homey = { i18n: { getLanguage: () => 'en' } };
  device.getSetting = key => settings[key];
  device.getCapabilityValue = key => capabilities.get(key) ?? null;
  device.setCapabilityValue = async (key, value) => {
    writes.push([key, value]);
    capabilities.set(key, value);
  };
  device._getJson = async path => {
    reads.push(path);
    assert.equal(path, '/settings');
    return data;
  };
  device._post = async () => assert.fail('Polling must not POST currents to SmartEVSE');
  device.setAvailable = () => { device.available = true; };
  device.log = () => {};
  device.error = (...args) => errors.push(args);

  const currents = () => mainsCapabilities.map(key => device.getCapabilityValue(key));
  const mainsWrites = () => writes.filter(([key]) => mainsCapabilities.includes(key) || key === 'mains_power_total');

  return { device, settings, data, currents, mainsWrites, writes, errors, reads };
}

test('normal polling publishes signed Sensorbox phase currents in amperes (issue #5)', async () => {
  const { device, currents, reads, mainsWrites, errors } = fixture();

  await device._pollOnce();

  assert.deepEqual(reads, ['/settings']);
  assert.deepEqual(currents(), [4.8, 1.8, -1]);
  assert.deepEqual(mainsWrites(), [
    ['mains_current_l1', 4.8],
    ['mains_current_l2', 1.8],
    ['mains_current_l3', -1],
  ]);
  assert.equal(device.getCapabilityValue('mains_power_total'), null);
  assert.equal(device.getCapabilityValue('measure_power'), 7200);
  assert.equal(device.getCapabilityValue('meter_power'), 10);
  assert.equal(device.getCapabilityValue('evcharger_charging_state'), 'plugged_in_charging');
  assert.equal(device.getCapabilityValue('charger_mode'), 'smart');
  assert.equal(device.available, true);
  assert.deepEqual(errors, []);
});

test('refreshes all three phases and does not discard zero or negative readings', async () => {
  const { device, data, currents } = fixture();

  await device._pollOnce();
  data.phase_currents = { TOTAL: -251, L1: 0, L2: -250, L3: -1 };
  await device._pollOnce();

  assert.deepEqual(currents(), [0, -25, -0.1]);
});

test('updates valid phases independently and preserves previous readings for invalid fields', async () => {
  const { device, data, currents, writes, mainsWrites } = fixture();

  await device._pollOnce();
  for (const invalid of [undefined, null, '48', false, NaN, Infinity, -Infinity]) {
    data.phase_currents = { L1: invalid, L3: 0 };
    writes.length = 0;
    await device._pollOnce();
    assert.deepEqual(currents(), [4.8, 1.8, 0]);
    assert.deepEqual(mainsWrites(), [['mains_current_l3', 0]]);
  }
});

test('missing or empty phase_currents never produces fabricated readings', async () => {
  const { device, data, currents, mainsWrites } = fixture();

  for (const phaseCurrents of [undefined, null, {}, { TOTAL: 56 }]) {
    data.phase_currents = phaseCurrents;
    await device._pollOnce();
    assert.deepEqual(currents(), [null, null, null]);
    assert.deepEqual(mainsWrites(), []);
  }
});

test('missing phase_currents preserves last known readings on subsequent polls', async () => {
  const { device, data, currents, writes, mainsWrites } = fixture();

  await device._pollOnce();
  delete data.phase_currents;
  writes.length = 0;
  await device._pollOnce();

  assert.deepEqual(currents(), [4.8, 1.8, -1]);
  assert.deepEqual(mainsWrites(), []);
});

test('legacy devices without the Dongle setting use SmartEVSE phase currents', async () => {
  const { device, settings, currents } = fixture();
  delete settings.energyDongleEnabled;

  await device._pollOnce();

  assert.deepEqual(currents(), [4.8, 1.8, -1]);
});

test('an enabled Energy Dongle has priority even before receiving its first frame', async () => {
  const { device, currents, mainsWrites } = fixture({ energyDongleEnabled: true });

  await device._pollOnce();

  assert.deepEqual(currents(), [null, null, null]);
  assert.deepEqual(mainsWrites(), []);
});

test('polling never overwrites existing Energy Dongle readings; disabling it restores REST currents', async () => {
  const { device, settings, currents, writes, mainsWrites } = fixture({ energyDongleEnabled: true });

  await device._handleEnergyDongleReading({ totalPowerW: -690, l1A: -3, l2A: 2, l3A: -2 });
  writes.length = 0;
  await device._pollOnce();

  assert.deepEqual(currents(), [-3, 2, -2]);
  assert.equal(device.getCapabilityValue('mains_power_total'), -690);
  assert.deepEqual(mainsWrites(), []);

  settings.energyDongleEnabled = false;
  await device._pollOnce();

  assert.deepEqual(currents(), [4.8, 1.8, -1]);
  assert.equal(device.getCapabilityValue('mains_power_total'), -690);
  assert.ok(mainsWrites().every(([capability]) => mainsCapabilities.includes(capability)));
});

test('a rejected capability update does not block other phases or normal polling', async () => {
  const { device, currents, errors } = fixture();
  const setCapabilityValue = device.setCapabilityValue;
  device.setCapabilityValue = async (key, value) => {
    if (key === 'mains_current_l1') throw new Error('Simulated Homey write failure');
    return setCapabilityValue(key, value);
  };

  await device._pollOnce();

  assert.deepEqual(currents(), [null, 1.8, -1]);
  assert.equal(device.getCapabilityValue('measure_power'), 7200);
  assert.equal(device.available, true);
  assert.equal(errors.length, 1);
  assert.match(errors[0][0], /mains_current_l1/);
});
