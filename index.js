'use strict';

// Wisewell water purifier (Gizwits GAgent) over the local network.
// Read-only by default; control is behind config.enableControl.

const dgram = require('dgram');
const fs = require('fs');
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
// One short session per read: connect, log in, ask for status, close again.
// Holding the session open all the time is what keeps the purifier off its
// own cloud service, so by default the socket is closed between reads.

class Device {
  constructor(log, host, opts) {
    this.log = log;
    this.host = host;
    this.port = opts.port || TCP_PORT;
    this.idleMs = Math.max(5, opts.pollInterval || 120) * 1000;
    this.activeMs = Math.max(5, opts.activeInterval || 15) * 1000;
    const activeSeconds = opts.activeSeconds === undefined ? 120 : opts.activeSeconds;
    this.activeForMs = Math.max(0, activeSeconds) * 1000;
    this.keepConnected = !!opts.keepConnected;
    this.onStatus = opts.onStatus || (() => {});
    this.onOnline = opts.onOnline || (() => {});
    this.passcode = opts.passcode || null;
    this.onPasscode = opts.onPasscode || (() => {});
    this.freshPasscode = false;
    this.seq = 1;
    this.state = null;
    this.online = false;
    this.stopped = false;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.queue = [];
    this.pollTimer = null;
    this.guardTimer = null;
    this.hbTimer = null;
    this.closeTimer = null;
    this.loggedIn = false;
    this.activeUntil = 0;
    this.lingerUntil = 0;
    this.lastSessionAt = 0;
    this.lastStatus = 0;
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    this.drop();
  }

  clearTimers() {
    clearTimeout(this.pollTimer);
    clearTimeout(this.guardTimer);
    clearTimeout(this.closeTimer);
    clearInterval(this.hbTimer);
    this.pollTimer = null;
    this.guardTimer = null;
    this.closeTimer = null;
    this.hbTimer = null;
  }

  // the socket is gone: forget it without scheduling anything
  drop() {
    const sock = this.sock;
    this.sock = null;
    this.loggedIn = false;
    if (sock && !sock.destroyed) sock.destroy();
  }

  // how long to wait before the next session
  nextDelay() {
    return Date.now() < this.activeUntil ? this.activeMs : this.idleMs;
  }

