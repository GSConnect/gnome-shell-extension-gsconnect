// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import Config from '../../config.js';


const HELPER_PATH = GLib.build_filenamev([
    Config.PACKAGE_DATADIR,
    'service',
    'utils',
    'uinput-tablet.py',
]);


/**
 * @callback TabletErrorCallback
 * @param {string} message - A description of the error
 */


/**
 * A virtual drawing tablet for one remote device, backed by a uinput helper
 * subprocess (see service/utils/uinput-tablet.py).
 */
class TabletSession {

    /**
     * @param {TabletErrorCallback} onError - Called when the tablet fails
     */
    constructor(onError) {
        this._onError = onError;
        this._queue = [];
        this._writing = false;
        this._cancellable = new Gio.Cancellable();

        this._proc = Gio.Subprocess.new(
            ['python3', HELPER_PATH],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE
        );
        this._stdin = this._proc.get_stdin_pipe();
        this._stdout = new Gio.DataInputStream({
            base_stream: this._proc.get_stdout_pipe(),
        });

        this._readReplies();
    }

    async _readReplies() {
        try {
            while (true) {
                const [line] = await this._stdout.read_line_async(
                    GLib.PRIORITY_DEFAULT, this._cancellable);

                if (line === null)
                    break;

                if (line.startsWith('error:'))
                    this._onError(line.slice(6).trim());
                else
                    debug(`uinput-tablet: ${line}`);
            }
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                debug(e, 'uinput-tablet');
        }
    }

    /**
     * Queue a message for the helper. Writes are chained so that events reach
     * the helper in order without blocking the service's main loop.
     *
     * @param {object} message - A JSON-serializable message
     */
    send(message) {
        this._queue.push(`${JSON.stringify(message)}\n`);

        if (!this._writing)
            this._flush();
    }

    async _flush() {
        this._writing = true;

        try {
            while (this._queue.length > 0) {
                const data = this._queue.join('');
                this._queue = [];

                await this._stdin.write_all_async(
                    new TextEncoder().encode(data),
                    GLib.PRIORITY_DEFAULT,
                    this._cancellable
                );
            }
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                debug(e, 'uinput-tablet');
                this._onError(e.message);
            }
        } finally {
            this._writing = false;
        }
    }

    destroy() {
        this._cancellable.cancel();
        // Closing stdin makes the helper destroy the device and exit
        this._stdin.close(null);
        this._proc.force_exit();
    }
}


/**
 * Manages virtual drawing tablets, one per remote device.
 */
export default class Controller {
    constructor() {
        this._sessions = new Map();
    }

    /**
     * Whether a virtual tablet can probably be created on this system.
     *
     * @returns {boolean} %true if python3 is found
     */
    get available() {
        return GLib.find_program_in_path('python3') !== null;
    }

    /**
     * Create (or re-create) the virtual tablet for a device.
     *
     * @param {string} id - The remote device ID
     * @param {object} params - The tablet description
     * @param {string} params.name - A name for the virtual device
     * @param {number} params.width - Width of the drawing area in pixels
     * @param {number} params.height - Height of the drawing area in pixels
     * @param {number} params.resolutionX - Horizontal pixels per millimetre
     * @param {number} params.resolutionY - Vertical pixels per millimetre
     * @param {TabletErrorCallback} onError - Called when the tablet fails
     */
    startSession(id, params, onError) {
        let session = this._sessions.get(id);

        if (session === undefined) {
            session = new TabletSession(onError);
            this._sessions.set(id, session);
        }

        session.send({type: 'start', ...params});
    }

    /**
     * Forward a `kdeconnect.digitizer` packet body to the virtual tablet.
     *
     * @param {string} id - The remote device ID
     * @param {object} event - The tool event
     */
    toolEvent(id, event) {
        const session = this._sessions.get(id);

        if (session !== undefined)
            session.send({...event, type: 'event'});
    }

    /**
     * Remove the virtual tablet for a device.
     *
     * @param {string} id - The remote device ID
     */
    endSession(id) {
        const session = this._sessions.get(id);

        if (session !== undefined) {
            session.destroy();
            this._sessions.delete(id);
        }
    }

    destroy() {
        for (const session of this._sessions.values())
            session.destroy();

        this._sessions.clear();
    }
}
