/**
 * Architecture Explorer module migrated from docs/app.js.
 * Handles tab navigation, hash deep linking, native canvas chart rendering,
 * the BPP calculator simulator, hardware priority matrix, and dataflow controls.
 */

import {
    type ArchSubTabId,
    computeNextTabIndex,
    resolveSectionTarget,
} from './navigation.ts';

export interface ExplorerController {
    showSection: (sectionId: string) => void;
}

interface BppCandidate {
    h: number;
    w: number;
    f: number;
    bpp: number;
    pps: number;
    fpsPriority: boolean;
}

type OsKey = 'win' | 'lin' | 'mac';
type IconKind = 'windows' | 'linux' | 'apple' | 'microchip' | 'layer-group' | 'server';

interface OsChainEntry {
    name: string;
    desc: string;
    icon: IconKind;
}

interface OsProfile {
    title: string;
    icon: IconKind;
    color: string;
    chain: OsChainEntry[];
    note: string;
}

type DataflowModeKey = 'unscaled' | 'downscaled' | 'cpu' | 'zerocopy';

interface DataflowProfile {
    title: string;
    badge: string;
    badgeClass: string;
    note: string;
    summary: string;
    pcie: string;
    pcieSub: string;
    pixfmt: string;
    pixfmtSub: string;
    scale: string;
    scaleSub: string;
    cpu: string;
    cpuSub: string;
    scaleLabel: string;
    scaleStatus: string;
    h2dVol: string;
    d2hVol: string;
    busStatus: string;
    busStatusClass: string;
    nodes: {
        storage: boolean;
        host: boolean;
        pcie: boolean;
        gpu: boolean;
    };
}

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS: Record<IconKind, { viewBox: string; paths: string[] }> = {
    windows: {
        viewBox: '0 0 24 24',
        paths: ['M3 5.5L10.5 4.4V11.5H3V5.5ZM11.5 4.2L21 2.8V11.5H11.5V4.2ZM3 12.5H10.5V19.6L3 18.5V12.5ZM11.5 12.5H21V21.2L11.5 19.8V12.5Z'],
    },
    linux: {
        viewBox: '0 0 24 24',
        paths: [
            'M12 2C9.8 2 8.5 3.7 8.5 6.2C8.5 7.7 8.9 9 8.2 10.2C7.1 12 5.5 14 5.5 16.5C5.5 19 7.6 21 12 21C16.4 21 18.5 19 18.5 16.5C18.5 14 16.9 12 15.8 10.2C15.1 9 15.5 7.7 15.5 6.2C15.5 3.7 14.2 2 12 2Z',
        ],
    },
    apple: {
        viewBox: '0 0 24 24',
        paths: [
            'M16.4 12.7C16.4 10.3 18.3 9.1 18.4 9C17.3 7.4 15.6 7.2 15 7.1C13.6 7 12.2 8 11.5 8C10.8 8 9.7 7.1 8.5 7.1C7 7.1 5.6 8 4.8 9.4C3.2 12.2 4.4 16.3 5.9 18.5C6.7 19.6 7.6 20.8 8.8 20.8C10 20.7 10.4 20 11.8 20C13.2 20 13.6 20.8 14.8 20.7C16.1 20.7 16.9 19.6 17.6 18.5C18.5 17.2 18.9 16 18.9 15.9C18.8 15.9 16.4 15 16.4 12.7ZM14.1 5.6C14.7 4.8 15.2 3.8 15 2.7C14.1 2.7 12.9 3.3 12.3 4.1C11.7 4.8 11.2 5.9 11.4 6.9C12.4 7 13.5 6.4 14.1 5.6Z',
        ],
    },
    microchip: {
        viewBox: '0 0 24 24',
        paths: [
            'M9 2V4M15 2V4M9 20V22M15 20V22M2 9H4M2 15H4M20 9H22M20 15H22M6 6H18V18H6V6ZM9 9H15V15H9V9Z',
        ],
    },
    'layer-group': {
        viewBox: '0 0 24 24',
        paths: [
            'M12 3L2 8.5L12 14L22 8.5L12 3ZM2 12.5L12 18L22 12.5M2 16.5L12 22L22 16.5',
        ],
    },
    server: {
        viewBox: '0 0 24 24',
        paths: [
            'M4 4H20V10H4V4ZM4 14H20V20H4V14ZM7 7H7.01M7 17H7.01',
        ],
    },
};

function createSvgIcon(kind: IconKind, className: string): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', ICON_PATHS[kind].viewBox);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', `vc-icon ${className}`);
    const isStroke = kind === 'microchip' || kind === 'layer-group' || kind === 'server';
    svg.setAttribute('fill', isStroke ? 'none' : 'currentColor');
    if (isStroke) {
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
    }
    for (const d of ICON_PATHS[kind].paths) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', d);
        svg.appendChild(path);
    }
    return svg;
}