  scheduleNext() {
    if (this.stopped) return;
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.open();
    }, this.nextDelay());
  }

  // HomeKit is looking, or something was just changed: read again soon
  wake() {
    if (this.stopped) return;
    this.activeUntil = Date.now() + this.activeForMs;
    if (this.sock) return;
    if (Date.now() - this.lastSessionAt < 5000) return;
    clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.open();
  }

  open() {
    if (this.stopped || this.sock) return;
    this.lastSessionAt = Date.now();
    this.buf = Buffer.alloc(0);
    this.loggedIn = false;
    this.freshPasscode = false;
    this.log.debug('connecting to ' + this.host + ':' + this.port);
    const sock = net.createConnection({ host: this.host, port: this.port });
    this.sock = sock;
    sock.setNoDelay(true);
    sock.setTimeout(this.keepConnected ? 15000 : 8000);

    sock.on('connect', () => {
      this.log.debug('connected, asking for the passcode');
      this.send(frame(0x0006));
    });
    sock.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.buf = parseFrames(this.buf, (flag, cmd, p) => this.handle(cmd, p));
    });
    sock.on('timeout', () => {
      this.log.debug('socket idle, closing');
      this.endSession();
    });
    sock.on('error', (e) => this.log.debug('socket error: ' + e.message));
    sock.on('close', () => {
      if (this.sock !== sock) return;
      this.sock = null;
      this.loggedIn = false;
      clearTimeout(this.guardTimer);
      clearTimeout(this.closeTimer);
      clearInterval(this.hbTimer);
      this.guardTimer = null;
      this.closeTimer = null;
      this.hbTimer = null;
      if (this.stopped) return;
      this.log.debug('connection closed, next check in ' + Math.round(this.nextDelay() / 1000) + 's');
      this.scheduleNext();
    });

    if (!this.keepConnected) {
      // a read never needs more than a moment: never leave the socket open
      this.guardTimer = setTimeout(() => {
        if (this.sock === sock) {
          this.log.debug('session took too long, closing');
          this.endSession();
        }
      }, 8000);
    }
  }

  // close the session on purpose, then wait for the next check
  endSession() {
    if (!this.sock) {
      this.scheduleNext();
      return;
    }
    this.log.debug('closing the session');
    clearTimeout(this.guardTimer);
    clearTimeout(this.closeTimer);
    clearInterval(this.hbTimer);
    this.guardTimer = null;
    this.closeTimer = null;
    this.hbTimer = null;
    this.drop();
    this.scheduleNext();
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
          this.endSession();
        }
        return;
      }
      this.passcode = Buffer.from(pc);
      this.freshPasscode = true;
      this.onPasscode(this.passcode);
      this.send(frame(0x0008, p.subarray(0, 2 + n)));
      return;
    }
    if (cmd === 0x0009) {
      if (p[0] !== 0) {
        this.log.warn('login refused by the purifier');
        if (!this.freshPasscode && this.passcode) {
          this.log.warn('the purifier did not hand out a passcode and refused the saved one: put it into pairing mode, then restart Homebridge');
          this.passcode = null;
          this.onPasscode(null);
        }
        this.endSession();
        return;
      }
      this.loggedIn = true;
      if (this.online) {
        this.log.debug('logged in again');
      } else {
        this.online = true;
        this.onOnline();
      }
      while (this.queue.length) this.send(this.queue.shift());
      this.send(frame(0x0090, Buffer.from([0x02])));
      if (this.keepConnected) {
        this.hbTimer = setInterval(() => this.send(frame(0x0015)), 10000);
        this.pollTimer = setInterval(() => {
          if (this.lastStatus && Date.now() - this.lastStatus > 30000) {
            this.log.debug('no status for 30s, reconnecting');
            this.drop();
            this.open();
            return;
          }
          this.send(frame(0x0090, Buffer.from([0x02])));
        }, this.idleMs);
      }
      return;
    }
    if ((cmd === 0x0091 || cmd === 0x0094) && p.length >= 23) {
      this.lastStatus = Date.now();
      this.state = decode(p.subarray(1, 23));
      this.onStatus(this.state);
      if (this.keepConnected) return;
      // a control frame's reply can trail the status, so linger a moment before letting go
      const wait = Math.max(50, this.lingerUntil - Date.now());
      clearTimeout(this.closeTimer);
      this.closeTimer = setTimeout(() => this.endSession(), wait);
      return;
    }
  }

  // control: P0 action 0x01, then a flags byte, then the values
  write(flags, values) {
    const seq = Buffer.alloc(4);
    seq.writeUInt32BE(this.seq++ >>> 0);
    const f = frame(0x0093, Buffer.concat([seq, Buffer.from([0x01, flags]), Buffer.from(values)]));
    this.activeUntil = Date.now() + this.activeForMs;
    this.lingerUntil = Date.now() + 1500;
    if (this.loggedIn) {
      this.send(f);
      return;
    }
    this.queue.push(f);
    if (this.queue.length > 4) this.queue.shift(); // only the newest changes matter
    if (!this.sock) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
      this.open();
    }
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
      activeInterval: this.config.activeInterval,
      activeSeconds: this.config.activeSeconds,
      keepConnected: this.config.keepConnected === true,
      passcode: this.config.passcode ? Buffer.from(this.config.passcode, 'ascii') : this.readSavedPasscode(),
      onPasscode: (pc) => this.saveSavedPasscode(pc),
      onStatus: (s) => this.applyStatus(s),
      onOnline: () => this.log.info('purifier online'),
    });
    this.device.start();
    this.log.info('reading the purifier every ' + (this.config.pollInterval || 120) +
      's when idle, in short sessions that leave its cloud connection alone');
  }

  // the unit's passcode is kept on disk so a restart does not depend on it handing one out again
  passcodePath() {
    try {
      return this.api.user.storagePath() + '/wisewell-passcode.json';
    } catch (e) {
      return null;
    }
  }

  readSavedPasscode() {
    const file = this.passcodePath();
    if (!file) return null;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved && typeof saved.passcode === 'string' && saved.passcode.length >= 10) {
        this.log.debug('using the passcode saved from a previous run');
        return Buffer.from(saved.passcode, 'ascii');
      }
    } catch (e) { /* no saved passcode yet */ }
    return null;
  }

  saveSavedPasscode(pc) {
    const file = this.passcodePath();
    if (!file) return;
    try {
      if (pc) {
        fs.writeFileSync(file, JSON.stringify({ passcode: pc.toString('ascii') }) + '\n');
      } else if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    } catch (e) {
      this.log.debug('could not save the passcode: ' + e.message);
    }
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

  // HomeKit asking for a value is a good moment to read the purifier again
  watch(service, characteristic) {
    if (!service || !characteristic) return;
    try {
      const ch = service.getCharacteristic(characteristic);
      ch.onGet(() => {
        if (this.device) this.device.wake();
        return ch.value;
      });
    } catch (e) {
      this.log.debug('could not add a refresh hook');
    }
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
      const ts = this.svc(acc, S.TemperatureSensor, 'Hot Water Setpoint', 'setpoint');
      this.watch(ts, C.CurrentTemperature);
      [70, 85, 95].forEach((celsius) => {
        const sw = this.svc(acc, S.Switch, 'Hot ' + celsius, 'preset' + celsius);
        sw.getCharacteristic(C.On).onSet((v) => this.onPreset(celsius, v, sw));
        this.watch(sw, C.On);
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
      this.watch(th, C.CurrentTemperature);
      const old = acc.getServiceById(S.TemperatureSensor, 'setpoint');
      if (old) acc.removeService(old);
    } else {
      const ts = this.svc(acc, S.TemperatureSensor, 'Hot Water Setpoint', 'setpoint');
      this.watch(ts, C.CurrentTemperature);
      const old = acc.getServiceById(S.Thermostat, 'setpoint');
      if (old) acc.removeService(old);
    }

    [1, 2, 3].forEach((n) => {
      const fm = this.svc(acc, S.FilterMaintenance, 'Filter ' + n, 'f' + n);
      this.watch(fm, C.FilterLifeLevel);
    });

    // TDS carrier. HomeKit has no TDS characteristic, so the reading rides on a
    // standard sensor type and each type surfaces in the Home app differently.
    const tdsAs = ['co2', 'airquality'].indexOf(this.config.tdsAs) === -1 ? 'light' : this.config.tdsAs;
    const carriers = { light: S.LightSensor, co2: S.CarbonDioxideSensor, airquality: S.AirQualitySensor };
    [['Inlet', 'tds-in'], ['Outlet', 'tds-out']].forEach(([which, sub]) => {
      Object.keys(carriers).forEach((mode) => {
        if (this.config.showTds === false || mode !== tdsAs) {
          const old = acc.getServiceById(carriers[mode], sub);
          if (old) acc.removeService(old);
        }
      });
      if (this.config.showTds === false) return;
      const svc = this.svc(acc, carriers[tdsAs], which + ' TDS ppm', sub);
      if (tdsAs === 'co2') svc.updateCharacteristic(C.CarbonDioxideDetected, 0);
      if (tdsAs === 'airquality') svc.updateCharacteristic(C.AirQuality, 0);
      const reading = { light: C.CurrentAmbientLightLevel, co2: C.CarbonDioxideLevel, airquality: C.AirQuality }[tdsAs];
      this.watch(svc, reading);
    });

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
        this.watch(cup, C.On);
      });
    } else {
      [0, 1, 2].forEach((i) => {
        const c = acc.getServiceById(S.Switch, 'cup' + i);
        if (c) acc.removeService(c);
      });
    }

    if (fresh) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
    this.main = acc;
    this.prune([uuid]);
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

  // drop any accessory the current settings do not use, so Home does not keep dead ones
  prune(keep) {
    const keepSet = new Set(keep);
    const stale = [];
    this.cached.forEach((a, u) => { if (!keepSet.has(u)) stale.push(a); });
    if (!stale.length) return;
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    stale.forEach((a) => this.cached.delete(a.UUID));
    this.log.info('removed ' + stale.length + ' ' +
      (stale.length === 1 ? 'accessory that is' : 'accessories that are') + ' no longer used');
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
        const light = acc.getServiceById(S.LightSensor, sub);
        if (light) light.updateCharacteristic(C.CurrentAmbientLightLevel, Math.max(0.0001, value));
        const co2 = acc.getServiceById(S.CarbonDioxideSensor, sub);
        if (co2) {
          co2.updateCharacteristic(C.CarbonDioxideLevel, Math.max(0, value));
          co2.updateCharacteristic(C.CarbonDioxideDetected, 0);
        }
        const aq = acc.getServiceById(S.AirQualitySensor, sub);
        if (aq) aq.updateCharacteristic(C.AirQuality, band(value));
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
