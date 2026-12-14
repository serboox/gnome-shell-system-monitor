import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import St from "gi://St";
import Clutter from "gi://Clutter";

import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

import { is_cancelled_error, source_remove_if_alive } from './common.js';
import { sm_log } from './utils.js';

const REFRESH_SECONDS = 5;
const TOP_PROCESS_LINES = 10;
const MAX_LINE_CHARS = 110;

const PS_COLUMNS = 'pid,%cpu,%mem,user:12,comm,args';
const GPU_QUERY_FIELDS = 'index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw';
const GPU_COLUMN_TITLES = ['#', 'GPU', 'Load %', 'Memory MiB', 'Temp C', 'Power W'];
const GPU_COLUMN_GAP = '  ';

function truncate_line(line) {
    return line.length > MAX_LINE_CHARS ? line.substring(0, MAX_LINE_CHARS - 1) + '…' : line;
}

function format_top_processes(output) {
    const lines = output.split('\n').filter(line => line.trim() !== '');
    // The first line is the column header, kept on top of the process lines.
    return lines.slice(0, TOP_PROCESS_LINES + 1).map(truncate_line).join('\n');
}

function format_gpu_table(output) {
    const rows = output.split('\n')
        .filter(line => line.trim() !== '')
        .map(line => line.split(',').map(field => field.trim()));
    if (rows.length === 0)
        return '';

    const table = rows.map(([index, name, load, memUsed, memTotal, temp, power]) => [
        index, name, load, `${memUsed} / ${memTotal}`, temp, power,
    ]);
    table.unshift(GPU_COLUMN_TITLES);
    const widths = GPU_COLUMN_TITLES.map((_title, col) => Math.max(...table.map(row => String(row[col]).length)));
    return table
        .map(row => row.map((cell, col) => String(cell).padEnd(widths[col])).join(GPU_COLUMN_GAP).trimEnd())
        .join('\n');
}

const SECTIONS = [
    {
        title: () => _('Top processes by CPU'),
        argv: ['ps', '-eo', PS_COLUMNS, '--sort=-%cpu'],
        format: format_top_processes,
    },
    {
        title: () => _('Top processes by memory'),
        argv: ['ps', '-eo', PS_COLUMNS, '--sort=-%mem'],
        format: format_top_processes,
    },
    {
        title: () => _('GPU load'),
        argv: ['nvidia-smi', `--query-gpu=${GPU_QUERY_FIELDS}`, '--format=csv,noheader,nounits'],
        format: format_gpu_table,
    },
];

// One expandable menu section. It polls only while it is expanded, so a
// collapsed section costs nothing and nvidia-smi never wakes a sleeping GPU
// unless the user asked to see it.
class ProcessSection {
    constructor(definition, parentMenu) {
        this._definition = definition;
        this._cancellable = null;
        this._timeoutId = null;
        this._running = false;

        this.item = new PopupMenu.PopupSubMenuMenuItem(definition.title());
        this._label = new St.Label({
            style_class: 'sm-process-output',
            text: '',
            x_align: Clutter.ActorAlign.START,
        });
        const body = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        body.actor.add_child(this._label);
        this.item.menu.addMenuItem(body);

        this.item.menu.connectObject('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._start();
            else
                this._stop();
        }, this);
        parentMenu.connectObject('open-state-changed', (_menu, isOpen) => {
            if (!isOpen)
                this._stop();
        }, this);
        this._parentMenu = parentMenu;
    }

    _start() {
        this._stop();
        this._cancellable = new Gio.Cancellable();
        this._refresh();
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_SECONDS, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stop() {
        source_remove_if_alive(this._timeoutId);
        this._timeoutId = null;
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        this._running = false;
    }

    _refresh() {
        if (this._running || !this._cancellable)
            return;
        this._running = true;
        const cancellable = this._cancellable;
        try {
            const proc = new Gio.Subprocess({
                argv: this._definition.argv,
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE,
            });
            proc.init(cancellable);
            proc.communicate_utf8_async(null, cancellable, (p, result) => {
                let output = null;
                try {
                    [, output] = p.communicate_utf8_finish(result);
                } catch (e) {
                    if (is_cancelled_error(e))
                        return;
                    sm_log(`${this._definition.argv[0]} failed: ${e.message}`, 'warn');
                }
                this._running = false;
                if (output !== null)
                    this._label.text = this._definition.format(output);
            });
        } catch (e) {
            this._running = false;
            sm_log(`Cannot run ${this._definition.argv[0]}: ${e.message}`, 'warn');
        }
    }

    destroy() {
        this._stop();
        this._parentMenu.disconnectObject(this);
        this.item.menu.disconnectObject(this);
        this.item.destroy();
    }
}

export class ProcessSections {
    constructor(parentMenu) {
        this._sections = [];
        for (const definition of SECTIONS) {
            if (!GLib.find_program_in_path(definition.argv[0]))
                continue;
            const section = new ProcessSection(definition, parentMenu);
            parentMenu.addMenuItem(section.item);
            this._sections.push(section);
        }
    }

    destroy() {
        for (const section of this._sections)
            section.destroy();
        this._sections = [];
    }
}
