// Perfil adaptativo de hardware do ShellDeck.
// Detecta automaticamente GPU (integrada vs dedicada), VRAM disponível,
// carga de pixels/segundo dos monitores e núcleos de CPU para calibrar
// efeitos visuais (blur) e intervalos de polling sem remover nenhuma funcionalidade.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

let _cached = null;

function _readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok)
            return null;
        return new TextDecoder().decode(bytes).trim();
    } catch (_e) {
        return null;
    }
}

function _detectGpu() {
    let maxVramMB = 0;
    let hasDiscrete = false;
    let foundCard = false;

    try {
        const drm = Gio.File.new_for_path('/sys/class/drm');
        const en = drm.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)) !== null) {
            const name = info.get_name();
            if (!/^card\d+$/.test(name))
                continue;
            foundCard = true;
            const devBase = `/sys/class/drm/${name}/device`;
            const vramRaw = _readText(`${devBase}/mem_info_vram_total`);
            if (vramRaw) {
                const mb = Math.round(Number(vramRaw) / (1024 * 1024));
                if (Number.isFinite(mb) && mb > maxVramMB)
                    maxVramMB = mb;
                if (mb >= 2048)
                    hasDiscrete = true;
            }
            const vendor = _readText(`${devBase}/vendor`);
            // NVIDIA dedicada (0x10de) costuma não expor mem_info_vram_total no sysfs
            if (vendor === '0x10de')
                hasDiscrete = true;
        }
        en.close(null);
    } catch (_e) {
        // fallback conservador
    }

    return {
        foundCard,
        vramMB: maxVramMB,
        integrated: !hasDiscrete,
    };
}

function _detectDisplayLoad() {
    let totalPixels = 0;
    let maxRefresh = 60;
    try {
        const monitors = Main.layoutManager?.monitors ?? [];
        for (const m of monitors) {
            if (m?.width > 0 && m?.height > 0)
                totalPixels += m.width * m.height;
        }
        // Tenta ler taxa de atualização aproximada pelo frame clock ou stage
        const stage = global?.stage;
        if (!totalPixels && stage?.width > 0 && stage?.height > 0)
            totalPixels = stage.width * stage.height;
        try {
            const view = stage?.get_stage_views?.()?.[0];
            const hz = view?.get_refresh_rate?.();
            if (Number.isFinite(hz) && hz >= 30 && hz <= 480)
                maxRefresh = Math.round(hz);
        } catch (_e) {}
    } catch (_e) {
        totalPixels = 1920 * 1080;
    }
    if (!totalPixels)
        totalPixels = 1920 * 1080;

    return {
        totalPixels,
        refreshHz: maxRefresh,
        megaPixelsPerSec: Math.round((totalPixels * maxRefresh) / 1_000_000),
    };
}

