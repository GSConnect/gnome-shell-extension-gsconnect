// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';

import Config from '../config.js';

export class LockscreenRemoteAccess {

    constructor() {
        this._inhibitor = null;
        this._settings = new Gio.Settings({
            settings_schema: Config.GSCHEMA.lookup(
                'org.gnome.Shell.Extensions.GSConnect',
                null
            ),
            path: '/org/gnome/shell/extensions/gsconnect/',
        });
    }

    patchInhibitor() {
        if (this._inhibitor)
            return;

        if (this._settings.get_boolean('keep-alive-when-locked')) {
            const controller = global.backend.get_remote_access_controller();

            // Every inhibit swallowed here must swallow its uninhibit too:
            // gnome-shell (js/ui/main.js _sessionUpdated) inhibits when the
            // session locks, which is before this extension is disabled, and
            // uninhibits when it unlocks. An uninhibit that reached Mutter
            // unpaired failed its inhibit_count > 0 assertion once per
            // session manager.
            this._inhibitor = controller.inhibit_remote_access;
            this._swallowed = 0;
            controller.inhibit_remote_access = () => {
                this._swallowed++;
            };
            this._uninhibitor = controller.uninhibit_remote_access;
            controller.uninhibit_remote_access = () => {
                if (this._swallowed > 0)
                    this._swallowed--;
                else
                    this._uninhibitor.call(controller);
            };
        }
    }

    unpatchInhibitor() {
        if (!this._inhibitor)
            return;

        const controller = global.backend.get_remote_access_controller();
        controller.inhibit_remote_access = this._inhibitor;
        this._inhibitor = null;

        if (this._swallowed === 0) {
            controller.uninhibit_remote_access = this._uninhibitor;
            this._uninhibitor = null;
            return;
        }

        // The extension is disabled while the session is locked: gnome-shell
        // inhibited before and has not uninhibited yet. Keep swallowing that
        // uninhibit, then give the original method back.
        const uninhibitor = this._uninhibitor;
        let swallowed = this._swallowed;
        this._uninhibitor = null;
        controller.uninhibit_remote_access = () => {
            if (--swallowed > 0)
                return;
            controller.uninhibit_remote_access = uninhibitor;
        };
    }
}
