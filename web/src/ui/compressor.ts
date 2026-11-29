import {
    detectBrowserCapabilities,
    findHardwareSupportedCandidate,
    resolveExecutionRoute,
} from '../core/capabilities.ts';
import {
    BITRATE_SAFETY_FACTOR,
    MB_TO_BYTES,
    MIN_BPP,
    type OptimalSettings,
    formatOutputFileName,
    getOptimalSettings,
    listOptimalCandidates,
    planAudio,
    planCompression,
} from '../core/planner.ts';
import { computeMeasuredRetryFactor } from '../core/rate-control.ts';
import { probeVideoFile } from '../core/probe.ts';
import { initCompareModal } from './compare.ts';
import type {
    BrowserCapabilities,
    CodecChoice,
    CompressionProgress,
    CompressionResult,
    EnginePreference,
    EngineTier,
    ExecutionRoute,
    HdrHandling,
    OptimalPlan,
    RouteDownloadRequirement,
    VideoMetadata,
} from '../core/types.ts';
import {
    clearWasmCache,
    createCachedBlobUrls,
    ensureWasmCached,
    inspectWasmDownloads,
    listCachedWasm,
} from '../wasm/cache.ts';

type WorkerStartRequest = {
    type: 'start';
    jobId: string;
    file: File;
    metadata: VideoMetadata;
    plan: OptimalPlan;
    codec: CodecChoice;
    tier: EngineTier;
    enginePreference?: EnginePreference;
    bitrateMode?: 'variable' | 'constant';
    safetyFactor?: number;
    ffmpegCoreUrls?: { coreURL: string; wasmURL: string };
    nativeAacEncode?: boolean;
};

type WorkerCancelRequest = {
    type: 'cancel';
    jobId?: string;
};

type WorkerResponseMessage =
    | { type: 'progress'; jobId: string; progress: CompressionProgress }
    | { type: 'warning'; jobId: string; message: string }
    | { type: 'done'; jobId: string; result: CompressionResult }
    | { type: 'cancelled'; jobId: string }
    | { type: 'error'; jobId: string; message: string };

interface CompressorState {
    file: File | null;
    metadata: VideoMetadata | null;
    deviceCapabilities: BrowserCapabilities | null;
    capabilities: BrowserCapabilities | null;
    targetMb: number;
    isCustomTarget: boolean;
    codec: CodecChoice;
    codecUserSelected: boolean;
    enginePreference: EnginePreference;
    encodeAnyway: boolean;
    plan: OptimalPlan | null;
    hwAdjustedNote: string | null;
    route: ExecutionRoute | null;
    cacheMap: Partial<Record<'aac-wasm' | 'ffmpeg-wasm', boolean>>;
    isRunning: boolean;
    activeWorker: Worker | null;
    activeJobId: string | null;
    activeBlobUrlCleanup: (() => void) | null;
    previewObjectUrl: string | null;
    origObjectUrl: string | null;
    lastCompletedPlan: OptimalPlan | null;
    lastResult: CompressionResult | null;
    lastProbeKey: string | null;
    probeSeq: number;
    lastSafetyFactor: number;
    lastAudioKbps: number;
}

function formatMb(bytes: number): string {
    return `${(bytes / MB_TO_BYTES).toFixed(2)} MB`;
}