const OS_DATA: Record<OsKey, OsProfile> = {
    win: {
        title: 'Windows Execution Priority',
        icon: 'windows',
        color: 'vc-tone-accent',
        chain: [
            { name: 'Nvidia NVENC', desc: 'H.265/H.264 via dedicated hardware. Needs driver 610.0 or newer, which GTX 900 and 10 series cards cannot install.', icon: 'microchip' },
            { name: 'AMD AMF', desc: "H.265/H.264 via AMD's Media Framework.", icon: 'microchip' },
            { name: 'Intel Quick Sync (QSV)', desc: "H.265/H.264 via Intel's integrated GPU.", icon: 'microchip' },
            { name: 'CPU Fallback (libx265/libx264)', desc: 'Software encoding. Most compatible, but slowest.', icon: 'server' },
        ],
        note: 'The script probes for encoders for the selected codec (H.265/HEVC or H.264). An encoder that fails the probe, such as NVENC on a driver older than 610.0, is skipped for the next one, down to the CPU.',
    },
    lin: {
        title: 'Linux Execution Priority',
        icon: 'linux',
        color: 'vc-tone-warn',
        chain: [
            { name: 'Nvidia NVENC', desc: 'H.265/H.264 via dedicated hardware. Needs driver 610.0 or newer, which GTX 900 and 10 series cards cannot install.', icon: 'microchip' },
            { name: 'VA-API', desc: 'Unified API for AMD and Intel hardware acceleration.', icon: 'layer-group' },
            { name: 'CPU Fallback (libx265/libx264)', desc: 'Software encoding. Most compatible, but slowest.', icon: 'server' },
        ],
        note: 'VA-API is a versatile API that covers both AMD and Intel hardware on Linux. NVENC is preferred if an Nvidia GPU is present.',
    },
    mac: {
        title: 'macOS Execution Priority',
        icon: 'apple',
        color: 'vc-tone-paper',
        chain: [
            { name: 'Apple VideoToolbox', desc: 'Native API for Apple Silicon, AMD, and Intel hardware.', icon: 'apple' },
            { name: 'CPU Fallback (libx265/libx264)', desc: 'Software encoding. Most compatible, but slowest.', icon: 'server' },
        ],
        note: 'VideoToolbox is the native macOS framework that abstracts hardware (Apple Silicon, Intel, AMD). Nvidia encoding is not supported on modern macOS.',
    },
};

