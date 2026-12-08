import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  X,
  Download,
  ExternalLink,
  ZoomIn,
  ZoomOut,
  FileText,
  Loader2,
  AlertTriangle,
} from 'lucide-react';
import {
  NFSE_PDF_PREVIEW_EVENT,
  NfsePdfPreviewEventDetail,
  triggerNfsePdfDownload,
  openNfsePdfExternally,
} from '../lib/nfseApi';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfPageCanvasProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  containerWidth: number;
  zoom: number;
}

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = ({
  pdfDoc,
  pageNumber,
  containerWidth,
  zoom,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const targetCssWidth = Math.max(260, Math.min(containerWidth - 24, 860)) * zoom;
        const cssScale = targetCssWidth / baseViewport.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        const renderViewport = page.getViewport({ scale: cssScale * dpr });

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel();
          } catch {}
        }

        canvas.width = Math.floor(renderViewport.width);
        canvas.height = Math.floor(renderViewport.height);
        canvas.style.width = `${Math.floor(baseViewport.width * cssScale)}px`;
        canvas.style.height = `${Math.floor(baseViewport.height * cssScale)}px`;

        const task = page.render({
          canvasContext: ctx,
          viewport: renderViewport,
          canvas,
        });
        renderTaskRef.current = task;
        await task.promise;
      } catch (err: any) {
        if (err?.name !== 'RenderingCancelledException') {
          console.error(`[NfsePdfViewer] Erro ao renderizar página ${pageNumber}:`, err);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {}
      }
    };
  }, [pdfDoc, pageNumber, containerWidth, zoom]);

  return (
    <div className="bg-white shadow-xl rounded-md overflow-hidden border border-slate-300/80 mx-auto">
      <canvas ref={canvasRef} className="block" />
    </div>
  );
};

