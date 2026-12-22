import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";
import Clutter from "gi://Clutter";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Pango from "gi://Pango";
import St from "gi://St";

import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

import { is_cancelled_error, source_is_alive, source_remove_if_alive } from './common.js';
import { FanPanel } from './fans.js';
import { Dashboard } from './dashboard.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { sm_log } from './utils.js';

const REFRESH_SECONDS = 5;
const MIN_PREFETCH_INTERVAL_SECONDS = 3;
const TOP_ROWS = 5;
const TOP_SAMPLE_SECONDS = '1';
const MENU_POSITION_AFTER_STATS = 1;
const DASHBOARD_REFRESH_SECONDS = 1;
const MENU_WIDTH_PX = 1040;
const MENU_SCREEN_MARGIN_PX = 80;

const WARN_PERCENT = 50;
const HOT_PERCENT = 80;
const WARN_TEMPERATURE = 70;
const HOT_TEMPERATURE = 85;
const BAR_WIDTH_PX = 400;
const COPIED_FLASH_MS = 900;

const TOP_COLUMNS = {pid: 0, cpu: 8, res: 5, name: 11};
const KIB_PER_UNIT = {'': 1, k: 1, m: 1024, g: 1024 ** 2, t: 1024 ** 3, p: 1024 ** 4};
const IGNORED_COMMANDS = new Set(['top']);

const TOP_ARGV = ['top', '-b', '-n', '2', '-d', TOP_SAMPLE_SECONDS, '-w', '512'];
const GPU_ARGV = [
    'nvidia-smi',
    '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,fan.speed',
    '--format=csv,noheader,nounits',
];

function parse_size_kib(token) {
    const match = /^([\d.]+)([kmgtp]?)$/i.exec(token);
    return match ? parseFloat(match[1]) * KIB_PER_UNIT[match[2].toLowerCase()] : 0;
}

function parse_top(output) {
    const lastSample = output.split(/^top - /m).pop();
    const lines = lastSample.split('\n');
    const header = lines.findIndex(line => /^\s*PID\s/.test(line));
    if (header < 0)
        return [];

    const processes = [];
    for (const line of lines.slice(header + 1)) {
        const tokens = line.trim().split(/\s+/);
        if (tokens.length <= TOP_COLUMNS.name)
            continue;
        const name = tokens.slice(TOP_COLUMNS.name).join(' ');
        if (IGNORED_COMMANDS.has(name))
            continue;
        processes.push({
            pid: tokens[TOP_COLUMNS.pid],
            name,
            cpu: parseFloat(tokens[TOP_COLUMNS.cpu]) || 0,
            residentKib: parse_size_kib(tokens[TOP_COLUMNS.res]),
        });
    }
    return processes;
}

function parse_gpus(output) {
    return output.split('\n')
        .filter(line => line.trim() !== '')
        .map(line => {
            const [name, load, memUsed, memTotal, temperature, power, fan] = line.split(',').map(field => field.trim());
            return {
                name: name.replace(/^NVIDIA\s+(GeForce\s+)?/i, ''),
                load: parseFloat(load) || 0,
                memUsedMib: parseFloat(memUsed) || 0,
                memTotalMib: parseFloat(memTotal) || 0,
                temperature: parseFloat(temperature) || 0,
                power: parseFloat(power) || 0,
                fan: Number.isFinite(parseFloat(fan)) ? parseFloat(fan) : null,
            };
        });
}

function format_percent(value) {
    return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} %`;
}

function format_memory_kib(kib) {
    return kib >= 1024 ** 2 ? `${(kib / 1024 ** 2).toFixed(1)} GiB` : `${Math.round(kib / 1024)} MiB`;
}

function format_memory_mib(mib) {
    return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.round(mib)} MiB`;
}

function level_for(value, warn, hot) {
    if (value >= hot)
        return 'hot';
    return value >= warn ? 'warn' : 'ok';
}

function make_label(text, ...styleClasses) {
    const label = new St.Label({
        text,
        style_class: styleClasses.join(' '),
        y_align: Clutter.ActorAlign.CENTER,
    });
    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return label;
}

function set_level(actor, prefix, level) {
    for (const candidate of ['ok', 'warn', 'hot'])
        actor.remove_style_class_name(`${prefix}-${candidate}`);
    actor.add_style_class_name(`${prefix}-${level}`);
}

