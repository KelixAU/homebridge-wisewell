# homebridge-wisewell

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
| Inlet TDS (ppm) | raw water TDS, carrier depends on the TDS display setting |
| Outlet TDS (ppm) | treated water TDS, same |
| Cup Small / Medium / Large | cup size switches with radio behaviour, control mode only |

## TDS display

HomeKit has no water-quality or TDS characteristic, so the reading has to ride on a standard
sensor type. Which one is a setting, because each shows up differently in the Home app:

| Setting | What you see | Cost |
| --- | --- | --- |
| `light` (default) | the exact ppm number on the tile | the Home app labels it as a light reading, and it stays out of the room summary |
| `co2` | ppm in the same unit, readable in the accessory details and by Siri ("what's the CO2 level on the purifier") | the tile is labelled as a CO2 sensor, and a CO2 sensor is a misleading name for water |
| `airquality` | a rating, excellent to poor, in the room summary | no number anywhere; the bands are a rough water-quality scale defined by this plugin, not by Wisewell |

Nothing here is a health measurement. Pick the one whose compromise you prefer.

## Local only

The plugin discovers the purifier by UDP broadcast on port 12414, then opens a session on
TCP 12416: passcode handshake, login, status request, and control frames. Nothing is sent
anywhere else. There is no account, no token and no telemetry.

The purifier does not push state, so the plugin asks for status on an interval (3 seconds by
default). HomeKit trails the physical panel by up to that interval.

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
| `pollInterval` | `3` | seconds between status requests |
| `showTds` | `true` | set `false` to hide the two TDS services |
| `tdsAs` | `light` | `light`, `co2` or `airquality`, see above |
| `setpointAs` | `thermostat` | `thermostat` for the dial, `presets` for switches at 70, 85 and 95 |
| `tileName` | `false` | put the TDS readings in the accessory name, see above |
| `tileNameMinutes` | `30` | how often that name is refreshed, 2 at the lowest |
| `enableControl` | `false` | adds the hot water thermostat and the cup size switches |
| `passcode` | none | only needed if the unit stops handing out its passcode over the LAN |

```json
{
  "platforms": [
    {
      "platform": "Wisewell",
      "name": "Wisewell",
      "host": "192.168.4.41",
      "pollInterval": 3,
      "tdsAs": "light",
      "setpointAs": "thermostat",
      "tileName": false,
      "enableControl": true
    }
  ]
}
```

## Limitations, stated plainly

- **No dispense and no child lock.** Those two live between the front panel and the
  controller inside the unit and are not carried over the LAN protocol at all, so no
  software can drive them. The vendor app cannot either.
- **No fault reporting.** The unit does report an error code, but HomeKit has nowhere
  sensible to show a number like that, and a tile for it proved more noise than signal. The
  Wisewell app is the place to look for errors.
- **Heater and cooler cannot be switched.** The purifier's data model has no heater or
  cooler points, and the vendor app has no such controls. There is nothing to expose.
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

## Showing TDS on the tile

The Home app shows one value per tile, and a sensor tile is the only place a number appears.
If you would rather see both readings on the accessory tile itself, set `tileName` to true and
the accessory is renamed to something like `TDS 493-13` (inlet, then outlet), refreshed every
30 minutes and once at startup, with `tileNameMinutes` to change the interval (2 minutes is
the lowest). Keep the tile at the large size: the small tile truncates it. Apple Home does
not always redraw a refreshed name straight away, so if the numbers look stale, close and
reopen the Home app.

Three things to know before you turn it on:

- Apple Home caches accessory names once an accessory has been added. The first rename usually
  lands, later ones may not, and if nothing changes, remove the accessory and add it again.
- The plugin owns that name, so a name you set in the Home app will be overwritten at the next
  refresh.
- Siri uses the accessory name, so voice commands become long. The cup and preset switches
  keep their own short names.

Off by default.

## A word to Wisewell

As far as we have been able to find, these units do not expose on/off switches for heating
or cooling, or a temperature setting for cooling, over the network. Dispense and the child
lock are not exposed either. What is reachable is the hot water setpoint, the cup size and
the readings listed above.

If you would like those missing controls, the most useful thing you can do is write to
Wisewell and ask them to expose the relevant APIs, or to ship a firmware update that does.
Enough requests is usually what moves this kind of thing. Their support address is
support@wisewell.com.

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
- A refreshed accessory name not showing: close and reopen the Home app. Home caches tile
  names until it redraws.
- Turn on Homebridge debug logging to see the session and each status frame.

## License

MIT
