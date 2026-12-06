/**
 * Architecture Explorer module migrated from docs/app.js.
 * Handles tab navigation, hash deep linking, native canvas chart rendering,
 * the BPP calculator simulator, hardware priority matrix, and dataflow controls.
 */

import { initSvgPreview } from '../ui/svgPreview.ts';
import {
    computeNextTabIndex,
    resolveHashRoute,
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

        ctx.font = `12.5px ${monoFont}`;
        const maxLabelW = Math.max(...rowLabels.map((lbl) => ctx.measureText(lbl).width));
        const padLeft = Math.max(width < 420 ? 74 : 84, Math.ceil(maxLabelW) + 18);
        const padRight = width < 420 ? 14 : 24;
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

        ctx.font = `12.5px ${monoFont}`;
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

    const siteHeader = document.getElementById('site-header');
    const mobileMenuBtn = document.getElementById('mobile-menu-btn');
    const mobileTocBar = document.getElementById('mobile-toc-bar');
    const navRepoMobile = document.querySelector<HTMLAnchorElement>('.nav-repo-mobile');
    const navBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.nav-btn'));
    const sections = Array.from(document.querySelectorAll<HTMLElement>('.content-section'));
    const tabScrollPositions = new Map<string, number>();
    let activeTab =
        sections.find((sec) => !sec.classList.contains('hidden-section'))?.id ?? 'sec-architecture';

    function prefersReducedMotion(): boolean {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    function setMobileMenuOpen(open: boolean): void {
        if (!siteHeader || !mobileMenuBtn) return;
        siteHeader.classList.toggle('is-menu-open', open);
        mobileMenuBtn.setAttribute('aria-expanded', String(open));
    }

    function setActiveTocId(sectionEl: HTMLElement, activeId: string): void {
        const railList = sectionEl.querySelector<HTMLElement>('.toc-rail .toc-list');
        const railLinks = Array.from(sectionEl.querySelectorAll<HTMLAnchorElement>('.toc-rail .toc-link'));
        const mobileList = mobileTocBar?.querySelector<HTMLElement>('.toc-list') ?? null;
        const mobileLinks = mobileTocBar
            ? Array.from(mobileTocBar.querySelectorAll<HTMLAnchorElement>('.toc-link'))
            : [];

        for (const link of [...railLinks, ...mobileLinks]) {
            const isCurrent = link.hash === `#${activeId}`;
            if (isCurrent) {
                link.setAttribute('aria-current', 'location');
            } else {
                link.removeAttribute('aria-current');
            }
        }

        const activeRailLink = railLinks.find((link) => link.hash === `#${activeId}`);
        if (railList && activeRailLink && activeRailLink.offsetHeight > 0) {
            railList.style.setProperty('--toc-y', `${activeRailLink.offsetTop}px`);
            railList.style.setProperty('--toc-h', `${activeRailLink.offsetHeight}px`);
            railList.dataset.indicatorReady = 'true';
        } else if (railList) {
            delete railList.dataset.indicatorReady;
        }

        if (mobileList && mobileList.scrollWidth > mobileList.clientWidth) {
            const activeMobileLink = mobileLinks.find((link) => link.hash === `#${activeId}`);
            if (activeMobileLink) {
                mobileList.scrollTo({ left: Math.max(0, activeMobileLink.offsetLeft - 16) });
            }
        }
    }

    function updateActiveToc(): void {
        const activeSectionEl = document.getElementById(activeTab);
        if (!activeSectionEl || activeSectionEl.classList.contains('hidden-section')) return;

        const railLinks = Array.from(activeSectionEl.querySelectorAll<HTMLAnchorElement>('.toc-rail .toc-link'));
        const blocks = railLinks
            .map((link) => document.getElementById(link.hash.slice(1)))
            .filter((el): el is HTMLElement => el !== null);
        if (!blocks.length) return;

        const isCompact = window.innerWidth <= 1120;
        const marker = isCompact ? Math.max(128, window.innerHeight * 0.3) : window.innerHeight * 0.35;
        const canScroll = document.documentElement.scrollHeight > window.innerHeight + 4;
        const atBottom =
            canScroll && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
        const passed = blocks.filter((block) => block.getBoundingClientRect().top <= marker);
        const current = atBottom ? blocks[blocks.length - 1] : passed[passed.length - 1] ?? blocks[0];
        setActiveTocId(activeSectionEl, current.id);
    }

    function syncMobileTocBar(tabId: string): void {
        if (!mobileTocBar) return;
        const tabEl = document.getElementById(tabId);
        const sourceList = tabEl?.querySelector<HTMLOListElement>('.toc-rail .toc-list');
        if (!sourceList) {
            mobileTocBar.replaceChildren();
            mobileTocBar.classList.add('hidden');
            return;
        }
        mobileTocBar.replaceChildren(sourceList.cloneNode(true));
        mobileTocBar.classList.remove('hidden');
    }

    const chartCanvas = document.getElementById('encodeChart');
    const redrawChart =
        chartCanvas instanceof HTMLCanvasElement ? setupEncodeChart(chartCanvas) : null;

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

    function showSection(sectionId: string, skipScrollRestore = false): void {
        const resolved = resolveSectionTarget(sectionId);
        if (resolved.topTab !== activeTab) {
            tabScrollPositions.set(activeTab, window.scrollY);
            activeTab = resolved.topTab;
        }
        setMobileMenuOpen(false);
        navBtns.forEach((btn) => {
            const isMatch = btn.dataset.target === resolved.topTab;
            btn.classList.toggle('tab-active', isMatch);
            btn.setAttribute('aria-selected', String(isMatch));
            btn.tabIndex = isMatch ? 0 : -1;
        });
        sections.forEach((sec) => {
            sec.classList.toggle('hidden-section', sec.id !== resolved.topTab);
        });
        syncMobileTocBar(resolved.topTab);
        if (!skipScrollRestore) {
            window.scrollTo({
                top: tabScrollPositions.get(resolved.topTab) ?? 0,
                behavior: 'instant',
            });
        }
        if (resolved.topTab === 'sec-pipeline' && redrawChart) {
            requestAnimationFrame(redrawChart);
        }
        requestAnimationFrame(updateActiveToc);
    }

    if (mobileMenuBtn && siteHeader) {
        mobileMenuBtn.addEventListener('click', () => {
            const isOpen = siteHeader.classList.contains('is-menu-open');
            setMobileMenuOpen(!isOpen);
        });
        navRepoMobile?.addEventListener('click', () => setMobileMenuOpen(false));
        document.addEventListener('click', (evt) => {
            if (
                siteHeader.classList.contains('is-menu-open') &&
                evt.target instanceof Node &&
                !siteHeader.contains(evt.target)
            ) {
                setMobileMenuOpen(false);
            }
        });
        document.addEventListener('keydown', (evt) => {
            if (evt.key === 'Escape' && siteHeader.classList.contains('is-menu-open')) {
                setMobileMenuOpen(false);
                mobileMenuBtn.focus();
            }
        });
        window.matchMedia('(min-width: 1121px)').addEventListener('change', (evt) => {
            if (evt.matches) setMobileMenuOpen(false);
        });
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

    document.querySelectorAll<HTMLElement>('[data-nav-target]').forEach((trigger) => {
        trigger.addEventListener('click', () => {
            const target = trigger.dataset.navTarget;
            if (!target) return;
            const resolved = resolveSectionTarget(target);
            showSection(target, true);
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

    // Deep links (e.g. #sec-comparison-matrix) open the tab that contains the target.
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
        const enclosingSection = target?.closest<HTMLElement>('.content-section')?.id;
        const resolved = resolveHashRoute(id, enclosingSection);
        if (!resolved) return;

        showSection(resolved.topTab, Boolean(target));
        if (target) {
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
            const row = document.createElement('li');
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

    // --- Interactive Pipeline Decision State Machine ---
    type SmRouteKey = 'sdr-gpu' | 'hdr-hevc-gpu' | 'hdr-h264-gpu' | 'cpu-fallback';
    type SmStageKey = 'gpu-direct' | 'gpu-hdr-sdr' | 'cpu-serial';
    type SmOutputKey = 'sdr' | 'hdr';
    type SmDecodeKey = 'hw' | 'cpu';

    interface SmRouteConfig {
        stage: SmStageKey;
        output: SmOutputKey;
        decode: SmDecodeKey;
        summary: string;
    }

    const SM_ROUTES: Record<SmRouteKey, SmRouteConfig> = {
        'sdr-gpu': {
            stage: 'gpu-direct',
            output: 'sdr',
            decode: 'hw',
            summary:
                'SDR (8/10-bit) + GPU -> GPU/CPU Decode -> GPU Scale (if needed) -> No Tone-Map -> 2-Part GPU Split -> SDR 8-bit MP4 (10-bit kept unscaled on NVENC HEVC).',
        },
        'hdr-hevc-gpu': {
            stage: 'gpu-direct',
            output: 'hdr',
            decode: 'hw',
            summary:
                'HDR10 / HLG + GPU + HEVC -> GPU/CPU Decode -> GPU Scale (if needed) -> Skip Tone-Map -> 2-Part GPU Split HEVC -> HDR 8-bit or 10-bit Preserved.',
        },
        'hdr-h264-gpu': {
            stage: 'gpu-hdr-sdr',
            output: 'sdr',
            decode: 'cpu',
            summary:
                'HDR10 / HLG + GPU + H.264 -> Decode (always CPU on VA-API) -> CPU Scale + zscale/Hable Tone-Map -> 2-Part GPU Split H.264 -> SDR 8-bit MP4.',
        },
        'cpu-fallback': {
            stage: 'cpu-serial',
            output: 'sdr',
            decode: 'cpu',
            summary:
                'No GPU Encoder -> CPU Decode -> CPU Scale (+ CPU Tone-Map if HDR) -> 1-Part Contiguous CPU Encode (libx265 / libx264) -> SDR 8-bit MP4 (or 10-bit Win x265 on SDR 10-bit).',
        },
    };

    const DECODE_NOTES: Record<SmDecodeKey, string> = {
        hw: 'GPU Decode (VRAM): H.264 8-bit 4:2:0, HEVC 8/10-bit 4:2:0, and AV1 (RTX 30+, RX 6000+, Intel 11th+, M3+). VA-API drops to CPU decode on HDR -> SDR.',
        cpu: 'CPU Decode -> Upload: 10-bit or 4:2:2 H.264, 4:2:2 HEVC (Mac depends on silicon), VP9, and MPEG-4 decode on CPU threads before GPU scale/encode.',
    };

    const smTriggers = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-sm-trigger]'));
    const smRouteNodes = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-sm-route]'));
    const smStageNodes = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-sm-stage]'));
    const smOutputNodes = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-sm-output]'));
    const smDecodeCards = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-sm-decode]'));
    const smDecodeReadout = document.getElementById('sm-decode-readout');
    const smTraceSummary = document.getElementById('sm-trace-summary');

    let currentSmRoute: SmRouteKey = 'sdr-gpu';

    function setSmDecode(decodeKey: SmDecodeKey): void {
        smDecodeCards.forEach((card) => {
            const match = card.dataset.smDecode === decodeKey;
            card.classList.toggle('is-selected', match);
            card.setAttribute('aria-pressed', String(match));
        });
        if (smDecodeReadout) {
            smDecodeReadout.textContent = DECODE_NOTES[decodeKey];
        }
    }

    function setSmRoute(routeKey: SmRouteKey, syncDecode = true): void {
        const cfg = SM_ROUTES[routeKey] ?? SM_ROUTES['sdr-gpu'];
        currentSmRoute = routeKey;

        smTriggers.forEach((btn) => {
            const match = btn.dataset.smTrigger === routeKey;
            btn.classList.toggle('sm-btn-active', match);
            btn.setAttribute('aria-pressed', String(match));
        });
        smRouteNodes.forEach((node) => {
            const match = node.dataset.smRoute === routeKey;
            node.classList.toggle('is-active', match);
            node.setAttribute('aria-pressed', String(match));
        });
        smStageNodes.forEach((node) => {
            const match = node.dataset.smStage === cfg.stage;
            node.classList.toggle('is-active', match);
            node.setAttribute('aria-pressed', String(match));
        });
        smOutputNodes.forEach((node) => {
            const match = node.dataset.smOutput === cfg.output;
            node.classList.toggle('is-active', match);
            node.setAttribute('aria-pressed', String(match));
        });
        if (syncDecode) {
            setSmDecode(cfg.decode);
        }
        if (smTraceSummary) {
            smTraceSummary.textContent = cfg.summary;
        }
    }

    smTriggers.forEach((btn) => {
        btn.addEventListener('click', () => {
            const key = btn.dataset.smTrigger as SmRouteKey | undefined;
            if (key && key in SM_ROUTES) setSmRoute(key, true);
        });
    });

    smRouteNodes.forEach((node) => {
        node.addEventListener('click', () => {
            const key = node.dataset.smRoute as SmRouteKey | undefined;
            if (key && key in SM_ROUTES) setSmRoute(key, true);
        });
    });

    smStageNodes.forEach((node) => {
        node.addEventListener('click', () => {
            const stage = node.dataset.smStage as SmStageKey | undefined;
            if (stage === 'gpu-direct') {
                setSmRoute(currentSmRoute === 'sdr-gpu' ? 'hdr-hevc-gpu' : 'sdr-gpu', true);
            } else if (stage === 'gpu-hdr-sdr') {
                setSmRoute('hdr-h264-gpu', true);
            } else if (stage === 'cpu-serial') {
                setSmRoute('cpu-fallback', true);
            }
        });
    });

    smOutputNodes.forEach((node) => {
        node.addEventListener('click', () => {
            const out = node.dataset.smOutput as SmOutputKey | undefined;
            if (out === 'hdr') {
                setSmRoute('hdr-hevc-gpu', true);
            } else if (out === 'sdr') {
                const sdrOrder: SmRouteKey[] = ['sdr-gpu', 'hdr-h264-gpu', 'cpu-fallback'];
                const idx = sdrOrder.indexOf(currentSmRoute);
                const next = sdrOrder[(idx + 1) % sdrOrder.length];
                setSmRoute(next, true);
            }
        });
    });

    smDecodeCards.forEach((card) => {
        card.addEventListener('click', () => {
            const dec = card.dataset.smDecode as SmDecodeKey | undefined;
            if (!dec) return;
            setSmDecode(dec);
            if (dec === 'hw' && currentSmRoute === 'cpu-fallback') {
                setSmRoute('sdr-gpu', false);
            }
        });
    });

    setSmRoute('sdr-gpu', true);

    // --- Shared helper for bidirectional button + card explorers ---
    function syncSelectableGroup(selectorAttr: string, selectedKey: string): void {
        document.querySelectorAll<HTMLElement>(`[${selectorAttr}]`).forEach((el) => {
            const match = el.getAttribute(selectorAttr) === selectedKey;
            if (el.classList.contains('sm-btn')) {
                el.classList.toggle('sm-btn-active', match);
            } else {
                el.classList.toggle('is-active', match);
            }
            el.setAttribute('aria-pressed', String(match));
        });
    }

    function bindInteractiveGroup<K extends string>(
        selectorAttr: string,
        defaultKey: NoInfer<K>,
        handlers: Record<K, () => void>,
    ): void {
        document.querySelectorAll<HTMLElement>(`[${selectorAttr}]`).forEach((el) => {
            el.addEventListener('click', () => {
                const key = el.getAttribute(selectorAttr) as K | null;
                if (key && key in handlers) {
                    syncSelectableGroup(selectorAttr, key);
                    handlers[key]();
                }
            });
        });
        syncSelectableGroup(selectorAttr, defaultKey);
        handlers[defaultKey]();
    }

    function bindTextGroup<T extends Record<string, string>>(
        selectorAttr: string,
        summaryId: string,
        entries: T,
        defaultKey: keyof T & string,
    ): void {
        const handlers = (Object.keys(entries) as Array<keyof T & string>).reduce(
            (acc, key) => {
                acc[key] = (): void => {
                    const el = document.getElementById(summaryId);
                    if (el) el.textContent = entries[key];
                };
                return acc;
            },
            {} as Record<keyof T & string, () => void>,
        );
        bindInteractiveGroup<keyof T & string>(selectorAttr, defaultKey, handlers);
    }

    // --- Dataflow Benchmark Version Explorer ---
    type BenchVerKey = 'v115' | 'v116pre' | 'v116' | 'current';
    interface BenchProfile {
        pcieVal: string;
        pcieWidth: string;
        pcieTone: string;
        pcieBarClass: string;
        pcieSub: string;
        cpuVal: string;
        cpuWidth: string;
        cpuTone: string;
        cpuBarClass: string;
        cpuSub: string;
        timeVal: string;
        timeWidth: string;
        timeTone: string;
        timeBarClass: string;
        timeSub: string;
        summary: string;
    }

    const BENCH_PROFILES: Record<BenchVerKey, BenchProfile> = {
        v115: {
            pcieVal: '~128 GB (2 roundtrips)',
            pcieWidth: '100%',
            pcieTone: 'vc-tone-danger',
            pcieBarClass: 'df-meter-warn',
            pcieSub: 'Fake 2-pass downloaded & uploaded raw frames twice',
            cpuVal: '38%',
            cpuWidth: '38%',
            cpuTone: 'vc-tone-warn',
            cpuBarClass: 'df-meter-warn',
            cpuSub: 'Peak RAM: 661 MB · GPU NVDEC 70% · CUDA 34%',
            timeVal: '38.7 s',
            timeWidth: '100%',
            timeTone: 'vc-tone-danger',
            timeBarClass: 'df-meter-warn',
            timeSub: '2 passes · CPU software scale (x2)',
            summary: 'v1.1.5: Executed 2 full passes and scaled frames in CPU software twice (~128 GB PCIe traffic, 38.7 s).',
        },
        v116pre: {
            pcieVal: '~19.74 GB (H2D scaled)',
            pcieWidth: '16%',
            pcieTone: 'vc-tone-accent',
            pcieBarClass: 'df-meter-warn',
            pcieSub: 'Omitted -hwaccel cuda; decoded on CPU host threads',
            cpuVal: '80% (NVENC starved)',
            cpuWidth: '80%',
            cpuTone: 'vc-tone-danger',
            cpuBarClass: 'df-meter-warn',
            cpuSub: 'Peak RAM: 964 MB · GPU NVDEC 0% (idle) · CUDA 15%',
            timeVal: '30.1 s',
            timeWidth: '78%',
            timeTone: 'vc-tone-accent',
            timeBarClass: 'df-meter-warn',
            timeSub: '1 pass · CPU software decode + CPU scale',
            summary: 'v1.1.6-pre (Path 1): Omitted -hwaccel cuda, leaving NVDEC idle at 0% and bottlenecking on 80% CPU decode.',
        },
        v116: {
            pcieVal: '~64.41 GB (1 roundtrip)',
            pcieWidth: '50%',
            pcieTone: 'vc-tone-warn',
            pcieBarClass: 'df-meter-warn',
            pcieSub: '44.22 GB D2H raw + 19.65 GB H2D scaled frames',
            cpuVal: '52%',
            cpuWidth: '52%',
            cpuTone: 'vc-tone-warn',
            cpuBarClass: 'df-meter-warn',
            cpuSub: 'Peak RAM: 902 MB · GPU NVDEC 57% · CUDA 35%',
            timeVal: '24.0 s',
            timeWidth: '62%',
            timeTone: 'vc-tone-warn',
            timeBarClass: 'df-meter-warn',
            timeSub: '1 pass · GPU NVDEC + CPU Lanczos scaling',
            summary: 'v1.1.6 (Path 2): GPU NVDEC decoded, but CPU Lanczos scaling forced a 64.41 GB PCIe roundtrip and 52% CPU usage.',
        },
        current: {
            pcieVal: '0.55 GB (-99.1%)',
            pcieWidth: '2%',
            pcieTone: 'vc-tone-ok',
            pcieBarClass: 'df-meter-ok',
            pcieSub: 'Compressed packets only vs ~128 GB in v1.1.5',
            cpuVal: '7%',
            cpuWidth: '7%',
            cpuTone: 'vc-tone-ok',
            cpuBarClass: 'df-meter-ok',
            cpuSub: 'Peak RAM: 709 MB · GPU NVDEC 56% · CUDA 21%',
            timeVal: '23.8 s',
            timeWidth: '61%',
            timeTone: 'vc-tone-ok',
            timeBarClass: 'df-meter-ok',
            timeSub: '1 pass · GPU NVDEC + scale_cuda in VRAM',
            summary: 'Current (v1.3.0-rc5): Path 3 removes 99.1% of PCIe traffic down to 545 MB and cuts CPU use from 52% to 7%. Wall time stays 23.8 s because NVENC is the throughput bound.',
        },
    };

    const benchHandlers = (Object.keys(BENCH_PROFILES) as BenchVerKey[]).reduce(
        (acc, ver) => {
            acc[ver] = (): void => {
                const p = BENCH_PROFILES[ver];
                const setBar = (valId: string, barId: string, subId: string, val: string, w: string, tone: string, barCls: string, sub: string): void => {
                    const vEl = document.getElementById(valId);
                    const bEl = document.getElementById(barId);
                    const sEl = document.getElementById(subId);
                    if (vEl) {
                        vEl.textContent = val;
                        vEl.className = `font-mono ${tone}`;
                    }
                    if (bEl) {
                        bEl.className = barCls;
                        bEl.style.width = w;
                    }
                    if (sEl) sEl.textContent = sub;
                };
                setBar('bench-pcie-val', 'bench-pcie-bar', 'bench-pcie-sub', p.pcieVal, p.pcieWidth, p.pcieTone, p.pcieBarClass, p.pcieSub);
                setBar('bench-cpu-val', 'bench-cpu-bar', 'bench-cpu-sub', p.cpuVal, p.cpuWidth, p.cpuTone, p.cpuBarClass, p.cpuSub);
                setBar('bench-time-val', 'bench-time-bar', 'bench-time-sub', p.timeVal, p.timeWidth, p.timeTone, p.timeBarClass, p.timeSub);
                const sumEl = document.getElementById('bench-summary');
                if (sumEl) sumEl.textContent = p.summary;
            };
            return acc;
        },
        {} as Record<BenchVerKey, () => void>,
    );
    bindInteractiveGroup('data-bench-ver', 'current', benchHandlers);

    // --- HDR & Color Interactive Explorers ---
    const CODEC_SUMMARIES: Record<'h264' | 'hevc' | 'av1', string> = {
        h264: 'H.264 (AVC): Baseline (100% bitrate). Plays on almost everything; output for compatibility and always converts HDR to SDR.',
        hevc: 'HEVC (H.265): Default output — needs roughly 50-70% of H.264 bitrate and supports 10-bit HDR on modern GPU encoders.',
        av1: 'AV1: Roughly 40-60% bitrate for similar quality. Supported for hardware output in modern browsers (RTX 40 / Arc) and CLI input.',
    };
    bindTextGroup('data-color-codec', 'color-codec-summary', CODEC_SUMMARIES, 'hevc');

    const RANGE_SUMMARIES = {
        sdr: 'SDR (bt709, BT.709 gamut, 8-bit): Mastered for ~100 nits on standard displays; requires no tone mapping.',
        hdr10: 'HDR10 (smpte2084, BT.2020, 10-bit): Absolute brightness up to 10,000 nits; kept directly on GPU HEVC or tone-mapped via zscale+Hable for SDR.',
        hlg: 'HLG (arib-std-b67, BT.2020, 10-bit): Relative display gamma (~1,000 nits) common on phones and broadcast; tone mapping takes up to 1.5x HDR10 CPU time.',
    };
    bindTextGroup('data-color-range', 'color-range-summary', RANGE_SUMMARIES, 'hdr10');

    const CASE_SUMMARIES = {
        sdr: 'SDR source + HEVC or H.264 -> SDR output processed on GPU when supported (nothing to convert).',
        'hdr10-gpu': 'HDR 10-bit source + GPU HEVC -> HDR 10-bit (Main 10) processed on GPU with zero CPU tone mapping.',
        'hdr8-gpu': 'HDR 8-bit source + GPU HEVC -> HDR 8-bit (Main) processed on GPU; bit depth follows source.',
        'hdr-h264': 'HDR (any depth) + H.264 -> SDR 8-bit via CPU tone mapping because HDR H.264 lacks broad playback support.',
        'hdr-cpu': 'HDR (any depth) + CPU HEVC -> SDR 8-bit via CPU tone mapping because bundled x265 is 8-bit on Linux and macOS.',
    };
    bindTextGroup('data-color-case', 'color-case-summary', CASE_SUMMARIES, 'hdr10-gpu');

    const HDR_CLIPS = {
        '4k-8s': {
            hevcSize: '16.12 MB',
            hevcTime: '8.5 s',
            hevcCpu: '2%',
            h264Size: '16.50 MB',
            h264Time: '31.0 s',
            h264Cpu: '72%',
            summary: 'HDR10 HEVC 4K60, 8.5 s -> 20 MB (stays 4K): Keeping HDR in HEVC runs 3.6x faster (8.5 s vs 31.0 s) at 2% CPU instead of 72%.',
        },
        '4k-12s': {
            hevcSize: '17.20 MB',
            hevcTime: '6.2 s',
            hevcCpu: '3%',
            h264Size: '16.73 MB',
            h264Time: '21.4 s',
            h264Cpu: '72%',
            summary: 'HDR10 HEVC 4K60, 12 s -> 20 MB (scaled to 1440p): HEVC keeps HDR in 6.2 s at 3% CPU vs 21.4 s at 72% CPU for H.264 SDR.',
        },
        'av1-17s': {
            hevcSize: '4.64 MB',
            hevcTime: '3.9 s',
            hevcCpu: '3%',
            h264Size: '4.53 MB',
            h264Time: '9.3 s',
            h264Cpu: '52%',
            summary: 'HDR10 AV1 720p60, 17 s -> 5 MB (stays 720p): HEVC keeps HDR in 3.9 s at 3% CPU vs 9.3 s at 52% CPU for H.264 SDR.',
        },
    };
    bindInteractiveGroup('data-hdr-clip', '4k-8s', (Object.keys(HDR_CLIPS) as Array<keyof typeof HDR_CLIPS>).reduce((acc, k) => {
        acc[k] = (): void => {
            const c = HDR_CLIPS[k];
            const setTxt = (id: string, val: string): void => {
                const el = document.getElementById(id);
                if (el) el.textContent = val;
            };
            setTxt('hdr-hevc-size', c.hevcSize);
            setTxt('hdr-hevc-time', c.hevcTime);
            setTxt('hdr-hevc-cpu-txt', c.hevcCpu);
            setTxt('hdr-h264-size', c.h264Size);
            setTxt('hdr-h264-time', c.h264Time);
            setTxt('hdr-h264-cpu-txt', c.h264Cpu);
            setTxt('hdr-clip-summary', c.summary);
            const bar1 = document.getElementById('hdr-hevc-cpu-bar');
            const bar2 = document.getElementById('hdr-h264-cpu-bar');
            if (bar1) bar1.style.width = c.hevcCpu;
            if (bar2) bar2.style.width = c.h264Cpu;
        };
        return acc;
    }, {} as Record<keyof typeof HDR_CLIPS, () => void>));

    const SPLIT_CLIPS = {
        '170s-110mb': {
            v12Gap: 'Gap: 43 ms',
            v12Stats: '41.8 s · 99.57 MB · 4,693 kbps video',
            v13Gap: 'Gap: none',
            v13Stats: '42.3 s · 99.53 MB · 4,691 kbps video',
            summary: '4K60, 170 s (110 MB, audio copied): v1.3.0-rc5 eliminates the 43 ms split-point gap completely.',
        },
        'vfr-110mb': {
            v12Gap: 'Gap: 486 ms',
            v12Stats: '42.3 s · 99.61 MB · 4,337 kbps video',
            v13Gap: 'Gap: none',
            v13Stats: '42.9 s · 99.62 MB · 4,348 kbps video',
            summary: '4K, variable rate, 183 s (110 MB, audio copied): v1.3.0-rc5 eliminates the 486 ms split-point gap completely.',
        },
        'vfr-20mb': {
            v12Gap: 'Gap: 486 ms',
            v12Stats: '42.2 s · 18.51 MB · 639 kbps video',
            v13Gap: 'Gap: none',
            v13Stats: '46.4 s · 18.48 MB · 703 kbps (+10%) video',
            summary: '4K, variable rate, 183 s (20 MB, audio re-encoded): v1.3.0-rc5 removes the 486 ms gap and increases video bitrate by +10%.',
        },
    };
    bindInteractiveGroup('data-split-clip', '170s-110mb', (Object.keys(SPLIT_CLIPS) as Array<keyof typeof SPLIT_CLIPS>).reduce((acc, k) => {
        acc[k] = (): void => {
            const c = SPLIT_CLIPS[k];
            const setTxt = (id: string, val: string): void => {
                const el = document.getElementById(id);
                if (el) el.textContent = val;
            };
            setTxt('split-v12-gap', c.v12Gap);
            setTxt('split-v12-stats', c.v12Stats);
            setTxt('split-v13-gap', c.v13Gap);
            setTxt('split-v13-stats', c.v13Stats);
            setTxt('split-clip-summary', c.summary);
        };
        return acc;
    }, {} as Record<keyof typeof SPLIT_CLIPS, () => void>));

    // --- Content List Scrollspy, Smooth Anchors, SVG Preview, and Scroll-to-Top ---
    const svgPreview = initSvgPreview();
    document.addEventListener('click', (evt) => {
        if (!(evt.target instanceof Element)) return;

        const svgTrigger = evt.target.closest<HTMLButtonElement>('.diagram-preview-trigger');
        if (svgTrigger) {
            const img = svgTrigger.querySelector('img');
            const src = img?.currentSrc || img?.getAttribute('src') || '';
            if (img && src) {
                svgPreview.open(src, img.alt);
            }
            return;
        }

        const link = evt.target.closest<HTMLAnchorElement>('.toc-link');
        if (!link || !link.hash) return;
        const targetId = link.hash.slice(1);
        const targetEl = document.getElementById(targetId);
        if (!targetEl) return;

        evt.preventDefault();
        setMobileMenuOpen(false);
        history.replaceState(null, '', link.hash);
        targetEl.scrollIntoView({
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
            block: 'start',
        });
        targetEl.focus({ preventScroll: true });

        const activeSectionEl = document.getElementById(activeTab);
        if (activeSectionEl) {
            setActiveTocId(activeSectionEl, targetId);
        }
    });

    let tocFrame = 0;
    const scheduleTocUpdate = (): void => {
        cancelAnimationFrame(tocFrame);
        tocFrame = requestAnimationFrame(updateActiveToc);
    };
    window.addEventListener('scroll', scheduleTocUpdate, { passive: true });
    window.addEventListener('resize', scheduleTocUpdate, { passive: true });
    syncMobileTocBar(activeTab);
    updateActiveToc();

    const scrollTopBtn = document.getElementById('scroll-top-btn');
    const scrollTopSentinel = document.getElementById('scroll-top-sentinel');
    const mainContentEl = document.getElementById('main-content');
    if (scrollTopBtn) {
        const setScrollTopVisible = (visible: boolean): void => {
            scrollTopBtn.classList.toggle('is-visible', visible);
            if (!visible && document.activeElement === scrollTopBtn) {
                mainContentEl?.focus({ preventScroll: true });
            }
        };

        if (scrollTopSentinel && typeof IntersectionObserver !== 'undefined') {
            const observer = new IntersectionObserver(
                (entries) => {
                    const entry = entries[0];
                    if (entry) setScrollTopVisible(!entry.isIntersecting);
                },
                { threshold: 0 },
            );
            observer.observe(scrollTopSentinel);
        } else {
            const onScrollTopCheck = (): void => setScrollTopVisible(window.scrollY > 280);
            window.addEventListener('scroll', onScrollTopCheck, { passive: true });
            onScrollTopCheck();
        }

        scrollTopBtn.addEventListener('click', (evt) => {
            window.scrollTo({
                top: 0,
                behavior: prefersReducedMotion() ? 'auto' : 'smooth',
            });
            if (evt.detail === 0) {
                mainContentEl?.focus({ preventScroll: true });
            }
        });
    }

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
