# homebridge-wisewell

[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-wisewell.json&style=flat&logo=homebridge&logoColor=white&label=)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)

Homebridge plugin for the **Wisewell Model 1** water purifier. It talks to the purifier
directly over your local network using the unit's own Gizwits GAgent protocol: no cloud
account, no vendor app, no internet connection.

Unofficial. Not affiliated with Wisewell or Gizwits.

## What you get in HomeKit

One accessory, with these services on it:

| Service | Shows |
| --- | --- |
| Hot Water | the 70-95 C hot water setpoint, heat only: a thermostat dial, or preset buttons at 70, 85 and 95 |
| Filter 1 / 2 / 3 | remaining filter life, % |
| Inlet TDS ppm | raw water TDS, carrier depends on the TDS display setting |
| Outlet TDS ppm | treated water TDS, same |
| Cup Small / Medium / Large | cup size switches with radio behaviour, control mode only |

## TDS display

HomeKit has no water-quality or TDS characteristic, so the reading has to ride on a standard
sensor type. Which one is a setting, because each shows up differently in the Home app:

| Setting | What you see | Cost |
| --- | --- | --- |
| `light` (default) | the exact ppm number, and the readings are listed in the Home app's Light summary for the room | the Home app labels it as a light reading, which is the wrong label for water |
| `co2` | ppm in the same unit, readable in the accessory details and by Siri ("what's the CO2 level on the purifier") | it is labelled as a CO2 sensor, and a CO2 sensor is a misleading name for water |
| `airquality` | a rating, excellent to poor, in the room summary | no number anywhere; the bands are a rough water-quality scale defined by this plugin, not by Wisewell |

Nothing here is a health measurement. Pick the one whose compromise you prefer.

With `light`, the two readings are listed in the Home app's Light summary for the room, next to
any other light levels, so they can be read without opening the accessory.

## Local only

The plugin discovers the purifier by UDP broadcast on port 12414, then opens a session on
TCP 12416: passcode handshake, login, status request, and control frames. Nothing is sent
anywhere else. There is no account, no token and no telemetry.

Each read is a short session: connect, log in, ask for the status, close again. The plugin does
not sit on the connection. The unit's Wi-Fi module carries this traffic and its link to
Wisewell's cloud, and a local client that never lets go can leave the unit off that cloud, which
shows up as the Wisewell app reporting it offline. The defaults below are the timings that held
the cloud link on a real unit; if the app still loses the unit, raise `pollInterval` further.

The purifier does not push state, so the plugin asks for status on an interval: 902 seconds when
nothing is looking, and every 30 seconds for five minutes after the Home app asks for a value or
you change a setting. HomeKit trails the physical panel by up to the current interval.

## Install

Through the Homebridge UI: **Plugins** tab, search for `Wisewell`, install, then add a
platform of type **Wisewell** in the **Config** tab and restart.

Or from a terminal:

```
npm install -g homebridge-wisewell
```

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | `Wisewell` | accessory name |
| `host` | auto | purifier IP. Leave blank to find it by broadcast; set it if discovery fails or the address changes |
| `pollInterval` | `902` | seconds between checks when nothing is asking. This is the interval that kept the Wisewell app online on a real unit; raise it further if the app shows the unit offline |
| `activeInterval` | `30` | seconds between checks while the Home app is open, or just after a change |
| `activeSeconds` | `300` | how long those faster checks last |
| `keepConnected` | `false` | hold the local connection open instead of closing it after each read. Not recommended: it can leave the unit off its cloud service |
| `showTds` | `true` | set `false` to hide the two TDS services |
| `tdsAs` | `light` | `light`, `co2` or `airquality`, see above |
| `setpointAs` | `thermostat` | `thermostat` for the dial, `presets` for switches at 70, 85 and 95 |
| `enableControl` | `false` | adds the hot water thermostat and the cup size switches |
| `passcode` | none | only needed if the unit stops handing out its passcode over the LAN |

```json
{
  "platforms": [
    {
      "platform": "Wisewell",
      "name": "Wisewell",
      "host": "192.168.1.50",
      "pollInterval": 902,
      "activeInterval": 30,
      "activeSeconds": 300,
      "tdsAs": "light",
      "setpointAs": "thermostat",
      "enableControl": true
    }
  ]
}
```

## Limitations, stated plainly

