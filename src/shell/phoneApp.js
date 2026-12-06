// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as NotificationDaemon from 'resource:///org/gnome/shell/ui/notificationDaemon.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {attachDesktopTarget} from './phoneAppOpen.js';

// Separates the id of a mirrored notification from the name of the phone
// application and of the device (see the notification plugin of the service).
const META_SEPARATOR = '\u001f';

// deviceId Pattern (<device-id>|<remote-id>)
const DEVICE_REGEX = new RegExp(/^([^|]+)\|([\s\S]+)$/);

// requestReplyId Pattern (<device-id>|<remote-id>)|<reply-id>)
const REPLY_REGEX = new RegExp(/^([^|]+)\|([\s\S]+)\|([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/, 'i');


/**
 * Split a notification id into the id and the phone application it comes from.
 *
 * @param {string} notificationId - The id of a notification
 * @returns {{id: string, appName: string|null, deviceName: string|null}}
 *          The id, and the names the service appended to it, if any
 */
export function splitNotificationId(notificationId) {
    const [id, appName, deviceName] = notificationId.split(META_SEPARATOR);

    return {
        id,
        appName: appName || null,
        deviceName: deviceName || null,
    };
}


/**
 * Parse the id to determine if it's a repliable notification, device
 * notification or a regular local notification.
 *
 * @param {string} notificationId - The id of a notification, with or without
 *        the names the service appended to it
 * @returns {Array} [idMatch, deviceId, requestReplyId, remoteId, localId]
 */
export function parseNotificationId(notificationId) {
    let idMatch, deviceId, requestReplyId, remoteId, localId;

    notificationId = splitNotificationId(notificationId).id;

    if ((idMatch = REPLY_REGEX.exec(notificationId))) {
        [, deviceId, remoteId, requestReplyId] = idMatch;
        localId = `${deviceId}|${remoteId}`;

    } else if ((idMatch = DEVICE_REGEX.exec(notificationId))) {
        [, deviceId, remoteId] = idMatch;
        localId = `${deviceId}|${remoteId}`;

    } else {
        localId = notificationId;
    }
    return [idMatch, deviceId, requestReplyId, remoteId, localId];
}


/**
 * Get the source of the notifications of one application of one phone: it is
 * titled and illustrated like the application ("WhatsApp · Pixel"), not like
 * GSConnect, and the Shell groups the application's notifications.
 *
 * @param {GtkNotificationDaemonAppSource} parent - The GSConnect source
 * @param {Function} create - Makes a source like @parent
 * @param {string} deviceId - The device id
 * @param {{appName: string, deviceName: string|null}} meta - The names
 * @param {Gio.Icon|null} gicon - The icon of the notification
 * @returns {GtkNotificationDaemonAppSource} The source of the application
 */
function ensureSource(parent, create, deviceId, {appName, deviceName}, gicon) {
    parent._phoneAppSources ??= new Map();

    const key = `${deviceId}|${appName}`;
    let source = parent._phoneAppSources.get(key);

    if (source === undefined) {
        source = create();
        source.title = deviceName ? `${appName} · ${deviceName}` : appName;

        parent._phoneAppSources.set(key, source);
        source.connect('destroy', () => {
            parent._phoneAppSources.delete(key);

            // The GSConnect source was kept for its notifications
            if (parent._phoneAppSources.size === 0 && parent.notifications.length === 0)
                parent.destroy();
        });

        // The notifications stay in the table of the GSConnect source, which
        // is what the Shell saves: save again whenever one comes or goes
        source.connect('notify::count', () => {
            Main.notificationDaemon._gtkNotificationDaemon._saveNotifications();
        });

        Main.messageTray.add(source);
    }

    // The icon of the application, once the phone has sent it: a themed icon
    // is only the fallback of GSConnect for a notification without one
    if (gicon && (!source._hasAppIcon || !(gicon instanceof Gio.ThemedIcon)) &&
        !gicon.equal(source.icon)) {
        source.icon = gicon;
        source._hasAppIcon = true;
    }

    return source;
}


/**
 * A notification is created by the Shell with the source that received it, and
 * cannot change it: make the same notification for the source of its phone
 * application.
 *
 * @param {GtkNotificationDaemonAppSource} parent - The GSConnect source
 * @param {GtkNotificationDaemonNotification} notification - The notification
 * @param {Function} create - Makes a source like @parent
 * @returns {GtkNotificationDaemonNotification} The notification, of the
 *          application's source if it is a new one of a phone application
 */
export function routeToPhoneApp(parent, notification, create) {
    const meta = splitNotificationId(notification.id);
    const [idMatch, deviceId, , , localId] = parseNotificationId(notification.id);

    if (!idMatch || !meta.appName || parent._notifications[localId])
        return notification;

    const source = ensureSource(parent, create, deviceId, meta, notification.gicon);

    return remake(notification, source);
}


/**
 * Make the same notification for another source, and destroy the original.
 *
 * @param {GtkNotificationDaemonNotification} notification - The notification
 * @param {GtkNotificationDaemonAppSource} source - The source of the copy
 * @returns {GtkNotificationDaemonNotification} The copy
 */
function remake(notification, source) {
    const moved = new notification.constructor(
        source,
        notification.id,
        notification.serialize().deepUnpack()
    );

    moved.acknowledged = notification.acknowledged;
    notification.destroy(MessageTray.NotificationDestroyedReason.REPLACED);
    return moved;
}


/**
 * The Shell restores the notifications it saved when it starts, before this
 * extension is enabled (and the GSConnect source can also be recreated while
 * the extension is disabled, such as on the lock screen): it keys them by their
 * whole id, with the names of the phone application and of the device, and
 * leaves them in the GSConnect source. Everything here keys them by local id,
 * so a notification the phone sends again would not find the restored one and
 * both would be kept, saved under the same id; withdrawing it would miss the
 * restored one, and dismissing it would not reach the phone.
 *
 * Make the restored notifications what they would have been had they arrived
 * while the extension was enabled: keyed by local id, in the source of their
 * phone application, closing on the phone when dismissed. Idempotent: the
 * extension is enabled again after every lock.
 *
 * @param {GtkNotificationDaemonAppSource} parent - The GSConnect source,
 *        already patched
 * @param {Function} create - Makes a source like @parent
 */
export function adoptSavedNotifications(parent, create) {
    let changed = false;

    for (const [key, notification] of Object.entries(parent._notifications)) {
        const meta = splitNotificationId(notification.id);
        const [idMatch, deviceId, requestReplyId, remoteId, localId] = parseNotificationId(notification.id);

        if (key === localId && (!idMatch || notification.deviceId !== undefined))
            continue;

        changed = true;
        delete parent._notifications[key];

        // The phone sent it again meanwhile: the live one is the newer
        if (parent._notifications[localId]) {
            notification.destroy(MessageTray.NotificationDestroyedReason.REPLACED);
            continue;
        }

        let adopted = notification;

        const source = idMatch && meta.appName
            ? ensureSource(parent, create, deviceId, meta, notification.gicon)
            : null;

        if (source)
            adopted = remake(notification, source);

        // The table and the destruction handlers of a device notification
        parent._notifications[localId] = adopted;
        source?._addNotificationToMessageTray(adopted);

        if (idMatch) {
            adopted.deviceId = deviceId;
            adopted.remoteId = remoteId;
            adopted.requestReplyId = requestReplyId;
            attachDesktopTarget(adopted);
            adopted.connect('destroy', (_notification, reason) => {
                parent._closeGSConnectNotification(adopted, reason);
                if (parent._notifications[localId] === adopted)
                    delete parent._notifications[localId];
            });
        } else {
            adopted.connect('destroy', () => {
                if (parent._notifications[localId] === adopted)
                    delete parent._notifications[localId];
            });
        }
    }

    // What the Shell saved while the table was half way through
    if (changed)
        Main.notificationDaemon._gtkNotificationDaemon._saveNotifications();
}


// Methods of the GSConnect source
export const PHONE_APP_METHODS = {
    _parseNotificationId: parseNotificationId,

    removeNotification(notificationId) {
        const [, , , , localId] = parseNotificationId(notificationId);

        this._notifications[localId]?.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
    },

    serialize() {
        return [this._appId, Object.values(this._notifications).map(n => [n.id, n.serialize()])];
    },

    // The GSConnect source outlives its own last notification while an
    // application source holds notifications: the Shell routes
    // RemoveNotification and the saved notifications through the source of
    // the application id, and the notifications of the applications are in its
    // table. It is empty and hidden then, and goes with the last application.
    destroy(reason) {
        if (!this._phoneAppSources?.size)
            NotificationDaemon.GtkNotificationDaemonAppSource.prototype.destroy.call(this, reason);
    },
};
