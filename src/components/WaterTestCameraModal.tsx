import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Camera,
  X,
  RefreshCw,
  Zap,
  ZapOff,
  Image as ImageIcon,
  AlertCircle,
  Loader2,
  Droplets,
} from 'lucide-react';
import { getApiUrl } from '../lib/apiConfig';
import { getAuthHeaders } from '../lib/authFetch';

export interface WaterTestScanOutcome {
  detected: boolean;
  parameters: {
    cloro: string;
    ph: string;
    alcalinidade: string;
    acidoCianurico: string;
  };
  kitType: 'comparador_gotas' | 'fita_teste' | 'medidor_digital' | 'desconhecido';
  confidence: 'alta' | 'media' | 'baixa';
  notes: string;
  previewDataUrl: string;
}

interface WaterTestCameraModalProps {
  isOpen: boolean;
  poolLabel?: string;
  chlorineFree?: boolean;
  onClose: () => void;
  onDetected: (result: WaterTestScanOutcome) => void;
}

const MAX_DIMENSION = 1280;
const JPEG_QUALITY = 0.86;

async function fileToCompressedJpeg(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        let { naturalWidth: w, naturalHeight: h } = img;
        if (!w || !h) {
          URL.revokeObjectURL(objectUrl);
          reject(new Error('Imagem inválida.'));
          return;
        }
        const scale = Math.min(1, MAX_DIMENSION / Math.max(w, h));
        const targetW = Math.max(1, Math.round(w * scale));
        const targetH = Math.max(1, Math.round(h * scale));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(objectUrl);
          reject(new Error('Não foi possível processar a foto.'));
          return;
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
        URL.revokeObjectURL(objectUrl);
        resolve(dataUrl);
      } catch (err) {
        URL.revokeObjectURL(objectUrl);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Não foi possível ler o arquivo da foto.'));
    };
    img.src = objectUrl;
  });
}

