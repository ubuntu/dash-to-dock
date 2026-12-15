// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    GLib,
    Shell,
} from './dependencies/gi.js';

import {
    DND,
    Main,
} from './dependencies/shell/ui.js';

import {
    Utils,
    WindowPreview,
} from './imports.js';

// Time the drag has to rest on a dock icon before the windows are shown or
// the only window is raised.
const ICON_HOVER_DELAY = 400;
// Time the drag has to rest on a window preview before its window is raised.
const PREVIEW_HOVER_DELAY = 300;
// Grace period before the previews are hidden when the drag leaves the icon
// and the previews, so crossing the gap between them does not close them.
const PREVIEW_LEAVE_DELAY = 500;

/**
 * Find the dock app icon containing @actor, if any.
 *
 * @param {Clutter.Actor|null} actor
 * @returns {object|null}
 */
function findAppIcon(actor) {
    for (let current = actor; current; current = current.get_parent()) {
        if (current.app instanceof Shell.App &&
            typeof current.getInterestingWindows === 'function')
            return current;
    }

    return null;
}

/**
 * Implements the Windows taskbar behavior of bringing a window to the front
 * while a file is dragged over it.
 *
 * When a drag coming from another application rests on a dock icon, the
 * windows of that application are shown and the drag can be moved over one of
 * the previews to raise that specific window. Applications with a single
 * window are raised directly. The dropped data itself is handled by the
 * compositor, which delivers it to the window below the pointer.
 */
export class DragDropManager {
    constructor() {
        this._signalsHandler = new Utils.GlobalSignalsHandler();

        this._dragMonitor = {
            dragMotion: event => this._onDragMotion(event),
        };
        DND.addDragMonitor(this._dragMonitor);

        if (Main.xdndHandler) {
            this._signalsHandler.add(Main.xdndHandler, 'drag-end',
                () => this._reset());
        }

        this._hoverIcon = null;
        this._hoveredWindow = null;
        this._previewMenu = null;
        this._previewIcon = null;
        this._iconTimeoutId = 0;
        this._previewTimeoutId = 0;
        this._leaveTimeoutId = 0;
    }

    destroy() {
        DND.removeDragMonitor(this._dragMonitor);
        delete this._dragMonitor;

        this._reset();
        this._signalsHandler.destroy();
        delete this._signalsHandler;
        delete this._hoverIcon;
        delete this._hoveredWindow;
        delete this._previewMenu;
        delete this._previewIcon;
    }

    /**
     * Called for every pointer move during a drag. Only drags started by
     * another application (handled by the shell XDND handler) are relevant;
     * the shell's own icon drags are left untouched.
     *
     * @param {object} event
     * @returns {number}
     */
    _onDragMotion(event) {
        if (event.source !== Main.xdndHandler)
            return DND.DragMotionResult.CONTINUE;

        const target = event.targetActor;

        if (this._previewMenu && target &&
            this._previewMenu.actor.contains(target)) {
            this._cancelLeave();
            this._leaveIcon();
            this._hoverWindow(this._previewMenu.windowForActor(target));
            return DND.DragMotionResult.CONTINUE;
        }

        const icon = findAppIcon(target);

        if (icon) {
            this._cancelLeave();
            this._hoverWindow(null);
            this._hoverAppIcon(icon);
        } else {
            this._leaveIcon();
            this._hoverWindow(null);
            this._scheduleLeave();
        }

        return DND.DragMotionResult.CONTINUE;
    }

    _hoverAppIcon(icon) {
        if (icon === this._hoverIcon)
            return;

        this._leaveIcon();
        this._hoverIcon = icon;

        this._iconTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            ICON_HOVER_DELAY, () => {
                this._iconTimeoutId = 0;

                if (this._hoverIcon === icon)
                    this._showAppWindows(icon);

                return GLib.SOURCE_REMOVE;
            });
    }

    _leaveIcon() {
        this._hoverIcon = null;

        if (this._iconTimeoutId) {
            GLib.source_remove(this._iconTimeoutId);
            this._iconTimeoutId = 0;
        }
    }

    _showAppWindows(icon) {
        if (!icon.get_stage() || !icon.mapped)
            return;

        const windows = icon.getInterestingWindows();

        if (windows.length === 1) {
            this._destroyPreviewMenu();
            Main.activateWindow(windows[0]);
        } else if (windows.length > 1) {
            this._showPreviewMenu(icon);
        } else {
            this._destroyPreviewMenu();
        }
    }

    _showPreviewMenu(icon) {
        if (this._previewMenu && this._previewIcon === icon)
            return;

        this._destroyPreviewMenu();

        // A preview opened by a normal click would overlap ours.
        icon._previewMenu?.close();

        this._previewMenu = new WindowPreview.WindowPreviewMenu(icon, {
            dragMode: true,
        });
        this._previewIcon = icon;
        this._previewMenu.popup();

        if (!this._previewMenu?.isOpen)
            this._destroyPreviewMenu();
    }

    /**
     * Raise @window after the drag has rested on it for a moment.
     *
     * @param {Meta.Window|null} window
     */
    _hoverWindow(window) {
        if (window === this._hoveredWindow)
            return;

        this._hoveredWindow = window;

        if (this._previewTimeoutId) {
            GLib.source_remove(this._previewTimeoutId);
            this._previewTimeoutId = 0;
        }

        this._previewMenu?.setHoveredWindow(window);

        if (!window)
            return;

        this._previewTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            PREVIEW_HOVER_DELAY, () => {
                this._previewTimeoutId = 0;

                if (this._hoveredWindow === window &&
                    window.get_compositor_private())
                    Main.activateWindow(window);

                return GLib.SOURCE_REMOVE;
            });
    }

    _scheduleLeave() {
        if (!this._previewMenu || this._leaveTimeoutId)
            return;

        this._leaveTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            PREVIEW_LEAVE_DELAY, () => {
                this._leaveTimeoutId = 0;
                this._destroyPreviewMenu();
                return GLib.SOURCE_REMOVE;
            });
    }

    _cancelLeave() {
        if (this._leaveTimeoutId) {
            GLib.source_remove(this._leaveTimeoutId);
            this._leaveTimeoutId = 0;
        }
    }

    _destroyPreviewMenu() {
        this._hoverWindow(null);

        this._previewMenu?.destroy();
        this._previewMenu = null;
        this._previewIcon = null;
    }

    _reset() {
        this._leaveIcon();
        this._cancelLeave();
        this._destroyPreviewMenu();
    }
}
