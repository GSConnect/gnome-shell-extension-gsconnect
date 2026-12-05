// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import GObject from 'gi://GObject';

import * as Components from '../components/index.js';
import Plugin from '../plugin.js';


export const Metadata = {
    label: _('Drawing Tablet'),
    description: _('Use the paired device as a pressure-sensitive drawing tablet'),
    id: 'org.gnome.Shell.Extensions.GSConnect.Plugin.Digitizer',
    incomingCapabilities: [
        'kdeconnect.digitizer',
        'kdeconnect.digitizer.session',
    ],
    outgoingCapabilities: [],
    actions: {},
};


/**
 * Digitizer Plugin
 * https://invent.kde.org/network/kdeconnect-kde/-/tree/master/plugins/digitizer
 * https://invent.kde.org/network/kdeconnect-android/-/tree/master/src/main/java/org/kde/kdeconnect/plugins/digitizer
 */
const DigitizerPlugin = GObject.registerClass({
    GTypeName: 'GSConnectDigitizerPlugin',
}, class DigitizerPlugin extends Plugin {

    _init(device) {
        super._init(device, 'digitizer');

        this._tablet = Components.acquire('tablet');
        this._active = false;
    }

    handlePacket(packet) {
        if (this._tablet === undefined)
            return;

        switch (packet.type) {
            case 'kdeconnect.digitizer.session':
                this._handleSession(packet.body);
                break;

            case 'kdeconnect.digitizer':
                this._handleToolEvent(packet.body);
                break;
        }
    }

    _handleSession(body) {
        if (body.action === 'start') {
            const {width, height, resolutionX, resolutionY} = body;

            if (![width, height, resolutionX, resolutionY].every(Number.isInteger)) {
                debug('Malformed digitizer session packet', this.device.name);
                return;
            }

            try {
                this._tablet.startSession(this.device.id, {
                    // TRANSLATORS: Name of the virtual input device, eg. Google Pixel Tablet (Drawing Tablet)
                    name: _('%s (Drawing Tablet)').format(this.device.name),
                    width,
                    height,
                    resolutionX,
                    resolutionY,
                }, this._onError.bind(this));
                this._active = true;
            } catch (e) {
                this._onError(e.message);
            }
        } else if (body.action === 'end') {
            this._endSession();
        }
    }

    _handleToolEvent(body) {
        if (!this._active)
            return;

        const event = {};

        for (const key of ['active', 'touching', 'tool', 'x', 'y', 'pressure']) {
            if (body.hasOwnProperty(key))
                event[key] = body[key];
        }

        this._tablet.toolEvent(this.device.id, event);
    }

    _onError(message) {
        debug(message, 'Drawing tablet');
        this._endSession();

        this.device.showNotification({
            id: 'digitizer-error',
            title: _('Drawing Tablet Unavailable'),
            body: _('GSConnect could not create a virtual drawing tablet. ' +
                    'Make sure python3 is installed and your user can ' +
                    'write to /dev/uinput.'),
            icon: new Gio.ThemedIcon({name: 'dialog-error-symbolic'}),
        });
    }

    _endSession() {
        if (this._active) {
            this._tablet.endSession(this.device.id);
            this._active = false;
        }
    }

    disconnected() {
        // The Android app restarts the session when it reconnects
        this._endSession();

        super.disconnected();
    }

    destroy() {
        this._endSession();

        if (this._tablet !== undefined)
            this._tablet = Components.release('tablet');

        super.destroy();
    }
});

export default DigitizerPlugin;
