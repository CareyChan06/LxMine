/*
 * VisualizerWaveLight — LxMine built-in port of the Folia third-party lyric
 * mod “wave-light” (动感波光 / Wave Light).
 *
 * Ported from Folia mod "wave-light" © 2026 pomepii, MIT.
 *
 * A lyric animation mode modelled on QQ Music's 「动感波光」: the page is a
 * dark wash tinted by the current cover's dominant colour, with two large
 * slowly-moving concentric ripple clusters on the left and right (one canvas,
 * additive blending). The active lyric line sits dead centre, enlarged; the
 * line's heaviest word floats behind it as a huge dark watermark; a
 * translation (foreign songs) is tucked below.
 *
 * Faithful port of the mod's rendering semantics onto the LxMine
 * VisualizerSharedProps contract. The Folium stage-context APIs map as:
 *   ctx.getSettings()       -> FIXED_SETTINGS (waveSource 'cover', brightness 1,
 *                              speed 1, keyword on, textScale 1 — this port has
 *                              no tuning UI, tuningKind 'none')
 *   ctx.getTheme()          -> props.theme, with lyricColors.primary as the
 *                              accent fallback before the #5f7cff default
 *   ctx.song.title          -> props.songTitle
 *   ctx.lines[...]          -> props.lines (Line already carries fullText /
 *                              translation / startTime / endTime in seconds —
 *                              the same field names the mod used, no conversion)
 *   ctx.getLineIndex()      -> props.currentLineIndex
 *   ctx.getCoverUrl()       -> props.coverUrl (the LxMine stage bridge proxies
 *                              remote covers same-origin, so canvas sampling
 *                              works; the tainted-canvas fallback is kept for
 *                              any URL that cannot be read)
 *   ctx.getDisplay()        -> props.showText / props.lyricsFontScale
 *   ctx.staticMode          -> props.staticMode; staticLineIndex has no LxMine
 *                              counterpart, so the static frame uses
 *                              currentLineIndex
 *   ctx.onResize            -> ResizeObserver on the root element
 *   ctx.onChange/onLyricTime-> prop-change driven refreshAll() and a
 *                              currentLineIndex tick guard
 *   folium.theme.resolve*   -> utils/fontStacks resolveThemeFontStack /
 *                              resolveThemeFontWeight
 *   hostLayers { background:false, subtitles:false }
 *                           -> no VisualizerShell: this mode paints the whole
 *                              page itself (background div + canvas + text
 *                              layers), the LxMine host's own media background
 *                              sits below this element and is covered.
 *   ctx.onLyricTime's `animate` parameter was dead code in the original and is
 *                              dropped here.
 */
import React, { useEffect, useRef } from 'react';
import type { VisualizerSharedProps } from '../definition';
import type { Line } from '../../../types';
import { resolveThemeFontStack, resolveThemeFontWeight } from '../../../utils/fontStacks';

// ---------------------------------------------------------------------------
// fixed settings (the mod exposed sliders; this port freezes the defaults)
// ---------------------------------------------------------------------------

const FIXED_SETTINGS = {
    waveSource: 'cover' as 'cover' | 'theme',
    brightness: 1,
    speed: 1,
    keyword: true,
    textScale: 1,
};

// ---------------------------------------------------------------------------
// helpers (verbatim from the original client.mjs)
// ---------------------------------------------------------------------------

const clampNum = (value: unknown, min: number, max: number, fallback: number) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
};

const hexOr = (value: unknown, fallback: string) =>
    (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback);

const hexToRgb = (hex: string | null) => {
    if (typeof hex !== 'string') return null;
    const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
    if (!m) return null;
    const value = parseInt(m[1], 16);
    return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
};

const rgbToHsl = (r: number, g: number, b: number): [number, number, number] => {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
    else if (max === gn) h = ((bn - rn) / d + 2) / 6;
    else h = ((rn - gn) / d + 4) / 6;
    return [h, s, l];
};

const hueToRgb = (p: number, q: number, t: number) => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
};

