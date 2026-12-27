'use strict';

// Wisewell water purifier (Gizwits GAgent) over the local network.
// Read-only by default; control is behind config.enableControl.

const dgram = require('dgram');
const net = require('net');

const PLUGIN_NAME = 'homebridge-wisewell';
const PLATFORM_NAME = 'Wisewell';

const DISCOVERY_PORT = 12414;
const TCP_PORT = 12416;
const DISCOVER = Buffer.from('0000000303000003', 'hex');
const PRODUCT_KEY = 'a79e2046a5844d6b966f4258a28fe333';

// ---------- protocol ----------

function frame(cmd, payload) {
  payload = payload || Buffer.alloc(0);
  const body = Buffer.concat([Buffer.from([0x00, (cmd >> 8) & 0xff, cmd & 0xff]), payload]);
  const len = [];
  let n = body.length;
  do {
    let b = n & 0x7f;
    n >>= 7;
    if (n) b |= 0x80;
    len.push(b);
  } while (n);
  return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x03]), Buffer.from(len), body]);
}

// pull complete frames out of buf; returns the leftover bytes
function parseFrames(buf, onFrame) {
  let off = 0;
  for (;;) {
    if (buf.length - off < 5) break;
    if (!(buf[off] === 0 && buf[off + 1] === 0 && buf[off + 2] === 0 && buf[off + 3] === 3)) {
      off += 1;
      continue;
    }
    let i = off + 4;
    let len = 0;
    let shift = 0;
    let b;
    let complete = false;
    for (;;) {
      if (i >= buf.length) break;
      b = buf[i++];
      len |= (b & 0x7f) << shift;
      shift += 7;
      if (!(b & 0x80)) { complete = true; break; }
    }
    if (!complete || buf.length < i + len) break;
    const body = buf.subarray(i, i + len);
    onFrame(body[0], body.readUInt16BE(1), body.subarray(3));
    off = i + len;
  }
  return buf.subarray(off);
}

function parseDiscovery(payload) {
  try {
    let i = 0;
    const field = () => {
      const n = payload.readUInt16BE(i);
      const v = payload.subarray(i + 2, i + 2 + n);
      i += 2 + n;
      return v;
    };
    const did = field().toString('ascii');
    const mac = field().toString('hex').match(/../g).join(':').toUpperCase();
    field(); // firmware version string
    const pk = field().toString('ascii');
    i += 8; // mcu attribute flags
    const end = payload.indexOf(0, i);
    const host = payload.subarray(i, end === -1 ? payload.length : end).toString('ascii');
    return { did, mac, productKey: pk, cloud: host };
  } catch (e) {
    return null;
  }
}

// area = the 22-byte data area: head (6 bytes) + telemetry blob (16 bytes)
function decode(area) {
  const b = area.subarray(6, 22);
  return {
    open: !!(area[0] & 0x01),
    cup: (area[0] >> 1) & 0x03,
    setpoint: area[1] + 70,
    filter1: b[0],
    filter2: b[1],
    filter3: b[2],
    uv: b[3],
    error: b[4],
    inletTds: b.readUInt16BE(5),
    outletTds: b[7],
    runtime: b.readUInt16BE(13),
    raw: area.toString('hex'),
  };
}

// rough water-quality band for the air quality carrier, ppm -> HomeKit rating
function band(ppm) {
  if (ppm <= 150) return 1;   // excellent
  if (ppm <= 300) return 2;   // good
  if (ppm <= 450) return 3;   // fair
  if (ppm <= 650) return 4;   // inferior
  return 5;                   // poor
}

// ---------- device session ----------

class Device {
  constructor(log, host, opts) {
    this.log = log;
    this.host = host;
    this.pollMs = (opts.pollInterval || 3) * 1000;
    this.onStatus = opts.onStatus || (() => {});
    this.onOnline = opts.onOnline || (() => {});
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.passcode = opts.passcode || null;
    this.seq = 1;
    this.state = null;
    this.online = false;
    this.lastStatus = 0;
    this.stopped = false;
    this.timers = [];
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    if (this.sock) this.sock.destroy();
  }

