/**
 * The PDF engine's reading half, in a worker of its own. The bundle holds both halves; loaded where there is no
 * window, its worker half starts by itself and answers the page's half through this worker's port (pdf.ts).
 */
import * as engine from 'unpdf/pdfjs';

// The package says its modules have no side effects, so a bundle keeps one only for a name that is used: a bare
// import of it left this worker empty, and a PDF waited for a worker that never answered. The engine is kept on the
// worker's global, as pdf.js's own worker file keeps its half there (globalThis.pdfjsWorker).
(globalThis as { pdfjs?: unknown }).pdfjs = engine;
