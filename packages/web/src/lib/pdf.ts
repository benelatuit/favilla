import type { PDFDocumentProxy } from 'unpdf/pdfjs';

type Engine = { pdfjs: typeof import('unpdf/pdfjs'); port: Worker | null };
let engine: Promise<Engine> | null = null;

/**
 * The PDF engine, loaded the first time a PDF is opened and kept: its drawing half on the page, its reading half
 * (parsing, fonts, what to draw) in a worker, so that a long PDF does not hold the page. Where no worker starts, both
 * halves run on the page.
 */
function load(): Promise<Engine> {
  engine ??= import('unpdf/pdfjs').then(async (pdfjs) => {
    const port = await new Promise<Worker | null>((done) => {
      let worker: Worker;
      try {
        worker = new Worker(new URL('./pdf.worker.ts', import.meta.url), { type: 'module', name: 'pdf' });
      } catch {
        return done(null);
      }
      // Its first word says it is ready; an error first, that it never will be.
      worker.addEventListener('message', () => done(worker), { once: true });
      worker.addEventListener(
        'error',
        () => {
          worker.terminate();
          done(null);
        },
        { once: true },
      );
    });
    return { pdfjs, port };
  });
  return engine;
}

export type PdfError = 'locked' | 'unsupported' | 'failed';

/** What went wrong reading a PDF, as the view says it. */
export function pdfError(e: unknown): PdfError {
  const name = (e as { name?: string } | null)?.name ?? '';
  return name === 'PasswordException' ? 'locked' : name === 'InvalidPDFException' ? 'unsupported' : 'failed';
}

/** A PDF read from its bytes, and how to let it go: its pages are drawn with page.render on a canvas. */
export async function openPdf(data: Uint8Array): Promise<{ pdf: PDFDocumentProxy; close: () => void }> {
  const { pdfjs, port } = await load();
  const task = pdfjs.getDocument({
    data,
    // One worker for every PDF, made from its port once and never closed with a document.
    ...(port ? { worker: pdfjs.PDFWorker.create({ port }) } : {}),
  });
  const pdf = await task.promise;
  return { pdf, close: () => void task.destroy().catch(() => {}) };
}