function formatDuration(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '0.0s';
    if (seconds < 60) return `${seconds.toFixed(1)}s`;
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function formatMs(ms: number | null): string {
    if (ms === null || !Number.isFinite(ms) || ms < 0) return '--';
    return formatDuration(ms / 1000);
}

function formatHdrAction(handling: HdrHandling, webGpu: boolean, tier: EngineTier): string {
    if (handling === 'keep') return 'Keep 10-bit HDR';
    if (handling === 'tonemap') {
        return webGpu && tier !== 'ffmpeg-wasm'
            ? 'GPU Tone-Map HDR->SDR'
            : 'Tone-Map HDR->SDR';
    }
    return 'SDR (BT.709)';
}

function formatTierShort(tier: EngineTier): string {
    switch (tier) {
        case 'webcodecs-hw':
            return 'Tier 1: WebCodecs HW';
        case 'webcodecs-sw':
            return 'Tier 2: WebCodecs SW';
        case 'ffmpeg-wasm':
            return 'Tier 3: FFmpeg WASM';
    }
}

function formatStageLabel(stage: CompressionProgress['stage']): string {
    switch (stage) {
        case 'probing':
            return 'Probing';
        case 'downloading':
            return 'Downloading WASM';
        case 'encoding':
            return 'Encoding';
        case 'finalizing':
            return 'Finalizing';
    }
}

function requireEl<T extends HTMLElement>(id: string): T | null {
    return document.getElementById(id) as T | null;
}

export function initCompressor(): void {
    const section = requireEl<HTMLElement>('sec-compress');
    if (!section) return;

    const state: CompressorState = {
        file: null,
        metadata: null,
        deviceCapabilities: null,
        capabilities: null,
        targetMb: 50,
        isCustomTarget: false,
        codec: 'hevc',
        codecUserSelected: false,
        enginePreference: 'auto',
        encodeAnyway: false,
        plan: null,
        hwAdjustedNote: null,
        route: null,
        cacheMap: {},
        isRunning: false,
        activeWorker: null,
        activeJobId: null,
        activeBlobUrlCleanup: null,
        previewObjectUrl: null,
        origObjectUrl: null,
        lastCompletedPlan: null,
        lastResult: null,
        lastProbeKey: null,
        probeSeq: 0,
        lastSafetyFactor: BITRATE_SAFETY_FACTOR,
        lastAudioKbps: 0,
    };

    // DOM elements
    const cacheSummaryEl = requireEl<HTMLElement>('vc-cache-summary');
    const cacheItemsEl = requireEl<HTMLElement>('vc-cache-items');
    const clearCacheBtn = requireEl<HTMLButtonElement>('vc-clear-cache-btn');

    const dropzone = requireEl<HTMLElement>('vc-dropzone');
    const fileInput = requireEl<HTMLInputElement>('vc-file-input');
    const probeStatusEl = requireEl<HTMLElement>('vc-probe-status');

    const sourceCard = requireEl<HTMLElement>('vc-source-card');
    const srcNameEl = requireEl<HTMLElement>('vc-src-name');
    const srcHdrBadge = requireEl<HTMLElement>('vc-src-hdr-badge');
    const srcSizeEl = requireEl<HTMLElement>('vc-src-size');
    const srcGeomEl = requireEl<HTMLElement>('vc-src-geom');
    const srcDurEl = requireEl<HTMLElement>('vc-src-dur');
    const srcVcodecEl = requireEl<HTMLElement>('vc-src-vcodec');
    const srcAcodecEl = requireEl<HTMLElement>('vc-src-acodec');
    const srcParserEl = requireEl<HTMLElement>('vc-src-parser');

    const presetBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.vc-preset-btn'));
    const customMbWrap = requireEl<HTMLElement>('vc-custom-mb-wrap');
    const customMbInput = requireEl<HTMLInputElement>('vc-custom-mb');

    const codecHevcBtn = requireEl<HTMLButtonElement>('vc-codec-hevc');
    const codecH264Btn = requireEl<HTMLButtonElement>('vc-codec-h264');
    const codecAv1Btn = requireEl<HTMLButtonElement>('vc-codec-av1');
    const codecHevcBadge = requireEl<HTMLElement>('vc-codec-hevc-badge');
    const codecH264Badge = requireEl<HTMLElement>('vc-codec-h264-badge');
    const codecAv1Badge = requireEl<HTMLElement>('vc-codec-av1-badge');

    const engineAutoBtn = requireEl<HTMLButtonElement>('vc-engine-auto');
    const engineWasmBtn = requireEl<HTMLButtonElement>('vc-engine-wasm');
    const engineAutoBadge = requireEl<HTMLElement>('vc-engine-auto-badge');

    const withinTargetNotice = requireEl<HTMLElement>('vc-within-target-notice');
    const withinTargetText = requireEl<HTMLElement>('vc-within-target-text');
    const encodeAnywayCheck = requireEl<HTMLInputElement>('vc-encode-anyway');

    const startBtn = requireEl<HTMLButtonElement>('vc-start-btn');

    const routeBanner = requireEl<HTMLElement>('vc-route-banner');
    const routeTierBadge = requireEl<HTMLElement>('vc-route-tier-badge');
    const routeSubtitle = requireEl<HTMLElement>('vc-route-subtitle');
    const planGeomEl = requireEl<HTMLElement>('vc-plan-geom');
    const planBppEl = requireEl<HTMLElement>('vc-plan-bpp');
    const planAudioEl = requireEl<HTMLElement>('vc-plan-audio');
    const planHdrEl = requireEl<HTMLElement>('vc-plan-hdr');
    const routeWarningsEl = requireEl<HTMLUListElement>('vc-route-warnings');

    const progressPanel = requireEl<HTMLElement>('vc-progress-panel');
    const progressStageEl = requireEl<HTMLElement>('vc-progress-stage');
    const progressPctEl = requireEl<HTMLElement>('vc-progress-pct');
    const progressBarEl = requireEl<HTMLElement>('vc-progress-bar');
    const progressFillEl = requireEl<HTMLElement>('vc-progress-fill');
    const progressFpsEl = requireEl<HTMLElement>('vc-progress-fps');
    const progressElapsedEl = requireEl<HTMLElement>('vc-progress-elapsed');
    const progressEtaEl = requireEl<HTMLElement>('vc-progress-eta');
    const progressMsgEl = requireEl<HTMLElement>('vc-progress-msg');
    const cancelBtn = requireEl<HTMLButtonElement>('vc-cancel-btn');

    const errorPanel = requireEl<HTMLElement>('vc-error-panel');

    const resultPanel = requireEl<HTMLElement>('vc-result-panel');
    const resultFilenameEl = requireEl<HTMLElement>('vc-result-filename');
    const resultComplianceEl = requireEl<HTMLElement>('vc-result-compliance');
    const resOrigEl = requireEl<HTMLElement>('vc-res-orig');
    const resCompEl = requireEl<HTMLElement>('vc-res-comp');
    const resSavedEl = requireEl<HTMLElement>('vc-res-saved');
    const resFpsEl = requireEl<HTMLElement>('vc-res-fps');
    const resTimeEl = requireEl<HTMLElement>('vc-res-time');
    const resTierEl = requireEl<HTMLElement>('vc-res-tier');
    const overshootBanner = requireEl<HTMLElement>('vc-overshoot-banner');
    const overshootText = requireEl<HTMLElement>('vc-overshoot-text');
    const retryTighterBtn = requireEl<HTMLButtonElement>('vc-retry-tighter-btn');
    const resultPreviewVideo = requireEl<HTMLVideoElement>('vc-result-preview');
    const savedStatusEl = requireEl<HTMLElement>('vc-saved-status');
    const compareBtn = requireEl<HTMLButtonElement>('vc-compare-btn');
    const downloadBtn = requireEl<HTMLAnchorElement>('vc-download-btn');
    const compareModal = initCompareModal();

    const consentDialog = requireEl<HTMLDialogElement>('vc-consent-dialog');
    const consentSummary = requireEl<HTMLElement>('vc-consent-summary');
    const consentArtifacts = requireEl<HTMLElement>('vc-consent-artifacts');
    const consentRamWarn = requireEl<HTMLElement>('vc-consent-ram-warn');
    const consentCancelBtn = requireEl<HTMLButtonElement>('vc-consent-cancel');
    const consentConfirmBtn = requireEl<HTMLButtonElement>('vc-consent-confirm');

    function setNotice(el: HTMLElement | null, text: string | null, kind: 'info' | 'warn' | 'error' = 'info'): void {
        if (!el) return;
        if (!text) {
            el.classList.add('hidden');
            el.textContent = '';
            return;
        }
        el.classList.remove('hidden', 'vc-notice-info', 'vc-notice-warn', 'vc-notice-error');
        el.classList.add(`vc-notice-${kind}`);
        el.textContent = text;
    }

    function revokePreviewUrl(): void {
        compareModal.close();
        if (state.previewObjectUrl) {
            URL.revokeObjectURL(state.previewObjectUrl);
            state.previewObjectUrl = null;
        }
        if (state.origObjectUrl) {
            URL.revokeObjectURL(state.origObjectUrl);
            state.origObjectUrl = null;
        }
    }

    function cleanupWorkerUrls(): void {
        if (state.activeBlobUrlCleanup) {
            state.activeBlobUrlCleanup();
            state.activeBlobUrlCleanup = null;
        }
    }

    async function refreshCacheStatus(): Promise<void> {
        try {
            const [items, reqs] = await Promise.all([
                listCachedWasm(),
                inspectWasmDownloads(['aac-wasm', 'ffmpeg-wasm']),
            ]);
            state.cacheMap = {};
            for (const req of reqs) {
                state.cacheMap[req.id] = req.cached;
            }
            const totalMb = items.reduce((sum, item) => sum + item.sizeMb, 0);
            if (cacheSummaryEl) {
                cacheSummaryEl.textContent =
                    items.length > 0
                        ? `${totalMb.toFixed(1)} MB cached across ${items.length} runtime(s)`
                        : '0.0 MB cached (clean)';
            }
            if (cacheItemsEl) {
                cacheItemsEl.textContent = items
                    .map((it) => `${it.id}@${it.version} (${it.sizeMb.toFixed(1)} MB)`)
                    .join(' · ');
            }
            if (clearCacheBtn) {
                clearCacheBtn.disabled = items.length === 0 || state.isRunning;
            }
        } catch {
            if (cacheSummaryEl) {
                cacheSummaryEl.textContent = 'Browser Cache Storage unavailable in this context.';
            }
            if (clearCacheBtn) {
                clearCacheBtn.disabled = true;
            }
        }
        updatePlanAndRoute();
    }

    function renderCapabilityBadges(): void {
        const caps = state.deviceCapabilities ?? state.capabilities;
        if (!caps) return;

        const updateCodecBtn = (
            btn: HTMLButtonElement | null,
            badge: HTMLElement | null,
            hw: boolean,
            sw: boolean,
        ): void => {
            if (!btn || !badge) return;
            badge.classList.remove('vc-badge-ok', 'vc-badge-warn', 'vc-badge-muted');
            btn.classList.toggle('is-unavailable', !hw);
            if (hw) {
                badge.classList.add('vc-badge-ok');
                badge.textContent = 'HW Encode Ready';
            } else if (sw) {
                badge.classList.add('vc-badge-warn');
                badge.textContent = 'No HW — WebCodecs SW';
            } else {
                badge.classList.add('vc-badge-warn');
                badge.textContent = 'No HW encode — WASM CPU fallback';
            }
        };

        updateCodecBtn(codecHevcBtn, codecHevcBadge, caps.hevc.hardware, caps.hevc.software);
        updateCodecBtn(codecH264Btn, codecH264Badge, caps.h264.hardware, caps.h264.software);
        updateCodecBtn(codecAv1Btn, codecAv1Badge, caps.av1.hardware, caps.av1.software);

        if (engineAutoBtn && engineAutoBadge) {
            const anyHw = caps.hevc.hardware || caps.h264.hardware || caps.av1.hardware;
            engineAutoBtn.classList.toggle('is-unavailable', !caps.webCodecs);
            engineAutoBadge.classList.remove('vc-badge-cyan', 'vc-badge-warn', 'vc-badge-ok');
            if (anyHw) {
                engineAutoBadge.classList.add('vc-badge-ok');
                engineAutoBadge.textContent = 'WebCodecs HW Ready';
            } else if (caps.webCodecs) {
                engineAutoBadge.classList.add('vc-badge-cyan');
                engineAutoBadge.textContent = 'SW / WASM Auto';
            } else {
                engineAutoBadge.classList.add('vc-badge-warn');
                engineAutoBadge.textContent = 'No WebCodecs — WASM CPU';
            }
        }
    }

    function updateSelectionButtons(): void {
        presetBtns.forEach((btn) => {
            const val = btn.dataset.targetMb;
            const active = state.isCustomTarget
                ? val === 'custom'
                : val === String(state.targetMb);
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        });
        if (customMbWrap) {
            customMbWrap.classList.toggle('hidden', !state.isCustomTarget);
        }

        if (codecHevcBtn) {
            const active = state.codec === 'hevc';
            codecHevcBtn.classList.toggle('is-active', active);
            codecHevcBtn.setAttribute('aria-pressed', String(active));
        }
        if (codecH264Btn) {
            const active = state.codec === 'h264';
            codecH264Btn.classList.toggle('is-active', active);
            codecH264Btn.setAttribute('aria-pressed', String(active));
        }
        if (codecAv1Btn) {
            const active = state.codec === 'av1';
            codecAv1Btn.classList.toggle('is-active', active);
            codecAv1Btn.setAttribute('aria-pressed', String(active));
        }

        if (engineAutoBtn) {
            const active = state.enginePreference === 'auto';
            engineAutoBtn.classList.toggle('is-active', active);
            engineAutoBtn.setAttribute('aria-pressed', String(active));
        }
        if (engineWasmBtn) {
            const active = state.enginePreference === 'ffmpeg-wasm';
            engineWasmBtn.classList.toggle('is-active', active);
            engineWasmBtn.setAttribute('aria-pressed', String(active));
        }
    }

    function renderSourceMetadata(meta: VideoMetadata): void {
        if (!sourceCard) return;
        sourceCard.classList.remove('hidden');
        if (srcNameEl) srcNameEl.textContent = meta.fileName;
        if (srcSizeEl) srcSizeEl.textContent = formatMb(meta.fileSizeBytes);
        if (srcGeomEl) srcGeomEl.textContent = `${meta.width}x${meta.height} @ ${meta.fps.toFixed(meta.fps % 1 === 0 ? 0 : 2)} fps`;
        if (srcDurEl) srcDurEl.textContent = formatDuration(meta.durationS);
        if (srcVcodecEl) srcVcodecEl.textContent = meta.videoCodec || 'unknown';
        if (srcAcodecEl) {
            srcAcodecEl.textContent =
                meta.audioKbps > 0
                    ? `${meta.audioCodec || 'audio'} (${Math.round(meta.audioKbps)} kbps)`
                    : meta.audioCodec || 'none';
        }
        if (srcParserEl) srcParserEl.textContent = meta.parsedBy;

        if (srcHdrBadge) {
            srcHdrBadge.classList.remove('vc-badge-warn', 'vc-badge-muted');
            if (meta.hdr) {
                srcHdrBadge.classList.add('vc-badge-warn');
                const depth = meta.hdr.tenBit ? '10-bit' : '8-bit';
                const label = meta.hdr.transfer === 'smpte2084' ? 'HDR10 (PQ)' : 'HLG';
                srcHdrBadge.textContent = `${label} · ${depth}`;
            } else {
                srcHdrBadge.classList.add('vc-badge-muted');
                srcHdrBadge.textContent = 'SDR';
            }
        }
    }

    function updatePlanAndRoute(): void {
        const meta = state.metadata;
        const caps = state.capabilities;

        if (!meta || !caps) {
            if (startBtn) startBtn.disabled = true;
            if (routeBanner && caps) {
                const previewRoute = resolveExecutionRoute(caps, {
                    codec: state.codec,
                    enginePreference: state.enginePreference,
                    cacheStatus: state.cacheMap,
                });
                state.route = previewRoute;
                renderRouteBanner(previewRoute, null, caps);
            }
            return;
        }

        const targetMb = Math.max(1, state.targetMb);
        state.hwAdjustedNote = null;
        let chosenOverride: OptimalSettings | undefined;
        let effectiveCaps = caps;

        const candidates = listOptimalCandidates(
            targetMb,
            meta.durationS,
            meta.width,
            meta.height,
            meta.fps,
        );
        const topOptimal = candidates[0];
        const audio = planAudio(meta.audioCodec, meta.audioKbps, targetMb, meta.durationS, {
            canEncodeAac: caps.nativeAacEncode || caps.wasm,
            canDecodeSource: true,
        });

        const selectedCap =
            state.codec === 'hevc'
                ? caps.hevc
                : state.codec === 'av1'
                  ? caps.av1
                  : caps.h264;

        // Synchronous fallback note will be refined by async HW geometry probe if needed
        const route = resolveExecutionRoute(effectiveCaps, {
            codec: state.codec,
            enginePreference: state.enginePreference,
            reencodeAudio: audio.reencodeAudio,
            hdr: meta.hdr,
            targetHeight: topOptimal.targetHeight,
            srcHeight: meta.height,
            cacheStatus: state.cacheMap,
            fileSizeBytes: meta.fileSizeBytes,
        });

        const plan = planCompression(meta, targetMb, {
            codec: route.codec,
            tier: route.tier,
            canEncodeAac: caps.nativeAacEncode || caps.wasm,
            canDecodeAudio: true,
            hdr10HardwareSupported: caps.hevcHdr10.hardware,
            overrideSettings: chosenOverride,
        });

        state.route = route;
        state.plan = plan;

        renderRouteBanner(route, plan, caps);

        if (withinTargetNotice && withinTargetText) {
            if (plan.alreadyWithinTarget) {
                withinTargetNotice.classList.remove('hidden');
                withinTargetText.textContent = `Source (${formatMb(meta.fileSizeBytes)}) is already <= ${targetMb} MB.`;
            } else {
                withinTargetNotice.classList.add('hidden');
            }
        }

        const blockedByTarget = plan.alreadyWithinTarget && !state.encodeAnyway;
        const blockedByWasmMissing = route.tier === 'ffmpeg-wasm' && !caps.wasm;
        if (startBtn) {
            startBtn.disabled = state.isRunning || blockedByTarget || blockedByWasmMissing;
        }

        const planBitrateBps = Math.max(4_000_000, plan.videoBitrateKbps * 1000);
        const probeKey = `${meta.width}x${meta.height}->${topOptimal.targetWidth}x${topOptimal.targetHeight}@${Math.round(topOptimal.targetFps)}:${state.codec}:${Math.round(planBitrateBps / 1_000_000)}`;
        const needsGeometryReprobe = state.lastProbeKey !== probeKey;

        if (state.enginePreference === 'auto' && (needsGeometryReprobe || (!selectedCap.hardware && candidates.length > 1))) {
            state.lastProbeKey = probeKey;
            const seq = ++state.probeSeq;
            void (async () => {
                const probedCaps = await detectBrowserCapabilities({
                    width: meta.width,
                    height: meta.height,
                    fps: meta.fps,
                    targetWidth: topOptimal.targetWidth,
                    targetHeight: topOptimal.targetHeight,
                    targetFps: topOptimal.targetFps,
                    bitrateBps: planBitrateBps,
                });
                if (seq !== state.probeSeq || state.metadata !== meta || state.targetMb !== targetMb) return;
                const freshCap =
                    state.codec === 'hevc'
                        ? probedCaps.hevc
                        : state.codec === 'av1'
                          ? probedCaps.av1
                          : probedCaps.h264;
                if (state.enginePreference === 'auto' && !freshCap.hardware) {
                    if (!state.codecUserSelected) {
                        const hwCodecForTop: CodecChoice | null = probedCaps.h264.hardware
                            ? 'h264'
                            : probedCaps.hevc.hardware
                              ? 'hevc'
                              : probedCaps.av1.hardware
                                ? 'av1'
                                : null;
                        if (hwCodecForTop && hwCodecForTop !== state.codec) {
                            state.codec = hwCodecForTop;
                            state.capabilities = probedCaps;
                            updateSelectionButtons();
                            const autoRoute = resolveExecutionRoute(probedCaps, {
                                codec: state.codec,
                                enginePreference: state.enginePreference,
                                reencodeAudio: audio.reencodeAudio,
                                hdr: meta.hdr,
                                targetHeight: topOptimal.targetHeight,
                                srcHeight: meta.height,
                                cacheStatus: state.cacheMap,
                                fileSizeBytes: meta.fileSizeBytes,
                            });
                            const autoPlan = planCompression(meta, targetMb, {
                                codec: autoRoute.codec,
                                tier: autoRoute.tier,
                                canEncodeAac: probedCaps.nativeAacEncode || probedCaps.wasm,
                                canDecodeAudio: true,
                                hdr10HardwareSupported: probedCaps.hevcHdr10.hardware,
                            });
                            state.route = autoRoute;
                            state.plan = autoPlan;
                            renderCapabilityBadges();
                            renderRouteBanner(autoRoute, autoPlan, probedCaps);
                            return;
                        }
                    }

                    const hwCand =
                        !freshCap.supported && candidates.length > 1
                            ? await findHardwareSupportedCandidate(
                                  candidates,
                                  state.codec,
                                  undefined,
                                  planBitrateBps,
                              )
                            : null;
                    if (seq !== state.probeSeq || state.metadata !== meta || state.targetMb !== targetMb) return;
                    if (!hwCand) {
                        state.capabilities = probedCaps;
                        const gpuAlts: string[] = [];
                        if (state.codec !== 'hevc' && probedCaps.hevc.hardware) gpuAlts.push('HEVC');
                        if (state.codec !== 'av1' && probedCaps.av1.hardware) gpuAlts.push('AV1');
                        if (state.codec !== 'h264' && probedCaps.h264.hardware) gpuAlts.push('H.264');
                        if (freshCap.software && gpuAlts.length > 0) {
                            state.hwAdjustedNote =
                                `${state.codec.toUpperCase()} hardware encode is unavailable at ` +
                                `${topOptimal.targetWidth}x${topOptimal.targetHeight}; keeping original resolution via WebCodecs SW ` +
                                `(switch codec to ${gpuAlts.join(' or ')} for GPU hardware speed).`;
                        }
                        const freshRoute = resolveExecutionRoute(probedCaps, {
                            codec: state.codec,
                            enginePreference: state.enginePreference,
                            reencodeAudio: audio.reencodeAudio,
                            hdr: meta.hdr,
                            targetHeight: topOptimal.targetHeight,
                            srcHeight: meta.height,
                            cacheStatus: state.cacheMap,
                            fileSizeBytes: meta.fileSizeBytes,
                        });
                        const freshPlan = planCompression(meta, targetMb, {
                            codec: freshRoute.codec,
                            tier: freshRoute.tier,
                            canEncodeAac: probedCaps.nativeAacEncode || probedCaps.wasm,
                            canDecodeAudio: true,
                            hdr10HardwareSupported: probedCaps.hevcHdr10.hardware,
                        });
                        state.route = freshRoute;
                        state.plan = freshPlan;
                        renderCapabilityBadges();
                        renderRouteBanner(freshRoute, freshPlan, probedCaps);
                        return;
                    }
                    const reCaps = await detectBrowserCapabilities({
                        width: meta.width,
                        height: meta.height,
                        fps: meta.fps,
                        targetWidth: hwCand.targetWidth,
                        targetHeight: hwCand.targetHeight,
                        targetFps: hwCand.targetFps,
                        bitrateBps: planBitrateBps,
                    });
                    if (seq !== state.probeSeq || state.metadata !== meta || state.targetMb !== targetMb) return;
                    state.capabilities = reCaps;
                    state.hwAdjustedNote =
                        `Adjusted target from ${topOptimal.targetWidth}x${topOptimal.targetHeight} @ ${Math.round(topOptimal.targetFps)} fps to ` +
                        `${hwCand.targetWidth}x${hwCand.targetHeight} @ ${Math.round(hwCand.targetFps)} fps to enable GPU hardware encode (Tier 1 HW).`;
                    const hwRoute = resolveExecutionRoute(reCaps, {
                        codec: state.codec,
                        enginePreference: state.enginePreference,
                        reencodeAudio: audio.reencodeAudio,
                        hdr: meta.hdr,
                        targetHeight: hwCand.targetHeight,
                        srcHeight: meta.height,
                        cacheStatus: state.cacheMap,
                        fileSizeBytes: meta.fileSizeBytes,
                    });
                    const hwPlan = planCompression(meta, targetMb, {
                        codec: hwRoute.codec,
                        tier: hwRoute.tier,
                        canEncodeAac: reCaps.nativeAacEncode || reCaps.wasm,
                        canDecodeAudio: true,
                        hdr10HardwareSupported: reCaps.hevcHdr10.hardware,
                        overrideSettings: hwCand,
                    });
                    state.route = hwRoute;
                    state.plan = hwPlan;
                    renderCapabilityBadges();
                    renderRouteBanner(hwRoute, hwPlan, reCaps);
                    return;
                }
                state.capabilities = probedCaps;
                const resolvedRoute = resolveExecutionRoute(probedCaps, {
                    codec: state.codec,
                    enginePreference: state.enginePreference,
                    reencodeAudio: audio.reencodeAudio,
                    hdr: meta.hdr,
                    targetHeight: topOptimal.targetHeight,
                    srcHeight: meta.height,
                    cacheStatus: state.cacheMap,
                    fileSizeBytes: meta.fileSizeBytes,
                });
                const resolvedPlan = planCompression(meta, targetMb, {
                    codec: resolvedRoute.codec,
                    tier: resolvedRoute.tier,
                    canEncodeAac: probedCaps.nativeAacEncode || probedCaps.wasm,
                    canDecodeAudio: true,
                    hdr10HardwareSupported: probedCaps.hevcHdr10.hardware,
                });
                state.route = resolvedRoute;
                state.plan = resolvedPlan;
                renderCapabilityBadges();
                renderRouteBanner(resolvedRoute, resolvedPlan, probedCaps);
            })();
        }
    }

    function renderRouteBanner(
        route: ExecutionRoute,
        plan: OptimalPlan | null,
        caps: BrowserCapabilities,
    ): void {
        if (!routeBanner) return;

        routeBanner.classList.remove('tier-1', 'tier-2', 'tier-3');
        if (route.tier === 'webcodecs-hw') routeBanner.classList.add('tier-1');
        else if (route.tier === 'webcodecs-sw') routeBanner.classList.add('tier-2');
        else routeBanner.classList.add('tier-3');

        if (routeTierBadge) {
            routeTierBadge.classList.remove('vc-badge-ok', 'vc-badge-cyan', 'vc-badge-warn');
            if (route.tier === 'webcodecs-hw') routeTierBadge.classList.add('vc-badge-ok');
            else if (route.tier === 'webcodecs-sw') routeTierBadge.classList.add('vc-badge-cyan');
            else routeTierBadge.classList.add('vc-badge-warn');
            routeTierBadge.textContent = formatTierShort(route.tier);
        }

        if (routeSubtitle) {
            const gpuText = caps.webGpu
                ? `WebGPU: ${caps.gpuAdapterName || 'Active'}`
                : 'WebGPU unavailable (2D fallback)';
            routeSubtitle.textContent = plan
                ? `Output: ${formatOutputFileName(state.metadata?.fileName ?? 'video.mp4', plan.targetMb)} · ${gpuText}`
                : `Select a video file to calculate scaling and bitrate · ${gpuText}`;
        }

        if (plan) {
            if (planGeomEl) {
                planGeomEl.textContent = `${plan.targetWidth}x${plan.targetHeight} @ ${plan.targetFps.toFixed(plan.targetFps % 1 === 0 ? 0 : 2)} fps`;
            }
            if (planBppEl) {
                planBppEl.textContent = `${plan.bpp.toFixed(4)} BPP · ${plan.videoBitrateKbps} kbps`;
            }
            if (planAudioEl) {
                planAudioEl.textContent =
                    plan.audioKbps <= 0
                        ? 'No audio track'
                        : plan.reencodeAudio
                          ? `Re-encode ${plan.audioKbps} kbps AAC`
                          : `Copy (${plan.audioKbps} kbps)`;
            }
            if (planHdrEl) {
                planHdrEl.textContent = formatHdrAction(plan.hdrHandling, caps.webGpu, route.tier);
            }
        } else {
            if (planGeomEl) planGeomEl.textContent = '--';
            if (planBppEl) planBppEl.textContent = '--';
            if (planAudioEl) planAudioEl.textContent = '--';
            if (planHdrEl) planHdrEl.textContent = '--';
        }

        if (routeWarningsEl) {
            const warnings = [...route.warnings];
            if (state.hwAdjustedNote) {
                warnings.unshift(state.hwAdjustedNote);
            }
            if (plan && plan.bpp > 0 && plan.bpp < MIN_BPP) {
                warnings.push(
                    `Computed BPP (${plan.bpp.toFixed(4)}) is below ${MIN_BPP}; quality may degrade at this target size.`,
                );
            }
            routeWarningsEl.replaceChildren();
            if (warnings.length === 0) {
                routeWarningsEl.classList.add('hidden');
            } else {
                routeWarningsEl.classList.remove('hidden');
                for (const warning of warnings) {
                    const li = document.createElement('li');
                    li.className = 'vc-notice vc-notice-warn text-xs';
                    li.textContent = warning;
                    routeWarningsEl.appendChild(li);
                }
            }
        }
    }

    async function handleSelectedFile(file: File): Promise<void> {
        if (state.isRunning) return;
        state.file = file;
        state.lastProbeKey = null;
        state.encodeAnyway = false;
        if (encodeAnywayCheck) encodeAnywayCheck.checked = false;

        setNotice(errorPanel, null);
        if (resultPanel) resultPanel.classList.add('hidden');
        revokePreviewUrl();
        if (resultPreviewVideo) {
            resultPreviewVideo.removeAttribute('src');
            resultPreviewVideo.classList.add('hidden');
        }

        setNotice(probeStatusEl, `Probing ${file.name} (${formatMb(file.size)})...`, 'info');
        try {
            const metadata = await probeVideoFile(file);
            state.metadata = metadata;
            const optimal = getOptimalSettings(
                state.targetMb,
                metadata.durationS,
                metadata.width,
                metadata.height,
                metadata.fps,
            );
            const caps = await detectBrowserCapabilities({
                width: metadata.width,
                height: metadata.height,
                fps: metadata.fps,
                targetWidth: optimal.targetWidth,
                targetHeight: optimal.targetHeight,
                targetFps: optimal.targetFps,
            });
            state.capabilities = caps;
            if (!state.deviceCapabilities) {
                state.deviceCapabilities = caps;
            }
            if (!state.codecUserSelected) {
                const candidates = listOptimalCandidates(
                    state.targetMb,
                    metadata.durationS,
                    metadata.width,
                    metadata.height,
                    metadata.fps,
                );
                if (!caps.hevc.hardware) {
                    const av1Hw = caps.av1.hardware || (await findHardwareSupportedCandidate(candidates, 'av1')) !== null;
                    const h264Hw = caps.h264.hardware || (await findHardwareSupportedCandidate(candidates, 'h264')) !== null;
                    if (h264Hw) {
                        state.codec = 'h264';
                    } else if (av1Hw) {
                        state.codec = 'av1';
                    } else if (!caps.hevc.software && caps.h264.software) {
                        state.codec = 'h264';
                    }
                    updateSelectionButtons();
                }
            }
            setNotice(probeStatusEl, null);
            renderSourceMetadata(metadata);
            renderCapabilityBadges();
            await refreshCacheStatus();
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Unable to probe selected file.';
            setNotice(probeStatusEl, `Probe failed: ${msg}`, 'error');
        }
    }

    function updateProgressUi(p: CompressionProgress): void {
        if (!progressPanel) return;
        progressPanel.classList.remove('hidden');
        const clamped = Math.max(0, Math.min(100, Math.round(p.percent)));
        if (progressStageEl) progressStageEl.textContent = formatStageLabel(p.stage);
        if (progressPctEl) progressPctEl.textContent = `${clamped}%`;
        if (progressBarEl) progressBarEl.setAttribute('aria-valuenow', String(clamped));
        if (progressFillEl) progressFillEl.style.width = `${clamped}%`;
        if (progressFpsEl) progressFpsEl.textContent = p.fps > 0 ? `${p.fps.toFixed(1)} fps` : '-- fps';
        if (progressElapsedEl) progressElapsedEl.textContent = formatMs(p.elapsedMs);
        if (progressEtaEl) progressEtaEl.textContent = formatMs(p.etaMs);
        if (progressMsgEl) progressMsgEl.textContent = p.message;
    }

    function renderCompletionResult(result: CompressionResult, metadata: VideoMetadata, targetMb: number): void {
        if (!resultPanel) return;
        resultPanel.classList.remove('hidden');
        if (resultFilenameEl) resultFilenameEl.textContent = result.outputFileName;

        if (resultComplianceEl) {
            resultComplianceEl.classList.remove('vc-badge-ok', 'vc-badge-warn');
            if (result.targetMet) {
                resultComplianceEl.classList.add('vc-badge-ok');
                resultComplianceEl.textContent = `Target Met (<= ${targetMb} MB)`;
            } else {
                resultComplianceEl.classList.add('vc-badge-warn');
                resultComplianceEl.textContent = `Overshot by ${formatMb(result.overshootBytes)}`;
            }
        }

        if (resOrigEl) resOrigEl.textContent = formatMb(metadata.fileSizeBytes);
        if (resCompEl) resCompEl.textContent = formatMb(result.outputBytes);
        if (resSavedEl) {
            const pct =
                metadata.fileSizeBytes > 0
                    ? ((metadata.fileSizeBytes - result.outputBytes) / metadata.fileSizeBytes) * 100
                    : 0;
            resSavedEl.textContent = `${pct.toFixed(1)}%`;
        }
        if (resFpsEl) resFpsEl.textContent = `${result.avgFps.toFixed(1)} fps`;
        if (resTimeEl) resTimeEl.textContent = formatMs(result.elapsedMs);
        if (resTierEl) {
            resTierEl.textContent = `${formatTierShort(result.tierUsed)} · ${result.codecUsed.toUpperCase()} · ${result.hdrHandlingUsed}`;
        }

        if (overshootBanner && overshootText) {
            if (!result.targetMet) {
                overshootBanner.classList.remove('hidden');
                overshootText.textContent = `Compressed file (${formatMb(result.outputBytes)}) exceeded ${targetMb} MB target by ${formatMb(result.overshootBytes)}.`;
                if (retryTighterBtn) {
                    const prevFactor = result.appliedSafetyFactor ?? state.lastSafetyFactor;
                    const audioBytesEstimate =
                        ((Math.max(0, state.lastAudioKbps) * 1000) / 8) * Math.max(0, metadata.durationS);
                    const nextFactor = computeMeasuredRetryFactor(
                        prevFactor,
                        Math.floor(targetMb * MB_TO_BYTES),
                        result.outputBytes,
                        audioBytesEstimate,
                    );
                    const relPct = Math.round((nextFactor / Math.max(0.01, prevFactor)) * 100);
                    retryTighterBtn.textContent = `Retry tighter (${relPct}% calibrated / CBR)`;
                }
            } else {
                overshootBanner.classList.add('hidden');
            }
        }

        revokePreviewUrl();
        if (result.outputBlob) {
            const url = URL.createObjectURL(result.outputBlob);
            state.previewObjectUrl = url;
            if (resultPreviewVideo) {
                resultPreviewVideo.src = url;
                resultPreviewVideo.classList.remove('hidden');
            }
            if (downloadBtn) {
                downloadBtn.href = url;
                downloadBtn.download = result.outputFileName;
                downloadBtn.classList.remove('hidden');
            }
        } else {
            if (resultPreviewVideo) resultPreviewVideo.classList.add('hidden');
            if (downloadBtn) downloadBtn.classList.add('hidden');
        }

        if (compareBtn) {
            compareBtn.classList.toggle('hidden', !result.outputBlob);
        }

        if (savedStatusEl) {
            savedStatusEl.textContent =
                'Ready in browser memory — click Download Compressed MP4 to save.';
        }
    }

    async function promptWasmConsent(
        reqs: RouteDownloadRequirement[],
        tier: EngineTier,
    ): Promise<boolean> {
        const needsModal = reqs.length > 0 || tier === 'ffmpeg-wasm';
        if (!needsModal || !consentDialog || !consentSummary || !consentArtifacts) {
            return true;
        }

        const freshReqs = reqs.length > 0
            ? await inspectWasmDownloads(reqs.map((r) => r.id))
            : [];
        const totalDownloadMb = freshReqs
            .filter((r) => !r.cached)
            .reduce((sum, r) => sum + r.sizeMb, 0);

        if (freshReqs.length === 0) {
            consentSummary.textContent =
                'Tier 3 FFmpeg WASM executes locally on your CPU inside browser memory.';
        } else if (totalDownloadMb > 0) {
            consentSummary.textContent = `This run will download ~${totalDownloadMb.toFixed(1)} MB of WASM runtime files and cache them in your browser for future runs.`;
        } else {
            const versions = freshReqs.map((r) => `v${r.version}`).join(', ');
            consentSummary.textContent = `This run will reuse cached ${versions} (0 MB download).`;
        }

        consentArtifacts.replaceChildren();
        for (const req of freshReqs) {
            const row = document.createElement('div');
            row.className = 'vc-kv flex items-center justify-between gap-3';
            const left = document.createElement('div');
            const name = document.createElement('div');
            name.className = 'font-mono text-xs font-bold text-white';
            name.textContent = `${req.label} (v${req.version})`;
            const sub = document.createElement('div');
            sub.className = 'text-xs text-slate-400';
            sub.textContent = req.cached
                ? `Reuse cached v${req.version} (0 MB download)`
                : `Download ~${req.sizeMb.toFixed(1)} MB and cache in browser`;
            left.append(name, sub);

            const badge = document.createElement('span');
            badge.className = req.cached ? 'vc-badge vc-badge-ok' : 'vc-badge vc-badge-cyan';
            badge.textContent = req.cached ? 'Cached (0 MB)' : `~${req.sizeMb.toFixed(1)} MB`;
            row.append(left, badge);
            consentArtifacts.appendChild(row);
        }

        if (consentRamWarn) {
            consentRamWarn.classList.toggle('hidden', tier !== 'ffmpeg-wasm');
        }

        return new Promise<boolean>((resolve) => {
            const cleanup = (): void => {
                consentConfirmBtn?.removeEventListener('click', onConfirm);
                consentCancelBtn?.removeEventListener('click', onCancel);
                consentDialog.removeEventListener('cancel', onCancel);
            };
            const onConfirm = (): void => {
                cleanup();
                if (typeof consentDialog.close === 'function' && consentDialog.open) {
                    consentDialog.close('confirm');
                }
                resolve(true);
            };
            const onCancel = (): void => {
                cleanup();
                if (typeof consentDialog.close === 'function' && consentDialog.open) {
                    consentDialog.close('cancel');
                }
                resolve(false);
            };

            consentConfirmBtn?.addEventListener('click', onConfirm);
            consentCancelBtn?.addEventListener('click', onCancel);
            consentDialog.addEventListener('cancel', onCancel);

            if (typeof consentDialog.showModal === 'function') {
                consentDialog.showModal();
            } else {
                consentDialog.setAttribute('open', 'true');
            }
        });
    }

    async function runCompression(options?: {
        safetyFactor?: number;
        bitrateMode?: 'variable' | 'constant';
        skipConsent?: boolean;
    }): Promise<void> {
        if (state.isRunning || !state.file || !state.metadata || !state.capabilities || !state.route || !state.plan) {
            return;
        }

        const file = state.file;
        const metadata = state.metadata;
        const caps = state.capabilities;
        const route = state.route;

        const plan =
            options?.safetyFactor !== undefined
                ? planCompression(metadata, state.targetMb, {
                      codec: route.codec,
                      tier: route.tier,
                      canEncodeAac: caps.nativeAacEncode || caps.wasm,
                      canDecodeAudio: true,
                      hdr10HardwareSupported: caps.hevcHdr10.hardware,
                      safetyFactor: options.safetyFactor,
                      overrideSettings: {
                          targetWidth: state.plan.targetWidth,
                          targetHeight: state.plan.targetHeight,
                          targetFps: state.plan.targetFps,
                          bpp: state.plan.bpp,
                      },
                  })
                : state.plan;

        if (!options?.skipConsent) {
            const accepted = await promptWasmConsent(route.requiredDownloads, route.tier);
            if (!accepted) return;
        }

        state.isRunning = true;
        state.lastAudioKbps = plan.audioKbps;
        const runSafetyFactor = options?.safetyFactor ?? BITRATE_SAFETY_FACTOR;
        setNotice(errorPanel, null);
        if (resultPanel) resultPanel.classList.add('hidden');
        if (startBtn) startBtn.disabled = true;
        if (clearCacheBtn) clearCacheBtn.disabled = true;

        const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        state.activeJobId = jobId;

        updateProgressUi({
            stage: 'probing',
            percent: 2,
            fps: 0,
            elapsedMs: 0,
            etaMs: null,
            message: 'Preparing encoder runtime...',
        });

        let ffmpegCoreUrls: { coreURL: string; wasmURL: string } | undefined;

        try {
            if (route.tier === 'ffmpeg-wasm') {
                const bundle = await ensureWasmCached('ffmpeg-wasm', (dl) => {
                    updateProgressUi({
                        stage: 'downloading',
                        percent: Math.round(dl.percent * 0.15),
                        fps: 0,
                        elapsedMs: 0,
                        etaMs: null,
                        message: dl.fromCache
                            ? 'Reusing cached FFmpeg WASM core...'
                            : `Downloading FFmpeg WASM (${dl.percent.toFixed(0)}%)...`,
                    });
                });
                const urls = await createCachedBlobUrls(bundle);
                state.activeBlobUrlCleanup = urls.revoke;
                ffmpegCoreUrls = {
                    coreURL: urls.coreURL,
                    wasmURL: urls.wasmURL ?? urls.coreURL,
                };
            } else if (route.requiredDownloads.some((r) => r.id === 'aac-wasm')) {
                await ensureWasmCached('aac-wasm', (dl) => {
                    updateProgressUi({
                        stage: 'downloading',
                        percent: Math.round(dl.percent * 0.1),
                        fps: 0,
                        elapsedMs: 0,
                        etaMs: null,
                        message: dl.fromCache
                            ? 'Reusing cached AAC WASM encoder...'
                            : `Downloading AAC WASM (${dl.percent.toFixed(0)}%)...`,
                    });
                });
            }

            await refreshCacheStatus();

            const worker =
                route.tier === 'ffmpeg-wasm'
                    ? new Worker(new URL('../workers/ffmpeg-wasm.worker.ts', import.meta.url), {
                          type: 'module',
                      })
                    : new Worker(new URL('../workers/webcodecs.worker.ts', import.meta.url), {
                          type: 'module',
                      });

            state.activeWorker = worker;

            const finishRun = (): void => {
                state.isRunning = false;
                state.activeJobId = null;
                state.activeWorker = null;
                worker.terminate();
                cleanupWorkerUrls();
                updatePlanAndRoute();
                void refreshCacheStatus();
            };

            worker.addEventListener('message', (evt: MessageEvent<WorkerResponseMessage>) => {
                const msg = evt.data;
                if (!msg || msg.jobId !== jobId) return;

                switch (msg.type) {
                    case 'progress':
                        updateProgressUi(msg.progress);
                        break;
                    case 'warning':
                        if (routeWarningsEl) {
                            routeWarningsEl.classList.remove('hidden');
                            const li = document.createElement('li');
                            li.className = 'vc-notice vc-notice-warn text-xs';
                            li.textContent = msg.message;
                            routeWarningsEl.appendChild(li);
                        }
                        break;
                    case 'done':
                        if (progressPanel) progressPanel.classList.add('hidden');
                        state.lastResult = msg.result;
                        state.lastCompletedPlan = plan;
                        state.lastSafetyFactor = msg.result.appliedSafetyFactor ?? runSafetyFactor;
                        renderCompletionResult(msg.result, metadata, plan.targetMb);
                        finishRun();
                        break;
                    case 'cancelled':
                        if (progressPanel) progressPanel.classList.add('hidden');
                        setNotice(errorPanel, 'Compression cancelled.', 'warn');
                        finishRun();
                        break;
                    case 'error':
                        if (progressPanel) progressPanel.classList.add('hidden');
                        setNotice(errorPanel, `Encoding failed: ${msg.message}`, 'error');
                        finishRun();
                        break;
                }
            });

            worker.addEventListener('error', (evt) => {
                if (progressPanel) progressPanel.classList.add('hidden');
                setNotice(errorPanel, `Worker error: ${evt.message || 'Unknown worker failure'}`, 'error');
                finishRun();
            });

            const startPayload: WorkerStartRequest = {
                type: 'start',
                jobId,
                file,
                metadata,
                plan,
                codec: route.codec,
                tier: route.tier,
                enginePreference: state.enginePreference,
                bitrateMode: options?.bitrateMode ?? 'variable',
                safetyFactor: options?.safetyFactor,
                ffmpegCoreUrls,
                nativeAacEncode: caps.nativeAacEncode,
            };

            worker.postMessage(startPayload);
        } catch (err) {
            state.isRunning = false;
            state.activeJobId = null;
            state.activeWorker = null;
            cleanupWorkerUrls();
            if (progressPanel) progressPanel.classList.add('hidden');
            const msg = err instanceof Error ? err.message : 'Failed to initialize encoder.';
            setNotice(errorPanel, msg, 'error');
            updatePlanAndRoute();
            await refreshCacheStatus();
        }
    }

    // Event bindings
    if (dropzone && fileInput) {
        dropzone.addEventListener('click', (evt) => {
            if ((evt.target as HTMLElement).closest('label')) return;
            fileInput.click();
        });
        dropzone.addEventListener('keydown', (evt) => {
            if (evt.key === 'Enter' || evt.key === ' ') {
                evt.preventDefault();
                fileInput.click();
            }
        });
        dropzone.addEventListener('dragover', (evt) => {
            evt.preventDefault();
            dropzone.classList.add('is-dragover');
        });
        dropzone.addEventListener('dragleave', () => {
            dropzone.classList.remove('is-dragover');
        });
        dropzone.addEventListener('drop', (evt) => {
            evt.preventDefault();
            dropzone.classList.remove('is-dragover');
            const dropped = evt.dataTransfer?.files?.[0];
            if (dropped) void handleSelectedFile(dropped);
        });
        fileInput.addEventListener('change', () => {
            const picked = fileInput.files?.[0];
            if (picked) void handleSelectedFile(picked);
        });
    }

    presetBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            const raw = btn.dataset.targetMb;
            if (raw === 'custom') {
                state.isCustomTarget = true;
                const parsed = parseFloat(customMbInput?.value ?? '35');
                state.targetMb = Number.isFinite(parsed) && parsed > 0 ? parsed : 35;
            } else {
                state.isCustomTarget = false;
                const parsed = parseFloat(raw ?? '50');
                state.targetMb = Number.isFinite(parsed) && parsed > 0 ? parsed : 50;
            }
            updateSelectionButtons();
            updatePlanAndRoute();
        });
    });

    if (customMbInput) {
        customMbInput.addEventListener('input', () => {
            if (!state.isCustomTarget) return;
            const parsed = parseFloat(customMbInput.value);
            if (Number.isFinite(parsed) && parsed >= 1) {
                state.targetMb = parsed;
                updatePlanAndRoute();
            }
        });
    }

    codecHevcBtn?.addEventListener('click', () => {
        state.codec = 'hevc';
        state.codecUserSelected = true;
        updateSelectionButtons();
        updatePlanAndRoute();
    });

    codecH264Btn?.addEventListener('click', () => {
        state.codec = 'h264';
        state.codecUserSelected = true;
        updateSelectionButtons();
        updatePlanAndRoute();
    });

    codecAv1Btn?.addEventListener('click', () => {
        state.codec = 'av1';
        state.codecUserSelected = true;
        updateSelectionButtons();
        updatePlanAndRoute();
    });

    engineAutoBtn?.addEventListener('click', () => {
        state.enginePreference = 'auto';
        updateSelectionButtons();
        updatePlanAndRoute();
    });

    engineWasmBtn?.addEventListener('click', () => {
        state.enginePreference = 'ffmpeg-wasm';
        updateSelectionButtons();
        updatePlanAndRoute();
    });

    encodeAnywayCheck?.addEventListener('change', () => {
        state.encodeAnyway = encodeAnywayCheck.checked;
        updatePlanAndRoute();
    });

    clearCacheBtn?.addEventListener('click', () => {
        if (state.isRunning) return;
        void clearWasmCache().then(() => refreshCacheStatus());
    });

    startBtn?.addEventListener('click', () => {
        void runCompression();
    });

    compareBtn?.addEventListener('click', () => {
        if (!state.file || !state.metadata || !state.lastResult || !state.lastCompletedPlan || !state.previewObjectUrl) {
            return;
        }
        const origUrl = state.origObjectUrl ?? (state.origObjectUrl = URL.createObjectURL(state.file));
        compareModal.open({
            origUrl,
            compUrl: state.previewObjectUrl,
            metadata: state.metadata,
            result: state.lastResult,
            plan: state.lastCompletedPlan,
        });
    });

    retryTighterBtn?.addEventListener('click', () => {
        const prevFactor = state.lastResult?.appliedSafetyFactor ?? state.lastSafetyFactor;
        const durationS = Math.max(0, state.metadata?.durationS ?? 0);
        const audioBytesEstimate = ((Math.max(0, state.lastAudioKbps) * 1000) / 8) * durationS;
        const measuredFactor = state.lastResult
            ? computeMeasuredRetryFactor(
                  prevFactor,
                  Math.floor(state.targetMb * MB_TO_BYTES),
                  state.lastResult.outputBytes,
                  audioBytesEstimate,
              )
            : BITRATE_SAFETY_FACTOR * 0.80;
        void runCompression({
            safetyFactor: measuredFactor,
            bitrateMode: 'constant',
            skipConsent: true,
        });
    });

    cancelBtn?.addEventListener('click', () => {
        if (!state.activeWorker) return;
        const cancelMsg: WorkerCancelRequest = {
            type: 'cancel',
            jobId: state.activeJobId ?? undefined,
        };
        state.activeWorker.postMessage(cancelMsg);
    });

    // Initial capability & cache probe on load
    updateSelectionButtons();
    void Promise.all([detectBrowserCapabilities(), refreshCacheStatus()]).then(([caps]) => {
        state.deviceCapabilities = caps;
        state.capabilities = caps;
        if (!state.codecUserSelected && !caps.hevc.hardware) {
            if (caps.h264.hardware) state.codec = 'h264';
            else if (caps.av1.hardware) state.codec = 'av1';
            else if (!caps.hevc.software && caps.h264.software) state.codec = 'h264';
            updateSelectionButtons();
        }
        renderCapabilityBadges();
        updatePlanAndRoute();
    });
}