const hslToRgb = (h: number, s: number, l: number) => {
    if (s === 0) {
        const v = Math.round(l * 255);
        return [v, v, v];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return [hueToRgb(p, q, h + 1 / 3), hueToRgb(p, q, h), hueToRgb(p, q, h - 1 / 3)]
        .map((v) => Math.round(v * 255));
};

const scaleRgb = (rgb: Rgb, k: number): Rgb => ({
    r: Math.round(rgb.r * k),
    g: Math.round(rgb.g * k),
    b: Math.round(rgb.b * k),
});

interface Rgb { r: number; g: number; b: number }

const cssRgb = (rgb: Rgb) => `rgb(${rgb.r},${rgb.g},${rgb.b})`;
const cssRgba = (rgb: Rgb, a: number | string) => `rgba(${rgb.r},${rgb.g},${rgb.b},${a})`;

// One entry per cover URL, so switching back and forth costs nothing.
const COLOR_CACHE = new Map<string, string>();

/**
 * Dominant colour of an image, as a `#rrggbb` string (or null).
 * A 24×24 downscale is sampled, each pixel weighted by saturation and by how
 * close its lightness is to mid-grey (a big white border or a black sleeve
 * should not wash the result out), then the average is pushed back into a
 * usable saturation/lightness.
 *
 * Reading the canvas can throw on a tainted canvas (a cross-origin cover
 * without CORS headers); that is expected and simply means "no colour".
 */
const dominantColor = (url: string): Promise<string | null> => new Promise((resolve) => {
    if (COLOR_CACHE.has(url)) {
        resolve(COLOR_CACHE.get(url) ?? null);
        return;
    }
    let settled = false;
    const finish = (color: string | null) => {
        if (settled) return;
        settled = true;
        if (color) COLOR_CACHE.set(url, color);
        resolve(color);
    };

    const img = document.createElement('img');
    img.crossOrigin = 'anonymous';
    img.onload = () => {
        try {
            const size = 24;
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const g2 = canvas.getContext('2d', { willReadFrequently: true });
            if (!g2) {
                finish(null);
                return;
            }
            g2.drawImage(img, 0, 0, size, size);
            const { data } = g2.getImageData(0, 0, size, size);

            let sum = 0;
            let r = 0;
            let gr = 0;
            let b = 0;
            for (let i = 0; i < data.length; i += 4) {
                if (data[i + 3] < 160) continue;
                const [, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
                const weight = (0.08 + s * s) * Math.max(0, 1 - Math.abs(l - 0.5) * 1.3);
                if (weight <= 0) continue;
                r += data[i] * weight;
                gr += data[i + 1] * weight;
                b += data[i + 2] * weight;
                sum += weight;
            }
            if (sum <= 0) {
                finish(null);
                return;
            }
            const [h, s, l] = rgbToHsl(r / sum, gr / sum, b / sum);
            const [rr, gg, bb] = hslToRgb(h, Math.min(0.85, Math.max(0.42, s * 1.2 + 0.08)), Math.min(0.62, Math.max(0.46, l)));
            finish(`#${[rr, gg, bb].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('')}`);
        } catch {
            finish(null);
        }
    };
    img.onerror = () => finish(null);
    // A cover that never loads must not leave the palette waiting forever.
    setTimeout(() => finish(null), 4000);
    img.src = url;
});

// ---------------------------------------------------------------------------
// the mode
// ---------------------------------------------------------------------------

interface WaveWord {
    text: string;
    k: number;
    wordLike: boolean;
    chars?: number;
    score?: number;
}

interface Palette {
    h: number;
    sat: number;
    base: Rgb;
    wave: Rgb;
    tint: Rgb;
    keyword: Rgb;
    bgMid: Rgb;
    bgEdge: Rgb;
    bgDeep: Rgb;
}

export interface WaveLightEngine {
    setSize(width: number, height: number): void;
    refreshAll(): void;
    onLineTick(): void;
    setStaticMode(next: boolean): void;
    dispose(): void;
}

const mountWaveLight = (container: HTMLElement, getProps: () => VisualizerSharedProps): WaveLightEngine => {
    container.style.cssText = 'position:absolute;inset:0;overflow:hidden;';

    const style = document.createElement('style');
    style.textContent = [
        // The line and keyword are absolutely centred (left/top 50% +
        // translate(-50%,-50%)); entrance animations must carry the same
        // transform.
        '.wave-keyword-in { animation: wave-keyword-in 0.55s cubic-bezier(0.2, 0.8, 0.3, 1) both; }',
        '@keyframes wave-keyword-in {',
        '  from { opacity: 0; transform: translate(-50%, -50%) scale(1.06); filter: blur(18px); }',
        '  to { opacity: 1; transform: translate(-50%, -50%) scale(1); filter: blur(var(--kw-blur, 0px)); }',
        '}',
        '.wave-fade-in { animation: wave-fade-in 0.5s ease-out both; }',
        '@keyframes wave-fade-in {',
        '  from { opacity: 0; filter: blur(4px); }',
        '  to { opacity: 1; filter: blur(0); }',
        '}',
        // Per-character entrance for the active line: the centre character
        // surfaces first, the outer characters converge from their own side
        // (translateX from --dx to 0), everything sharpening from blur.
        '.wave-ch { display:inline-block; will-change:transform,filter,opacity;',
        '  animation: wave-ch-in 0.52s cubic-bezier(0.2, 0.8, 0.3, 1) both; }',
        '.wave-ch-static { display:inline-block; }',
        '@keyframes wave-ch-in {',
        '  from { opacity: 0; filter: blur(14px); transform: translateX(var(--dx, 0em)); }',
        '  to { opacity: 1; filter: blur(0); transform: translateX(0); }',
        '}',
    ].join('\n');
    container.appendChild(style);

    // ---- background --------------------------------------------------------
    // A deep radial wash in the artwork's colour; the canvas above it adds the
    // moving ripples. Both are re-tinted when the cover colour arrives.
    const bg = document.createElement('div');
    bg.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
    container.appendChild(bg);

    const cv = document.createElement('canvas');
    cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
    container.appendChild(cv);
    const g2d = cv.getContext('2d');
    if (!g2d) {
        // Canvas 2D is unavailable in this runtime; nothing to animate.
        return {
            setSize() { /* noop */ },
            refreshAll() { /* noop */ },
            onLineTick() { /* noop */ },
            setStaticMode() { /* noop */ },
            dispose() { /* noop */ },
        };
    }
    const g: CanvasRenderingContext2D = g2d;

    // ---- keyword watermark -------------------------------------------------
    // The line's heaviest word (see keywordOf), huge and dark, floating behind
    // the lyric text — exactly co-centred with it.
    const keywordEl = document.createElement('div');
    keywordEl.style.cssText = [
        'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);',
        'font-weight:800;line-height:1;pointer-events:none;user-select:none;',
        'opacity:0.92;letter-spacing:0.02em;white-space:nowrap;',
    ].join('');
    container.appendChild(keywordEl);

    // ---- current line ------------------------------------------------------
    // A centred flex column holding ONLY the active line, so the lyric is
    // always exactly centred on its own (the translation lives outside, see
    // below — keeping it in-flow would shift the lyric off-centre).
    const centreCol = document.createElement('div');
    centreCol.style.cssText = [
        'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;',
        'box-sizing:border-box;padding:0 7%;pointer-events:none;',
    ].join('');
    container.appendChild(centreCol);

    const lineEl = document.createElement('div');
    lineEl.style.cssText = 'max-width:100%;text-wrap:balance;line-height:1.3;font-weight:700;text-align:center;';
    centreCol.appendChild(lineEl);

    // ---- translation -------------------------------------------------------
    // A separate block in the lower part of the screen: horizontally centred,
    // vertically at the midpoint between the watermark's lower edge and the
    // bottom of the screen (top is computed in renderText from the watermark
    // size). Never part of the lyric column.
    const translationEl = document.createElement('div');
    translationEl.style.cssText = [
        'position:absolute;left:50%;top:82%;transform:translate(-50%,-50%);',
        'max-width:70%;text-align:center;line-height:1.5;font-weight:400;',
        'pointer-events:none;text-shadow:0 1px 8px rgba(0,0,0,0.35);',
    ].join('');
    container.appendChild(translationEl);

    // ---- state -------------------------------------------------------------
    let disposed = false;
    let width = 1;
    let height = 1;
    let dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    let lastLineIndex: number | null = null;
    let lastTextKey = '';
    let heldIdx = -1; // last real line shown, kept across interlude gaps
    let raf = 0;
    // Text-layer alignment. The host does not always give us a clean
    // full-page containing block: in the mode-card preview the mode is mounted
    // inside a small card, and absolute children may resolve against some
    // larger ancestor. So no anchor is assumed: every text layer is first put
    // back at its natural position, measured on screen, and nudged by the
    // difference between where it landed and where it belongs — the visible
    // centre of OUR container. When the containing block is already correct
    // every delta is zero and this is a no-op.
    let kFontPx = 0;
    // Typography snapshot (set by applyTypography) — the per-line fit pass in
    // renderText needs the same stack/weight/base to measure and shrink with.
    let fontStack = 'system-ui, -apple-system, "PingFang SC", sans-serif';
    let fontWeightCss = '700';
    let heroBasePx = 0;
    // The cover's dominant colour drives everything; null until extracted
    // (or when the artwork cannot be read), then the theme accent is used.
    let coverColor: string | null = null;
    let coverUrlForColor: string | null = null;

    // Folium's ctx.getSettings() had sliders; this port freezes the defaults.
    const settings = () => ({
        waveSource: FIXED_SETTINGS.waveSource,
        brightness: clampNum(FIXED_SETTINGS.brightness, 0.3, 2, 1),
        speed: clampNum(FIXED_SETTINGS.speed, 0.2, 3, 1),
        keyword: FIXED_SETTINGS.keyword,
        textScale: clampNum(FIXED_SETTINGS.textScale, 0.6, 1.8, 1),
    });

    // ctx.staticMode -> props.staticMode; LxMine has no staticLineIndex prop,
    // so the static frame shows the current line.
    const isStatic = () => getProps().staticMode === true;
    const lyricIndex = () => getProps().currentLineIndex;

    // ---- palette -----------------------------------------------------------
    // One base colour (cover or theme) is expanded into: the dark background
    // wash, the ripple colour, a bright low-saturation tint for the lyric, and
    // a dark shade for the keyword watermark.
    let palette: Palette | null = null;

    const baseColor = () => {
        const s = settings();
        if (s.waveSource === 'cover' && coverColor) return coverColor;
        const theme = getProps().theme;
        const lyricColors = getProps().lyricColors;
        return hexOr(theme?.accentColor, hexOr(lyricColors?.primary, '#5f7cff'));
    };

    const computePalette = (hex: string): Palette | null => {
        const rgb = hexToRgb(hex);
        if (!rgb) return null;
        const [h, sat, li] = rgbToHsl(rgb.r, rgb.g, rgb.b);
        const wave = hslToRgb(h, Math.min(0.9, Math.max(0.45, sat * 1.15 + 0.06)), 0.58);
        const tint = hslToRgb(h, Math.min(0.45, sat * 0.35 + 0.06), 0.92);
        return {
            h,
            sat,
            base: rgb,
            wave: { r: wave[0], g: wave[1], b: wave[2] },
            tint: { r: tint[0], g: tint[1], b: tint[2] },
            // watermark: black overlaid with the cover colour (~40% cover)
            keyword: scaleRgb(rgb, 0.4),
            bgMid: scaleRgb(rgb, 0.24),
            bgEdge: scaleRgb(rgb, 0.07),
            bgDeep: scaleRgb(rgb, 0.04),
        };
    };

    const applyPalette = () => {
        palette = computePalette(baseColor()) || palette;
        if (!palette) return;
        const { tint } = palette;
        bg.style.background = 'radial-gradient(135% 100% at 50% 44%, '
            + `${cssRgb(palette.bgMid)} 0%, ${cssRgb(palette.bgEdge)} 58%, ${cssRgb(palette.bgDeep)} 100%)`;
        keywordEl.style.color = cssRgba(palette.keyword, 0.88);
        keywordEl.style.textShadow = `0 0 ${Math.max(8, height * 0.02)}px ${cssRgba(palette.keyword, 0.3)}`;
        lineEl.style.color = cssRgba(tint, 0.97);
        lineEl.style.textShadow = `0 1px ${Math.max(10, height * 0.03)}px ${cssRgba(palette.keyword, 0.5)}`;
        translationEl.style.color = cssRgba(tint, 0.68);
    };

    // ---- canvas: two moving ripple clusters --------------------------------
    const resizeCanvas = () => {
        dpr = Math.min(window.devicePixelRatio || 1, 1.75);
        const w = Math.max(1, Math.round(width * dpr));
        const h = Math.max(1, Math.round(height * dpr));
        if (cv.width !== w || cv.height !== h) {
            cv.width = w;
            cv.height = h;
        }
    };

    // Deterministic pseudo-random per index, so the composition is stable
    // across frames instead of re-rolled every tick.
    const frac = (v: number) => v - Math.floor(v);
    const rand = (i: number, salt: number) => frac(Math.sin((i + 1) * 127.1 + salt * 311.7) * 43758.5453);

    // One cluster: a soft core glow plus concentric rings whose brightness is
    // banded across the cluster (bright at the middle, fading toward both ends
    // — light on water), and a few brighter arcs slowly rotating. The centre
    // sits at (or just inside) a screen edge, so half of each ring is
    // off-screen. bandV selects the banding axis: 'v' bands top/bottom for the
    // landscape side-hugging layout, 'h' bands left/right when portrait turns
    // the layout upside/down.
    const drawCluster = (cx: number, cy: number, baseR: number, t: number, seed: number, alphaScale: number, bandV: boolean) => {
        if (!palette) return;
        const h = cv.height;
        const { wave } = palette;

        // core glow
        const coreR = baseR * 0.9;
        const rg = g.createRadialGradient(cx, cy, 0, cx, cy, Math.max(1, coreR));
        rg.addColorStop(0, cssRgba(wave, (0.15 * alphaScale).toFixed(3)));
        rg.addColorStop(0.55, cssRgba(wave, (0.06 * alphaScale).toFixed(3)));
        rg.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = rg;
        g.fillRect(cx - coreR, cy - coreR, coreR * 2, coreR * 2);

        // concentric rings with an outward-travelling swell — successive rings
        // enlarge and shrink in turn, like the cone of a speaker pushing the
        // wave outwards
        const n = 9;
        for (let i = 1; i <= n; i++) {
            const r1 = rand(i + seed * 13, 1);
            const r2 = rand(i + seed * 13, 2);
            const swell = 1 + 0.15 * Math.sin(t * (0.65 + 0.15 * r1) - i * 0.62 + seed * 2.1);
            const rr = baseR * (0.16 + 0.92 * (i / n)) * swell;
            const breathe = 0.6 + 0.4 * Math.sin(t * (0.45 + 0.1 * r2) - i * 0.55 + seed);
            const alpha = Math.max(0.008, alphaScale * (0.03 + 0.095 * (1 - i / n)) * breathe);

            // banding: fade the ring out toward both ends of the band axis
            const grad = bandV
                ? g.createLinearGradient(0, cy - rr, 0, cy + rr)
                : g.createLinearGradient(cx - rr, 0, cx + rr, 0);
            grad.addColorStop(0, `rgba(${wave.r},${wave.g},${wave.b},0)`);
            grad.addColorStop(0.3, `rgba(${wave.r},${wave.g},${wave.b},${(alpha * 0.6).toFixed(3)})`);
            grad.addColorStop(0.5, `rgba(${wave.r},${wave.g},${wave.b},${alpha.toFixed(3)})`);
            grad.addColorStop(0.7, `rgba(${wave.r},${wave.g},${wave.b},${(alpha * 0.6).toFixed(3)})`);
            grad.addColorStop(1, `rgba(${wave.r},${wave.g},${wave.b},0)`);
            g.strokeStyle = grad;
            g.lineWidth = Math.max(0.8, h * (0.0012 + 0.005 * r2));
            g.shadowColor = cssRgba(wave, Math.min(0.55, alpha * 1.3));
            g.shadowBlur = h * 0.018;
            g.beginPath();
            g.arc(cx, cy, rr, 0, Math.PI * 2);
            g.stroke();
        }

        // sound-wave emission: bright rings born at the core, expanding
        // outward and fading as they go — the "speaker pulse"
        for (let k = 0; k < 3; k++) {
            const phase = (t * (0.1 + 0.018 * rand(seed, 7)) + k / 3 + seed * 0.21) % 1;
            const rr = baseR * (0.1 + 1.04 * phase);
            const fade = Math.pow(1 - phase, 1.6);
            const alpha = Math.max(0, alphaScale * 0.17 * fade);
            if (alpha > 0.004) {
                const grad = bandV
                    ? g.createLinearGradient(0, cy - rr, 0, cy + rr)
                    : g.createLinearGradient(cx - rr, 0, cx + rr, 0);
                grad.addColorStop(0, `rgba(${wave.r},${wave.g},${wave.b},0)`);
                grad.addColorStop(0.3, `rgba(${wave.r},${wave.g},${wave.b},${(alpha * 0.6).toFixed(3)})`);
                grad.addColorStop(0.5, `rgba(${wave.r},${wave.g},${wave.b},${alpha.toFixed(3)})`);
                grad.addColorStop(0.7, `rgba(${wave.r},${wave.g},${wave.b},${(alpha * 0.6).toFixed(3)})`);
                grad.addColorStop(1, `rgba(${wave.r},${wave.g},${wave.b},0)`);
                g.strokeStyle = grad;
                g.lineWidth = Math.max(0.8, h * (0.0018 + 0.0035 * (1 - phase)));
                g.shadowColor = cssRgba(wave, Math.min(0.6, alpha * 1.5));
                g.shadowBlur = h * 0.022;
                g.beginPath();
                g.arc(cx, cy, rr, 0, Math.PI * 2);
                g.stroke();
            }
        }

        // slowly rotating bright arcs — the "动" in 动感波光
        for (let k = 0; k < 3; k++) {
            const r1 = rand(k + seed * 31, 4);
            const r2 = rand(k + seed * 31, 6);
            const rr = baseR * (0.28 + 0.72 * r1) * (1 + 0.02 * Math.sin(t * 0.2 + k));
            const a0 = t * (0.05 + 0.07 * r1) * (k % 2 ? -1 : 1) + k * 2.4 + seed * 1.7;
            const span = 0.9 + 1.5 * r2;
            const alpha = Math.max(0.01, alphaScale * (0.09 + 0.08 * rand(k + seed * 31, 5))
                * (0.7 + 0.3 * Math.sin(t * 0.3 + k * 2.2)));

            const grad = bandV
                ? g.createLinearGradient(0, cy - rr, 0, cy + rr)
                : g.createLinearGradient(cx - rr, 0, cx + rr, 0);
            grad.addColorStop(0, `rgba(${wave.r},${wave.g},${wave.b},0)`);
            grad.addColorStop(0.5, `rgba(${wave.r},${wave.g},${wave.b},${alpha.toFixed(3)})`);
            grad.addColorStop(1, `rgba(${wave.r},${wave.g},${wave.b},0)`);
            g.strokeStyle = grad;
            g.lineWidth = Math.max(1, h * (0.0018 + 0.0035 * r1));
            g.shadowColor = cssRgba(wave, Math.min(0.6, alpha * 1.5));
            g.shadowBlur = h * 0.02;
            g.beginPath();
            g.arc(cx, cy, rr, a0, a0 + span);
            g.stroke();
        }
    };

    const draw = (now: number) => {
        const w = cv.width;
        const h = cv.height;
        if (!w || !h || !palette) return;
        const s = settings();
        const t = (now / 1000) * s.speed;
        const { wave } = palette;

        g.clearRect(0, 0, w, h);
        g.globalCompositeOperation = 'lighter';

        // two ripple clusters hugging a pair of opposite edges. Landscape: the
        // left/right edges — the centre-to-centre gap (≈w) far exceeds the max
        // ring radius (≈0.77·min(w,h)), so the rings never reach the lyric
        // band. Portrait: that ratio inverts (rings scale with w, the gap is
        // only 0.97w and they collide in a moiré down the middle), so the
        // composition rotates 90° and the clusters hug the top/bottom edges
        // instead; the band axis rotates with them.
        const horizontal = w >= h;
        const bandV = horizontal;
        const baseR = Math.min(w, h) * 0.62;
        if (horizontal) {
            const cy = h * (0.45 + 0.02 * Math.sin(t * 0.09));
            const cxL = w * 0.015 + w * 0.012 * Math.sin(t * 0.06 + 1.2);
            const cxR = w * 0.985 + w * 0.012 * Math.sin(t * 0.055 + 3.9);
            drawCluster(cxL, cy, baseR, t, 1, 1, bandV);
            drawCluster(cxR, cy * 0.98, baseR * 1.04, t * 1.06, 2, 0.92, bandV);
        } else {
            const cyT = h * 0.015 + h * 0.012 * Math.sin(t * 0.06 + 1.2);
            const cyB = h * 0.985 + h * 0.012 * Math.sin(t * 0.055 + 3.9);
            const cxT = w * (0.5 + 0.012 * Math.sin(t * 0.055 + 2.6));
            const cxB = w * (0.5 + 0.012 * Math.sin(t * 0.05 + 4.7));
            drawCluster(cxT, cyT, baseR, t, 1, 1, bandV);
            drawCluster(cxB, cyB * 1.005, baseR * 1.04, t * 1.06, 2, 0.92, bandV);
        }

        // a faint drifting glow between them, for depth
        const px = w * (0.5 + 0.18 * Math.sin(t * 0.08 + 0.7));
        const py = h * (0.42 + 0.08 * Math.cos(t * 0.06 + 2.1));
        const pr = h * 0.4;
        const pga = g.createRadialGradient(px, py, 0, px, py, pr);
        pga.addColorStop(0, cssRgba(wave, (0.05 * s.brightness).toFixed(3)));
        pga.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = pga;
        g.fillRect(px - pr, py - pr, pr * 2, pr * 2);

        g.shadowBlur = 0;
        g.globalCompositeOperation = 'source-over';
    };

    let lastMeasure = 0;
    const frame = (now: number) => {
        if (disposed) return;
        // Re-anchor periodically in case the host moves or resizes the
        // container while we are mounted.
        if (now - lastMeasure > 500) {
            lastMeasure = now;
            alignTextLayers();
        }
        draw(now);
        raf = requestAnimationFrame(frame);
    };

    const startAnimation = () => {
        if (disposed || raf) return;
        // In static mode (mode-card preview) one frozen frame is enough.
        if (isStatic()) {
            draw(12000);
            return;
        }
        raf = requestAnimationFrame(frame);
    };

    const stopAnimation = () => {
        if (raf) {
            cancelAnimationFrame(raf);
            raf = 0;
        }
    };

    // ---- typography --------------------------------------------------------
    // Align the text layers to the visible centre of our own container.
    // Called after kFontPx is known, and re-run every 500ms + on every render
    // so a host that moves, resizes or reparents the container stays correct.
    const alignTextLayers = () => {
        // 1. Reset every layer to its natural placement, so the measurement
        //    below reflects where the browser puts it on its own.
        keywordEl.style.left = '50%';
        keywordEl.style.top = '50%';
        centreCol.style.transform = '';
        const baseTop = Math.round(height * 0.75 + kFontPx / 4);
        translationEl.style.left = '50%';
        translationEl.style.top = `${baseTop}px`;

        // 2. Measure. Without layout there is nothing to correct yet.
        const cr = container.getBoundingClientRect();
        if (!cr.width || !cr.height) return;
        // If the host scales the container, on-screen deltas are in scaled
        // pixels; divide them back out so the correction is exact. (LxMine's
        // live-follow zoom applies a CSS transform to #effect-area — exactly
        // the case this compensates for.)
        const scale = cr.width / Math.max(1, container.offsetWidth || cr.width) || 1;
        const cx = cr.left + cr.width / 2;
        const layerCenter = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, empty: !r.width && !r.height };
        };
        const px = (v: number) => `${Math.round(v)}px`;

        // 3. Watermark: belongs at the container centre, positioned with
        //    left/top (+ translate(-50%,-50%), also baked into its entrance
        //    keyframes — nudging left/top never fights the animation).
        const kw = layerCenter(keywordEl);
        if (!kw.empty) {
            keywordEl.style.left = `calc(50% + ${px((cx - kw.x) / scale)})`;
            keywordEl.style.top = `calc(50% + ${px((cr.top + cr.height / 2 - kw.y) / scale)})`;
        }

        // 4. Lyric column: inset:0 flex centring, corrected with a transform
        //    nudge measured on the line itself (spans converge symmetrically,
        //    so the line's centre is stable even mid-entrance).
        const line = layerCenter(lineEl);
        if (!line.empty) {
            const dx = Math.round((cx - line.x) / scale);
            const dy = Math.round((cr.top + cr.height / 2 - line.y) / scale);
            centreCol.style.transform = dx || dy ? `translate(${px(dx)}, ${px(dy)})` : '';
        }

        // 5. Translation: horizontally centred, vertically at the midpoint
        //    between the watermark's lower edge and the bottom of the screen.
        const tr = layerCenter(translationEl);
        if (!tr.empty) {
            translationEl.style.left = `calc(50% + ${px((cx - tr.x) / scale)})`;
            translationEl.style.top = `calc(${baseTop}px + ${px((cr.top + cr.height * 0.75 + kFontPx / 4 - tr.y) / scale)})`;
        }
    };

    const applyTypography = () => {
        const theme = getProps().theme;
        const s = settings();
        const display = getProps();
        const stack = theme
            ? resolveThemeFontStack(theme)
            : 'system-ui, -apple-system, "PingFang SC", sans-serif';
        const weight = theme ? resolveThemeFontWeight(theme, 700) : 700;
        const lyricsFontScale = clampNum(display.lyricsFontScale ?? 1, 0.2, 3, 1);
        // The active line is the centrepiece: noticeably larger than a normal
        // lyric layout (the reference runs it at roughly a tenth of the page).
        const base = Math.round(Math.min(Math.max(height * 0.085, 18), 110) * s.textScale * lyricsFontScale);

        container.style.fontFamily = stack;
        lineEl.style.fontSize = `${base}px`;
        lineEl.style.fontWeight = String(weight);
        // Watermark size depends on the length of the picked run and is set in
        // renderText; only the scale factor matters here.
        translationEl.style.fontSize = `${Math.round(base * 0.4)}px`;
        // Snapshot for the per-line fit pass (renderText shrinks `base` when the
        // line would wrap past the cap — most visible on narrow portrait screens).
        fontStack = stack;
        fontWeightCss = String(weight);
        heroBasePx = base;
    };

    // ---- long-line fit ------------------------------------------------------
    // The reference runs the hero line at ~8.5% of the page height, which is
    // fine for normal lines but a long line on a narrow (portrait) screen —
    // possibly multiplied by the user's lyric font scale — wrapped into eight
    // or nine stacked lines and spilled over the page. Cap the hero (portrait
    // four lines, landscape two — the landscape height budget is tight) and
    // shrink the font until the rendered block actually fits, then rescale the
    // translation from the fitted size. Same fit-then-shrink shape as the
    // watermark sizing above and the `fume` visualizer's measure pass.
    let fitMeasureCanvas: HTMLCanvasElement | null = null;
    const measureLineWidth = (text: string, fontPx: number) => {
        if (!fitMeasureCanvas) fitMeasureCanvas = document.createElement('canvas');
        const mctx = fitMeasureCanvas.getContext('2d');
        // Canvas font shorthand tolerates the theme stack verbatim; a parse miss
        // only costs the analytic shortcut, the DOM loop below still fits.
        if (!mctx) return Array.from(text).length * fontPx; // CJK-ish fallback
        mctx.font = `${fontWeightCss} ${fontPx}px ${fontStack}`;
        return mctx.measureText(text).width;
    };
    /** Shrink `el`'s font until its rendered block fits maxLines at availW. */
    const fitElementLines = (
        el: HTMLElement,
        wantPx: number,
        availW: number,
        maxLines: number,
        minPx: number,
        lineHeight: number,
        text: string,
    ) => {
        let fs = wantPx;
        // Analytic first pass: width scales with font size, so one multiply lands
        // within a hair of the fit for CJK (per-character wrapping).
        const w = measureLineWidth(text, fs);
        if (w > availW * maxLines) {
            fs = Math.max(minPx, fs * (availW * maxLines) / (w * 1.03));
        }
        // DOM verification: balanced wrapping, latin words that refuse to split
        // and stray kerning waste width — iterate on the real box.
        for (let i = 0; i < 6 && fs > minPx; i++) {
            el.style.fontSize = `${fs}px`;
            const budget = maxLines * fs * lineHeight;
            if (el.offsetHeight <= budget + 1) break;
            fs = Math.max(minPx, fs * (budget / el.offsetHeight) * 0.97);
        }
        el.style.fontSize = `${fs}px`;
        return fs;
    };

    /**
     * Phrase-aware hard wrapping. Some providers merge whole phrases into ONE
     * line separated by spaces (「我带着比身体重的行李 游入尼罗河底 …」); the CSS
     * flow then chops them wherever width demands, mid-phrase. Measure the
     * phrases, binary-search the largest font whose greedy packing stays
     * within the line cap (over-wide phrases free-wrap instead of forcing a
     * shrink), and hard-break those space runs so every break lands on a
     * phrase boundary. Returns the chosen font size and planned line count, or
     * null when the line is not phrase-wrappable (no spaces, or even at the
     * floor the block exceeds the cap) — the caller keeps the old
     * free-wrap fit in that case.
     */
    const phraseWrapLine = (
        el: HTMLElement,
        text: string,
        availW: number,
        maxLines: number,
        wantPx: number,
        minPx: number,
    ): { fs: number; lines: number } | null => {
        // split keeps whitespace runs between parts (leading/trailing text is
        // already trimmed by the caller).
        const chunks = text.split(/(\s+)/u);
        const parts: string[] = [];
        const runs: string[] = [];
        chunks.forEach((chunk, i) => { if (i % 2 === 0) parts.push(chunk); else runs.push(chunk); });
        if (parts.length < 2) return null;
        const pw = parts.map((p) => Math.max(1, measureLineWidth(p, wantPx)));
        const rw = runs.map((r) => Math.max(1, measureLineWidth(r, wantPx)));
        // Han/kana/Hangul flow character-by-character, so an over-wide phrase
        // of those never vetoes the font — it just consumes more lines.
        const cjk = parts.map((p) => /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(p));

        // Widths scale linearly with the font, so one pass predicts the layout.
        // Over-wide CJK phrases free-wrap across lines (the old behaviour) and
        // only the running line count can fail the cap — the font shrinks when
        // and only when the block would exceed maxLines, never to keep every
        // phrase unsplit. Non-CJK phrases keep the old veto (a latin word must
        // not be chopped, so the floor still has to fit it on one line).
        // `starts` records the parts that begin a new line (hard-break spots).
        const pack = (fs: number, starts: number[] | null) => {
            const scale = fs / wantPx;
            let lines = 1;
            let cur = 0;
            for (let i = 0; i < parts.length; i++) {
                const w = pw[i] * scale;
                const gap = cur > 0 ? rw[i - 1] * scale : 0;
                if (cur === 0) {
                    if (w > availW + 0.5) {
                        if (!cjk[i]) return null;
                        const n = Math.ceil(w / availW);
                        lines += n - 1;
                        cur = w - (n - 1) * availW;
                    } else {
                        cur = w;
                    }
                    continue;
                }
                if (cur + gap + w <= availW + 0.5) { cur += gap + w; continue; }
                if (w <= availW + 0.5) { lines += 1; if (starts) starts.push(i); cur = w; continue; }
                if (!cjk[i]) return null;
                // Over-wide CJK phrase: fills the remainder of the current
                // line, then wraps whole lines internally.
                const spare = Math.max(0, availW - cur - gap);
                if (spare <= 0.5 && starts) starts.push(i);
                const rest = w - spare;
                const extra = Math.ceil(rest / availW);
                lines += extra;
                cur = rest - (extra - 1) * availW;
            }
            return lines <= maxLines ? lines : null;
        };
        if (pack(minPx, null) === null) return null;
        let fs = minPx;
        let hi = wantPx;
        for (let i = 0; i < 14; i++) {
            const mid = (fs + hi) / 2;
            if (pack(mid, null) !== null) fs = mid; else hi = mid;
        }

        // Re-run the pack at the chosen size to learn where the lines start.
        const lineStarts: number[] = [];
        pack(fs, lineStarts);

        // Map phrase runs onto the token spans: the k-th all-whitespace span
        // run sits between part k-1 and part k. Drop stale <br>s from a
        // previous fit (a resize re-fits with a different width), then insert
        // backwards so earlier child indices stay valid.
        el.querySelectorAll('br').forEach((br) => br.remove());
        const kids = Array.from(el.childNodes);
        const isSpace = (n: Node) => /^\s+$/u.test(n.textContent || '');
        const runEnd: number[] = [];
        let ci = 0;
        let part = 0;
        while (ci < kids.length) {
            while (ci < kids.length && !isSpace(kids[ci])) ci += 1;
            const runStart = ci;
            while (ci < kids.length && isSpace(kids[ci])) ci += 1;
            if (ci > runStart) { part += 1; runEnd[part] = ci - 1; }
        }
        for (let i = lineStarts.length - 1; i >= 0; i--) {
            const start = lineStarts[i];
            // runEnd[j] is 1-based: the j-th whitespace run sits between part
            // j-1 and part j, so the break before part `start` goes right after
            // runEnd[start].
            if (!start || runEnd[start] === undefined) continue;
            el.insertBefore(document.createElement('br'), kids[runEnd[start] + 1] ?? null);
        }
        el.style.fontSize = `${Math.round(fs)}px`;
        return { fs, lines: lineStarts.length + 1 };
    };

    // ---- text --------------------------------------------------------------
    // FNV-1a string hash → stable per line, so the same line always picks the
    // same keyword while different lines pick different ones.
    const strHash = (s: string) => {
        let h = 2166136261;
        for (const c of s) {
            h ^= c.codePointAt(0) ?? 0;
            h = Math.imul(h, 16777619);
        }
        return h >>> 0;
    };
    const rand01 = (n: number) => frac(Math.sin(n * 12.9898) * 43758.5453);

    /**
     * The watermark is the line's *hero word*, chosen the way the host's own
     * lyric typography engine (`sonnet`) chooses which word of a line to draw
     * huge:
     *
     *   1. split the line into WORDS, not characters — `Intl.Segmenter` with
     *      word granularity, which is the same fallback the host itself uses;
     *   2. score every content word
     *          score = min(chars, 8) × 14 + min(2.5 s, sungFor) × 18
     *      so a long word held for a while beats a short one that flashes past;
     *   3. the heaviest word carries the line. Equal weights are broken by a
     *      hash of the line, so consecutive lines do not all land on the same
     *      position but a line never re-picks while it is on screen.
     *
     * A one-character winner borrows its neighbour so the run stays
     * contiguous. Credit lines ("作词：… 作曲：…") are special-cased: the
     * watermark shows the value after the last colon, not the label.
     */
    const CREDIT_RE = /(作词|作詞|作曲|编曲|編曲|填词|填詞|谱曲|譜曲|监制|監製|和声|和聲|混音|混響|母带|母帶|录音|錄音|制作|製作|出品|发行|發行|改编|改編|翻唱|原唱|演唱|主唱|词|曲|op|sp|吉他|钢琴|鋼琴|贝斯|貝斯|鼓|提琴|lyrics?|compos\w*|arrang\w*|written\s+by|produced\s+by|mix\w*|master\w*|record\w*|vocal\w*|perform\w*|remix\w*|guitar|bass|piano|drum\w*|violin)/i;

    // The host's scoring constants, kept as they are so the two agree.
    const HERO = { charPoints: 14, charCap: 8, timePoints: 18, timeCap: 2.5, minChars: 2, tie: 0.94 };

    let wordSegmenter: Intl.Segmenter | null | undefined; // lazily built; null when the runtime has none

    const wordLikeRe = /[\p{L}\p{N}]/u;

    // Words, each flagged `wordLike` (punctuation and spaces are not words).
    const segmentWords = (text: string): WaveWord[] => {
        if (!text) return [];
        if (wordSegmenter === undefined) {
            try {
                wordSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
                    ? new Intl.Segmenter(undefined, { granularity: 'word' })
                    : null;
            } catch {
                wordSegmenter = null;
            }
        }
        if (wordSegmenter) {
            try {
                return Array.from(wordSegmenter.segment(text), (part, i) => {
                    // isWordLike is optional at runtime on some engines; keep
                    // the mod's defensive fallback to the character-class test.
                    const chunk = part as { segment: string; isWordLike?: boolean };
                    return {
                        text: chunk.segment,
                        k: i,
                        wordLike: chunk.isWordLike !== undefined ? chunk.isWordLike : wordLikeRe.test(chunk.segment),
                    };
                });
            } catch {
                wordSegmenter = null;
            }
        }
        // No Intl.Segmenter: latin runs stay whole, CJK/kana is one character per
        // unit, punctuation and whitespace are their own units. Coarser, but it
        // keeps the watermark sane on older runtimes.
        const out: WaveWord[] = [];
        const re = /([\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff])|([\p{L}\p{N}'’&.-]+)|([\s\p{P}\p{S}]+)/gu;
        let m = re.exec(text);
        while (m) {
            out.push({ text: m[0], k: out.length, wordLike: m[3] === undefined });
            m = re.exec(text);
        }
        return out;
    };

    const wordChars = (text: string) => Array.from(text).filter((ch) => ch.trim() !== '').length;

    // A line hands us only its own span, so each word's sung time is its share
    // of the characters — long words take longer to sing, which is the ordering
    // the score cares about. `lineSeconds <= 0` falls back to a slow-ish read.
    const scoreWords = (words: WaveWord[], lineSeconds: number) => {
        const content = words.filter((w) => w.wordLike && wordChars(w.text) > 0);
        const total = content.reduce((sum, w) => sum + wordChars(w.text), 0) || 1;
        const span = Math.max(0.4, Math.min(16, Number(lineSeconds) || total * 0.32));
        content.forEach((w) => {
            w.chars = wordChars(w.text);
            const sung = Math.min(HERO.timeCap, (span * w.chars) / total);
            w.score = Math.min(w.chars, HERO.charCap) * HERO.charPoints + sung * HERO.timePoints;
        });
        return content;
    };

    const pickHero = (words: WaveWord[], lineSeconds: number): WaveWord | null => {
        const content = scoreWords(words, lineSeconds);
        if (!content.length) return null;
        let best = content[0];
        content.forEach((w) => { if (w.score! > best.score!) best = w; });
        // Words of the same length score the same; the line hash picks one of
        // them stably, so the watermark moves around between lines without
        // ever changing under a line that is already on screen.
        const near = content.filter((w) => w.score! >= best.score! * HERO.tie);
        if (near.length < 2) return best;
        const seed = strHash(words.map((w) => w.text).join('|'));
        return near[Math.floor(rand01(seed + 7) * near.length) % near.length] || best;
    };

    // A single character cannot carry a giant watermark; borrow the heavier
    // neighbour so the run still reads as one contiguous piece of the line.
    const growHero = (hero: WaveWord, words: WaveWord[]) => {
        let lo = hero.k;
        let hi = hero.k;
        let text = hero.text;
        while (wordChars(text) < HERO.minChars) {
            const prev = lo > 0 && words[lo - 1].wordLike ? words[lo - 1] : null;
            const next = hi < words.length - 1 && words[hi + 1].wordLike ? words[hi + 1] : null;
            if (!prev && !next) break;
            if (prev && (!next || (prev.score || 0) >= (next.score || 0))) {
                lo -= 1;
                text = prev.text + text;
            } else {
                hi += 1;
                text += next!.text;
            }
        }
        return text;
    };

    const cleanKeyword = (text: string) => text.replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 12);

    // Punctuation and stray spaces at the edges only — inner spacing of a latin
    // name stays, so 「Justin Timberlake」 does not run together.
    const trimMarks = (text: string) => text.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');

    const lineSeconds = (line?: Line | null) => {
        const start = Number(line?.startTime);
        const end = Number(line?.endTime);
        if (Number.isFinite(start) && Number.isFinite(end) && end > start) return end - start;
        if (Number.isFinite(end) && end > 0) return end;
        return 0;
    };

    const keywordOf = (text: string, span: number) => {
        const t = text.trim();
        if (!t) return '';

        if (CREDIT_RE.test(t) && /[:：]/.test(t)) {
            const raw = t.split(/[:：]/).pop()!.trim();
            const exact = trimMarks(raw);
            if (exact) {
                // A short value reads best whole: 「方文山」, 「周杰伦」. Anything
                // longer would have to shrink below the lyric to fit, so it is
                // reduced to its heaviest word instead.
                if (Array.from(exact).length <= 8) return exact;
                const words = segmentWords(raw);
                const hero = pickHero(words, span);
                return hero ? cleanKeyword(growHero(hero, words)) : exact.slice(0, 8);
            }
            // nothing after the colon — fall through to the normal rules
        }

        if (!cleanKeyword(t)) return '';
        const words = segmentWords(t);
        const hero = pickHero(words, span);
        return hero ? cleanKeyword(growHero(hero, words)) : cleanKeyword(t).slice(0, 4);
    };

    /**
     * Build the active line out of per-token spans so the entrance can be
     * choreographed: the centre token surfaces in place first, tokens further
     * out slide in from their own side (left half from the left, right half
     * from the right) and everything sharpens from blur. A token is one CJK
     * character, or a whole latin word (so words never split mid-way).
     */
    const buildLine = (text: string) => {
        lineEl.textContent = '';
        // Tokenise: each Han/kana char stands alone; latin/digit runs stay
        // whole (words never split); whitespace and punctuation are their own
        // tokens. (A \p{L} regex would swallow CJK — Han is a letter too.)
        const tokens: string[] = [];
        let run = '';
        const flush = () => { if (run) { tokens.push(run); run = ''; } };
        for (const ch of text) {
            if (/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/.test(ch)) {
                flush();
                tokens.push(ch);
            } else if (/[\p{L}\p{N}'’&.-]/u.test(ch)) {
                run += ch;
            } else {
                flush();
                tokens.push(ch);
            }
        }
        flush();

        const mid = (tokens.length - 1) / 2;
        tokens.forEach((tok, i) => {
            const sp = document.createElement('span');
            sp.textContent = tok;
            if (/^\s+$/.test(tok)) {
                sp.style.whiteSpace = 'pre';
                lineEl.appendChild(sp);
                return;
            }
            const dist = Math.abs(i - mid);
            const dir = Math.sign(i - mid);
            // Live mode always plays the entrance — whichever host path
            // triggered the rebuild (lyric clock, snapshot change, remount).
            sp.className = isStatic() ? 'wave-ch-static' : 'wave-ch';
            // start offset grows with distance from the centre, capped so very
            // long lines do not fly in from absurdly far away
            sp.style.setProperty('--dx', `${(dir * Math.min(dist, 4) * 0.7).toFixed(2)}em`);
            // centre first, then a gentle outward stagger
            sp.style.animationDelay = `${Math.round(100 + dist * 80)}ms`;
            lineEl.appendChild(sp);
        });
    };

    const renderText = () => {
        const display = getProps();
        const s = settings();
        const showText = display.showText !== false;
        // NOTE: '' would *remove* the inline display:flex set in cssText and
        // collapse the column to a plain block (lyric pinned to the top), so
        // the visible state must restore 'flex' explicitly.
        centreCol.style.display = showText ? 'flex' : 'none';
        keywordEl.style.display = showText && s.keyword ? '' : 'none';
        if (!showText) {
            // Keep the line index in sync so the tick guard does not keep
            // re-entering here on every clock change while the text is hidden.
            lastLineIndex = lyricIndex();
            return;
        }

        const index = lyricIndex();
        const lines = display.lines || [];

        // Effective content: hold the most recent non-empty line through
        // interlude gaps (empty lines, or the clock dipping to -1 between
        // lines) — flashing "title - artist" mid-song reads as a bug. The
        // title is only for the intro, before the first line has appeared.
        let effIdx = -1;
        let effLine: Line | null = null;
        let text = '';
        const searchFrom = index >= 0 ? index : heldIdx;
        for (let j = searchFrom; j >= 0; j--) {
            const t = lines[j]?.fullText?.trim();
            if (t) {
                effIdx = j;
                effLine = lines[j];
                text = t;
                break;
            }
        }
        if (effIdx >= 0) heldIdx = effIdx;
        let translation = effLine?.translation?.trim() || '';
        if (!text) {
            // Intro: only the song title, never "title - artist".
            text = display.songTitle || '♪';
            translation = '';
        }
        const keyword = s.keyword ? keywordOf(text, lineSeconds(effLine)) : '';

        // Re-animate only when the displayed content really changed (the clock
        // ticks far more often than lines change). Holding a line through a
        // gap yields the same key and therefore no rebuild.
        const key = `${effIdx}|${text}|${translation}|${keyword}`;
        const changed = key !== lastTextKey;
        lastTextKey = key;

        // Rebuild the line only when it changed: the characters are spans so
        // they can converge in with per-character stagger.
        if (changed) buildLine(text);

        // Portrait-safe hero fit: portrait stacks at most four lines, landscape
        // two (short page); longer lines shrink the font instead of spilling
        // over the page. The floor keeps even an over-long line readable and
        // the block bounded; past it CSS wraps the remainder the old way.
        // Some providers merge whole phrases into ONE line separated by spaces
        // (「我带着比身体重的行李 游入尼罗河底 …」) — hard-break those spaces at
        // measured phrase boundaries instead of letting the flow chop phrases
        // mid-word; free CSS wrapping stays as the fallback for lines that
        // cannot be phrase-packed (one phrase wider than the page).
        lineEl.style.wordBreak = 'normal';
        const heroMin = Math.max(15, Math.min(heroBasePx, height * 0.03));
        const heroLines = width < height ? 4 : 2;
        // Space-merged phrase lines get one extra portrait line so each phrase
        // keeps its own line at a larger font, rather than shrinking to pack.
        const wrapLines = heroLines + (width < height ? 1 : 0);
        const packed = phraseWrapLine(lineEl, text, width * 0.86, wrapLines, heroBasePx, heroMin);
        // Verify against the PLANNED line count, not the cap: if the DOM wraps
        // more than planned (canvas metrics run a hair narrow for bold CJK),
        // the fit loop shrinks the font until every hard-broken line holds.
        // Verify against the line CAP, not the planned count: a line that
        // stays within the cap never shrinks, however the DOM wraps it.
        const heroPx = packed
            ? fitElementLines(lineEl, packed.fs, width * 0.86, wrapLines, heroMin, 1.3, text)
            : fitElementLines(lineEl, heroBasePx, width * 0.86, heroLines, heroMin, 1.3, text);

        keywordEl.textContent = keyword;
        keywordEl.style.display = keyword && showText && s.keyword ? '' : 'none';
        // Fit the watermark: shrink it when the hero word is long, so even a
        // twelve-letter word never runs off the page. The size also anchors the
        // translation's vertical position, so it is computed even when the
        // watermark is off.
        const kLen = keyword.length || 3;
        // Overall watermark scale is 80% of the old size — big enough to
        // dominate, small enough to leave the translation room below.
        kFontPx = Math.max(28, Math.min(height * 0.42, (width * 0.8) / kLen)
            * (0.55 + 0.45 * s.textScale)) * 0.8;
        if (keyword) {
            keywordEl.style.fontSize = `${kFontPx}px`;
            // Constant soft focus: the watermark is never razor sharp. The
            // entrance animation ends at the same blur (via --kw-blur) because
            // a finished fill:both animation would otherwise pin blur(0).
            const kwBlur = Math.max(2, Math.round(kFontPx * 0.025));
            keywordEl.style.setProperty('--kw-blur', `${kwBlur}px`);
            keywordEl.style.filter = `blur(${kwBlur}px)`;
        }
        alignTextLayers();
        translationEl.textContent = translation;
        translationEl.style.display = translation && showText ? '' : 'none';
        // Translation follows the fitted hero size (its 70% column can also
        // stack on long foreign-song lines), and is aligned after content —
        // alignTextLayers measures the box it is about to place.
        if (translation) {
            const trWant = Math.round(heroPx * 0.4);
            fitElementLines(
                translationEl, trWant, width * 0.7, 2, Math.min(trWant, 12), 1.5, translation,
            );
            alignTextLayers();
        }

        // The keyword leads (it is the focal character), the line's characters
        // converge behind it; the translation just fades. The spans animate by
        // themselves on insertion — only keyword and translation need a rerun.
        if (changed && !isStatic()) {
            keywordEl.classList.remove('wave-keyword-in');
            void keywordEl.offsetWidth;
            keywordEl.classList.add('wave-keyword-in');
            translationEl.classList.remove('wave-fade-in');
            void translationEl.offsetWidth;
            translationEl.classList.add('wave-fade-in');
        }
        lastLineIndex = index;
    };

    // ---- cover -------------------------------------------------------------
    const applyCover = () => {
        if (disposed) return;
        const s = settings();
        const cover = getProps().coverUrl || null;
        if (s.waveSource === 'cover' && cover) {
            if (coverUrlForColor !== cover) {
                coverUrlForColor = cover;
                coverColor = null;
                void dominantColor(cover).then((color) => {
                    if (disposed || coverUrlForColor !== cover) return;
                    coverColor = color;
                    applyPalette();
                });
            }
        } else {
            coverUrlForColor = null;
            coverColor = null;
        }
        applyPalette();
    };

    const refreshAll = () => {
        resizeCanvas();
        applyCover();
        applyTypography();
        renderText();
    };

    resizeCanvas();
    applyCover();
    applyTypography();
    renderText();
    startAnimation();
    let staticApplied = isStatic();

    // ---- host-driven entry points (replace Folium's ctx subscriptions) -----
    // ctx.onResize: size from the ResizeObserver on our root element.
    const setSize = (w: number, h: number) => {
        if (disposed) return;
        width = Math.max(1, w);
        height = Math.max(1, h);
        refreshAll();
        if (isStatic()) draw(12000);
    };

    // ctx.onChange: song/lines/theme/cover/display props changed -> full refresh.
    const onChange = () => {
        if (disposed) return;
        refreshAll();
    };

    // ctx.onLyricTime: only redraw the text when the active line actually
    // moved. The ripples keep flowing regardless of pause — the surface stays
    // alive, as in the reference.
    const onLineTick = () => {
        if (disposed) return;
        const index = lyricIndex();
        if (index === lastLineIndex) return;
        renderText();
    };

    // staticMode flips between the live stage and a static mode-card preview.
    const setStaticMode = (next: boolean) => {
        if (disposed || next === staticApplied) return;
        staticApplied = next;
        refreshAll();
        if (next) {
            stopAnimation();
            draw(12000);
        } else {
            startAnimation();
        }
    };

    const dispose = () => {
        disposed = true;
        stopAnimation();
    };

    return { setSize, refreshAll: onChange, onLineTick, setStaticMode, dispose };
};

// ---------------------------------------------------------------------------
// React shell: one absolutely-positioned root whose DOM is orchestrated
// imperatively (same structure the mod built inside its mount container).
// ---------------------------------------------------------------------------

const VisualizerWaveLight: React.FC<VisualizerSharedProps> = (props) => {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const propsRef = useRef(props);
    propsRef.current = props;
    const engineRef = useRef<WaveLightEngine | null>(null);

    useEffect(() => {
        const node = hostRef.current;
        if (!node) return undefined;
        const engine = mountWaveLight(node, () => propsRef.current);
        engineRef.current = engine;
        // ctx.onResize -> ResizeObserver on our own container.
        const observer = new ResizeObserver((entries) => {
            const rect = entries[0]?.contentRect;
            if (!rect) return;
            engine.setSize(Math.max(1, rect.width), Math.max(1, rect.height));
        });
        observer.observe(node);
        return () => {
            observer.disconnect();
            engine.dispose();
            if (engineRef.current === engine) engineRef.current = null;
        };
    }, []);

    // ctx.onChange -> snapshot-ish props (lines/song/cover/theme/display).
    useEffect(() => {
        engineRef.current?.refreshAll();
    }, [props.lines, props.songTitle, props.coverUrl, props.theme, props.lyricColors, props.showText, props.lyricsFontScale]);

    // ctx.onLyricTime -> the active line index moved.
    useEffect(() => {
        engineRef.current?.onLineTick();
    }, [props.currentLineIndex, props.lines]);

    // staticMode toggles between the live stage and a frozen preview.
    useEffect(() => {
        engineRef.current?.setStaticMode(props.staticMode === true);
    }, [props.staticMode]);

    return <div ref={hostRef} style={{ position: 'absolute', inset: 0, overflow: 'hidden' }} />;
};

export default VisualizerWaveLight;