  clearTimers() {
    this.timers.forEach((t) => clearInterval(t));
    this.timers = [];
  }

  connect() {
    if (this.stopped) return;
    if (this.sock && !this.sock.destroyed) {
      this.log.debug('closing the previous connection before reconnecting');
      this.sock.destroy();
    }
    this.log.debug('connecting to ' + this.host + ':' + TCP_PORT);
    this.buf = Buffer.alloc(0);
    this.sock = net.createConnection({ host: this.host, port: TCP_PORT });
    this.sock.setNoDelay(true);
    this.sock.setTimeout(15000);

    this.sock.on('connect', () => {
      this.log.debug('connected, asking for the passcode');
      this.send(frame(0x0006));
    });
    this.sock.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.buf = parseFrames(this.buf, (flag, cmd, p) => this.handle(cmd, p));
    });
    this.sock.on('timeout', () => {
      this.log.debug('socket idle, reconnecting');
      this.sock.destroy();
    });
    this.sock.on('error', (e) => this.log.debug('socket error: ' + e.message));
    this.sock.on('close', () => {
      this.clearTimers();
      if (this.stopped) return;
      this.log.debug('connection closed, retrying in 5s');
      const t = setTimeout(() => this.connect(), 5000);
      this.timers.push(t);
    });
  }

  send(buf) {
    if (this.sock && !this.sock.destroyed) this.sock.write(buf);
  }

  handle(cmd, p) {
    if (cmd === 0x0007) {
      const n = p.readUInt16BE(0);
      const pc = p.subarray(2, 2 + n);
      if (n === 0) {
        if (this.passcode) {
          this.log.debug('device returned no passcode, using the cached one');
          this.send(frame(0x0008, Buffer.concat([Buffer.from([0x00, this.passcode.length]), this.passcode])));
        } else {
          this.log.warn('device returned no passcode. Put the purifier into pairing mode, then restart Homebridge.');
        }
        return;
      }
      this.passcode = Buffer.from(pc);
      this.send(frame(0x0008, p.subarray(0, 2 + n)));
      return;
    }
    if (cmd === 0x0009) {
      if (p[0] !== 0) {
        this.log.warn('login refused by the purifier');
        this.sock.destroy();
        return;
      }
      this.log.debug('logged in');
      if (this.online) {
        this.log.debug('logged in again after a reconnect');
      } else {
        this.online = true;
        this.onOnline();
      }
      this.send(frame(0x0090, Buffer.from([0x02])));
      this.timers.push(setInterval(() => {
        if (this.lastStatus && Date.now() - this.lastStatus > 30000) {
          this.log.debug('no status for 30s, reconnecting');
          this.sock.destroy();
          return;
        }
        this.send(frame(0x0090, Buffer.from([0x02])));
      }, this.pollMs));
      this.timers.push(setInterval(() => this.send(frame(0x0015)), 10000));
      return;
    }
    if ((cmd === 0x0091 || cmd === 0x0094) && p.length >= 23) {
      this.lastStatus = Date.now();
      this.state = decode(p.subarray(1, 23));
      this.onStatus(this.state);
      return;
    }
  }

  // control: P0 action 0x01, then a flags byte, then the values
  write(flags, values) {
    const seq = Buffer.alloc(4);
    seq.writeUInt32BE(this.seq++ >>> 0);
    this.send(frame(0x0093, Buffer.concat([seq, Buffer.from([0x01, flags]), Buffer.from(values)])));
  }

  setSetpoint(celsius) {
    const raw = Math.max(0, Math.min(25, Math.round(celsius) - 70));
    this.write(0x04, [raw]);
  }

  // cup size is an enum: the flag bit marks it, the value follows in the data area
  setCup(value, shift) {
    const open = this.state && this.state.open ? 0x01 : 0x00;
    this.write(0x02 | open, [value * (shift || 2)]);
  }
}