function run_async(argv, cancellable, callback) {
    try {
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE});
        launcher.setenv('LC_ALL', 'C', true);
        const proc = launcher.spawnv(argv);
        proc.communicate_utf8_async(null, cancellable, (p, result) => {
            try {
                const [, stdout] = p.communicate_utf8_finish(result);
                callback(stdout);
            } catch (e) {
                if (!is_cancelled_error(e)) {
                    sm_log(`${argv[0]} failed: ${e.message}`, 'warn');
                    callback(null);
                }
            }
        });
    } catch (e) {
        sm_log(`Cannot run ${argv[0]}: ${e.message}`, 'warn');
        callback(null);
    }
}

class TopList {
    constructor(title) {
        this.actor = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'sm-info-card'});
        this.actor.add_child(make_label(title, 'sm-info-title'));
        this._flashId = null;
        this._rows = [];
        for (let i = 0; i < TOP_ROWS; i++) {
            const button = new St.Button({
                style_class: 'sm-info-row',
                x_expand: true,
                can_focus: true,
                track_hover: true,
            });
            const row = new St.BoxLayout({x_expand: true});
            const pid = make_label('', 'sm-info-pid');
            const name = make_label('', 'sm-info-name');
            name.x_expand = true;
            const value = make_label('', 'sm-info-value');
            for (const child of [pid, name, value])
                row.add_child(child);
            button.set_child(row);
            this.actor.add_child(button);
            const slot = {button, pid, name, value, pidText: ''};
            button.connect('clicked', () => this._copyPid(slot));
            this._rows.push(slot);
        }
    }

    _copyPid(slot) {
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, slot.pidText);
        slot.pid.add_style_class_name('sm-info-copied');
        source_remove_if_alive(this._flashId);
        this._flashId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, COPIED_FLASH_MS, () => {
            this._flashId = null;
            for (const row of this._rows)
                row.pid.remove_style_class_name('sm-info-copied');
            return GLib.SOURCE_REMOVE;
        });
    }

    update(entries) {
        this._rows.forEach((slot, i) => {
            const entry = entries[i];
            slot.button.visible = entry !== undefined;
            if (!entry)
                return;
            slot.pidText = entry.pid;
            slot.pid.text = entry.pid;
            slot.name.text = entry.name;
            slot.value.text = entry.value;
            set_level(slot.value, 'sm-value', entry.level);
        });
    }

    destroy() {
        source_remove_if_alive(this._flashId);
        this._flashId = null;
    }
}

class GpuRow {
    constructor() {
        this.actor = new St.BoxLayout({x_expand: true, style_class: 'sm-info-gpu-row'});
        this._name = make_label('', 'sm-info-name', 'sm-info-gpu-name');
        this._track = new St.BoxLayout({style_class: 'sm-info-bar-track', y_align: Clutter.ActorAlign.CENTER});
        this._fill = new St.Widget({style_class: 'sm-info-bar-fill'});
        this._track.add_child(this._fill);
        this._load = make_label('', 'sm-info-value', 'sm-info-gpu-load');
        this._memory = make_label('', 'sm-info-value', 'sm-info-gpu-memory');
        this._temperature = make_label('', 'sm-info-value', 'sm-info-gpu-temperature');
        this._power = make_label('', 'sm-info-value', 'sm-info-gpu-power');
        for (const child of [this._name, this._track, this._load, this._memory, this._temperature, this._power])
            this.actor.add_child(child);
    }

    update(gpu) {
        const level = level_for(gpu.load, WARN_PERCENT, HOT_PERCENT);
        this._name.text = gpu.name;
        this._fill.style = `width: ${Math.round(gpu.load / 100 * BAR_WIDTH_PX)}px;`;
        set_level(this._fill, 'sm-level', level);
        this._load.text = `${Math.round(gpu.load)} %`;
        set_level(this._load, 'sm-value', level);
        this._memory.text = `${format_memory_mib(gpu.memUsedMib)} / ${format_memory_mib(gpu.memTotalMib)}`;
        this._temperature.text = `${Math.round(gpu.temperature)} °C`;
        set_level(this._temperature, 'sm-value', level_for(gpu.temperature, WARN_TEMPERATURE, HOT_TEMPERATURE));
        this._power.text = `${Math.round(gpu.power)} W`;
    }
}

