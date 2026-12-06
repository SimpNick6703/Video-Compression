import { initExplorer } from './explorer/explorer.ts';
import { initCompressor } from './ui/compressor.ts';

document.addEventListener('DOMContentLoaded', () => {
    initExplorer();
    initCompressor();
});