export function getHwProfile(force = false) {
    if (_cached && !force)
        return _cached;

    const gpu = _detectGpu();
    const disp = _detectDisplayLoad();
    const cpuCount = GLib.get_num_processors?.() ?? 4;

    let tier = 'balanced';
    const lowVram = gpu.integrated && (gpu.vramMB > 0 ? gpu.vramMB <= 1024 : true);
    const highDisplayLoad = disp.megaPixelsPerSec >= 220 || disp.totalPixels >= 3_600_000;

    if (!gpu.integrated && (gpu.vramMB === 0 || gpu.vramMB >= 2048)) {
        tier = 'high';
    } else if (
        (gpu.vramMB > 0 && gpu.vramMB <= 512) ||
        (lowVram && highDisplayLoad) ||
        cpuCount <= 4
    ) {
        tier = 'low';
    } else {
        tier = 'balanced';
    }

    const presets = {
        low: {
            blurMaxBands: 0,          // 1 único Shell.BlurEffect por componente (~90% menos shaders/VRAM)
            blurRadiusScale: 0.65,
            colorSampleDebounceMs: 900,
            reuniaoIdlePollSec: 20,
            devPortsIdlePollSec: 30,
        },
        balanced: {
            blurMaxBands: 2,          // 5 faixas por componente (cantos suaves e baixo custo)
            blurRadiusScale: 0.82,
            colorSampleDebounceMs: 600,
            reuniaoIdlePollSec: 12,
            devPortsIdlePollSec: 25,
        },
        high: {
            blurMaxBands: 3,          // 7 faixas por componente (cantos ultra suaves)
            blurRadiusScale: 1.0,
            colorSampleDebounceMs: 400,
            reuniaoIdlePollSec: 8,
            devPortsIdlePollSec: 20,
        },
    };

    _cached = {
        tier,
        cpuCount,
        ...gpu,
        ...disp,
        ...presets[tier],
    };

    try {
        console.log(
            `[meny] perfil de hardware: ${tier} ` +
            `(GPU ${gpu.integrated ? 'integrada' : 'dedicada'}` +
            `${gpu.vramMB ? `, VRAM ${gpu.vramMB}MB` : ''}, ` +
            `${disp.megaPixelsPerSec} MP/s @ ${disp.refreshHz}Hz, ${cpuCount} threads)`
        );
    } catch (_e) {}

    return _cached;
}

export function resetHwProfile() {
    _cached = null;
}

/**
 * Localiza o sensor de temperatura da CPU de forma universal (AMD Ryzen via k10temp/zenpower,
 * Intel via coretemp/x86_pkg_temp, ARM/ACPI via thermal_zone).
 */
export function findCpuTempPath() {
    // 1. /sys/class/hwmon (funciona em AMD Ryzen k10temp/zenpower e Intel coretemp, desktop e notebook)
    const HWMON_PRIORITY = ['k10temp', 'zenpower', 'coretemp', 'cpu_thermal', 'acpitz'];
    const LABEL_PRIORITY = ['tctl', 'tdie', 'package id 0', 'cpu'];
    const hwCandidates = new Map();
    let hwFallback = null;

    try {
        const dir = Gio.File.new_for_path('/sys/class/hwmon');
        const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)) !== null) {
            const base = `/sys/class/hwmon/${info.get_name()}`;
            const name = (_readText(`${base}/name`) ?? '').toLowerCase();
            if (!name)
                continue;

            let bestInput = null;
            let bestRank = 999;
            for (let i = 1; i <= 12; i++) {
                const inp = `${base}/temp${i}_input`;
                if (!GLib.file_test(inp, GLib.FileTest.EXISTS))
                    continue;
                const lbl = (_readText(`${base}/temp${i}_label`) ?? '').toLowerCase();
                const rank = LABEL_PRIORITY.findIndex(k => lbl.includes(k));
                if (rank !== -1 && rank < bestRank) {
                    bestRank = rank;
                    bestInput = inp;
                } else if (!bestInput) {
                    bestInput = inp;
                }
            }
            if (!bestInput)
                continue;
            if (HWMON_PRIORITY.includes(name) && !hwCandidates.has(name))
                hwCandidates.set(name, bestInput);
            else if (!hwFallback && name !== 'nvme' && !name.startsWith('r8169'))
                hwFallback = bestInput;
        }
        en.close(null);
    } catch (_e) {}

    for (const key of HWMON_PRIORITY) {
        if (hwCandidates.has(key))
            return hwCandidates.get(key);
    }

    // 2. /sys/class/thermal/thermal_zone* (fallback comum em notebooks Intel/ACPI)
    let tzFallback = null;
    for (let i = 0; i < 20; i++) {
        const base = `/sys/class/thermal/thermal_zone${i}`;
        const type = (_readText(`${base}/type`) ?? '').trim();
        if (!type)
            continue;
        if (type === 'x86_pkg_temp' || type === 'TCPU')
            return `${base}/temp`;
        tzFallback ??= `${base}/temp`;
    }
    return tzFallback ?? hwFallback;
}
