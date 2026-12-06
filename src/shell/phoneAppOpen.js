// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {loadTable, packageOfRemoteId, resolveTarget, tableFiles} from './phoneAppMap.js';

const FILES = tableFiles(import.meta.url);


/**
 * A GSettings key of a schema, optionally one shipped by an extension.
 *
 * @param {string|undefined} extension - The uuid of the extension that ships the schema
 * @param {string} schema - The schema id
 * @param {string} key - The key
 * @returns {string|null} The value of the key, or null if there is none
 */
function readSetting(extension, schema, key) {
    try {
        let source = Gio.SettingsSchemaSource.get_default();

        if (extension) {
            const dir = Main.extensionManager.lookup(extension)?.dir;

            if (!dir)
                return null;
            source = Gio.SettingsSchemaSource.new_from_directory(dir.get_child('schemas').get_path(), source, false);
        }

        const found = source.lookup(schema, true);

        return found?.has_key(key) ? new Gio.Settings({settings_schema: found}).get_string(key) : null;
    } catch (e) {
        console.warn(`GSConnect: cannot read ${schema}.${key}: ${e.message}`);
        return null;
    }
}

export const SHELL_ENV = {
    lookupApp: id => Shell.AppSystem.get_default().lookup_app(id),
    setting: readSetting,
};


/**
 * What clicking a notification opens, for a notification of a phone application.
 *
 * @param {Notification} notification - A notification of GSConnect
 * @param {object} env - See resolveTarget()
 * @returns {{options: object, target: object|null}} The options and the target
 */
function targetOf(notification, env) {
    const table = loadTable(FILES.shipped, FILES.user);
    const packageName = notification.remoteId ? packageOfRemoteId(notification.remoteId) : null;
    let target = packageName ? resolveTarget(packageName, table, env) : null;

    // A web address does not replace the reply of a notification that has one: only an application is worth more
    // than a reply
    if (target?.kind === 'uri' && notification._defaultAction)
        target = null;

    return {options: table.options, target};
}


/**
 * Open a target, as the Shell does for a click.
 *
 * @param {{kind: string, app: object, uri: string}} target - The target
 */
function open(target) {
    if (target.kind === 'app') {
        target.app.activate();
    } else {
        Gio.AppInfo.launch_default_for_uri_async(target.uri, global.create_app_launch_context(0, -1), null, (_obj, res) => {
            try {
                Gio.AppInfo.launch_default_for_uri_finish(res);
            } catch (e) {
                logError(e, `GSConnect: cannot open ${target.uri}`);
            }
        });
    }
    Main.overview.hide();
    Main.panel.closeCalendar();
}


/**
 * Make a notification of a phone application open the matching application of
 * this computer. The target is looked up when the notification is clicked, so a
 * newly installed application is used at once. Without a target, the click does
 * what it did before. The phone's own actions (reply, buttons) are untouched.
 *
 * @param {Notification} notification - A notification of GSConnect, with its remoteId
 * @param {object} [env] - See resolveTarget()
 */
export function attachDesktopTarget(notification, env = SHELL_ENV) {
    if (notification._desktopTargetAttached)
        return;

    notification._desktopTargetAttached = true;

    const original = notification.activate;

    notification.activate = function () {
        const {options, target} = targetOf(this, env);

        if (!target || options.click !== 'app')
            return original.call(this);

        open(target);
        return MessageTray.Notification.prototype.activate.call(this);
    };

    // "button": the click keeps its meaning, a button opens the application
    if (targetOf(notification, env).options.click === 'button') {
        notification.addAction(_('Open'), () => {
            const {target} = targetOf(notification, env);

            if (target)
                open(target);
        });
    }
}