// ---------- platform ----------

class WisewellPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.hap = api.hap;
    this.cached = new Map();
    this.device = null;
    this.did = null;
    this.main = null;
    this.cupShift = 2;
    this.cupWanted = null;
    this.tdsAcc = {};
    this.tdsKeep = [];
    api.on('didFinishLaunching', () => this.boot());
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  uuid(key) {
    return this.hap.uuid.generate('wisewell-' + key);
  }

  async resolveHost() {
    if (this.config.host) return this.config.host;
    this.log.info('searching the local network for the purifier');
    const found = await new Promise((resolve) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const hits = [];
      const done = () => { try { sock.close(); } catch (e) { /* ignore */ } resolve(hits); };
      sock.on('message', (msg, rinfo) => {
        const got = [];
        parseFrames(msg, (flag, cmd, p) => got.push({ cmd, p }));
        got.filter((f) => f.cmd === 0x0004).forEach((f) => {
          const info = parseDiscovery(f.p);
          if (info && info.productKey === PRODUCT_KEY) hits.push(Object.assign(info, { host: rinfo.address }));
        });
      });
      sock.on('error', () => done());
      sock.bind(() => {
        try { sock.setBroadcast(true); } catch (e) { /* ignore */ }
        for (let i = 0; i < 3; i++) sock.send(DISCOVER, DISCOVERY_PORT, '255.255.255.255');
      });
      setTimeout(done, 4000);
    });
    if (found.length) {
      this.did = found[0].did;
      this.log.info('found purifier at ' + found[0].host + ' (' + found[0].did + ')');
      return found[0].host;
    }
    return null;
  }

  async boot() {
    const host = await this.resolveHost();
    if (!host) {
      this.log.warn('purifier not found on the network; set host in the plugin config');
      return;
    }
    this.buildAccessory();
    this.device = new Device(this.log, host, {
      pollInterval: this.config.pollInterval,
      passcode: this.config.passcode ? Buffer.from(this.config.passcode, 'ascii') : null,
      onStatus: (s) => this.applyStatus(s),
      onOnline: () => this.log.info('purifier online'),
    });
    this.device.start();
  }

  // earlier versions could rename the accessory to TDS <in>-<out>; put the plain name back
  restoreName(acc, wanted) {
    const C = this.hap.Characteristic;
    const info = acc.getService(this.hap.Service.AccessoryInformation);
    if (!info) return;
    const read = (type) => {
      if (!type) return '';
      try {
        const ch = info.getCharacteristic(type);
        return ch && typeof ch.value === 'string' ? ch.value : '';
      } catch (e) {
        return '';
      }
    };
    const shown = read(C.ConfiguredName) || read(C.Name);
    if (!/^TDS \d+-\d+$/.test(shown)) return;
    this.log.info('accessory name: ' + shown + ' -> ' + wanted);
    try { info.updateCharacteristic(C.Name, wanted); } catch (e) { /* older HAP */ }
    if (C.ConfiguredName) {
      try { info.updateCharacteristic(C.ConfiguredName, wanted); } catch (e) { /* older HAP */ }
    }
    if (acc.displayName !== wanted) acc.displayName = wanted;
  }

  // every control lives on one accessory, as separate services
  svc(acc, type, name, subtype) {
    const C = this.hap.Characteristic;
    let s = acc.getServiceById(type, subtype);
    if (!s) s = acc.addService(type, name, subtype);
    s.setCharacteristic(C.Name, name);
    // ConfiguredName is what the Home app shows when a service is split into its own tile
    if (C.ConfiguredName) {
      try {
        s.setCharacteristic(C.ConfiguredName, name);
      } catch (e) {
        this.log.debug('could not set ConfiguredName on ' + name);
      }
    }
    return s;
  }

  buildAccessory() {
    const S = this.hap.Service;
    const C = this.hap.Characteristic;
    const control = !!this.config.enableControl;
    const uuid = this.uuid('main');
    const wanted = this.config.name || 'Wisewell';
    let acc = this.cached.get(uuid);
    const fresh = !acc;
    if (!acc) {
      acc = new this.api.platformAccessory(wanted, uuid);
      this.cached.set(uuid, acc);
    } else {
      this.restoreName(acc, wanted);
    }

    acc.getService(S.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Wisewell')
      .setCharacteristic(C.Model, 'Model 1')
      .setCharacteristic(C.SerialNumber, this.did || this.config.host || 'local');

    // primary service first, so Home shows it on the tile
    const presets = control && this.config.setpointAs === 'presets';
    if (presets) {
      const old = acc.getServiceById(S.Thermostat, 'setpoint');
      if (old) acc.removeService(old);
      this.svc(acc, S.TemperatureSensor, 'Hot Water Setpoint', 'setpoint');
      [70, 85, 95].forEach((celsius) => {
        const sw = this.svc(acc, S.Switch, 'Hot ' + celsius, 'preset' + celsius);
        sw.getCharacteristic(C.On).onSet((v) => this.onPreset(celsius, v, sw));
      });
    } else if (control) {
      [70, 85, 95].forEach((celsius) => {
        const old = acc.getServiceById(S.Switch, 'preset' + celsius);
        if (old) acc.removeService(old);
      });
      const th = this.svc(acc, S.Thermostat, 'Hot Water', 'setpoint');
      // heat only: no Off, no Cool, no Auto
      th.getCharacteristic(C.TargetHeatingCoolingState)
        .setProps({ validValues: [1], minValue: 1, maxValue: 1 })
        .onSet((v) => { if (v !== 1) th.updateCharacteristic(C.TargetHeatingCoolingState, 1); });
      th.getCharacteristic(C.CurrentHeatingCoolingState)
        .setProps({ validValues: [1] });
      th.getCharacteristic(C.TargetTemperature)
        .setProps({ minValue: 70, maxValue: 95, minStep: 1 })
        .onSet((v) => this.device && this.device.setSetpoint(v));
      th.updateCharacteristic(C.TargetHeatingCoolingState, 1);
      th.updateCharacteristic(C.CurrentHeatingCoolingState, 1);
      const old = acc.getServiceById(S.TemperatureSensor, 'setpoint');
      if (old) acc.removeService(old);
    } else {
      this.svc(acc, S.TemperatureSensor, 'Hot Water Setpoint', 'setpoint');
      const old = acc.getServiceById(S.Thermostat, 'setpoint');
      if (old) acc.removeService(old);
    }

    [1, 2, 3].forEach((n) => this.svc(acc, S.FilterMaintenance, 'Filter ' + n, 'f' + n));

    // TDS carrier. HomeKit has no TDS characteristic, so the reading rides on a
    // standard sensor type and each type surfaces in the Home app differently.
    const separate = !!this.config.tdsAsAccessories && this.config.showTds !== false;
    const tdsAs = ['co2', 'airquality'].indexOf(this.config.tdsAs) === -1 ? 'light' : this.config.tdsAs;
    const carriers = { light: S.LightSensor, co2: S.CarbonDioxideSensor, airquality: S.AirQualitySensor };
    [['Inlet', 'tds-in'], ['Outlet', 'tds-out']].forEach(([which, sub]) => {
      Object.keys(carriers).forEach((mode) => {
        if (separate || this.config.showTds === false || mode !== tdsAs) {
          const old = acc.getServiceById(carriers[mode], sub);
          if (old) acc.removeService(old);
        }
      });
      if (separate || this.config.showTds === false) return;
      const svc = this.svc(acc, carriers[tdsAs], which + ' TDS ppm', sub);
      if (tdsAs === 'co2') svc.updateCharacteristic(C.CarbonDioxideDetected, 0);
      if (tdsAs === 'airquality') svc.updateCharacteristic(C.AirQuality, 0);
    });
    this.buildTdsAccessories(separate, tdsAs, carriers);

    // the fault code has no sensible HomeKit home, and the vendor app shows it
    const oldError = acc.getServiceById(S.ContactSensor, 'error');
    if (oldError) acc.removeService(oldError);

    // the unit has no dispense point on the LAN protocol, so never expose one
    const oldDispense = acc.getServiceById(S.Switch, 'dispense');
    if (oldDispense) acc.removeService(oldDispense);

    if (control) {
      ['Small', 'Medium', 'Large'].forEach((label, i) => {
        const cup = this.svc(acc, S.Switch, 'Cup ' + label, 'cup' + i);
        cup.getCharacteristic(C.On).onSet((v) => this.onCup(i, v, cup));
      });
    } else {
      [0, 1, 2].forEach((i) => {
        const c = acc.getServiceById(S.Switch, 'cup' + i);
        if (c) acc.removeService(c);
      });
    }

    if (fresh) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
    this.main = acc;
    this.prune([uuid].concat(this.tdsKeep));
  }

  // preset buttons: on writes that temperature, off only re-asserts
  onPreset(celsius, on, service) {
    const C = this.hap.Characteristic;
    if (!on) {
      if (this.device && this.device.state && this.device.state.setpoint === celsius) {
        service.updateCharacteristic(C.On, true);
      }
      return;
    }
    if (this.device) this.device.setSetpoint(celsius);
  }

  // three switches acting as one radio: on sets, off only re-asserts
  onCup(index, on, service) {
    const C = this.hap.Characteristic;
    if (!on) {
      if (this.device && this.device.state && this.device.state.cup === index) {
        service.updateCharacteristic(C.On, true);
      }
      return;
    }
    this.cupWanted = { value: index, at: Date.now(), retried: false };
    if (this.device) this.device.setCup(index, this.cupShift);
  }

  // optional: one accessory per TDS reading. The Home app hands a tile to an accessory
  // rather than to each service inside it, so this is the only way to keep the readings
  // apart from the purifier; a sensor it cannot control still tends to sit in the room
  // status strip rather than in the tile grid.
  buildTdsAccessories(on, tdsAs, carriers) {
    const S = this.hap.Service;
    const C = this.hap.Characteristic;
    const keep = [];
    this.tdsAcc = {};
    if (on) {
      [['Inlet', 'tds-in'], ['Outlet', 'tds-out']].forEach(([which, sub]) => {
        const uuid = this.uuid('acc-' + sub);
        const name = which + ' TDS ppm';
        let a = this.cached.get(uuid);
        const fresh = !a;
        if (!a) {
          a = new this.api.platformAccessory(name, uuid);
          this.cached.set(uuid, a);
        }
        a.getService(S.AccessoryInformation)
          .setCharacteristic(C.Manufacturer, 'Wisewell')
          .setCharacteristic(C.Model, 'Model 1')
          .setCharacteristic(C.SerialNumber, (this.did || this.config.host || 'local') + ' ' + which);
        Object.keys(carriers).forEach((mode) => {
          if (mode !== tdsAs) {
            const old = a.getServiceById(carriers[mode], sub);
            if (old) a.removeService(old);
          }
        });
        const svc = this.svc(a, carriers[tdsAs], name, sub);
        if (tdsAs === 'co2') svc.updateCharacteristic(C.CarbonDioxideDetected, 0);
        if (tdsAs === 'airquality') svc.updateCharacteristic(C.AirQuality, 0);
        if (fresh) {
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [a]);
          this.log.info('added ' + name + ' as its own accessory');
        }
        this.tdsAcc[sub] = a;
        keep.push(uuid);
      });
    }
    this.tdsKeep = keep;
  }

  // drop any accessory the current settings do not use, so Home does not keep dead ones
  prune(keep) {
    const keepSet = new Set(keep);
    const stale = [];
    this.cached.forEach((a, u) => { if (!keepSet.has(u)) stale.push(a); });
    if (!stale.length) return;
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    stale.forEach((a) => this.cached.delete(a.UUID));
    this.log.info('removed ' + stale.length + ' old ' +
      (stale.length === 1 ? 'accessory' : 'accessories'));
  }

  applyStatus(s) {
    this.log.debug('status ' + s.raw);
    const acc = this.main;
    if (!acc) return;
    const S = this.hap.Service;
    const C = this.hap.Characteristic;

    [1, 2, 3].forEach((n) => {
      const svc = acc.getServiceById(S.FilterMaintenance, 'f' + n);
      if (svc) svc.updateCharacteristic(C.FilterLifeLevel, Math.max(0, Math.min(100, s['filter' + n])));
    });

    if (this.config.showTds !== false) {
      const push = (sub, value) => {
        // the reading lives either on the main accessory or on its own one
        const hosts = [acc];
        if (this.tdsAcc && this.tdsAcc[sub]) hosts.push(this.tdsAcc[sub]);
        hosts.forEach((h) => {
          const light = h.getServiceById(S.LightSensor, sub);
          if (light) light.updateCharacteristic(C.CurrentAmbientLightLevel, Math.max(0.0001, value));
          const co2 = h.getServiceById(S.CarbonDioxideSensor, sub);
          if (co2) {
            co2.updateCharacteristic(C.CarbonDioxideLevel, Math.max(0, value));
            co2.updateCharacteristic(C.CarbonDioxideDetected, 0);
          }
          const aq = h.getServiceById(S.AirQualitySensor, sub);
          if (aq) aq.updateCharacteristic(C.AirQuality, band(value));
        });
      };
      push('tds-in', s.inletTds);
      push('tds-out', s.outletTds);
    }

    if (this.config.enableControl && this.config.setpointAs === 'presets') {
      [70, 85, 95].forEach((celsius) => {
        const sw = acc.getServiceById(S.Switch, 'preset' + celsius);
        if (sw) sw.updateCharacteristic(C.On, s.setpoint === celsius);
      });
      const t = acc.getServiceById(S.TemperatureSensor, 'setpoint');
      if (t) t.updateCharacteristic(C.CurrentTemperature, s.setpoint);
    }

    if (this.config.enableControl) {
      [0, 1, 2].forEach((i) => {
        const c = acc.getServiceById(S.Switch, 'cup' + i);
        if (c) c.updateCharacteristic(C.On, s.cup === i);
      });
      if (this.cupWanted) {
        if (s.cup === this.cupWanted.value) {
          this.cupWanted = null;
        } else if (Date.now() - this.cupWanted.at > 5000) {
          if (!this.cupWanted.retried) {
            this.cupWanted.retried = true;
            this.cupWanted.at = Date.now();
            this.cupShift = this.cupShift === 2 ? 1 : 2;
            this.log.info('cup change not reflected yet, retrying with the other value encoding');
            if (this.device) this.device.setCup(this.cupWanted.value, this.cupShift);
          } else {
            this.log.warn('cup change was not confirmed by the purifier');
            this.cupWanted = null;
          }
        }
      }
      const th = acc.getServiceById(S.Thermostat, 'setpoint');
      if (th) {
        th.updateCharacteristic(C.CurrentTemperature, s.setpoint);
        th.updateCharacteristic(C.TargetTemperature, s.setpoint);
        th.updateCharacteristic(C.TargetHeatingCoolingState, 1);
        th.updateCharacteristic(C.CurrentHeatingCoolingState, 1);
      }
    } else if (!(this.config.enableControl && this.config.setpointAs === 'presets')) {
      const t = acc.getServiceById(S.TemperatureSensor, 'setpoint');
      if (t) t.updateCharacteristic(C.CurrentTemperature, s.setpoint);
    }

  }
}

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, WisewellPlatform);
};
module.exports._test = { frame, parseFrames, parseDiscovery, decode, Device, WisewellPlatform };
