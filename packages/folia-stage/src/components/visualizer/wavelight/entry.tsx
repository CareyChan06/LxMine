import React from 'react';
import { defineVisualizer } from '../definition';

const VisualizerWaveLight = React.lazy(() => import('./VisualizerWaveLight'));

// src/components/visualizer/wavelight/entry.tsx
// Registers the built-in 动感波光 lyric animation mode, ported from the Folia
// third-party mod "wave-light" © 2026 pomepii (MIT). The original mod ordered
// itself at 431 in the full Folia catalogue; among the shipped built-ins it
// takes the slot right after `still` (130). Like the mod, it paints the whole
// page itself (background wash + ripple canvas + text layers) and needs no
// tuning panel (tuningKind 'none'; the mod's sliders are frozen at defaults).
export default defineVisualizer({
    mode: 'wavelight',
    order: 140,
    labelKey: 'ui.visualizerWaveLight',
    labelFallback: '动感波光',
    previewSeed: 'wavelight',
    previewStartOffset: 0,
    tuningKind: 'none',
    render: props => <VisualizerWaveLight {...props} />,
});
