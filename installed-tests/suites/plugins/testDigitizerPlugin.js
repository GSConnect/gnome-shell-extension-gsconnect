// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

import * as Utils from '../fixtures/utils.js';


describe('The digitizer plugin', function () {
    let testRig;
    let localPlugin, remotePlugin;

    beforeAll(async function () {
        testRig = new Utils.TestRig();
        await testRig.prepare({
            localDevice: {
                incomingCapabilities: [
                    'kdeconnect.digitizer',
                    'kdeconnect.digitizer.session',
                ],
                outgoingCapabilities: [
                    'kdeconnect.digitizer',
                    'kdeconnect.digitizer.session',
                ],
            },
            remoteDevice: {
                incomingCapabilities: [
                    'kdeconnect.digitizer',
                    'kdeconnect.digitizer.session',
                ],
                outgoingCapabilities: [
                    'kdeconnect.digitizer',
                    'kdeconnect.digitizer.session',
                ],
            },
        });
        testRig.setPaired(true);
        testRig.setConnected(true);
    });

    afterAll(function () {
        testRig.destroy();
    });

    beforeEach(function () {
        if (remotePlugin) {
            spyOn(remotePlugin, 'handlePacket').and.callThrough();
            spyOn(remotePlugin._tablet, 'startSession');
            spyOn(remotePlugin._tablet, 'toolEvent');
            spyOn(remotePlugin._tablet, 'endSession');
        }
    });

    it('can be loaded', async function () {
        await testRig.loadPlugins();

        remotePlugin = testRig.remoteDevice._plugins.get('digitizer');

        // The Android app only sends packets, so the tests send raw packets
        // from the local device instead of going through a local plugin.
        localPlugin = testRig.localDevice;

        expect(remotePlugin).toBeDefined();
    });

    it('ignores tool events before a session starts', async function () {
        localPlugin.sendPacket({
            type: 'kdeconnect.digitizer',
            body: {x: 10, y: 10},
        });

        await remotePlugin.awaitPacket('kdeconnect.digitizer', {x: 10, y: 10});

        expect(remotePlugin._tablet.toolEvent).not.toHaveBeenCalled();
    });

    it('ignores malformed session packets', async function () {
        localPlugin.sendPacket({
            type: 'kdeconnect.digitizer.session',
            body: {action: 'start', width: 100},
        });

        await remotePlugin.awaitPacket('kdeconnect.digitizer.session', {
            action: 'start',
            width: 100,
        });

        expect(remotePlugin._tablet.startSession).not.toHaveBeenCalled();
    });

    it('can start a session', async function () {
        const body = {
            action: 'start',
            width: 2560,
            height: 1600,
            resolutionX: 10,
            resolutionY: 10,
        };

        localPlugin.sendPacket({
            type: 'kdeconnect.digitizer.session',
            body: body,
        });

        await remotePlugin.awaitPacket('kdeconnect.digitizer.session', body);

        expect(remotePlugin._tablet.startSession).toHaveBeenCalledWith(
            remotePlugin.device.id,
            jasmine.objectContaining({
                width: 2560,
                height: 1600,
                resolutionX: 10,
                resolutionY: 10,
            }),
            jasmine.any(Function)
        );
    });

    it('forwards tool events', async function () {
        const body = {
            active: true,
            touching: true,
            tool: 'Pen',
            x: 100,
            y: 200,
            pressure: 0.5,
        };

        localPlugin.sendPacket({
            type: 'kdeconnect.digitizer',
            body: body,
        });

        await remotePlugin.awaitPacket('kdeconnect.digitizer', body);

        expect(remotePlugin._tablet.toolEvent).toHaveBeenCalledWith(
            remotePlugin.device.id,
            body
        );
    });

    it('can end a session', async function () {
        localPlugin.sendPacket({
            type: 'kdeconnect.digitizer.session',
            body: {action: 'end'},
        });

        await remotePlugin.awaitPacket('kdeconnect.digitizer.session', {
            action: 'end',
        });

        expect(remotePlugin._tablet.endSession).toHaveBeenCalledWith(
            remotePlugin.device.id
        );
    });
});
