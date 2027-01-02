# Changelog

## 0.9.0
- The defaults are now the timings that held the unit's cloud link on a real purifier, instead of
  the first guesses: `pollInterval` 902 seconds, `activeInterval` 30 seconds, `activeSeconds` 300
  seconds. Existing configs keep whatever they have; only a fresh install gets these
- A `funding` field in `package.json` with the Bitcoin address published in the DPIShield README.
  The plugin is Certified by Homebridge, so the Homebridge UI shows its Donate button
- Nothing else changed: short sessions, the read-only default, the control switch and the
  troubleshooting behaviour are as they were in 0.7.0

## 0.7.0
- The plugin no longer holds one long-lived connection to the purifier. Each read is a short
  session: connect, log in, ask for the status, close again. A local connection that never closes
  can leave the unit off its own cloud service, which the Wisewell app shows as the unit offline
- `pollInterval` now means the gap between those short reads, and defaults to 120 seconds instead
  of a status request every 3 seconds
- New `activeInterval` (15 seconds) and `activeSeconds` (120 seconds): when the Home app asks for
  a value, or you change a setting, the plugin reads the purifier more often for a short while
- New `keepConnected` setting, off by default, brings back the old always-open connection
- A read that gets no answer is closed after 8 seconds and tried again on the next check
- Control changes still go out at once: if no session is open, one is opened for the write

## 0.6.7
- Publishing now happens from a GitHub release, the same way as the other two plugins, instead of a
  manual `npm publish` from a laptop. No behaviour changes
- `.github/workflows/publish.yml` publishes with OIDC trusted publishing, so there is no npm token
  anywhere and an expired login cannot stop a release
- `RELEASING.md`: the steps for this repository, including the one-time trusted publisher setup

## 0.6.6
- README: a "Certified by Homebridge" badge. Homebridge certified the plugin on 29 December 2026,
  and the badge always shows the result of the newest version
- README: the example host is 192.168.1.50, matching the current network
- This release also carries what 0.6.5 was going to: the author and the copyright line name KelixAU
  instead of a personal name. 0.6.5 itself was prepared but never published
- No behaviour changes

## 0.6.4
- Prepared for Homebridge's automated plugin checks: added the `supports-hap` keyword, and the settings
  screen now lists `required` as a list instead of a flag on the name field
- No behaviour changes
- package.json now has a `files` list, so the published package holds only the plugin, its settings
  screen, README, CHANGELOG and licence

## 0.6.3
- Removed the `tdsAsAccessories` setting. Splitting the readings into two accessories did not
  give them tiles of their own, so the setting earned nothing
- The two accessories it created are removed from Homebridge and from the Home app on the first
  start after upgrading, and both readings go back to the purifier tile
- README: the light reading is described as it appears in the Home app, including the Light
  summary the readings are listed in. The earlier note that light readings stay out of room
  summaries was wrong

## 0.6.2
- New setting, off by default: `tdsAsAccessories` publishes each TDS reading as its own
  accessory instead of a service on the purifier, so the Home app keeps the two apart
- Turning the setting off removes the two accessories and puts both readings back on the
  purifier

## 0.6.1
- README only: what the unit's interface does and does not expose, and a note asking Wisewell
  for a master power switch, hot and cold on/off, dispense and the child lock through an API or
  a firmware update

## 0.6.0
- Removed the accessory-name TDS display and its two settings. The accessory is called
  `Wisewell` again, or whatever `name` is set to
- If an earlier version renamed the accessory to something like `TDS 493-13`, the plugin puts
  the plain name back on the next start. Apple Home does not always take a name change on an
  accessory it already knows: if the old name stays, rename the tile in the Home app
- TDS services keep the 0.5.3 names, `Inlet TDS ppm` and `Outlet TDS ppm`

## 0.5.3
- TDS services renamed to Inlet TDS ppm and Outlet TDS ppm, because HomeKit rejects names ending in a bracket
- One "purifier online" line per run; reconnects are logged at debug level

## 0.5.2
- Logs every tile name change, the effective refresh interval at startup, and each refresh
  where the reading had not moved, so a still tile can be told apart from a broken one
- README notes that the Home app may need closing and reopening before a refreshed name shows

## 0.5.1
- Tile name shortened to the form TDS 493-13 (inlet then outlet) so it fits a small tile
- The name refresh interval is a setting, 30 minutes by default, 2 minutes at the lowest

## 0.5.0
- Hot water presets as a setting: three switches at 70, 85 and 95 instead of the thermostat dial
- Optional accessory name carrying the TDS readings, for example Wisewell In 390 Out 13, refreshed every 30 minutes

## 0.4.2
- The hot water thermostat is heat only. If the Home app still draws an Off option on some
  setups it cannot stick: the plugin puts it back to Heat on the next poll
- README gains a note asking Wisewell to expose the missing heating, cooling and lock controls

## 0.4.1
- TDS display is now a setting: light sensor (default), CO2 sensor, or air quality sensor
- Removed the fault contact sensor; the vendor app shows errors

## 0.4.0
- Removed the Dispense switch: the unit carries no dispense or child lock point over the LAN protocol
- README gains protocol notes and states the dispense and child lock limits

## 0.3.1
- Every service now sets ConfiguredName as well as Name, so cup and dispense switches keep their own labels when the Home app splits them into separate tiles

## 0.3.0
- Cup size switches (Small, Medium, Large) with radio behaviour, control mode only
- TDS shown as raw ppm, services renamed to match
- Removed the TDS scale option from the config schema

## 0.2.0
- One accessory with several services, replacing one accessory per reading
- Control mode: Dispense switch and hot water thermostat

## 0.1.0
- First release: filter life, inlet and outlet TDS, fault code, hot water setpoint
