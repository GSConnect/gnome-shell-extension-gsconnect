#!/usr/bin/env python3

# SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
#
# SPDX-License-Identifier: GPL-2.0-or-later

"""Virtual drawing tablet backed by Linux uinput.

GJS cannot issue the ioctl() calls needed to create a uinput device, so the
digitizer plugin runs this small helper as a subprocess. It only uses the
Python standard library.

Protocol: one JSON object per line on stdin.

    {"type": "start", "name": str, "width": int, "height": int,
     "resolutionX": int, "resolutionY": int}
    {"type": "event", "active": bool, "touching": bool, "tool": str,
     "x": int, "y": int, "pressure": float}  (all event fields optional)
    {"type": "end"}

Replies are one line each on stdout: "ok" after a session starts, or
"error: <message>" when something fails. The helper exits when stdin closes,
destroying any virtual device it created.

The device mirrors the one created by KDE Connect's digitizer plugin:
https://invent.kde.org/network/kdeconnect-kde/-/tree/master/plugins/digitizer
"""

import fcntl
import json
import os
import platform
import struct
import sys

# linux/input-event-codes.h
EV_SYN = 0x00
EV_KEY = 0x01
EV_ABS = 0x03
SYN_REPORT = 0
BTN_TOOL_PEN = 0x140
BTN_TOOL_RUBBER = 0x141
BTN_TOUCH = 0x14A
ABS_X = 0x00
ABS_Y = 0x01
ABS_PRESSURE = 0x18
INPUT_PROP_POINTER = 0x00
INPUT_PROP_DIRECT = 0x01
BUS_VIRTUAL = 0x06

PRESSURE_MAX = 1023

# struct uinput_setup: struct input_id (4 x u16), char name[80], u32
UINPUT_SETUP = struct.Struct("4H80sI")
# struct uinput_abs_setup: u16 code, (padding), struct input_absinfo (6 x s32)
UINPUT_ABS_SETUP = struct.Struct("H2x6i")
# struct input_event: struct timeval (2 x long), u16 type, u16 code, s32 value
INPUT_EVENT = struct.Struct("llHHi")


def _ioc(direction, nr, size):
    """Build an ioctl request number for the 'U' (uinput) type."""
    machine = platform.machine()
    if machine.startswith(("ppc", "powerpc", "mips", "sparc")):
        none, write, size_bits = 1, 4, 13
    else:
        none, write, size_bits = 0, 1, 14
    dir_bits = write if direction == "w" else none
    return (dir_bits << (16 + size_bits)) | (size << 16) | (ord("U") << 8) | nr


UI_DEV_CREATE = _ioc(None, 1, 0)
UI_DEV_DESTROY = _ioc(None, 2, 0)
UI_DEV_SETUP = _ioc("w", 3, UINPUT_SETUP.size)
UI_ABS_SETUP = _ioc("w", 4, UINPUT_ABS_SETUP.size)
UI_SET_EVBIT = _ioc("w", 100, 4)
UI_SET_KEYBIT = _ioc("w", 101, 4)
UI_SET_ABSBIT = _ioc("w", 103, 4)
UI_SET_PROPBIT = _ioc("w", 110, 4)


