// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

// Which application of this computer a notification of a phone application opens. No GNOME Shell import: the Shell side
// (phoneAppOpen.js) gives it the application lookup, so it can be tested with plain gjs.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// The name of an Android application (a package): two or more dot-separated identifiers
const PACKAGE_REGEX = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

export const CLICK_MODES = ['app', 'button', 'off'];


/**
 * The package of the phone application a notification comes from. The id the
 * phone sends is Android's notification key, `<user>|<package>|<id>|<tag>|<uid>`
 * (the tag may hold `|`). The key is not documented as a format: anything that
 * does not look like it, or has no valid package name, gives null.
 *
 * @param {string} remoteId - The id of the notification on the phone
 * @returns {string|null} The package name, such as "com.whatsapp"
 */
export function packageOfRemoteId(remoteId) {
    const [user, name] = `${remoteId}`.split('|');

    return /^\d+$/.test(user) && PACKAGE_REGEX.test(name ?? '') ? name : null;
}


function readJson(file) {
    try {
        const [, bytes] = file.load_contents(null);

        return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            console.warn(`GSConnect: cannot read ${file.get_path()}: ${e.message}`);
        return {};
    }
}


/**
 * Read the table of the phone applications: the one shipped with the extension,
 * then the user's, which wins package by package (`null` for a package turns
 * the mapping of that package off) and option by option.
 *
 * @param {Gio.File} shipped - The table shipped with the extension
 * @param {Gio.File} user - The user's table (it may not exist)
 * @returns {{options: {click: string}, apps: object}} The merged table
 */
export function loadTable(shipped, user) {
    const base = readJson(shipped);
    const own = readJson(user);
    const options = Object.assign({click: 'app'}, base.options, own.options);

    if (!CLICK_MODES.includes(options.click))
        options.click = 'app';

    return {options, apps: Object.assign({}, base.apps, own.apps)};
}


/**
 * An address the table gives, as an http(s) address (a user table must not be
 * able to make a click open a file or run a handler).
 *
 * @param {string|{extension: string, schema: string, key: string}|undefined} url
 *        An address, or the setting of a GSettings schema (of an extension if
 *        it ships its own) that holds one
 * @param {Function} setting - (extension, schema, key) => string|null
 * @returns {string|null} The address
 */
function webAddress(url, setting) {
    const text = typeof url === 'object' && url !== null
        ? setting(url.extension, url.schema, url.key)
        : url;

    return typeof text === 'string' && /^https?:\/\/[^\s\u0000-\u001f]+$/i.test(text) ? text : null;
}


/**
 * What a notification of a phone application opens on this computer.
 *
 * Applications first, because they are what the phone application is on this
 * computer: the desktop entry that carries the package name itself (an Android
 * application installed through Android Translation Layer, or a Flatpak named
 * like it), then the entries the table lists for the package. Then, if the table
 * has one, a web address (the web version of the same service).
 *
 * @param {string} packageName - The package of the phone application
 * @param {object} table - See loadTable()
 * @param {object} env - What the Shell gives: lookupApp(desktopId) returns an
 *        application or null; setting(extension, schema, key) a string or null
 * @returns {{kind: 'app', app: object}|{kind: 'uri', uri: string}|null} The target
 */
export function resolveTarget(packageName, table, env) {
    const entry = Object.hasOwn(table.apps, packageName) ? table.apps[packageName] : undefined;

    if (entry === null)
        return null;

    const ids = [packageName, ...(Array.isArray(entry?.desktop) ? entry.desktop : [])];

    for (const id of ids) {
        const app = typeof id === 'string' ? env.lookupApp(id.endsWith('.desktop') ? id : `${id}.desktop`) : null;

        if (app)
            return {kind: 'app', app};
    }

    const uri = webAddress(entry?.url, env.setting);

    return uri ? {kind: 'uri', uri} : null;
}


/**
 * The paths of the two tables.
 *
 * @param {string} moduleUri - import.meta.url of the module next to the shipped table
 * @returns {{shipped: Gio.File, user: Gio.File}} The files
 */
export function tableFiles(moduleUri) {
    return {
        shipped: Gio.File.new_for_uri(moduleUri).get_parent().get_child('phone-apps.json'),
        user: Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_config_dir(), 'gsconnect', 'phone-apps.json'])),
    };
}
