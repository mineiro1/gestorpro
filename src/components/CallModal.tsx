import React, { useState, useEffect, useRef } from 'react';
import { Mic, MicOff, Volume2, VolumeX, PhoneOff, User, PhoneCall, Check } from 'lucide-react';
import { ActiveCall } from '../contexts/CallContext';
import { createVolumeMeterWorklet } from '../lib/audioWorklet';
import { getApiUrl } from '../lib/apiConfig';
import { getAuthHeaders } from '../lib/authFetch';

interface CallModalProps {
  call: ActiveCall;
  onClose: (duration?: number, recordingUrl?: string, resolvedClientName?: string) => void;
}

const ANSWERED_STATES = new Set([
  'accept',
  'accepted',
  'in-progress',
  'in_progress',
  'connected',
  'active',
  'answered',
  'talking',
  'established',
  'ongoing',
]);

const ENDED_STATES = new Set([
  'rejected',
  'terminate',
  'terminated',
  'ended',
  'declined',
  'busy',
  'missed',
  'failed',
  'disconnected',
  'cancelled',
  'canceled',
]);

function pickSupportedRecorderMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg',
    'audio/mp4',
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {}
  }
  return '';
}

function getExtensionFromMime(mimeType: string): string {
  const base = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (base.includes('mp4') || base.includes('aac') || base.includes('m4a')) return 'mp4';
  if (base.includes('ogg')) return 'ogg';
  if (base.includes('mpeg') || base.includes('mp3')) return 'mp3';
  return 'webm';
}