class TabletDevice:
    """A virtual pen tablet, alive between start() and stop()."""

    def __init__(self, path="/dev/uinput"):
        self.path = path
        self.fd = None

    def start(self, name, width, height, resolution_x, resolution_y):
        self.stop()

        fd = os.open(self.path, os.O_WRONLY | os.O_NONBLOCK)
        try:
            fcntl.ioctl(fd, UI_SET_PROPBIT, INPUT_PROP_DIRECT)
            fcntl.ioctl(fd, UI_SET_PROPBIT, INPUT_PROP_POINTER)

            fcntl.ioctl(fd, UI_SET_EVBIT, EV_SYN)
            fcntl.ioctl(fd, UI_SET_EVBIT, EV_KEY)
            for code in (BTN_TOOL_PEN, BTN_TOOL_RUBBER, BTN_TOUCH):
                fcntl.ioctl(fd, UI_SET_KEYBIT, code)

            fcntl.ioctl(fd, UI_SET_EVBIT, EV_ABS)
            axes = (
                (ABS_X, max(int(width) - 1, 1), int(resolution_x)),
                (ABS_Y, max(int(height) - 1, 1), int(resolution_y)),
                (ABS_PRESSURE, PRESSURE_MAX, 0),
            )
            for code, maximum, resolution in axes:
                fcntl.ioctl(fd, UI_SET_ABSBIT, code)
                # value, minimum, maximum, fuzz, flat, resolution
                absinfo = UINPUT_ABS_SETUP.pack(
                    code, 0, 0, maximum, 0, 0, resolution
                )
                fcntl.ioctl(fd, UI_ABS_SETUP, absinfo)

            encoded_name = name.encode("utf-8")[:79]
            setup = UINPUT_SETUP.pack(BUS_VIRTUAL, 0, 0, 0, encoded_name, 0)
            fcntl.ioctl(fd, UI_DEV_SETUP, setup)
            fcntl.ioctl(fd, UI_DEV_CREATE)
        except OSError:
            os.close(fd)
            raise

        self.fd = fd

    def stop(self):
        if self.fd is None:
            return
        try:
            fcntl.ioctl(self.fd, UI_DEV_DESTROY)
        except OSError:
            pass
        os.close(self.fd)
        self.fd = None

    def _write(self, events):
        if not events:
            return
        events.append((EV_SYN, SYN_REPORT, 0))
        data = b"".join(INPUT_EVENT.pack(0, 0, *event) for event in events)
        os.write(self.fd, data)

    def tool_event(self, event):
        """Translate one kdeconnect.digitizer packet body into input events.

        This follows LinuxDigitizerImpl::onToolEvent() in KDE Connect.
        """
        if self.fd is None:
            return

        events = []

        if event.get("active") is False:
            # The tool left the drawing area: release everything.
            events += [
                (EV_KEY, BTN_TOOL_PEN, 0),
                (EV_KEY, BTN_TOOL_RUBBER, 0),
                (EV_KEY, BTN_TOUCH, 0),
                (EV_ABS, ABS_PRESSURE, 0),
                (EV_ABS, ABS_X, 0),
                (EV_ABS, ABS_Y, 0),
            ]
            self._write(events)
            return

        skip_pressure = False

        if "touching" in event:
            if event["touching"]:
                events.append((EV_KEY, BTN_TOUCH, 1))
            else:
                # Applications treat non-zero pressure as contact.
                events.append((EV_KEY, BTN_TOUCH, 0))
                events.append((EV_ABS, ABS_PRESSURE, 0))
                skip_pressure = True

        if "tool" in event:
            tool = event["tool"]
            events.append((EV_KEY, BTN_TOOL_PEN, int(tool == "Pen")))
            events.append((EV_KEY, BTN_TOOL_RUBBER, int(tool == "Rubber")))

        if "x" in event:
            events.append((EV_ABS, ABS_X, int(event["x"])))

        if "y" in event:
            events.append((EV_ABS, ABS_Y, int(event["y"])))

        if not skip_pressure and "pressure" in event:
            pressure = min(max(float(event["pressure"]), 0.0), 1.0)
            events.append(
                (EV_ABS, ABS_PRESSURE, round(pressure * PRESSURE_MAX))
            )

        self._write(events)


def reply(message):
    sys.stdout.write(message + "\n")
    sys.stdout.flush()


def main():
    device = TabletDevice(
        os.environ.get("GSCONNECT_UINPUT_PATH", "/dev/uinput")
    )

    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue

            try:
                message = json.loads(line)
                kind = message.get("type")

                if kind == "start":
                    device.start(
                        message.get("name", "GSConnect Drawing Tablet"),
                        message["width"],
                        message["height"],
                        message["resolutionX"],
                        message["resolutionY"],
                    )
                    reply("ok")
                elif kind == "event":
                    device.tool_event(message)
                elif kind == "end":
                    device.stop()
            except PermissionError as e:
                device.stop()
                reply(f"error: permission denied opening {device.path}: {e}")
            except FileNotFoundError as e:
                device.stop()
                reply(f"error: {device.path} not found, is uinput loaded? {e}")
            except (OSError, KeyError, TypeError, ValueError) as e:
                device.stop()
                reply(f"error: {e}")
    finally:
        device.stop()


if __name__ == "__main__":
    main()