const DATAFLOW_PROFILES: Record<DataflowModeKey, DataflowProfile> = {
    unscaled: {
        title: 'Hardware Native Unscaled (1080p60)',
        badge: 'Direct Hardware Path',
        badgeClass: 'vc-chip-accent',
        note: 'Zero-copy VRAM execution with zero software scaling copies.',
        summary: 'Frames are demuxed from storage and streamed as compressed NAL packets across PCIe into GPU VRAM. NVDEC decodes into CUDA surfaces, the frame scaling filter is completely bypassed (zero software pixel copies), and NVENC encodes directly on-chip. Only compressed bitstream traverses PCIe.',
        pcie: '~545 MB Total',
        pcieSub: '99.1% Bus Reduction',
        pixfmt: 'pix_fmt: cuda',
        pixfmtSub: 'VRAM Hardware Surface',
        scale: 'Bypassed',
        scaleSub: 'Zero Pixel Copies',
        cpu: '< 5% Load',
        cpuSub: 'Light Demux / Telemetry',
        scaleLabel: 'CPU Lanczos Scale',
        scaleStatus: 'Bypassed (Native)',
        h2dVol: '~457 MB (Stream)',
        d2hVol: '~88.5 MB (Muxed)',
        busStatus: 'Minimal (bitstream only)',
        busStatusClass: 'vc-tone-ok',
        nodes: { storage: true, host: true, pcie: true, gpu: true },
    },
    downscaled: {
        title: 'Hardware Downscaled (Legacy 720p60 Hybrid)',
        badge: 'PCIe Roundtrip Path',
        badgeClass: 'vc-chip-warn',
        note: 'Legacy v1.1.6 hybrid pipeline: decoded on NVDEC, downloaded to Host RAM for CPU Lanczos scaling, and uploaded back to NVENC.',
        summary: 'Legacy v1.1.6 hybrid pipeline (CPU swscale roundtrip): NVDEC decompresses 1080p frames in VRAM. Because standard scale is a CPU software filter (libswscale), FFmpeg automatically downloads decoded frames across PCIe to Host System RAM (~44 GB D2H). The CPU runs Lanczos scaling on the host, and uploads 720p frames across PCIe back to NVENC (~19 GB H2D) for encoding.',
        pcie: '~64.4 GB Total',
        pcieSub: '44.2 GB D2H + 19.6 GB H2D',
        pixfmt: 'pix_fmt: nv12',
        pixfmtSub: 'Software Host Buffer',
        scale: 'CPU Software',
        scaleSub: 'Lanczos Filter (libswscale)',
        cpu: '~52%',
        cpuSub: 'CPU Scaling Workload',
        scaleLabel: 'CPU Lanczos Scale',
        scaleStatus: 'Active (720p)',
        h2dVol: '~19.65 GB (720p)',
        d2hVol: '~44.22 GB (1080p)',
        busStatus: 'Heavy (~2.7 GB/s)',
        busStatusClass: 'vc-tone-warn',
        nodes: { storage: true, host: true, pcie: true, gpu: true },
    },
    cpu: {
        title: 'CPU Software Fallback (libx265 / libx264)',
        badge: 'Pure Host RAM Path',
        badgeClass: 'vc-chip-muted',
        note: 'Fully host-bound execution. No GPU silicon or PCIe bus utilization.',
        summary: 'Executed when no compatible hardware GPU encoder is available. Video decoding, Lanczos scaling, and HEVC/H.264 compression operate entirely within host CPU threads and System RAM. No frames or bitstreams cross the PCIe bus into GPU memory.',
        pcie: '0 MB',
        pcieSub: 'Zero PCIe Bus Activity',
        pixfmt: 'yuv420p / nv12',
        pixfmtSub: 'Host System Memory',
        scale: 'CPU Software',
        scaleSub: 'Lanczos on CPU Cores',
        cpu: '90% - 100%',
        cpuSub: 'Multi-Core CPU Bound',
        scaleLabel: 'CPU Lanczos Scale',
        scaleStatus: 'Active (CPU Cores)',
        h2dVol: '0 MB (Idle)',
        d2hVol: '0 MB (Idle)',
        busStatus: 'Inactive (0 MB/s)',
        busStatusClass: 'vc-tone-muted',
        nodes: { storage: true, host: true, pcie: false, gpu: false },
    },
    zerocopy: {
        title: 'Zero-Copy GPU Active (all-GPU scaling, CUDA example)',
        badge: 'Current Implementation',
        badgeClass: 'vc-chip-ok',
        note: 'Active current pipeline: decoded, scaled, and encoded entirely inside GPU VRAM without host RAM roundtrips.',
        summary: "The active current hardware pipeline, shown here for NVIDIA with -hwaccel cuda -hwaccel_output_format cuda and scale_cuda=-2:H:interp_algo=lanczos. Other backends follow the same shape with their native scaler (scale_vaapi, vpp_amf, vpp_qsv, scale_vt) and fall back automatically (except HDR to SDR) to an upload tier or the legacy path when an input cannot be decoded in hardware. Frames remain in GPU memory (pix_fmt: cuda) throughout the entire lifetime. Decoded by NVDEC, resized by CUDA cores directly in VRAM, and encoded by NVENC. Completely eliminates the 64 GB PCIe roundtrip.",
        pcie: '~545 MB Total',
        pcieSub: 'True Zero-Copy Pipeline',
        pixfmt: 'pix_fmt: cuda',
        pixfmtSub: 'On-Chip VRAM Resident',
        scale: 'GPU CUDA Cores',
        scaleSub: 'Hardware scale_cuda',
        cpu: '~7% Load',
        cpuSub: 'Demux, Mux and Telemetry',
        scaleLabel: 'CUDA Core Resizer',
        scaleStatus: 'Active (in VRAM)',
        h2dVol: '~457 MB (Stream)',
        d2hVol: '~88.5 MB (Muxed)',
        busStatus: 'Minimal (bitstream only)',
        busStatusClass: 'vc-tone-ok',
        nodes: { storage: true, host: true, pcie: true, gpu: true },
    },
};

interface ChartBarRect {
    x: number;
    y: number;
    w: number;
    h: number;
    label: string;
}

function readCssToken(styles: CSSStyleDeclaration, prop: string, fallback: string): string {
    const val = styles.getPropertyValue(prop).trim();
    return val || fallback;
}

/**
 * Lightweight native Canvas 2D renderer replacing Chart.js CDN for #encodeChart.
 */