// Always-visible block of the menu: load dashboards, busiest processes by CPU and memory, the
// load of every GPU and the fan sensors. It refreshes every few seconds while the menu is open. The
// first sample is taken at startup and another when the pointer reaches the panel button, and the
// previous values stay on screen until new ones arrive, so the block is never empty on open.
export class TopInfo {
    constructor(menu, extension) {
        this._menu = menu;
        this._dashboardTimeoutId = null;
        this._cancellable = new Gio.Cancellable();
        this._timeoutId = null;
        this._lastRefreshUs = 0;
        this._topRunning = false;
        this._gpuRunning = false;
        this._gpuRows = [];
        this._hasNvidia = GLib.find_program_in_path(GPU_ARGV[0]) !== null;

        this._cpuList = new TopList(_('CPU'));
        this._memoryList = new TopList(_('Memory'));
        const columns = new St.BoxLayout({x_expand: true, style_class: 'sm-info-columns'});
        columns.layout_manager.homogeneous = true;
        columns.add_child(this._cpuList.actor);
        columns.add_child(this._memoryList.actor);

        this._gpuBox = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'sm-info-card', visible: false});
        this._gpuBox.add_child(make_label(_('GPU'), 'sm-info-title'));

        const root = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'sm-info'});
        this._dashboard = new Dashboard(extension);
        root.add_child(this._dashboard.actor);
        root.add_child(columns);
        root.add_child(this._gpuBox);
        this._fanPanel = new FanPanel();
        root.add_child(this._fanPanel.actor);

        this.item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this.item.actor.add_child(root);
        menu.addMenuItem(this.item, MENU_POSITION_AFTER_STATS);
        const monitor = Main.layoutManager.primaryMonitor;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const available = monitor ? monitor.width / scale - MENU_SCREEN_MARGIN_PX : MENU_WIDTH_PX;
        root.style = `width: ${Math.round(Math.min(MENU_WIDTH_PX, available))}px;`;

        menu.connectObject('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._start();
            else
                this._stop();
        }, this);
        menu.sourceActor?.connectObject('enter-event', () => {
            this._refreshIfStale();
            return Clutter.EVENT_PROPAGATE;
        }, this);
        this._refresh();
    }

    // Called by the timer watchdog: a timer destroyed without notice would freeze the open menu.
    revive_timers() {
        if (!this._menu.isOpen || (source_is_alive(this._timeoutId) && source_is_alive(this._dashboardTimeoutId)))
            return false;
        this._start();
        return true;
    }

    _start() {
        this._stop();
        this._refreshIfStale();
        this._dashboard.refresh();
        this._dashboardTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, DASHBOARD_REFRESH_SECONDS, () => {
            this._dashboard.refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_SECONDS, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stop() {
        source_remove_if_alive(this._timeoutId);
        this._timeoutId = null;
        source_remove_if_alive(this._dashboardTimeoutId);
        this._dashboardTimeoutId = null;
    }

    _refreshIfStale() {
        const ageUs = GLib.get_monotonic_time() - this._lastRefreshUs;
        if (ageUs >= MIN_PREFETCH_INTERVAL_SECONDS * GLib.USEC_PER_SEC)
            this._refresh();
    }

    _refresh() {
        const cancellable = this._cancellable;
        this._lastRefreshUs = GLib.get_monotonic_time();
        this._fanPanel.refresh();
        if (!this._topRunning) {
            this._topRunning = true;
            run_async(TOP_ARGV, cancellable, output => {
                this._topRunning = false;
                if (output !== null)
                    this._showTop(parse_top(output));
            });
        }
        if (this._hasNvidia && !this._gpuRunning) {
            this._gpuRunning = true;
            run_async(GPU_ARGV, cancellable, output => {
                this._gpuRunning = false;
                if (output !== null)
                    this._showGpus(parse_gpus(output));
            });
        }
    }

    _showTop(processes) {
        const byCpu = [...processes].sort((a, b) => b.cpu - a.cpu).slice(0, TOP_ROWS);
        const byMemory = [...processes].sort((a, b) => b.residentKib - a.residentKib).slice(0, TOP_ROWS);
        this._cpuList.update(byCpu.map(process => ({
            pid: process.pid,
            name: process.name,
            value: format_percent(process.cpu),
            level: level_for(process.cpu, WARN_PERCENT, HOT_PERCENT),
        })));
        this._memoryList.update(byMemory.map(process => ({
            pid: process.pid,
            name: process.name,
            value: format_memory_kib(process.residentKib),
            level: 'ok',
        })));
    }

    _showGpus(gpus) {
        if (gpus.length !== this._gpuRows.length) {
            for (const row of this._gpuRows)
                row.actor.destroy();
            this._gpuRows = gpus.map(() => {
                const row = new GpuRow();
                this._gpuBox.add_child(row.actor);
                return row;
            });
        }
        gpus.forEach((gpu, i) => this._gpuRows[i].update(gpu));
        this._gpuBox.visible = gpus.length > 0;
        this._fanPanel.set_gpus(gpus);
    }

    destroy() {
        this._stop();
        this._cancellable.cancel();
        this._menu.sourceActor?.disconnectObject(this);
        this._cpuList.destroy();
        this._memoryList.destroy();
        this._menu.disconnectObject(this);
        this.item.destroy();
    }
}
