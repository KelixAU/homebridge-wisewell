# Changelog

## 0.4.2
- The hot water thermostat is heat only: no Off, no Cool, no Auto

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