function setupEncodeChart(canvas: HTMLCanvasElement): () => void {
    let hoverIndex = -1;
    let barRects: ChartBarRect[] = [];

    const rowLabels = ['Serial', 'Parallel'];

    const draw = (): void => {
        const parent = canvas.parentElement;
        if (!parent) return;
        const width = parent.clientWidth;
        const height = parent.clientHeight;
        if (width <= 0 || height <= 0) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const styles = getComputedStyle(canvas);
        const series = [
            { label: 'Chunk 1', color: readCssToken(styles, '--vc-chart-1', '#50c9ee'), values: [240, 60] },
            { label: 'Chunk 2', color: readCssToken(styles, '--vc-chart-2', '#34d399'), values: [0, 60] },
            { label: 'Stitch Overhead', color: readCssToken(styles, '--vc-chart-3', '#f59e0b'), values: [0, 5] },
        ];
        const gridColor = readCssToken(styles, '--vc-chart-grid', 'rgba(236, 238, 245, 0.08)');
        const inkColor = readCssToken(styles, '--vc-chart-ink', '#aab0bd');
        const tooltipBg = readCssToken(styles, '--vc-chart-tooltip-bg', '#14161d');
        const tooltipBorder = readCssToken(styles, '--vc-chart-tooltip-border', '#50c9ee');
        const tooltipInk = readCssToken(styles, '--vc-chart-tooltip-ink', '#eceef5');
        const monoFont = readCssToken(styles, '--font-mono', "'JetBrains Mono', ui-monospace, monospace");

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        const padLeft = 78;
        const padRight = 24;
        const padTop = 28;
        const padBottom = 56;
        const plotW = Math.max(40, width - padLeft - padRight);
        const plotH = Math.max(60, height - padTop - padBottom);
        const maxVal = 250;

        // Vertical grid lines
        ctx.strokeStyle = gridColor;
        ctx.lineWidth = 1;
        const ticks = 5;
        for (let i = 0; i <= ticks; i++) {
            const x = Math.round(padLeft + (plotW * i) / ticks) + 0.5;
            ctx.beginPath();
            ctx.moveTo(x, padTop);
            ctx.lineTo(x, padTop + plotH);
            ctx.stroke();
        }

        // Stacked horizontal bars
        const rowHeight = plotH / rowLabels.length;
        const barH = Math.min(40, rowHeight * 0.45);
        barRects = [];

        ctx.font = `12px ${monoFont}`;
        ctx.textBaseline = 'middle';

        rowLabels.forEach((rowLabel, rowIdx) => {
            const centerY = padTop + rowHeight * (rowIdx + 0.5);
            ctx.fillStyle = inkColor;
            ctx.textAlign = 'right';
            ctx.fillText(rowLabel, padLeft - 12, centerY);

            let cursorX = padLeft;
            series.forEach((s) => {
                const val = s.values[rowIdx];
                if (val <= 0) return;
                const segW = (val / maxVal) * plotW;
                const rectY = centerY - barH / 2;
                ctx.fillStyle = s.color;
                ctx.fillRect(cursorX, rectY, segW, barH);
                barRects.push({
                    x: cursorX,
                    y: rectY,
                    w: segW,
                    h: barH,
                    label: s.label,
                });
                cursorX += segW;
            });
        });

        // Bottom legend
        ctx.font = `11px ${monoFont}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const legendItems = series.map((s) => ({
            label: s.label,
            color: s.color,
            width: 16 + ctx.measureText(s.label).width + 18,
        }));
        const totalLegendW = legendItems.reduce((sum, item) => sum + item.width, 0) - 18;
        let lx = Math.max(12, (width - totalLegendW) / 2);
        const ly = height - 22;

        legendItems.forEach((item) => {
            ctx.fillStyle = item.color;
            ctx.fillRect(lx, ly - 5, 12, 10);
            ctx.fillStyle = inkColor;
            ctx.fillText(item.label, lx + 16, ly);
            lx += item.width;
        });

        // Hover tooltip
        if (hoverIndex >= 0 && hoverIndex < barRects.length) {
            const r = barRects[hoverIndex];
            const text = r.label;
            ctx.font = `11px ${monoFont}`;
            const tw = ctx.measureText(text).width + 16;
            const th = 24;
            const tx = Math.min(width - tw - 8, Math.max(8, r.x + r.w / 2 - tw / 2));
            const ty = Math.max(4, r.y - th - 6);

            ctx.fillStyle = tooltipBg;
            ctx.strokeStyle = tooltipBorder;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(tx, ty, tw, th, 4);
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = tooltipInk;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(text, tx + tw / 2, ty + th / 2);
        }
    };

    canvas.addEventListener('mousemove', (evt) => {
        const rect = canvas.getBoundingClientRect();
        const mx = evt.clientX - rect.left;
        const my = evt.clientY - rect.top;
        const found = barRects.findIndex(
            (r) => mx >= r.x && mx <= r.x + r.w && my >= r.y && my <= r.y + r.h,
        );
        if (found !== hoverIndex) {
            hoverIndex = found;
            draw();
        }
    });

    canvas.addEventListener('mouseleave', () => {
        if (hoverIndex !== -1) {
            hoverIndex = -1;
            draw();
        }
    });

    window.addEventListener('resize', draw);
    draw();
    return draw;
}

export function initExplorer(): ExplorerController {
    document.body.classList.remove('light-mode');
    try {
        localStorage.removeItem('theme');
    } catch {
        // Storage may be unavailable in restricted contexts.
    }

    const navBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.nav-btn'));
    const sections = Array.from(document.querySelectorAll<HTMLElement>('.content-section'));
    const archSubTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-arch-tab]'));
    const archSubPanels = Array.from(document.querySelectorAll<HTMLElement>('[data-arch-panel]'));

    const chartCanvas = document.getElementById('encodeChart');
    const redrawChart =
        chartCanvas instanceof HTMLCanvasElement ? setupEncodeChart(chartCanvas) : null;
    if (redrawChart) {
        requestAnimationFrame(redrawChart);
    }

    const heroBars = document.getElementById('heroBars');
    if (heroBars && heroBars.childElementCount === 0) {
        const heights = [18, 28, 42, 64, 52, 80, 96, 72, 108, 92, 68, 86, 56, 44, 62, 36, 26, 20];
        for (let c = 0; c < 6; c++) {
            const col = document.createElement('div');
            col.className = 'hero-bar-col';
            const distFromCenter = Math.abs(c - 2.5);
            for (let b = 0; b < 18; b++) {
                const bar = document.createElement('span');
                bar.className = 'hero-bar';
                bar.style.height = `${heights[(b + c * 3) % heights.length]}px`;
                bar.style.transitionDelay = `${Math.round(distFromCenter * 24 + b * 6)}ms`;
                col.appendChild(bar);
            }
            heroBars.appendChild(col);
        }
        requestAnimationFrame(() => heroBars.classList.add('is-loaded'));
    }

    let activeArchSubTab: ArchSubTabId = 'pipeline-engine';

    function setArchSubTab(subTab: ArchSubTabId): void {
        activeArchSubTab = subTab;
        archSubTabs.forEach((tab) => {
            const isMatch = tab.dataset.archTab === subTab;
            tab.classList.toggle('is-active', isMatch);
            tab.setAttribute('aria-selected', String(isMatch));
            tab.toggleAttribute('focusgroupstart', isMatch);
        });
        archSubPanels.forEach((panel) => {
            const isMatch = panel.dataset.archPanel === subTab;
            panel.hidden = !isMatch;
        });
        if (subTab === 'pipeline-engine' && redrawChart) {
            requestAnimationFrame(redrawChart);
        }
        if (subTab === 'dataflow') {
            requestAnimationFrame(updateCurrentBlock);
        }
    }

    function showSection(sectionId: string): void {
        const resolved = resolveSectionTarget(sectionId);
        navBtns.forEach((btn) => {
            const isMatch = btn.dataset.target === resolved.topTab;
            btn.classList.toggle('tab-active', isMatch);
            btn.setAttribute('aria-selected', String(isMatch));
            btn.toggleAttribute('focusgroupstart', isMatch);
        });
        sections.forEach((sec) => {
            sec.classList.toggle('hidden-section', sec.id !== resolved.topTab);
        });
        if (resolved.topTab === 'sec-architecture') {
            setArchSubTab(resolved.archSubTab ?? activeArchSubTab);
        }
        requestAnimationFrame(updateCurrentBlock);
    }

    navBtns.forEach((btn, idx) => {
        btn.addEventListener('click', () => {
            const target = btn.dataset.target;
            if (target) showSection(target);
        });
        btn.addEventListener('keydown', (evt) => {
            const nextIdx = computeNextTabIndex(idx, evt.key, navBtns.length);
            if (nextIdx !== idx) {
                evt.preventDefault();
                const nextBtn = navBtns[nextIdx];
                nextBtn.focus();
                if (nextBtn.dataset.target) showSection(nextBtn.dataset.target);
            }
        });
    });

    archSubTabs.forEach((tab, idx) => {
        tab.addEventListener('click', () => {
            const subTab = tab.dataset.archTab as ArchSubTabId | undefined;
            if (subTab) setArchSubTab(subTab);
        });
        tab.addEventListener('keydown', (evt) => {
            const nextIdx = computeNextTabIndex(idx, evt.key, archSubTabs.length);
            if (nextIdx !== idx) {
                evt.preventDefault();
                const nextTab = archSubTabs[nextIdx];
                nextTab.focus();
                const subTab = nextTab.dataset.archTab as ArchSubTabId | undefined;
                if (subTab) setArchSubTab(subTab);
            }
        });
    });

    document.querySelectorAll<HTMLElement>('[data-nav-target]').forEach((trigger) => {
        trigger.addEventListener('click', () => {
            const target = trigger.dataset.navTarget;
            if (!target) return;
            const resolved = resolveSectionTarget(target);
            showSection(target);
            if (resolved.scrollTargetId) {
                const el = document.getElementById(resolved.scrollTargetId);
                if (el) {
                    requestAnimationFrame(() => el.scrollIntoView());
                    return;
                }
            }
            window.scrollTo({ top: 0 });
        });
    });

    // Deep links (e.g. #sec-comparison-matrix) open the tab and sub-tab that contain the target.
    function revealHashTarget(): void {
        const rawHash = window.location.hash.slice(1);
        if (!rawHash) return;
        let id = '';
        try {
            id = decodeURIComponent(rawHash);
        } catch {
            id = rawHash;
        }
        if (!id) return;
        const target = document.getElementById(id);
        const virtualIds = new Set([
            'sec-compress',
            'sec-architecture',
            'sec-tools',
            'sec-pipeline',
            'sec-dataflow',
            'sec-color',
        ]);
        if (!target && !virtualIds.has(id)) return;

        showSection(id);
        if (target) {
            const enclosingPanel = target.closest<HTMLElement>('[data-arch-panel]');
            const panelKey = enclosingPanel?.dataset.archPanel as ArchSubTabId | undefined;
            if (panelKey) setArchSubTab(panelKey);
            let ancestor: HTMLElement | null = target.parentElement;
            while (ancestor) {
                if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
                ancestor = ancestor.parentElement;
            }
            requestAnimationFrame(() => target.scrollIntoView());
        }
    }
    window.addEventListener('hashchange', revealHashTarget);

    // --- BPP Calculator Logic ---
    const MIN_BPP = 0.04;
    const MB_TO_BITS = 8 * 1024 * 1024;

    function getNumberInput(id: string, fallback: number): number {
        const el = document.getElementById(id);
        if (el instanceof HTMLInputElement) {
            const val = parseFloat(el.value);
            return Number.isFinite(val) && val > 0 ? val : fallback;
        }
        return fallback;
    }

    function calculateBPP(): void {
        const targetMB = getNumberInput('calc-mb', 100);
        const duration = getNumberInput('calc-dur', 120);
        const srcW = Math.round(getNumberInput('calc-w', 1920));
        const srcH = Math.round(getNumberInput('calc-h', 1080));
        const srcFps = getNumberInput('calc-fps', 60);

        const targetBits = targetMB * MB_TO_BITS;
        const aspectRatio = srcW / srcH;

        const heightOptions = [2160, 1440, 1080, 720];
        const fpsOptions = [120.0, 90.0, 60.0];

        const validHeights = heightOptions.filter((h) => h <= srcH);
        if (!validHeights.includes(srcH)) validHeights.unshift(srcH);

        const validFps = fpsOptions.filter((f) => f <= srcFps);
        if (!validFps.includes(srcFps)) validFps.unshift(srcFps);

        const candidates: BppCandidate[] = [];
        validHeights.forEach((h) => {
            const w = Math.floor(h * aspectRatio);
            validFps.forEach((f) => {
                const pixelsPerSec = w * h * f;
                const bpp = targetBits / (duration * pixelsPerSec);
                candidates.push({ h, w, f, bpp, pps: pixelsPerSec, fpsPriority: f >= 60 });
            });
        });

        const safeOnes = candidates.filter((c) => c.bpp >= MIN_BPP);
        safeOnes.sort((a, b) => {
            if (a.fpsPriority !== b.fpsPriority) return a.fpsPriority ? -1 : 1;
            return b.pps - a.pps;
        });

        const best = safeOnes.length > 0 ? safeOnes[0] : candidates[candidates.length - 1];

        const tbody = document.getElementById('calc-results');
        if (tbody) {
            tbody.replaceChildren();
            candidates.forEach((c) => {
                const isBest = c === best;
                const isSafe = c.bpp >= MIN_BPP;

                const tr = document.createElement('tr');
                if (isBest) tr.className = 'vc-row-highlight';

                const tdRes = document.createElement('td');
                tdRes.className = isBest ? 'vc-cell vc-tone-accent font-bold' : 'vc-cell';
                tdRes.textContent = `${c.w}x${c.h}`;

                const tdFps = document.createElement('td');
                tdFps.className = 'vc-cell';
                tdFps.textContent = String(c.f);

                const tdBpp = document.createElement('td');
                tdBpp.className = `vc-cell ${isSafe ? 'vc-tone-ok' : 'vc-tone-danger'}`;
                tdBpp.textContent = c.bpp.toFixed(4);

                const tdStatus = document.createElement('td');
                tdStatus.className = 'vc-cell uppercase text-xs';
                const statusSpan = document.createElement('span');
                statusSpan.className = isSafe ? 'vc-tone-ok' : 'vc-tone-danger';
                statusSpan.textContent = isSafe ? 'Pass' : 'Fail';
                tdStatus.appendChild(statusSpan);

                tr.append(tdRes, tdFps, tdBpp, tdStatus);
                tbody.appendChild(tr);
            });
        }

        const conc = document.getElementById('calc-conclusion');
        if (conc && best) {
            conc.classList.remove('hidden', 'vc-notice-ok', 'vc-notice-warn');
            conc.replaceChildren();
            const lead = document.createElement('strong');
            const detail = document.createElement('strong');
            detail.textContent = `${best.w}x${best.h} @ ${best.f}fps`;

            if (best.bpp >= MIN_BPP) {
                conc.classList.add('vc-notice-ok');
                lead.textContent = 'Quality Pass:';
                conc.append(lead, ' Script will use ', detail, '. Clarity threshold maintained.');
            } else {
                conc.classList.add('vc-notice-warn');
                lead.textContent = 'Downscale Required:';
                conc.append(lead, ' Target size is too restrictive. Scaling to ', detail, ' to avoid pixelation.');
            }
        }
    }

    let calcTimer: number | undefined;
    const debouncedCalc = (): void => {
        if (calcTimer !== undefined) window.clearTimeout(calcTimer);
        calcTimer = window.setTimeout(calculateBPP, 500);
    };
    ['calc-mb', 'calc-dur', 'calc-w', 'calc-h', 'calc-fps'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('input', debouncedCalc);
    });
    calculateBPP();

    // --- Hardware Matrix Logic ---
    function renderChain(key: OsKey): void {
        const profile = OS_DATA[key];
        const osTitle = document.getElementById('os-title');
        const osNote = document.getElementById('os-note');
        const priorityChain = document.getElementById('priority-chain');

        if (!osTitle || !osNote || !priorityChain) return;

        osTitle.replaceChildren();
        osTitle.appendChild(createSvgIcon(profile.icon, `${profile.color} mr-3`));
        osTitle.appendChild(document.createTextNode(profile.title));

        osNote.textContent = profile.note;
        priorityChain.replaceChildren();

        profile.chain.forEach((entry, index) => {
            const row = document.createElement('div');
            row.className = `vc-chain-row${index === 0 ? ' is-primary' : ''}`;

            const badge = document.createElement('div');
            badge.className = `vc-chain-num${index === 0 ? ' is-primary' : ''}`;
            badge.textContent = String(index + 1);

            const body = document.createElement('div');
            body.className = 'vc-chain-body';
            const title = document.createElement('div');
            title.className = 'vc-chain-title';
            title.textContent = entry.name;
            const desc = document.createElement('div');
            desc.className = 'vc-chain-desc';
            desc.textContent = entry.desc;
            body.append(title, desc);

            const icon = createSvgIcon(entry.icon, 'vc-chain-icon');
            row.append(badge, body, icon);
            priorityChain.appendChild(row);
        });
    }

    const osBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.os-btn'));
    osBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            osBtns.forEach((other) => {
                const isMatch = other === btn;
                other.classList.toggle('os-btn-active', isMatch);
                other.setAttribute('aria-pressed', String(isMatch));
            });
            const key = btn.id.replace('btn-', '') as OsKey;
            if (key in OS_DATA) renderChain(key);
        });
    });
    renderChain('win');

    // --- Dataflow Visualizer Logic ---
    function setNodeState(el: HTMLElement | null, active: boolean): void {
        if (!el) return;
        el.classList.remove('flow-node-active', 'flow-node-dim');
        el.classList.add(active ? 'flow-node-active' : 'flow-node-dim');
    }

    function renderDataflowMode(modeKey: DataflowModeKey): void {
        const p = DATAFLOW_PROFILES[modeKey] ?? DATAFLOW_PROFILES.unscaled;

        const titleEl = document.getElementById('df-mode-title');
        const badgeEl = document.getElementById('df-mode-badge');
        const noteEl = document.getElementById('df-mode-note');
        const summaryEl = document.getElementById('df-mode-summary');

        if (titleEl) titleEl.textContent = p.title;
        if (badgeEl) {
            badgeEl.className = `df-chip ${p.badgeClass}`;
            badgeEl.textContent = p.badge;
        }
        if (noteEl) noteEl.textContent = p.note;
        if (summaryEl) summaryEl.textContent = p.summary;

        const textUpdates: Array<[string, string]> = [
            ['metric-pcie', p.pcie],
            ['metric-pcie-sub', p.pcieSub],
            ['metric-pixfmt', p.pixfmt],
            ['metric-pixfmt-sub', p.pixfmtSub],
            ['metric-scale', p.scale],
            ['metric-scale-sub', p.scaleSub],
            ['metric-cpu', p.cpu],
            ['metric-cpu-sub', p.cpuSub],
            ['df-scale-label', p.scaleLabel],
            ['df-scale-status', p.scaleStatus],
            ['df-h2d-vol', p.h2dVol],
            ['df-d2h-vol', p.d2hVol],
        ];
        for (const [id, val] of textUpdates) {
            const el = document.getElementById(id);
            if (el) el.textContent = val;
        }

        setNodeState(document.getElementById('domain-storage'), p.nodes.storage);
        setNodeState(document.getElementById('domain-host'), p.nodes.host);
        setNodeState(document.getElementById('domain-pcie'), p.nodes.pcie);
        setNodeState(document.getElementById('domain-gpu'), p.nodes.gpu);

        const busStat = document.getElementById('df-bus-status');
        if (busStat) {
            busStat.className = `df-chip ${p.busStatusClass}`;
            busStat.textContent = p.busStatus;
        }
    }

    const modeBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.df-mode-btn'));
    modeBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            modeBtns.forEach((other) => {
                const isActive = other === btn;
                other.classList.toggle('mode-btn-active', isActive);
                other.setAttribute('aria-pressed', String(isActive));
            });
            const mode = (btn.dataset.mode ?? 'unscaled') as DataflowModeKey;
            renderDataflowMode(mode);
        });
    });
    renderDataflowMode('unscaled');

    // --- Physical Schematic View Controller ---
    const schematicBtns = Array.from(
        document.querySelectorAll<HTMLButtonElement>('#schematic-view-controls button'),
    );
    const cardPath1 = document.getElementById('schematic-card-path1');
    const cardPath2 = document.getElementById('schematic-card-path2');
    const cardPath3 = document.getElementById('schematic-card-path3');
    const schematicContainer = document.getElementById('schematic-cards-container');

    const schematicViews: Record<string, Array<HTMLElement | null>> = {
        path1: [cardPath1],
        path2: [cardPath2],
        path3: [cardPath3],
        compare: [cardPath2, cardPath3],
        all: [cardPath1, cardPath2, cardPath3],
    };

    function setSchematicView(viewKey: string): void {
        const visible = schematicViews[viewKey] ?? schematicViews.path3;
        schematicBtns.forEach((btn) => {
            const isMatch = btn.dataset.schematic === viewKey;
            btn.classList.toggle('schematic-btn-active', isMatch);
            btn.setAttribute('aria-pressed', String(isMatch));
        });
        [cardPath1, cardPath2, cardPath3].forEach((card) => {
            if (card) card.classList.toggle('hidden', !visible.includes(card));
        });
        if (schematicContainer) {
            schematicContainer.classList.toggle('schematic-compare', viewKey === 'compare');
        }
    }

    schematicBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            setSchematicView(btn.dataset.schematic ?? 'path3');
        });
    });

    // --- Dataflow sub-navigation scroll spy ---
    const subnavList = document.querySelector<HTMLElement>('.df-subnav-list');
    const subnavLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('.df-subnav-link'));
    const subnavBlocks = subnavLinks
        .map((link) => document.getElementById(link.hash.slice(1)))
        .filter((el): el is HTMLElement => el !== null);

    function setCurrentBlock(id: string): void {
        subnavLinks.forEach((link) => {
            const isCurrent = link.hash === `#${id}`;
            if (isCurrent) {
                link.setAttribute('aria-current', 'location');
                if (subnavList && subnavList.scrollWidth > subnavList.clientWidth) {
                    subnavList.scrollTo({ left: Math.max(0, link.offsetLeft - 16) });
                }
            } else {
                link.removeAttribute('aria-current');
            }
        });
    }

    function updateCurrentBlock(): void {
        const archSection = document.getElementById('sec-architecture');
        const dataflowPanel = document.getElementById('arch-panel-dataflow');
        if (
            !subnavBlocks.length ||
            !archSection ||
            archSection.classList.contains('hidden-section') ||
            !dataflowPanel ||
            dataflowPanel.hidden
        ) {
            return;
        }
        const marker = window.innerHeight * 0.35;
        const atBottom =
            window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
        const passed = subnavBlocks.filter(
            (block) => block.getBoundingClientRect().top <= marker,
        );
        const current = atBottom
            ? subnavBlocks[subnavBlocks.length - 1]
            : passed[passed.length - 1] ?? subnavBlocks[0];
        setCurrentBlock(current.id);
    }

    let subnavFrame = 0;
    window.addEventListener(
        'scroll',
        () => {
            cancelAnimationFrame(subnavFrame);
            subnavFrame = requestAnimationFrame(updateCurrentBlock);
        },
        { passive: true },
    );
    updateCurrentBlock();

    revealHashTarget();
    if (document.readyState !== 'complete') {
        let readerMoved = false;
        const markMoved = (): void => {
            readerMoved = true;
        };
        (['wheel', 'touchstart', 'keydown'] as const).forEach((evt) => {
            window.addEventListener(evt, markMoved, { once: true, passive: true });
        });
        window.addEventListener(
            'load',
            () => {
                if (!readerMoved) revealHashTarget();
            },
            { once: true },
        );
    }

    return { showSection };
}