function sanitizeFileSegment(raw: string, fallback: string): string {
  const cleaned = (raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

export default function CallModal({ call, onClose }: CallModalProps) {
  const [callStatus, setCallStatus] = useState<'dialing' | 'ringing' | 'connected' | 'ended'>('dialing');
  const [isMuted, setIsMuted] = useState(false);
  const [isSpeakerOn, setIsSpeakerOn] = useState(true);
  const [duration, setDuration] = useState(0);
  const [localVolume, setLocalVolume] = useState(0);
  const [remoteVolume, setRemoteVolume] = useState(0);
  const [isRecordingActive, setIsRecordingActive] = useState(false);

  const callRef = useRef<ActiveCall>(call);
  const callStatusRef = useRef<'dialing' | 'ringing' | 'connected' | 'ended'>('dialing');
  const durationRef = useRef<number>(0);
  const isSpeakerOnRef = useRef<boolean>(true);
  const isEndingRef = useRef<boolean>(false);
  const timerRef = useRef<any>(null);
  const statusPollRef = useRef<any>(null);
  const statsPollRef = useRef<any>(null);
  const consecutiveVoiceSamplesRef = useRef<number>(0);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const ringOscRef = useRef<any>(null);
  const ringAudioCtxRef = useRef<AudioContext | null>(null);
  const workletAudioCtxRef = useRef<AudioContext | null>(null);
  const localWorkletDisconnectRef = useRef<(() => void) | null>(null);
  const remoteWorkletDisconnectRef = useRef<(() => void) | null>(null);

  // Dual-Channel Call Audio Recording Mixer
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const mixAudioCtxRef = useRef<AudioContext | null>(null);
  const mixDestNodeRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const localSourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const remoteSourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const localGainNodeRef = useRef<GainNode | null>(null);
  const remoteGainNodeRef = useRef<GainNode | null>(null);
  const keepAliveOscRef = useRef<OscillatorNode | null>(null);
  const keepAliveGainRef = useRef<GainNode | null>(null);
  const handleEndCallRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    callRef.current = call;
  }, [call]);

  useEffect(() => {
    callStatusRef.current = callStatus;
  }, [callStatus]);

  useEffect(() => {
    durationRef.current = duration;
  }, [duration]);

  // Inicializa ou retoma o AudioContext do mixer (deve ser chamado ainda dentro do gesto do usuário ou logo no mount)
  const ensureMixContext = async (): Promise<{
    actx: AudioContext;
    dest: MediaStreamAudioDestinationNode;
  } | null> => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return null;

      let actx = mixAudioCtxRef.current;
      if (!actx || actx.state === 'closed') {
        actx = new AudioCtx();
        mixAudioCtxRef.current = actx;
        mixDestNodeRef.current = null;
        localSourceNodeRef.current = null;
        remoteSourceNodeRef.current = null;
        localGainNodeRef.current = null;
        remoteGainNodeRef.current = null;
        keepAliveOscRef.current = null;
        keepAliveGainRef.current = null;
      }

      if (actx.state === 'suspended') {
        try {
          await actx.resume();
        } catch {}
      }

      let dest = mixDestNodeRef.current;
      if (!dest) {
        dest = actx.createMediaStreamDestination();
        mixDestNodeRef.current = dest;

        // Oscilador inaudível (gain = 0.00001) para manter o clock de frames PCM contínuo no MediaRecorder
        try {
          const osc = actx.createOscillator();
          const gain = actx.createGain();
          osc.frequency.value = 20;
          gain.gain.value = 0.00001;
          osc.connect(gain);
          gain.connect(dest);
          osc.start();
          keepAliveOscRef.current = osc;
          keepAliveGainRef.current = gain;
        } catch {}
      }

      return { actx, dest };
    } catch (e) {
      console.warn('[VoIP Recording] Erro ao inicializar AudioContext do mixer:', e);
      return null;
    }
  };

  const attachLocalToMixer = async (micStream: MediaStream) => {
    if (!micStream || micStream.getAudioTracks().length === 0) return;
    const ctxBundle = await ensureMixContext();
    if (!ctxBundle) return;
    const { actx, dest } = ctxBundle;

    if (localSourceNodeRef.current) return;
    try {
      const source = actx.createMediaStreamSource(micStream);
      const gain = actx.createGain();
      gain.gain.value = 1.15;
      source.connect(gain);
      gain.connect(dest);
      localSourceNodeRef.current = source;
      localGainNodeRef.current = gain;
    } catch (e) {
      console.warn('[VoIP Recording] Falha ao conectar microfone local ao mixer:', e);
    }
  };

  const attachRemoteToMixer = async (rStream: MediaStream) => {
    if (!rStream || rStream.getAudioTracks().length === 0) return;
    const ctxBundle = await ensureMixContext();
    if (!ctxBundle) return;
    const { actx, dest } = ctxBundle;

    if (remoteSourceNodeRef.current) {
      try { remoteSourceNodeRef.current.disconnect(); } catch {}
      remoteSourceNodeRef.current = null;
    }
    if (remoteGainNodeRef.current) {
      try { remoteGainNodeRef.current.disconnect(); } catch {}
      remoteGainNodeRef.current = null;
    }

    try {
      const source = actx.createMediaStreamSource(rStream);
      const gain = actx.createGain();
      gain.gain.value = 1.2;
      source.connect(gain);
      gain.connect(dest);
      remoteSourceNodeRef.current = source;
      remoteGainNodeRef.current = gain;
    } catch (e) {
      console.warn('[VoIP Recording] Falha ao conectar áudio remoto ao mixer:', e);
    }
  };

  // Start dual-channel recording mixer - disparado quando o cliente atende (com garantia de áudio ativo)
  const startRecordingMixer = async (micStream?: MediaStream | null, rStream?: MediaStream | null) => {
    try {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') return;
      if (typeof MediaRecorder === 'undefined') return;

      const ctxBundle = await ensureMixContext();

      if (micStream) {
        await attachLocalToMixer(micStream);
      }
      if (rStream) {
        await attachRemoteToMixer(rStream);
      }

      // Escolhe a stream misturada (local + remoto) se o AudioContext estiver rodando;
      // caso contrário (política restrita de autoplay), faz fallback direto para o microfone
      // para nunca gravar um arquivo 100% mudo.
      let targetStream: MediaStream | null = null;
      if (ctxBundle && ctxBundle.actx.state === 'running' && ctxBundle.dest.stream.getAudioTracks().length > 0) {
        targetStream = ctxBundle.dest.stream;
      } else if (micStream && micStream.getAudioTracks().length > 0) {
        console.warn('[VoIP Recording] AudioContext suspenso; usando fallback direto da faixa de microfone.');
        targetStream = micStream;
      } else if (ctxBundle && ctxBundle.dest.stream.getAudioTracks().length > 0) {
        targetStream = ctxBundle.dest.stream;
      }

      if (!targetStream) return;

      recordedChunksRef.current = [];
      const mimeType = pickSupportedRecorderMime();
      const options: MediaRecorderOptions = {};
      if (mimeType) options.mimeType = mimeType;
      options.audioBitsPerSecond = 64000;

      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(targetStream, options);
      } catch {
        recorder = mimeType ? new MediaRecorder(targetStream, { mimeType }) : new MediaRecorder(targetStream);
      }

      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          recordedChunksRef.current.push(e.data);
        }
      };

      recorder.onerror = (ev) => {
        console.warn('[VoIP Recording] Erro durante gravação MediaRecorder:', ev);
      };

      recorder.start(1000);
      setIsRecordingActive(true);
      console.log(
        '[VoIP Recording] Gravação iniciada:',
        recorder.mimeType || mimeType || 'default',
        '| ctxState:',
        ctxBundle?.actx.state || 'none',
        '| local:',
        Boolean(localSourceNodeRef.current),
        '| remote:',
        Boolean(remoteSourceNodeRef.current)
      );
    } catch (e) {
      console.warn('[VoIP Recording] Erro ao iniciar gravação:', e);
    }
  };

  // Realistic Telephone Ringback Tone ("Tuuu... Tuuu...")
  const playRingTone = () => {
    try {
      stopRingTone();
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      ringAudioCtxRef.current = ctx;

      const playBurst = () => {
        if (!ctx || ctx.state === 'closed') return;
        try {
          if (ctx.state === 'suspended') ctx.resume().catch(() => {});
          const now = ctx.currentTime;

          const osc1 = ctx.createOscillator();
          const osc2 = ctx.createOscillator();
          const gain = ctx.createGain();

          osc1.type = 'sine';
          osc1.frequency.setValueAtTime(440, now);

          osc2.type = 'sine';
          osc2.frequency.setValueAtTime(480, now);

          gain.gain.setValueAtTime(0.0001, now);
          gain.gain.linearRampToValueAtTime(0.12, now + 0.05);
          gain.gain.setValueAtTime(0.12, now + 1.15);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.25);

          osc1.connect(gain);
          osc2.connect(gain);
          gain.connect(ctx.destination);

          osc1.start(now);
          osc2.start(now);
          osc1.stop(now + 1.25);
          osc2.stop(now + 1.25);
        } catch {}
      };

      playBurst();
      ringOscRef.current = setInterval(playBurst, 3800);
    } catch (e) {
      console.warn('AudioContext ring tone error:', e);
    }
  };

  const stopRingTone = () => {
    if (ringOscRef.current) {
      clearInterval(ringOscRef.current);
      ringOscRef.current = null;
    }
    if (ringAudioCtxRef.current && ringAudioCtxRef.current.state !== 'closed') {
      try {
        ringAudioCtxRef.current.close();
      } catch {}
      ringAudioCtxRef.current = null;
    }
  };

  // Transição oficial: CLIENTE ATENDEU A CHAMADA
  const handleCallAnswered = () => {
    if (callStatusRef.current === 'connected' || callStatusRef.current === 'ended') return;
    console.log('[VoIP] Cliente atendeu a chamada! Iniciando cronômetro e gravador de áudio...');
    stopRingTone();
    setCallStatus('connected');
    callStatusRef.current = 'connected';
    setDuration(0);
    durationRef.current = 0;

    // Garante que o áudio remoto esteja ativo no elemento <audio>
    if (remoteAudioRef.current && remoteStreamRef.current) {
      remoteAudioRef.current.muted = false;
      remoteAudioRef.current.volume = isSpeakerOnRef.current ? 1.0 : 0.3;
      remoteAudioRef.current.play().catch(() => {});
    }

    // Inicia gravação de áudio no momento do atendimento (mesmo se um dos streams ainda estiver chegando)
    void startRecordingMixer(micStreamRef.current, remoteStreamRef.current);
  };

  const cleanupAudio = () => {
    stopRingTone();

    if (statusPollRef.current) {
      clearInterval(statusPollRef.current);
      statusPollRef.current = null;
    }

    if (statsPollRef.current) {
      clearInterval(statsPollRef.current);
      statsPollRef.current = null;
    }

    if (localWorkletDisconnectRef.current) {
      localWorkletDisconnectRef.current();
      localWorkletDisconnectRef.current = null;
    }
    if (remoteWorkletDisconnectRef.current) {
      remoteWorkletDisconnectRef.current();
      remoteWorkletDisconnectRef.current = null;
    }

    if (workletAudioCtxRef.current && workletAudioCtxRef.current.state !== 'closed') {
      try { workletAudioCtxRef.current.close(); } catch {}
      workletAudioCtxRef.current = null;
    }

    if (keepAliveOscRef.current) {
      try { keepAliveOscRef.current.stop(); } catch {}
      try { keepAliveOscRef.current.disconnect(); } catch {}
      keepAliveOscRef.current = null;
    }
    if (keepAliveGainRef.current) {
      try { keepAliveGainRef.current.disconnect(); } catch {}
      keepAliveGainRef.current = null;
    }
    if (localSourceNodeRef.current) {
      try { localSourceNodeRef.current.disconnect(); } catch {}
      localSourceNodeRef.current = null;
    }
    if (localGainNodeRef.current) {
      try { localGainNodeRef.current.disconnect(); } catch {}
      localGainNodeRef.current = null;
    }
    if (remoteSourceNodeRef.current) {
      try { remoteSourceNodeRef.current.disconnect(); } catch {}
      remoteSourceNodeRef.current = null;
    }
    if (remoteGainNodeRef.current) {
      try { remoteGainNodeRef.current.disconnect(); } catch {}
      remoteGainNodeRef.current = null;
    }
    if (mixAudioCtxRef.current && mixAudioCtxRef.current.state !== 'closed') {
      try { mixAudioCtxRef.current.close(); } catch {}
      mixAudioCtxRef.current = null;
    }
    mixDestNodeRef.current = null;
    mediaRecorderRef.current = null;

    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((track) => {
        try { track.stop(); } catch {}
      });
      micStreamRef.current = null;
    }

    if (remoteStreamRef.current) {
      remoteStreamRef.current.getTracks().forEach((track) => {
        try { track.stop(); } catch {}
      });
      remoteStreamRef.current = null;
    }

    if (pcRef.current) {
      try { pcRef.current.close(); } catch {}
      pcRef.current = null;
    }

    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }
  };

  // Pré-aquece o AudioContext do mixer no momento em que o modal abre (ainda dentro do gesto do clique em "Ligar")
  useEffect(() => {
    void ensureMixContext();
  }, []);

  // Motor WebRTC VoIP do AstraCalls com Detecção de Atendimento e Gravação Dual-Channel
  useEffect(() => {
    const sessionId = (call.sessionId && call.sessionId !== '8090cca3add0b8eb3e41efb9eec363e4')
      ? call.sessionId
      : '757dd05190fdb99d166f4e1651fb4963';
    const apiKey = call.astracallsApiKey || '';
    const astracallsUrl = (call.astracallsUrl || 'https://calls.rspiscinas.app.br').trim().replace(/\/$/, '');

    let isCleanedUp = false;

    const initMicrophone = async () => {
      try {
        if (micStreamRef.current) return;
        const micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (isCleanedUp) {
          micStream.getTracks().forEach((t) => t.stop());
          return;
        }
        micStreamRef.current = micStream;

        // Já conecta o microfone no mixer para ficar pronto (ou entrar imediatamente se já estiver gravando)
        await attachLocalToMixer(micStream);

        // Medidor de volume do microfone local
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx) {
          const actx = workletAudioCtxRef.current || new AudioCtx();
          workletAudioCtxRef.current = actx;
          const { disconnect } = await createVolumeMeterWorklet(actx, micStream, (vol) => {
            if (!isCleanedUp) setLocalVolume(vol);
          });
          localWorkletDisconnectRef.current = disconnect;
        }

        // Se a chamada já conectou antes do microfone liberar, garante que o gravador esteja rodando
        if (callStatusRef.current === 'connected' && (!mediaRecorderRef.current || mediaRecorderRef.current.state !== 'recording')) {
          void startRecordingMixer(micStream, remoteStreamRef.current);
        }

        // Se WebRTC já estiver pronto, conecta faixa se ainda não houver sender
        if (pcRef.current && micStream.getAudioTracks().length > 0) {
          const existingSenders = pcRef.current.getSenders();
          const hasAudioSender = existingSenders.some((s) => s.track && s.track.kind === 'audio');
          if (!hasAudioSender) {
            micStream.getAudioTracks().forEach((track) => pcRef.current?.addTrack(track, micStream));
          }
        }
      } catch (err) {
        console.warn('[Call Setup] Erro ao obter microfone:', err);
      }
    };

    initMicrophone();

    const establishWebRTC = async () => {
      if (!call.callId || call.callId.startsWith('call_')) {
        setCallStatus('ringing');
        callStatusRef.current = 'ringing';
        return;
      }

      try {
        if (!micStreamRef.current) {
          await initMicrophone();
        }
        const micStream = micStreamRef.current;
        if (!micStream || isCleanedUp) return;

        const pc = new RTCPeerConnection({ iceServers: [] });
        pcRef.current = pc;

        micStream.getAudioTracks().forEach((track) => pc.addTrack(track, micStream));
        pc.addTransceiver('audio', { direction: 'recvonly' });

        pc.ontrack = async (event) => {
          const rStream = (event.streams && event.streams[0])
            ? event.streams[0]
            : (event.track ? new MediaStream([event.track]) : null);

          if (!rStream) return;

          remoteStreamRef.current = rStream;
          if (remoteAudioRef.current) {
            remoteAudioRef.current.srcObject = rStream;
            // Nunca mutar o elemento <audio> no Chrome, pois isso interrompe a decodificação para o Web Audio mixer
            remoteAudioRef.current.muted = false;
            remoteAudioRef.current.volume = isSpeakerOnRef.current ? 1.0 : 0.3;
            remoteAudioRef.current.play().catch(() => {});
          }

          await attachRemoteToMixer(rStream);

          // Se a chamada já está conectada mas o gravador ainda não iniciou, inicia agora
          if (callStatusRef.current === 'connected' && (!mediaRecorderRef.current || mediaRecorderRef.current.state !== 'recording')) {
            void startRecordingMixer(micStreamRef.current, rStream);
          }

          // Medidor de volume remoto + detecção automática de voz do cliente
          const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
          if (AudioCtx) {
            const actx = workletAudioCtxRef.current || new AudioCtx();
            workletAudioCtxRef.current = actx;
            if (remoteWorkletDisconnectRef.current) {
              remoteWorkletDisconnectRef.current();
              remoteWorkletDisconnectRef.current = null;
            }
            const { disconnect } = await createVolumeMeterWorklet(actx, rStream, (vol) => {
              if (!isCleanedUp) {
                setRemoteVolume(vol);
                if (vol > 0.015) {
                  consecutiveVoiceSamplesRef.current += 1;
                  if (consecutiveVoiceSamplesRef.current >= 2 && callStatusRef.current !== 'connected' && callStatusRef.current !== 'ended') {
                    handleCallAnswered();
                  }
                } else {
                  consecutiveVoiceSamplesRef.current = 0;
                }
              }
            });
            remoteWorkletDisconnectRef.current = disconnect;
          }
        };

        pc.oniceconnectionstatechange = () => {
          if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
            if (callStatusRef.current === 'dialing') {
              setCallStatus('ringing');
              callStatusRef.current = 'ringing';
            }
            // Monitora estatísticas RTP de entrada para detectar áudio do cliente mesmo se o volume estiver baixo
            if (!statsPollRef.current) {
              let rtpAudioDetectedTicks = 0;
              statsPollRef.current = setInterval(async () => {
                if (isCleanedUp || !pcRef.current || callStatusRef.current === 'connected' || callStatusRef.current === 'ended') {
                  if (statsPollRef.current) {
                    clearInterval(statsPollRef.current);
                    statsPollRef.current = null;
                  }
                  return;
                }
                try {
                  const stats = await pcRef.current.getStats();
                  stats.forEach((report: any) => {
                    if (report.type === 'inbound-rtp' && report.kind === 'audio') {
                      const audioLevel = Number(report.audioLevel || 0);
                      const packets = Number(report.packetsReceived || 0);
                      if (audioLevel > 0.008 || (packets > 30 && remoteStreamRef.current)) {
                        rtpAudioDetectedTicks += 1;
                      }
                    }
                  });
                  if (rtpAudioDetectedTicks >= 2 && !isCleanedUp) {
                    handleCallAnswered();
                  }
                } catch {}
              }, 1200);
            }
          } else if (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
            if (!isCleanedUp && callStatusRef.current === 'connected') {
              void handleEndCallRef.current();
            }
          }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        await new Promise<void>((resolve) => {
          if (pc.iceGatheringState === 'complete') {
            resolve();
          } else {
            const checkGather = () => {
              if (pc.iceGatheringState === 'complete') {
                pc.removeEventListener('icegatheringstatechange', checkGather);
                resolve();
              }
            };
            pc.addEventListener('icegatheringstatechange', checkGather);
            setTimeout(resolve, 1500);
          }
        });

        let sdpAnswer: string | null = null;
        try {
          const webrtcHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
          const proxyRes = await fetch(getApiUrl('/api/call/webrtc'), {
            method: 'POST',
            headers: webrtcHeaders,
            body: JSON.stringify({ callId: call.callId, sessionId, sdp_offer: pc.localDescription?.sdp }),
          });
          if (proxyRes.ok) {
            const pData = await proxyRes.json();
            if (pData?.sdp_answer) sdpAnswer = pData.sdp_answer;
          }
        } catch {}

        if (!sdpAnswer) {
          try {
            const res = await fetch(`${astracallsUrl}/api/sessions/${sessionId}/calls/${call.callId}/webrtc`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Api-Key': apiKey,
              },
              body: JSON.stringify({ sdp_offer: pc.localDescription?.sdp }),
            });

            if (res.ok) {
              const data = await res.json();
              if (data?.sdp_answer) sdpAnswer = data.sdp_answer;
            }
          } catch {}
        }

        if (sdpAnswer && !isCleanedUp) {
          await pc.setRemoteDescription({ type: 'answer', sdp: sdpAnswer });
          if (callStatusRef.current === 'dialing') {
            setCallStatus('ringing');
            callStatusRef.current = 'ringing';
            playRingTone();
          }
        }
      } catch (err) {
        console.warn('[WebRTC VoIP connect error]:', err);
      }
    };

    establishWebRTC();

    // Monitora o status da chamada no AstraCalls (tanto para detectar atendimento quanto desligamento remoto)
    const pollCallStatus = async () => {
      if (!call.callId || callStatusRef.current === 'ended') return;

      try {
        const queryUrl = getApiUrl(`/api/call/status?callId=${encodeURIComponent(call.callId)}&sessionId=${encodeURIComponent(sessionId)}`);
        const statusHeaders = await getAuthHeaders();
        const statusRes = await fetch(queryUrl, { headers: statusHeaders });
        if (statusRes.ok) {
          const sData = await statusRes.json().catch(() => null);
          const c = sData?.call?.call || sData?.call;
          if (c) {
            const state = String(c.state || c.status || '').trim().toLowerCase();
            if (ANSWERED_STATES.has(state)) {
              if (callStatusRef.current !== 'connected') {
                handleCallAnswered();
              }
            } else if (ENDED_STATES.has(state)) {
              if (callStatusRef.current === 'connected') {
                // Cliente desligou depois de atender -> encerra salvando a gravação completa!
                void handleEndCallRef.current();
              } else {
                stopRingTone();
                setCallStatus('ended');
                callStatusRef.current = 'ended';
                setTimeout(() => {
                  onClose(0, '', callRef.current.clientName);
                }, 900);
              }
            }
          }
        }
      } catch {}
    };

    statusPollRef.current = setInterval(pollCallStatus, 1800);

    return () => {
      isCleanedUp = true;
      cleanupAudio();
    };
  }, [call.callId, call.sessionId]);

  // Cronômetro de Duração: Começa ESTRITAMENTE quando callStatus === 'connected'
  useEffect(() => {
    if (callStatus === 'connected') {
      timerRef.current = setInterval(() => {
        setDuration((prev) => {
          const next = prev + 1;
          durationRef.current = next;
          return next;
        });
      }, 1000);
    } else {
      if (timerRef.current) clearInterval(timerRef.current);
    }

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [callStatus]);

  // Handle Mute Toggle
  const toggleMute = () => {
    void ensureMixContext();
    if (micStreamRef.current) {
      micStreamRef.current.getAudioTracks().forEach((track) => {
        track.enabled = isMuted;
      });
    }
    setIsMuted(!isMuted);
  };

  // Handle Speaker Toggle (ajusta volume em vez de mutar para não pausar o decodificador WebRTC do Chrome)
  const toggleSpeaker = () => {
    void ensureMixContext();
    const nextSpeakerOn = !isSpeakerOn;
    isSpeakerOnRef.current = nextSpeakerOn;
    if (remoteAudioRef.current) {
      remoteAudioRef.current.muted = false;
      remoteAudioRef.current.volume = nextSpeakerOn ? 1.0 : 0.25;
      remoteAudioRef.current.play().catch(() => {});
    }
    setIsSpeakerOn(nextSpeakerOn);
  };

  const uploadRecordedBlob = async (audioBlob: Blob, rawMime: string): Promise<string> => {
    if (!audioBlob || audioBlob.size < 256) {
      console.warn('[Call Recording] Arquivo de áudio muito pequeno ou vazio:', audioBlob?.size || 0);
      return '';
    }

    const base64data = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => resolve('');
      try {
        reader.readAsDataURL(audioBlob);
      } catch {
        resolve('');
      }
    });

    if (!base64data) return '';

    const cleanMime = (rawMime || audioBlob.type || 'audio/webm').split(';')[0].trim().toLowerCase() || 'audio/webm';
    const ext = getExtensionFromMime(cleanMime);
    const active = callRef.current;
    const clientNamePart = sanitizeFileSegment(active.clientName || '', 'Cliente');
    const callerNamePart = sanitizeFileSegment(active.callerName || '', 'Colaborador');
    const dateStr = new Date().toISOString().slice(0, 10);
    const fileName = `${clientNamePart}_ligacao_${callerNamePart}_${dateStr}_${Date.now()}.${ext}`;

    const uploadUrl = getApiUrl('/api/chat/upload');
    const uploadHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });

    const attemptUpload = async (mimeToSend: string): Promise<string> => {
      try {
        const upRes = await fetch(uploadUrl, {
          method: 'POST',
          headers: uploadHeaders,
          body: JSON.stringify({
            mediaBase64: base64data,
            mimeType: mimeToSend,
            fileName,
          }),
        });
        if (upRes.ok) {
          const upData = await upRes.json().catch(() => null);
          if (upData?.publicUrl) return String(upData.publicUrl);
        } else {
          const errText = await upRes.text().catch(() => '');
          console.warn('[Call Recording Upload] Status', upRes.status, errText);
        }
      } catch (upErr) {
        console.warn('[Call Recording Upload Error]:', upErr);
      }
      return '';
    };

    let url = await attemptUpload(cleanMime);
    if (!url && cleanMime !== 'audio/webm') {
      url = await attemptUpload('audio/webm');
    }
    return url;
  };

  // Handle End Call with Audio Recording Save
  const handleEndCall = async () => {
    if (isEndingRef.current) return;
    isEndingRef.current = true;

    stopRingTone();
    const finalDuration = durationRef.current;
    const resolvedClientName = callRef.current.clientName;
    let finalRecordingUrl = '';

    // Stop recording and flush + upload audio
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      try {
        const capturedBlob = await new Promise<{ blob: Blob; mime: string } | null>((resolve) => {
          let settled = false;
          const finish = (result: { blob: Blob; mime: string } | null) => {
            if (settled) return;
            settled = true;
            resolve(result);
          };

          const safetyTimeout = setTimeout(() => {
            const mime = recorder.mimeType || 'audio/webm';
            if (recordedChunksRef.current.length > 0) {
              finish({ blob: new Blob(recordedChunksRef.current, { type: mime }), mime });
            } else {
              finish(null);
            }
          }, 4500);

          recorder.onstop = () => {
            clearTimeout(safetyTimeout);
            const mime = recorder.mimeType || 'audio/webm';
            if (recordedChunksRef.current.length > 0) {
              finish({ blob: new Blob(recordedChunksRef.current, { type: mime }), mime });
            } else {
              finish(null);
            }
          };

          try {
            if (recorder.state === 'recording') {
              try {
                recorder.requestData();
              } catch {}
            }
            recorder.stop();
          } catch {
            clearTimeout(safetyTimeout);
            finish(null);
          }
        });

        if (capturedBlob) {
          finalRecordingUrl = await uploadRecordedBlob(capturedBlob.blob, capturedBlob.mime);
        }
      } catch (e) {
        console.warn('[VoIP Recording] Erro ao finalizar gravação:', e);
      }
    }

    cleanupAudio();
    setIsRecordingActive(false);
    setCallStatus('ended');
    callStatusRef.current = 'ended';

    setTimeout(() => {
      onClose(finalDuration, finalRecordingUrl, resolvedClientName);
    }, 350);
  };

  handleEndCallRef.current = handleEndCall;

  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60).toString().padStart(2, '0');
    const s = (secs % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  return (
    <div
      onClick={() => {
        void ensureMixContext();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#1E1B2E]/80 backdrop-blur-md animate-fadeIn"
    >
      <div className="relative w-full max-w-sm bg-gradient-to-b from-[#2E0B5C] via-[#24074A] to-[#1A0538] text-white rounded-3xl p-6 shadow-2xl border border-white/15 flex flex-col items-center text-center">
        {/* Top Status Badge */}
        <div className="mb-6">
          {callStatus === 'dialing' && (
            <div className="inline-flex items-center px-3 py-1 rounded-full bg-[#7C3AED]/25 text-[#E9D5FF] text-xs font-medium animate-pulse border border-[#A855F7]/40">
              <span className="w-2 h-2 rounded-full bg-[#C084FC] mr-2 animate-ping" />
              Iniciando conexão de voz...
            </div>
          )}
          {callStatus === 'ringing' && (
            <div className="inline-flex items-center px-3 py-1 rounded-full bg-amber-500/20 text-amber-300 text-xs font-medium border border-amber-500/30">
              <span className="w-2 h-2 rounded-full bg-amber-400 mr-2 animate-ping" />
              Chamando telefone do cliente (Tuuu... Tuuu...)
            </div>
          )}
          {callStatus === 'connected' && (
            <div className="inline-flex items-center px-3 py-1 rounded-full bg-emerald-500/20 text-emerald-300 text-xs font-medium border border-emerald-500/30">
              <span className="w-2 h-2 rounded-full bg-emerald-400 mr-2 animate-pulse" />
              {isRecordingActive ? 'Em chamada de voz ao vivo (Gravando)' : 'Em chamada de voz ao vivo'}
            </div>
          )}
          {callStatus === 'ended' && (
            <div className="inline-flex items-center px-3 py-1 rounded-full bg-red-500/20 text-red-300 text-xs font-medium border border-red-500/30">
              Chamada finalizada
            </div>
          )}
        </div>

        {/* Client Avatar with Audio Visualizer Glow */}
        <div className="relative mb-5">
          <div
            className={`w-28 h-28 rounded-full p-1 shadow-lg flex items-center justify-center transition-all duration-200 ${
              callStatus === 'connected'
                ? remoteVolume > 0.03
                  ? 'bg-gradient-to-tr from-emerald-500 to-green-400 ring-4 ring-emerald-400/40 shadow-emerald-500/40 scale-105'
                  : 'bg-gradient-to-tr from-emerald-600 to-teal-500 shadow-emerald-500/20'
                : 'bg-gradient-to-tr from-[#6B21A8] to-[#A855F7] shadow-[#7C3AED]/30 animate-pulse'
            }`}
          >
            {call.avatarUrl ? (
              <img
                src={call.avatarUrl}
                alt={call.clientName}
                className="w-full h-full rounded-full object-cover"
              />
            ) : (
              <div className="w-full h-full rounded-full bg-gray-800 flex items-center justify-center text-emerald-400">
                <User size={48} />
              </div>
            )}
          </div>
          {callStatus === 'connected' && (
            <span className="absolute bottom-1 right-1 w-5 h-5 bg-emerald-500 border-2 border-gray-900 rounded-full animate-pulse" />
          )}
        </div>

        {/* Client Name */}
        <h2 className="text-xl font-bold text-white tracking-wide truncate max-w-xs mb-1">
          {call.clientName || 'Cliente'}
        </h2>

        {/* Call Timer or Ringing Subtext */}
        <div className="text-sm font-medium text-gray-400 mb-6 min-h-[44px] flex flex-col items-center justify-center">
          {(callStatus === 'dialing' || callStatus === 'ringing') && (
            <div className="flex flex-col items-center gap-1.5">
              <span className="text-xs text-amber-300 flex items-center gap-1 font-medium">
                <PhoneCall size={14} className="animate-bounce" />
                Tocando no telefone do cliente...
              </span>
              <button
                type="button"
                onClick={handleCallAnswered}
                className="text-[11px] px-2.5 py-0.5 rounded-full bg-emerald-600/30 hover:bg-emerald-600/50 text-emerald-300 border border-emerald-500/40 transition-colors flex items-center gap-1"
                title="Clique caso o cliente já tenha atendido"
              >
                <Check size={12} />
                Cliente já atendeu
              </button>
            </div>
          )}

          {callStatus === 'connected' && (
            <div className="flex flex-col items-center gap-2">
              <span className="text-xl font-bold text-emerald-400 font-mono tracking-wider tabular-nums">
                {formatTime(duration)}
              </span>

              {/* Real-time Audio Activity Waveform */}
              <div className="flex items-center gap-1 h-3 mt-0.5">
                <span className="text-[10px] text-gray-400 mr-1.5 font-mono">Áudio:</span>
                {[0.15, 0.3, 0.5, 0.75, 1.0].map((threshold, idx) => {
                  const active = Math.max(localVolume * 5, remoteVolume * 5) >= threshold;
                  return (
                    <span
                      key={idx}
                      className={`w-1 rounded-full transition-all duration-75 ${
                        active ? 'bg-emerald-400 h-3' : 'bg-gray-700 h-1.5'
                      }`}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {callStatus === 'ended' && (
            <span className="text-xs text-red-400">Ligação finalizada</span>
          )}
        </div>

        {/* Quick Action Controls */}
        <div className="w-full flex items-center justify-center gap-6 mb-6">
          {/* Mute Button */}
          <button
            type="button"
            onClick={toggleMute}
            disabled={callStatus === 'ended'}
            className={`flex flex-col items-center justify-center w-14 h-14 rounded-full transition-all duration-200 ${
              isMuted
                ? 'bg-amber-500/20 text-amber-400 border border-amber-500/40 ring-2 ring-amber-500/20'
                : 'bg-gray-800/80 hover:bg-gray-700 text-gray-200 border border-gray-700'
            }`}
            title={isMuted ? 'Desativar mudo' : 'Silenciar microfone'}
          >
            {isMuted ? <MicOff size={22} /> : <Mic size={22} />}
            <span className="text-[10px] mt-0.5 text-gray-400 font-medium">
              {isMuted ? 'Mudo' : 'Mic'}
            </span>
          </button>

          {/* Speaker Button */}
          <button
            type="button"
            onClick={toggleSpeaker}
            disabled={callStatus === 'ended'}
            className={`flex flex-col items-center justify-center w-14 h-14 rounded-full transition-all duration-200 ${
              isSpeakerOn
                ? 'bg-[#7C3AED]/30 text-[#E9D5FF] border border-[#A855F7]/50 ring-2 ring-[#7C3AED]/25'
                : 'bg-white/10 hover:bg-white/15 text-gray-200 border border-white/15'
            }`}
            title={isSpeakerOn ? 'Viva-voz Ativado' : 'Fone de Ouvido'}
          >
            {isSpeakerOn ? <Volume2 size={22} /> : <VolumeX size={22} />}
            <span className="text-[10px] mt-0.5 text-gray-400 font-medium">
              {isSpeakerOn ? 'Viva-voz' : 'Fone'}
            </span>
          </button>
        </div>

        {/* Hardware accelerated sound routing */}
        <audio ref={remoteAudioRef} autoPlay playsInline />

        {/* Prominent Red Hang Up Button */}
        <button
          type="button"
          onClick={handleEndCall}
          className="w-16 h-16 rounded-full bg-red-600 hover:bg-red-700 active:scale-95 text-white flex items-center justify-center shadow-lg shadow-red-600/30 transition-all duration-200 focus:outline-none ring-4 ring-red-500/20"
          title="Encerrar Chamada"
        >
          <PhoneOff size={26} />
        </button>
        <span className="text-xs text-gray-400 mt-2 font-medium">Encerrar</span>
      </div>
    </div>
  );
}