export default function WaterTestCameraModal({
  isOpen,
  poolLabel,
  chlorineFree = false,
  onClose,
  onDetected,
}: WaterTestCameraModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const nativeCameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);

  const [cameraState, setCameraState] = useState<'starting' | 'ready' | 'fallback'>('starting');
  const [cameraError, setCameraError] = useState<string>('');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);

  const [capturedPreview, setCapturedPreview] = useState<string>('');
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisFeedback, setAnalysisFeedback] = useState<string>('');

  const stopCamera = useCallback(() => {
    const stream = streamRef.current;
    if (stream) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // ignore
        }
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setTorchSupported(false);
    setTorchEnabled(false);
  }, []);

  const startCamera = useCallback(async () => {
    stopCamera();
    setCameraError('');
    setAnalysisFeedback('');
    setCapturedPreview('');
    setCameraState('starting');

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setCameraState('fallback');
      setCameraError('Câmera ao vivo indisponível neste navegador. Use o botão abaixo para abrir a câmera do aparelho.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 960 },
        },
        audio: false,
      });

      streamRef.current = stream;

      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack && typeof videoTrack.getCapabilities === 'function') {
        try {
          const caps = videoTrack.getCapabilities() as MediaTrackCapabilities & { torch?: boolean };
          setTorchSupported(Boolean(caps?.torch));
        } catch {
          setTorchSupported(false);
        }
      }

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => undefined);
      }

      setCameraState('ready');
    } catch (err: any) {
      console.warn('[WaterTestCamera] Fallback para câmera nativa:', err?.name || err?.message);
      setCameraState('fallback');
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        setCameraError('Permissão de câmera ao vivo negada. Você ainda pode abrir a câmera nativa do celular ou enviar uma foto.');
      } else {
        setCameraError('Não foi possível abrir a câmera ao vivo. Use a câmera nativa do celular abaixo.');
      }
    }
  }, [stopCamera]);

  useEffect(() => {
    if (!isOpen) {
      stopCamera();
      setCapturedPreview('');
      setAnalyzing(false);
      setAnalysisFeedback('');
      setCameraError('');
      return;
    }

    startCamera();
    return () => {
      stopCamera();
    };
  }, [isOpen, startCamera, stopCamera]);

  const toggleTorch = async () => {
    const stream = streamRef.current;
    const track = stream?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const nextState = !torchEnabled;
    try {
      await track.applyConstraints({
        advanced: [{ torch: nextState } as MediaTrackConstraintSet],
      });
      setTorchEnabled(nextState);
    } catch {
      setTorchSupported(false);
    }
  };

  const analyzePhoto = async (dataUrl: string) => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setCapturedPreview(dataUrl);
      setAnalysisFeedback('Sem conexão com a internet no momento. A leitura automática pela câmera precisa de sinal; feche para preencher manualmente.');
      return;
    }

    stopCamera();
    setCapturedPreview(dataUrl);
    setAnalyzing(true);
    setAnalysisFeedback('');

    try {
      const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
      const response = await fetch(getApiUrl('/api/visits/analyze-water-test'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          imageBase64: dataUrl,
          mimeType: 'image/jpeg',
          chlorineFree,
        }),
      });

      const payload = await response.json().catch(() => null);

      if (!response.ok || !payload?.success) {
        setAnalysisFeedback(
          payload?.error || 'Não foi possível ler o estojo de teste. Tente outra foto ou preencha manualmente.'
        );
        return;
      }

      if (!payload.detected) {
        setAnalysisFeedback(
          payload.notes ||
            'Não conseguimos identificar os valores no estojo. Fotografe de frente contra um fundo claro ou preencha manualmente.'
        );
        return;
      }

      onDetected({
        detected: true,
        parameters: {
          cloro: payload.parameters?.cloro || '',
          ph: payload.parameters?.ph || '',
          alcalinidade: payload.parameters?.alcalinidade || '',
          acidoCianurico: payload.parameters?.acidoCianurico || '',
        },
        kitType: payload.kitType || 'desconhecido',
        confidence: payload.confidence || 'media',
        notes: payload.notes || '',
        previewDataUrl: dataUrl,
      });
    } catch (err: any) {
      setAnalysisFeedback(
        err?.message || 'Erro de conexão ao analisar a foto. Você pode tentar novamente ou preencher manualmente.'
      );
    } finally {
      setAnalyzing(false);
    }
  };

  const handleCaptureFrame = async () => {
    const video = videoRef.current;
    if (!video || video.readyState < 2) return;

    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    const scale = Math.min(1, MAX_DIMENSION / Math.max(vw, vh));
    const targetW = Math.max(1, Math.round(vw * scale));
    const targetH = Math.max(1, Math.round(vh * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(video, 0, 0, targetW, targetH);
    const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    await analyzePhoto(dataUrl);
  };

  const handleFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const compressed = await fileToCompressedJpeg(file);
      await analyzePhoto(compressed);
    } catch (err: any) {
      setAnalysisFeedback(err?.message || 'Não foi possível carregar a foto selecionada.');
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[120] bg-black/90 backdrop-blur-xs flex flex-col justify-between"
      role="dialog"
      aria-modal="true"
      aria-label="Leitura do estojo de teste de água pela câmera"
    >
      {/* Inputs ocultos para câmera nativa / galeria */}
      <input
        ref={nativeCameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={handleFilePicked}
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleFilePicked}
      />

      {/* Cabeçalho */}
      <div className="flex items-center justify-between px-4 py-3.5 bg-gradient-to-b from-black/80 to-transparent text-white shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-[#6B21A8] flex items-center justify-center shrink-0 shadow-sm">
            <Droplets size={18} className="text-white" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-bold leading-tight truncate">
              Ler Estojo de Teste
            </h3>
            <p className="text-[11px] text-white/75 truncate">
              {poolLabel ? `${poolLabel} · ` : ''}Cloro, pH, Alcalinidade e Cianúrico
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {cameraState === 'ready' && !capturedPreview && torchSupported && (
            <button
              type="button"
              onClick={toggleTorch}
              className={`p-2 rounded-xl border transition-colors cursor-pointer ${
                torchEnabled
                  ? 'bg-amber-400 text-black border-amber-300'
                  : 'bg-white/10 text-white border-white/20 hover:bg-white/20'
              }`}
              title={torchEnabled ? 'Desligar lanterna' : 'Ligar lanterna'}
            >
              {torchEnabled ? <Zap size={18} /> : <ZapOff size={18} />}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white border border-white/15 transition-colors cursor-pointer"
            title="Fechar e preencher manualmente"
          >
            <X size={18} />
          </button>
        </div>
      </div>

      {/* Área central: Câmera ao vivo OU Foto capturada OU Fallback */}
      <div className="flex-1 relative flex items-center justify-center overflow-hidden px-3">
        {capturedPreview ? (
          <div className="relative w-full max-w-md flex flex-col items-center">
            <div className="relative w-full rounded-2xl overflow-hidden border border-white/20 bg-black shadow-2xl">
              <img
                src={capturedPreview}
                alt="Foto capturada do estojo de teste"
                className="w-full max-h-[58vh] object-contain mx-auto"
              />
              {analyzing && (
                <div className="absolute inset-0 bg-black/65 backdrop-blur-[2px] flex flex-col items-center justify-center gap-3 p-6 text-center">
                  <div className="w-12 h-12 rounded-2xl bg-[#6B21A8] flex items-center justify-center shadow-lg">
                    <Loader2 size={24} className="text-white animate-spin" />
                  </div>
                  <div>
                    <p className="text-white font-bold text-sm">Lendo cores do estojo...</p>
                    <p className="text-white/75 text-xs mt-1">
                      Comparando reagentes e escalas de referência
                    </p>
                  </div>
                </div>
              )}
            </div>

            {!analyzing && analysisFeedback && (
              <div className="mt-4 w-full rounded-2xl bg-amber-950/90 border border-amber-400/40 p-4 text-amber-100 space-y-3">
                <div className="flex items-start gap-2.5 text-xs leading-relaxed">
                  <AlertCircle size={17} className="text-amber-300 shrink-0 mt-0.5" />
                  <span>{analysisFeedback}</span>
                </div>
                <div className="grid grid-cols-2 gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={startCamera}
                    className="py-2.5 px-3 rounded-xl bg-[#6B21A8] hover:bg-[#581C87] text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <RefreshCw size={14} />
                    Tirar outra foto
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="py-2.5 px-3 rounded-xl bg-white/15 hover:bg-white/25 text-white text-xs font-semibold cursor-pointer transition-colors"
                  >
                    Preencher manual
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : cameraState === 'fallback' ? (
          <div className="w-full max-w-sm rounded-2xl bg-[#1A1626] border border-white/15 p-6 text-center text-white space-y-4 shadow-2xl">
            <div className="w-14 h-14 rounded-2xl bg-[#6B21A8]/30 border border-[#A855F7]/40 mx-auto flex items-center justify-center">
              <Camera size={28} className="text-[#D8B4FE]" />
            </div>
            <div className="space-y-1.5">
              <h4 className="text-base font-bold">Fotografar Estojo de Teste</h4>
              <p className="text-xs text-white/75 leading-relaxed">
                {cameraError ||
                  'Segure o estojo comparador ou a fita contra um fundo claro e tire uma foto nítida.'}
              </p>
            </div>
            <div className="space-y-2.5 pt-1">
              <button
                type="button"
                onClick={() => nativeCameraInputRef.current?.click()}
                className="w-full py-3 px-4 rounded-xl bg-[#6B21A8] hover:bg-[#581C87] text-white text-sm font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors"
              >
                <Camera size={17} />
                Abrir Câmera do Celular
              </button>
              <button
                type="button"
                onClick={() => galleryInputRef.current?.click()}
                className="w-full py-2.5 px-4 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer transition-colors"
              >
                <ImageIcon size={15} />
                Escolher Foto da Galeria
              </button>
              <button
                type="button"
                onClick={onClose}
                className="w-full py-2 text-xs text-white/70 hover:text-white cursor-pointer"
              >
                Cancelar e preencher manualmente
              </button>
            </div>
          </div>
        ) : (
          <div className="relative w-full max-w-lg aspect-[3/4] sm:aspect-[4/3] max-h-[68vh] rounded-2xl overflow-hidden bg-black border border-white/15 shadow-2xl">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className="w-full h-full object-cover"
            />

            {cameraState === 'starting' && (
              <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center gap-2.5 text-white">
                <Loader2 size={28} className="animate-spin text-[#C084FC]" />
                <span className="text-xs font-medium text-white/80">Abrindo câmera...</span>
              </div>
            )}

            {/* Guia de enquadramento para o estojo */}
            {cameraState === 'ready' && (
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center p-6">
                <div className="w-full max-w-[300px] aspect-[4/3] relative rounded-2xl border-2 border-dashed border-white/70 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]">
                  <span className="absolute -top-0.5 -left-0.5 w-6 h-6 border-t-4 border-l-4 border-[#C084FC] rounded-tl-xl" />
                  <span className="absolute -top-0.5 -right-0.5 w-6 h-6 border-t-4 border-r-4 border-[#C084FC] rounded-tr-xl" />
                  <span className="absolute -bottom-0.5 -left-0.5 w-6 h-6 border-b-4 border-l-4 border-[#C084FC] rounded-bl-xl" />
                  <span className="absolute -bottom-0.5 -right-0.5 w-6 h-6 border-b-4 border-r-4 border-[#C084FC] rounded-br-xl" />
                </div>
                <div className="mt-4 bg-black/70 backdrop-blur-xs text-white text-[11px] font-medium px-3.5 py-1.5 rounded-full text-center max-w-xs border border-white/15">
                  Enquadre o estojo ou fita com a escala de cores contra um fundo claro
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Barra inferior de captura */}
      {!capturedPreview && cameraState !== 'fallback' && (
        <div className="px-4 py-5 bg-gradient-to-t from-black/90 to-transparent shrink-0">
          <div className="max-w-md mx-auto flex items-center justify-between gap-4">
            <button
              type="button"
              onClick={() => galleryInputRef.current?.click()}
              className="flex flex-col items-center gap-1 text-white/80 hover:text-white text-[11px] font-medium w-20 cursor-pointer"
            >
              <div className="w-11 h-11 rounded-full bg-white/15 border border-white/20 flex items-center justify-center">
                <ImageIcon size={18} />
              </div>
              <span>Galeria</span>
            </button>

            <button
              type="button"
              disabled={cameraState !== 'ready'}
              onClick={handleCaptureFrame}
              className="w-18 h-18 rounded-full bg-white p-1.5 shadow-xl active:scale-95 transition-transform disabled:opacity-40 cursor-pointer"
              aria-label="Fotografar estojo e preencher parâmetros"
            >
              <span className="w-full h-full rounded-full bg-[#6B21A8] hover:bg-[#581C87] flex items-center justify-center text-white transition-colors">
                <Camera size={26} />
              </span>
            </button>

            <button
              type="button"
              onClick={() => nativeCameraInputRef.current?.click()}
              className="flex flex-col items-center gap-1 text-white/80 hover:text-white text-[11px] font-medium w-20 cursor-pointer"
            >
              <div className="w-11 h-11 rounded-full bg-white/15 border border-white/20 flex items-center justify-center">
                <Camera size={18} />
              </div>
              <span>Câmera nat.</span>
            </button>
          </div>
          <p className="text-center text-[11px] text-white/60 mt-3">
            Opcional · Você poderá revisar ou editar os valores manualmente após a leitura
          </p>
        </div>
      )}
    </div>
  );
}