These are the gaps found after mapping the unit's own interface. Each one is what has not been
found so far on a Model 1, not a claim that it could never be done.

- **No master power switch.** Nothing in the unit's point map or in the state it reports has
  been found to turn the purifier on or off. The one writable on/off flag in the map was tried
  as a dispense trigger and does nothing, so it is not a power switch either.
- **No hot or cold on/off.** The heater and the cooler have no points of their own, and the
  vendor app has no such controls. The only heating the unit takes over the network is the hot
  water setpoint.
- **No dispense and no child lock.** Those two live between the front panel and the
  controller inside the unit and are not carried over the LAN protocol at all, so no
  software can drive them. The vendor app cannot either.
- **No fault reporting.** The unit does report an error code, but HomeKit has nowhere
  sensible to show a number like that, and a tile for it proved more noise than signal. The
  Wisewell app is the place to look for errors.
- **The thermostat has no Off.** The setpoint is a heat-only dial: the unit cannot be
  switched off over the network, so an Off option would be a control that does nothing. If
  the Home app still shows one on an older accessory, it snaps back to Heat on the next poll.
- **UV lamp life is not exposed.** The field reads 0 on a unit that has a UV lamp fitted, so
  its meaning is unresolved and the plugin leaves it out rather than show a wrong number.
- **The data point map is specific to the Model 1**, product key
  `a79e2046a5844d6b966f4258a28fe333`, firmware 4.1.4. Discovery only claims devices that
  report that product key. Other Wisewell models may use a different map.
- **A cup change can take a few seconds to land** the first time after a restart, because the
  plugin checks that the unit took the new value and retries with the other encoding if not.

### What is discoverable, and why that is the limit

The unit describes its own interface as a data point map: named fields, each marked writable or
read-only. Status arrives as one action byte plus a 22-byte data area, decoded in full in the
protocol notes below, and a control frame writes one point from that map at a time. So a
control the map does not name cannot be addressed, and a value the unit never reports cannot be
read. The list above is the edge of that interface as far as it has been mapped.

## A word to Wisewell

Reachable over the network today: the hot water setpoint, the cup size, and the readings listed
at the top of this page.

Not reachable, as far as we have been able to find: a master power switch, hot water on and
off, cold water on and off, dispense, and the child lock.

If you own one of these units and would like those controls in HomeKit, the useful move is to
ask Wisewell for them: a published API for those points, or a firmware update that adds them.
Nothing outside the unit can supply what its interface does not offer. Their support address is
support@wisewell.com, and enough requests is usually what moves this kind of thing.

## Protocol notes

Useful if you are filing an issue or reading a packet capture.

- Discovery: UDP broadcast to port 12414, reply carries device ID, MAC, product key and the
  cloud host. Session: TCP 12416.
- Commands: `0x0006` passcode, `0x0007` passcode reply, `0x0008` login, `0x0009` login
  result, `0x0090` status request, `0x0091` status, `0x0093` control, `0x0094` control reply,
  `0x0015`/`0x0016` heartbeat.
- The status payload is one action byte followed by a 22-byte data area: a head of six bytes
  (cup bits, setpoint, reset value) and a 16-byte telemetry blob.
- The blob carries filter life (three bytes), a UV field, a fault code, inlet TDS as two
  bytes big-endian, outlet TDS as one byte, and a run-time counter.
- **Dispense and child lock are absent from every frame the unit sends**, confirmed by
  watching the full status across real dispenses and lock changes. They are panel-to-MCU
  only. Do not expect a dispense command to appear in a future capture.
- Control is a `0x0093` frame: four-byte sequence number, action `0x01`, a flags byte, then
  the value for the flagged point. The setpoint and cup writes are verified on a real unit.

## Troubleshooting

- `purifier not found on the network`: set `host` in the config. Guest networks and access
  point isolation block the discovery broadcast.
- `device returned no passcode`: put the purifier into pairing mode, restart Homebridge, and
  the plugin will fetch a fresh passcode.
- `the Wisewell app shows the purifier offline`: the unit has dropped its link to Wisewell's
  cloud while HomeKit still works, because it carries both over the same Wi-Fi module. The plugin
  closes its connection after every read to leave room for the cloud, and the default intervals
  are the ones that kept the link up in testing; if the app still loses the unit, raise
  `pollInterval` and power-cycle the purifier so it re-registers.
- Turn on Homebridge debug logging to see the session and each status frame.

## License

MIT