export const NfsePdfViewerHost: React.FC = () => {
  const [active, setActive] = useState<NfsePdfPreviewEventDetail | null>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [rendering, setRendering] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [downloading, setDownloading] = useState(false);
  const [openingExternal, setOpeningExternal] = useState(false);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 800
  );
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const handleClose = useCallback(() => {
    setActive(null);
    setErrorMsg(null);
    setZoom(1);
    setPageCount(0);
    setPdfDoc((prev) => {
      if (prev) {
        prev.cleanup().catch(() => {});
      }
      return null;
    });
  }, []);

  useEffect(() => {
    const onOpen = (evt: Event) => {
      const custom = evt as CustomEvent<NfsePdfPreviewEventDetail>;
      if (!custom.detail?.pdfBytes) return;
      setZoom(1);
      setErrorMsg(null);
      setActive(custom.detail);
    };

    window.addEventListener(NFSE_PDF_PREVIEW_EVENT, onOpen);
    return () => window.removeEventListener(NFSE_PDF_PREVIEW_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, handleClose]);

  useEffect(() => {
    if (!active) return;
    const updateWidth = () => {
      const w = scrollContainerRef.current?.clientWidth || window.innerWidth;
      setContainerWidth(w);
    };
    updateWidth();
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, [active]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setRendering(true);
    setErrorMsg(null);
    setPageCount(0);

    const loadingTask = pdfjsLib.getDocument({ data: active.pdfBytes.slice(0) });
    loadingTask.promise
      .then((doc) => {
        if (cancelled) {
          doc.cleanup().catch(() => {});
          return;
        }
        setPdfDoc((prev) => {
          if (prev) prev.cleanup().catch(() => {});
          return doc;
        });
        setPageCount(doc.numPages);
      })
      .catch((err) => {
        if (!cancelled) {
          console.error('[NfsePdfViewer] Falha ao abrir PDF:', err);
          setErrorMsg('Não foi possível exibir o PDF aqui. Use o botão "Baixar PDF" ou "Abrir fora" acima.');
        }
      })
      .finally(() => {
        if (!cancelled) setRendering(false);
      });

    return () => {
      cancelled = true;
      loadingTask.destroy().catch(() => {});
    };
  }, [active]);

  if (!active) return null;

  const handleDownloadClick = async () => {
    setDownloading(true);
    try {
      await triggerNfsePdfDownload(active.invoice);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Não foi possível iniciar o download do PDF.');
    } finally {
      setDownloading(false);
    }
  };

  const handleOpenExternalClick = async () => {
    setOpeningExternal(true);
    try {
      await openNfsePdfExternally(active.invoice, false);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Não foi possível abrir o PDF externamente.');
    } finally {
      setOpeningExternal(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex flex-col bg-slate-950/90 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={`Visualizar DANFSe ${active.invoice.numeroNfse}`}
    >
      {/* Barra superior fixa */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 sm:px-5 py-2.5 bg-slate-900 border-b border-slate-800 text-white">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-purple-600/20 border border-purple-500/30 text-purple-300 flex items-center justify-center shrink-0">
            <FileText size={16} />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-white truncate">
              DANFSe · NFS-e nº {active.invoice.numeroNfse}
            </h2>
            <p className="text-[11px] text-slate-400 truncate">
              {active.invoice.pdfFileName || `NFSe_${active.invoice.numeroNfse}.pdf`}
              {pageCount > 0 ? ` • ${pageCount} ${pageCount === 1 ? 'página' : 'páginas'}` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          {/* Controles de zoom */}
          <div className="hidden sm:flex items-center bg-slate-800 rounded-lg border border-slate-700 p-0.5">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.15).toFixed(2))))}
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-700 rounded-md transition-colors cursor-pointer"
              title="Diminuir zoom"
              aria-label="Diminuir zoom"
            >
              <ZoomOut size={15} />
            </button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              className="px-2 text-xs font-semibold text-slate-200 hover:text-white tabular-nums cursor-pointer"
              title="Restaurar 100%"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-700 rounded-md transition-colors cursor-pointer"
              title="Aumentar zoom"
              aria-label="Aumentar zoom"
            >
              <ZoomIn size={15} />
            </button>
          </div>

          <button
            type="button"
            onClick={handleDownloadClick}
            disabled={downloading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-xs font-semibold transition-colors cursor-pointer"
            title="Baixar PDF no aparelho"
          >
            {downloading ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
            <span>Baixar PDF</span>
          </button>

          <button
            type="button"
            onClick={handleOpenExternalClick}
            disabled={openingExternal}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-60 border border-slate-700 text-slate-200 text-xs font-semibold transition-colors cursor-pointer"
            title="Abrir no navegador / leitor externo"
          >
            {openingExternal ? <Loader2 size={14} className="animate-spin" /> : <ExternalLink size={14} />}
            <span className="hidden md:inline">Abrir fora</span>
          </button>

          <button
            type="button"
            onClick={handleClose}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-red-600/80 border border-slate-700 text-slate-200 hover:text-white transition-colors cursor-pointer"
            title="Fechar visualizador"
            aria-label="Fechar visualizador"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* Área de rolagem das páginas */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-auto p-3 sm:p-5 space-y-4 bg-slate-900/60"
      >
        {rendering && (
          <div className="flex flex-col items-center justify-center py-20 text-slate-200 gap-3">
            <Loader2 size={28} className="animate-spin text-purple-400" />
            <p className="text-sm font-medium">Renderizando DANFSe...</p>
          </div>
        )}

        {errorMsg && (
          <div className="max-w-md mx-auto mt-10 bg-amber-950/70 border border-amber-700/60 rounded-xl p-5 text-center text-amber-100 space-y-3">
            <AlertTriangle size={26} className="mx-auto text-amber-400" />
            <p className="text-sm font-medium">{errorMsg}</p>
            <div className="flex items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={handleDownloadClick}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold cursor-pointer"
              >
                <Download size={14} />
                Baixar PDF
              </button>
              <button
                type="button"
                onClick={handleOpenExternalClick}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold cursor-pointer"
              >
                <ExternalLink size={14} />
                Abrir no navegador
              </button>
            </div>
          </div>
        )}

        {!rendering && pdfDoc && pageCount > 0 && (
          <div className="flex flex-col items-center gap-4 pb-8">
            {Array.from({ length: pageCount }, (_, i) => (
              <PdfPageCanvas
                key={`pdf-page-${i + 1}`}
                pdfDoc={pdfDoc}
                pageNumber={i + 1}
                containerWidth={containerWidth}
                zoom={zoom}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default NfsePdfViewerHost;
