import { decodePairingToken, encodePairingToken } from '@/src/lib/device';
import type {
  FileTransferItem,
  IcePathStats,
  PeerConnectionPhase,
  PeerDiagnostics,
  RelayPayload,
  ScreenQualityPreset,
  SignalPayload,
  TextSnippetItem,
} from '@/src/types/p2p';

const CHUNK_SIZE = 16384; // 16 KB: universally safe WebRTC DataChannel chunk size
const RELAY_CHUNK_SIZE = 24576; // 24 KB binary slice for WSS relay fallback (~32 KB base64)
const HIGH_WATER_MARK = 1024 * 1024; // 1 MB buffer ceiling
const LOW_WATER_THRESHOLD = 262144; // 256 KB resume threshold
const ICE_RESTART_DELAY_MS = 3_800;
const RELAY_FALLBACK_DELAY_MS = 7_500;
const CONNECT_TIMEOUT_MS = 20_000;

const STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

interface OutgoingQueueItem {
  id: string;
  file: File;
  cancelled: boolean;
}

interface IncomingFileBuffer {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  chunks: ArrayBuffer[];
  bytesReceived: number;
  startedAt: number;
  lastTickAt: number;
  lastTickBytes: number;
  speedBytesPerSec: number;
}

interface RelayScreenReceiver {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  stream: MediaStream;
  drawing: boolean;
}

export interface PeerConnectionCallbacks {
  onPhaseChange: (peerId: string, phase: PeerConnectionPhase) => void;
  onRemoteStream: (peerId: string, stream: MediaStream | null) => void;
  onStatsUpdate: (peerId: string, stats: IcePathStats) => void;
  onDiagnosticsUpdate: (peerId: string, diag: PeerDiagnostics) => void;
  onTransferUpdate: (transfer: FileTransferItem) => void;
  onTextSnippet: (snippet: TextSnippetItem) => void;
  onSendSignal: (peerId: string, payload: SignalPayload) => void;
}

interface ManagedPeer {
  peerId: string;
  peerName: string;
  sessionId: string;
  pc: RTCPeerConnection;
  controlChannel: RTCDataChannel | null;
  fileChannel: RTCDataChannel | null;
  makingOffer: boolean;
  ignoreOffer: boolean;
  suppressNegotiationNeeded: boolean;
  polite: boolean;
  isCaller: boolean;
  isManual: boolean;
  needsNegotiation: boolean;
  bundledSent: boolean;
  relayFallbackActive: boolean;
  phase: PeerConnectionPhase;
  remoteStream: MediaStream | null;
  relayScreenReceiver: RelayScreenReceiver | null;
  localCandidates: RTCIceCandidateInit[];
  pendingCandidates: RTCIceCandidateInit[];
  signalQueue: Promise<void>;
  restartTimer: number | null;
  relayTimer: number | null;
  connectTimer: number | null;
  statsTimer: number | null;
  prevBytesSent: number;
  prevBytesRecv: number;
  prevStatsTs: number;
  outgoingQueue: OutgoingQueueItem[];
  isSendingFile: boolean;
  incomingCurrent: IncomingFileBuffer | null;
  cancelledIds: Set<string>;
  diag: PeerDiagnostics;
}

export interface ManualPairingTokenPayload {
  v: 1;
  kind: 'offer' | 'answer';
  peerId: string;
  name: string;
  sdp: RTCSessionDescriptionInit;
}

function classifyCandidateString(candStr: string): 'host-mdns' | 'host-ip' | 'srflx' | 'relay' | 'unknown' {
  if (!candStr) return 'unknown';
  if (candStr.includes(' typ relay')) return 'relay';
  if (candStr.includes(' typ srflx') || candStr.includes(' typ prflx')) return 'srflx';
  if (candStr.includes(' typ host')) {
    return candStr.includes('.local') ? 'host-mdns' : 'host-ip';
  }
  return 'unknown';
}

function serializeDescription(desc: RTCSessionDescription): RTCSessionDescriptionInit {
  return {
    type: desc.type,
    sdp: desc.sdp,
  };
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export class WebRTCManager {
  private myPeerId: string;
  private myName: string;
  private lanOnlyIce = false;
  private allowRelayFallback = true;
  private customIceServers: RTCIceServer[] = [];
  private callbacks: PeerConnectionCallbacks;
  private peers = new Map<string, ManagedPeer>();
  private localScreenStream: MediaStream | null = null;
  private screenPreset: ScreenQualityPreset = 'crisp';

  // Relay screen frame capture state (used only when a connected peer uses Relay Fallback)
  private relayCaptureTimer: number | null = null;
  private relayCaptureVideo: HTMLVideoElement | null = null;
  private relayCaptureCanvas: HTMLCanvasElement | null = null;

  constructor(myPeerId: string, myName: string, callbacks: PeerConnectionCallbacks) {
    this.myPeerId = myPeerId;
    this.myName = myName;
    this.callbacks = callbacks;
  }

  setIdentity(myName: string) {
    this.myName = myName;
  }

  setLanOnlyIce(lanOnly: boolean) {
    this.lanOnlyIce = lanOnly;
  }

  setAllowRelayFallback(allow: boolean) {
    this.allowRelayFallback = allow;
  }

  setCustomIceServers(servers: RTCIceServer[]) {
    this.customIceServers = servers;
  }

  getIceConfig(): RTCConfiguration {
    if (this.lanOnlyIce) {
      // Strictly local host / mDNS .local ICE candidates — zero external STUN/TURN touched
      return { iceServers: [], iceCandidatePoolSize: 2 };
    }
    return {
      iceServers: [...STUN_SERVERS, ...this.customIceServers],
      iceCandidatePoolSize: 4,
    };
  }

  connectToPeer(peerId: string, peerName: string): ManagedPeer {
    const existing = this.peers.get(peerId);
    if (
      existing &&
      existing.pc.connectionState !== 'closed' &&
      existing.pc.connectionState !== 'failed' &&
      existing.phase !== 'failed' &&
      existing.phase !== 'disconnected'
    ) {
      existing.peerName = peerName;
      return existing;
    }

    if (existing) {
      this.closePeer(peerId);
    }

    const sessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const managed = this.createManagedPeer(peerId, peerName, sessionId, true, false);
    managed.suppressNegotiationNeeded = true;

    this.peers.set(peerId, managed);
    this.setPeerPhase(managed, 'connecting');
    this.startTimers(managed);
    this.wirePeerConnection(managed);

    const control = managed.pc.createDataChannel('control', { ordered: true });
    this.setupControlChannel(managed, control);

    const fileCh = managed.pc.createDataChannel('file-transfer', { ordered: true });
    this.setupFileChannel(managed, fileCh);

    if (this.localScreenStream) {
      for (const track of this.localScreenStream.getTracks()) {
        const sender = managed.pc.addTrack(track, this.localScreenStream);
        this.applySenderPreset(sender, track.kind);
      }
    }

    // Trigger exactly ONE clean initial offer (no double-offer race with onnegotiationneeded)
    void this.triggerNegotiation(managed, false).finally(() => {
      managed.suppressNegotiationNeeded = false;
    });

    return managed;
  }

  private createManagedPeer(
    peerId: string,
    peerName: string,
    sessionId: string,
    isCaller: boolean,
    isManual: boolean
  ): ManagedPeer {
    const pc = new RTCPeerConnection(this.getIceConfig());
    const polite = this.myPeerId < peerId;

    return {
      peerId,
      peerName,
      sessionId,
      pc,
      controlChannel: null,
      fileChannel: null,
      makingOffer: false,
      ignoreOffer: false,
      suppressNegotiationNeeded: false,
      polite,
      isCaller,
      isManual,
      needsNegotiation: false,
      bundledSent: false,
      relayFallbackActive: false,
      phase: 'connecting',
      remoteStream: null,
      relayScreenReceiver: null,
      localCandidates: [],
      pendingCandidates: [],
      signalQueue: Promise.resolve(),
      restartTimer: null,
      relayTimer: null,
      connectTimer: null,
      statsTimer: null,
      prevBytesSent: 0,
      prevBytesRecv: 0,
      prevStatsTs: performance.now(),
      outgoingQueue: [],
      isSendingFile: false,
      incomingCurrent: null,
      cancelledIds: new Set(),
      diag: {
        peerId,
        signalingState: pc.signalingState,
        iceGatheringState: pc.iceGatheringState,
        iceConnectionState: pc.iceConnectionState,
        connectionState: pc.connectionState,
        polite,
        offersSent: 0,
        offersReceived: 0,
        answersSent: 0,
        answersReceived: 0,
        candidatesSent: 0,
        candidatesReceived: 0,
        hostIpCandidates: 0,
        hostMdnsCandidates: 0,
        srflxCandidates: 0,
        relayCandidates: 0,
        iceRestarted: false,
        turnFallbackActive: false,
        relayFallbackActive: false,
        controlChannelState: 'none',
        fileChannelState: 'none',
      },
    };
  }

  handleSignal(fromPeerId: string, fromName: string, payload: SignalPayload): Promise<void> {
    if (payload.hangup) {
      this.closePeer(fromPeerId);
      return Promise.resolve();
    }

    let managed = this.peers.get(fromPeerId);

    const isStalePeer =
      managed &&
      (managed.phase === 'failed' ||
        managed.phase === 'disconnected' ||
        managed.pc.connectionState === 'failed' ||
        managed.pc.connectionState === 'closed' ||
        (!managed.isCaller &&
          !managed.makingOffer &&
          managed.pc.signalingState === 'stable' &&
          Boolean(payload.sessionId && payload.sessionId !== managed.sessionId && payload.sdp?.type === 'offer')));

    if (isStalePeer) {
      this.closePeer(fromPeerId);
      managed = undefined;
    }

    if (!managed) {
      const sessionId =
        payload.sessionId || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      managed = this.createReceiverPeer(fromPeerId, fromName, sessionId);
    } else if (payload.sessionId && payload.sdp?.type === 'offer' && managed.polite) {
      managed.sessionId = payload.sessionId;
    }

    if (payload.relay) {
      this.handleRelayPayload(managed, payload.relay);
      return Promise.resolve();
    }

    const target = managed;
    target.signalQueue = target.signalQueue
      .then(() => this.processSignal(target, fromPeerId, payload))
      .catch((err) => {
        target.diag.lastError = err instanceof Error ? err.message : 'Signaling processing error';
        this.emitDiagnostics(target);
      });
    return target.signalQueue;
  }

  private async processSignal(
    managed: ManagedPeer,
    fromPeerId: string,
    payload: SignalPayload
  ) {
    const { pc } = managed;
    if (pc.signalingState === 'closed') return;

    if (payload.requestRestart) {
      await this.triggerNegotiation(managed, true);
      return;
    }

    try {
      if (payload.sdp) {
        const description = payload.sdp;
        if (description.type === 'offer') managed.diag.offersReceived += 1;
        if (description.type === 'answer') managed.diag.answersReceived += 1;

        const offerCollision =
          description.type === 'offer' &&
          (managed.makingOffer || pc.signalingState !== 'stable');

        managed.ignoreOffer = !managed.polite && offerCollision;
        if (managed.ignoreOffer) {
          this.emitDiagnostics(managed);
          return;
        }

        if (offerCollision && pc.signalingState !== 'stable') {
          try {
            await pc.setLocalDescription({ type: 'rollback' });
          } catch {
            // Implicit rollback supported by modern browsers
          }
        }

        await pc.setRemoteDescription(description);
        await this.flushPendingCandidates(managed);

        if (description.type === 'offer') {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          if (pc.localDescription) {
            managed.diag.answersSent += 1;
            this.sendSignalToPeer(managed, fromPeerId, {
              sessionId: managed.sessionId,
              sdp: serializeDescription(pc.localDescription),
            });
          }
        }
      }

      if (payload.candidate) {
        await this.handleIncomingCandidate(managed, payload.candidate);
      }

      if (Array.isArray(payload.bundledCandidates)) {
        for (const cand of payload.bundledCandidates) {
          await this.handleIncomingCandidate(managed, cand);
        }
      }
    } catch (err) {
      managed.diag.lastError = err instanceof Error ? err.message : 'WebRTC negotiation error';
    }

    this.emitDiagnostics(managed);
  }

  private handleRelayPayload(managed: ManagedPeer, relay: RelayPayload) {
    if (relay.kind === 'relay-activate') {
      if (!this.lanOnlyIce && this.allowRelayFallback) {
        this.activateRelayFallback(managed, true);
      }
      return;
    }

    if (relay.kind === 'relay-ack') {
      if (!this.lanOnlyIce && this.allowRelayFallback) {
        this.activateRelayFallback(managed, false);
      }
      return;
    }

    if (relay.kind === 'snippet' && typeof relay.text === 'string') {
      this.callbacks.onTextSnippet({
        id: relay.id || crypto.randomUUID(),
        peerId: managed.peerId,
        peerName: managed.peerName,
        direction: 'incoming',
        text: relay.text,
        timestamp: Date.now(),
      });
      return;
    }

    if (relay.kind === 'file-meta' && relay.id && relay.name !== undefined && relay.size !== undefined) {
      managed.incomingCurrent = {
        id: relay.id,
        name: relay.name,
        size: relay.size,
        mimeType: relay.mimeType || 'application/octet-stream',
        chunks: [],
        bytesReceived: 0,
        startedAt: Date.now(),
        lastTickAt: performance.now(),
        lastTickBytes: 0,
        speedBytesPerSec: 0,
      };
      this.callbacks.onTransferUpdate({
        id: relay.id,
        peerId: managed.peerId,
        peerName: managed.peerName,
        direction: 'incoming',
        name: relay.name,
        size: relay.size,
        mimeType: relay.mimeType || 'application/octet-stream',
        bytesTransferred: 0,
        speedBytesPerSec: 0,
        status: 'transferring',
        startedAt: managed.incomingCurrent.startedAt,
      });
      if (relay.size === 0) {
        this.finalizeIncomingFile(managed);
      }
      return;
    }

    if (relay.kind === 'file-chunk' && relay.dataB64) {
      const buf = managed.incomingCurrent;
      if (!buf || (relay.id && buf.id !== relay.id)) return;
      const chunk = base64ToArrayBuffer(relay.dataB64);
      buf.chunks.push(chunk);
      buf.bytesReceived += chunk.byteLength;

      const now = performance.now();
      const dt = (now - buf.lastTickAt) / 1000;
      if (dt >= 0.2 || buf.bytesReceived >= buf.size) {
        const deltaBytes = buf.bytesReceived - buf.lastTickBytes;
        buf.speedBytesPerSec = dt > 0 ? deltaBytes / dt : buf.speedBytesPerSec;
        buf.lastTickAt = now;
        buf.lastTickBytes = buf.bytesReceived;
        this.callbacks.onTransferUpdate({
          id: buf.id,
          peerId: managed.peerId,
          peerName: managed.peerName,
          direction: 'incoming',
          name: buf.name,
          size: buf.size,
          mimeType: buf.mimeType,
          bytesTransferred: Math.min(buf.bytesReceived, buf.size),
          speedBytesPerSec: buf.speedBytesPerSec,
          status: 'transferring',
          startedAt: buf.startedAt,
        });
      }

      if (buf.bytesReceived >= buf.size) {
        this.finalizeIncomingFile(managed);
      }
      return;
    }

    if (relay.kind === 'file-cancel' && relay.id) {
      this.handleFileCancel(managed, relay.id);
      return;
    }

    if (relay.kind === 'screen-frame' && relay.dataUrl) {
      this.renderRelayScreenFrame(managed, relay.dataUrl);
      return;
    }

    if (relay.kind === 'screen-stopped') {
      this.cleanupRelayScreenReceiver(managed);
      if (!this.isWebRtcDirectOpen(managed)) {
        managed.remoteStream = null;
        this.callbacks.onRemoteStream(managed.peerId, null);
      }
    }
  }

  private activateRelayFallback(managed: ManagedPeer, sendAck: boolean) {
    managed.relayFallbackActive = true;
    managed.diag.relayFallbackActive = true;

    if (sendAck) {
      this.sendSignalToPeer(managed, managed.peerId, {
        sessionId: managed.sessionId,
        relay: { kind: 'relay-ack' },
      });
    }

    if (managed.phase !== 'connected') {
      this.setPeerPhase(managed, 'connected');
    }

    this.callbacks.onStatsUpdate(managed.peerId, {
      candidateType: 'relay',
      protocol: 'wss-relay',
      rttMs: null,
      availableBitrateKbps: null,
    });

    // If this side is currently sharing a screen, begin adaptive relay frame stream if P2P media isn't up
    if (this.localScreenStream && !this.isWebRtcDirectOpen(managed)) {
      this.ensureRelayScreenCaptureRunning();
    }
  }

  private renderRelayScreenFrame(managed: ManagedPeer, dataUrl: string) {
    if (this.isWebRtcDirectOpen(managed) && managed.remoteStream) {
      return;
    }

    let receiver = managed.relayScreenReceiver;
    if (!receiver) {
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const stream = canvas.captureStream(10);
      receiver = { canvas, ctx, stream, drawing: false };
      managed.relayScreenReceiver = receiver;
      managed.remoteStream = stream;
      this.callbacks.onRemoteStream(managed.peerId, stream);
    }

    if (receiver.drawing) return;
    receiver.drawing = true;
    const img = new Image();
    img.onload = () => {
      if (managed.relayScreenReceiver !== receiver) return;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        if (
          receiver.canvas.width !== img.naturalWidth ||
          receiver.canvas.height !== img.naturalHeight
        ) {
          receiver.canvas.width = img.naturalWidth;
          receiver.canvas.height = img.naturalHeight;
        }
        receiver.ctx.drawImage(img, 0, 0);
      }
      receiver.drawing = false;
    };
    img.onerror = () => {
      receiver.drawing = false;
    };
    img.src = dataUrl;
  }

  private cleanupRelayScreenReceiver(managed: ManagedPeer) {
    if (managed.relayScreenReceiver) {
      managed.relayScreenReceiver.stream.getTracks().forEach((t) => t.stop());
      managed.relayScreenReceiver = null;
    }
  }

  private ensureRelayScreenCaptureRunning() {
    if (!this.localScreenStream) {
      this.stopRelayScreenCapture();
      return;
    }

    const needsRelay = Array.from(this.peers.values()).some(
      (p) => p.relayFallbackActive && !this.isWebRtcDirectOpen(p)
    );
    if (!needsRelay) {
      this.stopRelayScreenCapture();
      return;
    }

    if (this.relayCaptureTimer) return;

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = this.localScreenStream;
    video.play().catch(() => {});

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    this.relayCaptureVideo = video;
    this.relayCaptureCanvas = canvas;

    this.relayCaptureTimer = window.setInterval(() => {
      if (!this.localScreenStream || !ctx || video.readyState < 2 || video.videoWidth === 0) {
        return;
      }

      const maxWidth = this.screenPreset === 'compact' ? 960 : 1280;
      const scale = Math.min(1, maxWidth / video.videoWidth);
      const w = Math.max(2, Math.round(video.videoWidth * scale));
      const h = Math.max(2, Math.round(video.videoHeight * scale));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.62);

      for (const peer of this.peers.values()) {
        if (peer.relayFallbackActive && !this.isWebRtcDirectOpen(peer)) {
          this.sendSignalToPeer(peer, peer.peerId, {
            sessionId: peer.sessionId,
            relay: { kind: 'screen-frame', dataUrl },
          });
        }
      }
    }, 180);
  }

  private stopRelayScreenCapture() {
    if (this.relayCaptureTimer) {
      window.clearInterval(this.relayCaptureTimer);
      this.relayCaptureTimer = null;
    }
    if (this.relayCaptureVideo) {
      this.relayCaptureVideo.srcObject = null;
      this.relayCaptureVideo = null;
    }
    this.relayCaptureCanvas = null;
  }

  private isWebRtcDirectOpen(managed: ManagedPeer): boolean {
    return (
      managed.pc.connectionState === 'connected' ||
      managed.pc.iceConnectionState === 'connected' ||
      managed.pc.iceConnectionState === 'completed' ||
      managed.controlChannel?.readyState === 'open' ||
      managed.fileChannel?.readyState === 'open'
    );
  }

  private async handleIncomingCandidate(managed: ManagedPeer, candidate: RTCIceCandidateInit) {
    managed.diag.candidatesReceived += 1;
    const { pc } = managed;
    if (!pc.remoteDescription || !pc.remoteDescription.type) {
      managed.pendingCandidates.push(candidate);
      return;
    }
    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      if (!managed.ignoreOffer) {
        managed.diag.lastError = err instanceof Error ? err.message : 'Failed to add ICE candidate';
      }
    }
  }

  private async flushPendingCandidates(managed: ManagedPeer) {
    if (!managed.pc.remoteDescription || managed.pendingCandidates.length === 0) return;
    const queued = managed.pendingCandidates.splice(0, managed.pendingCandidates.length);
    for (const candidate of queued) {
      try {
        await managed.pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale candidates
      }
    }
  }

  private createReceiverPeer(peerId: string, peerName: string, sessionId: string): ManagedPeer {
    const managed = this.createManagedPeer(peerId, peerName, sessionId, false, false);
    this.peers.set(peerId, managed);
    this.setPeerPhase(managed, 'connecting');
    this.startTimers(managed);
    this.wirePeerConnection(managed);

    if (this.localScreenStream) {
      for (const track of this.localScreenStream.getTracks()) {
        const sender = managed.pc.addTrack(track, this.localScreenStream);
        this.applySenderPreset(sender, track.kind);
      }
    }

    return managed;
  }

  private sendSignalToPeer(managed: ManagedPeer, peerId: string, payload: SignalPayload) {
    if (managed.isManual && managed.controlChannel?.readyState === 'open') {
      managed.controlChannel.send(
        JSON.stringify({ type: 'rtc-signal', payload })
      );
      return;
    }
    this.callbacks.onSendSignal(peerId, payload);
  }

  private async triggerNegotiation(managed: ManagedPeer, iceRestart: boolean) {
    const { pc, peerId } = managed;
    if (pc.signalingState === 'closed') return;
    if (managed.makingOffer || pc.signalingState !== 'stable') {
      managed.needsNegotiation = true;
      return;
    }

    try {
      managed.makingOffer = true;
      managed.needsNegotiation = false;
      if (iceRestart) {
        managed.diag.iceRestarted = true;
        managed.bundledSent = false;
        if (typeof pc.restartIce === 'function') {
          pc.restartIce();
        }
      }
      const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (pc.signalingState !== 'stable') return;
      await pc.setLocalDescription(offer);
      if (pc.localDescription) {
        managed.diag.offersSent += 1;
        this.sendSignalToPeer(managed, peerId, {
          sessionId: managed.sessionId,
          sdp: serializeDescription(pc.localDescription),
        });
      }
    } catch (err) {
      managed.diag.lastError = err instanceof Error ? err.message : 'Offer creation failed';
    } finally {
      managed.makingOffer = false;
      this.emitDiagnostics(managed);
    }
  }

  private setPeerPhase(managed: ManagedPeer, phase: PeerConnectionPhase) {
    managed.phase = phase;
    if (phase === 'connected') {
      this.clearTimers(managed);
      if (this.isWebRtcDirectOpen(managed)) {
        this.startStatsLoop(managed);
      }
    } else if (phase === 'failed' || phase === 'disconnected') {
      this.clearTimers(managed);
      this.stopStatsLoop(managed);
    }
    this.emitDiagnostics(managed);
    this.callbacks.onPhaseChange(managed.peerId, phase);
  }

  private startTimers(managed: ManagedPeer) {
    this.clearTimers(managed);

    // Stage 1 recovery (3.8s): impolite peer runs a clean ICE restart if still checking
    managed.restartTimer = window.setTimeout(() => {
      if (
        this.peers.get(managed.peerId) !== managed ||
        managed.phase === 'connected' ||
        this.isWebRtcDirectOpen(managed)
      ) {
        return;
      }
      if (!managed.polite) {
        void this.triggerNegotiation(managed, true);
      }
    }, ICE_RESTART_DELAY_MS);

    // Stage 2 recovery (7.5s): if direct WebRTC UDP is blocked by router AP isolation / mDNS / firewall,
    // seamlessly activate PairDrop-style Relay Fallback over the signaling WebSocket instead of hanging!
    managed.relayTimer = window.setTimeout(() => {
      if (
        this.peers.get(managed.peerId) !== managed ||
        managed.phase === 'connected' ||
        this.isWebRtcDirectOpen(managed)
      ) {
        return;
      }
      if (!this.lanOnlyIce && this.allowRelayFallback && !managed.relayFallbackActive) {
        this.sendSignalToPeer(managed, managed.peerId, {
          sessionId: managed.sessionId,
          relay: { kind: 'relay-activate' },
        });
        this.activateRelayFallback(managed, false);
      }
    }, RELAY_FALLBACK_DELAY_MS);

    managed.connectTimer = window.setTimeout(() => {
      if (
        this.peers.get(managed.peerId) === managed &&
        managed.phase === 'connecting' &&
        !this.isWebRtcDirectOpen(managed) &&
        !managed.relayFallbackActive
      ) {
        this.setPeerPhase(managed, 'failed');
      }
    }, CONNECT_TIMEOUT_MS);
  }

  private clearTimers(managed: ManagedPeer) {
    if (managed.restartTimer) {
      window.clearTimeout(managed.restartTimer);
      managed.restartTimer = null;
    }
    if (managed.relayTimer) {
      window.clearTimeout(managed.relayTimer);
      managed.relayTimer = null;
    }
    if (managed.connectTimer) {
      window.clearTimeout(managed.connectTimer);
      managed.connectTimer = null;
    }
  }

  private buildDiagnosticsHint(managed: ManagedPeer): string | undefined {
    const { diag } = managed;
    if (managed.relayFallbackActive && !this.isWebRtcDirectOpen(managed)) {
      return 'Connected via Relay Fallback because direct P2P UDP was blocked by network/mDNS/AP isolation.';
    }
    if (managed.phase === 'connected') return undefined;

    if (diag.offersSent > 0 && diag.answersReceived === 0) {
      return 'Offer sent, waiting for remote Answer. Check that the other tab/device is still online.';
    }
    if (diag.candidatesReceived === 0 && (diag.offersReceived > 0 || diag.answersReceived > 0)) {
      return 'SDP exchanged, waiting for remote ICE candidates over signaling.';
    }
    if (
      diag.iceConnectionState === 'checking' &&
      diag.hostIpCandidates === 0 &&
      diag.hostMdnsCandidates > 0
    ) {
      return this.lanOnlyIce
        ? 'Only .local mDNS candidates exist and Strict LAN-Only is on. Uncheck Strict LAN-Only to allow STUN/Relay.'
        : 'Browser masked LAN IPs with .local mDNS; will auto-switch to Relay Fallback if router blocks mDNS/UDP.';
    }
    if (managed.phase === 'failed') {
      return 'Direct P2P timed out. Enable Auto Relay Fallback or check Wi-Fi AP Isolation.';
    }
    return undefined;
  }

  private emitDiagnostics(managed: ManagedPeer) {
    managed.diag.signalingState = managed.pc.signalingState;
    managed.diag.iceGatheringState = managed.pc.iceGatheringState;
    managed.diag.iceConnectionState = managed.pc.iceConnectionState;
    managed.diag.connectionState = managed.pc.connectionState;
    managed.diag.controlChannelState = managed.controlChannel?.readyState || 'none';
    managed.diag.fileChannelState = managed.fileChannel?.readyState || 'none';
    managed.diag.relayFallbackActive = managed.relayFallbackActive;
    managed.diag.hint = this.buildDiagnosticsHint(managed);
    this.callbacks.onDiagnosticsUpdate(managed.peerId, { ...managed.diag });
  }

  private syncPhaseFromStates(managed: ManagedPeer) {
    const connState = managed.pc.connectionState;
    const iceState = managed.pc.iceConnectionState;

    if (this.isWebRtcDirectOpen(managed)) {
      if (managed.relayFallbackActive) {
        // Direct WebRTC succeeded — upgrade smoothly out of relay fallback!
        managed.relayFallbackActive = false;
        this.cleanupRelayScreenReceiver(managed);
        this.ensureRelayScreenCaptureRunning();
      }
      if (managed.phase !== 'connected') {
        this.setPeerPhase(managed, 'connected');
      } else {
        this.startStatsLoop(managed);
        this.emitDiagnostics(managed);
      }
      return;
    }

    if (managed.relayFallbackActive) {
      this.emitDiagnostics(managed);
      return;
    }

    if (connState === 'failed' || iceState === 'failed') {
      if (!this.lanOnlyIce && this.allowRelayFallback) {
        this.sendSignalToPeer(managed, managed.peerId, {
          sessionId: managed.sessionId,
          relay: { kind: 'relay-activate' },
        });
        this.activateRelayFallback(managed, false);
        return;
      }
      if (managed.phase !== 'failed') {
        this.setPeerPhase(managed, 'failed');
      } else {
        this.emitDiagnostics(managed);
      }
      return;
    }

    if (connState === 'disconnected' || iceState === 'disconnected') {
      if (managed.phase === 'connected') {
        this.setPeerPhase(managed, 'reconnecting');
      } else {
        this.emitDiagnostics(managed);
      }
      return;
    }

    if (connState === 'closed') {
      this.setPeerPhase(managed, 'disconnected');
      return;
    }

    this.emitDiagnostics(managed);
  }

  private wirePeerConnection(managed: ManagedPeer) {
    const { pc, peerId } = managed;

    pc.onnegotiationneeded = () => {
      if (managed.suppressNegotiationNeeded) return;
      void this.triggerNegotiation(managed, false);
    };

    pc.onsignalingstatechange = () => {
      this.emitDiagnostics(managed);
      if (pc.signalingState === 'stable' && managed.needsNegotiation && !managed.makingOffer) {
        void this.triggerNegotiation(managed, false);
      }
    };

    pc.onicegatheringstatechange = () => {
      if (
        pc.iceGatheringState === 'complete' &&
        !managed.bundledSent &&
        managed.localCandidates.length > 0
      ) {
        managed.bundledSent = true;
        this.sendSignalToPeer(managed, peerId, {
          sessionId: managed.sessionId,
          bundledCandidates: managed.localCandidates,
        });
      }
      this.emitDiagnostics(managed);
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        const json = candidate.toJSON();
        const kind = classifyCandidateString(json.candidate || '');
        if (kind === 'host-ip') managed.diag.hostIpCandidates += 1;
        else if (kind === 'host-mdns') managed.diag.hostMdnsCandidates += 1;
        else if (kind === 'srflx') managed.diag.srflxCandidates += 1;
        else if (kind === 'relay') managed.diag.relayCandidates += 1;

        managed.localCandidates.push(json);
        managed.diag.candidatesSent += 1;
        this.sendSignalToPeer(managed, peerId, {
          sessionId: managed.sessionId,
          candidate: json,
        });
        this.emitDiagnostics(managed);
      }
    };

    pc.onconnectionstatechange = () => {
      this.syncPhaseFromStates(managed);
    };

    pc.oniceconnectionstatechange = () => {
      this.syncPhaseFromStates(managed);
    };

    pc.ondatachannel = (event) => {
      const ch = event.channel;
      if (ch.label === 'control') {
        this.setupControlChannel(managed, ch);
      } else if (ch.label === 'file-transfer') {
        this.setupFileChannel(managed, ch);
      }
    };

    pc.ontrack = (event) => {
      const stream = event.streams[0] || new MediaStream([event.track]);
      this.cleanupRelayScreenReceiver(managed);
      managed.remoteStream = stream;
      this.callbacks.onRemoteStream(peerId, stream);

      event.track.onended = () => {
        const hasLive = stream.getTracks().some((t) => t.readyState === 'live');
        if (!hasLive) {
          managed.remoteStream = null;
          this.callbacks.onRemoteStream(peerId, null);
        }
      };

      stream.onremovetrack = () => {
        if (stream.getTracks().length === 0) {
          managed.remoteStream = null;
          this.callbacks.onRemoteStream(peerId, null);
        }
      };
    };
  }

  private handleFileCancel(managed: ManagedPeer, id: string) {
    managed.cancelledIds.add(id);
    const queued = managed.outgoingQueue.find((q) => q.id === id);
    if (queued) queued.cancelled = true;
    if (managed.incomingCurrent && managed.incomingCurrent.id === id) {
      this.callbacks.onTransferUpdate({
        id: managed.incomingCurrent.id,
        peerId: managed.peerId,
        peerName: managed.peerName,
        direction: 'incoming',
        name: managed.incomingCurrent.name,
        size: managed.incomingCurrent.size,
        mimeType: managed.incomingCurrent.mimeType,
        bytesTransferred: managed.incomingCurrent.bytesReceived,
        speedBytesPerSec: 0,
        status: 'cancelled',
        startedAt: managed.incomingCurrent.startedAt,
      });
      managed.incomingCurrent = null;
    }
  }

  private setupControlChannel(managed: ManagedPeer, channel: RTCDataChannel) {
    managed.controlChannel = channel;
    channel.onopen = () => {
      this.syncPhaseFromStates(managed);
    };
    channel.onclose = () => {
      this.emitDiagnostics(managed);
    };
    channel.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'rtc-signal' && msg.payload) {
          await this.handleSignal(managed.peerId, managed.peerName, msg.payload);
        } else if (msg.type === 'screen-stopped') {
          managed.remoteStream = null;
          this.callbacks.onRemoteStream(managed.peerId, null);
        } else if (msg.type === 'snippet' && typeof msg.text === 'string') {
          this.callbacks.onTextSnippet({
            id: msg.id || crypto.randomUUID(),
            peerId: managed.peerId,
            peerName: managed.peerName,
            direction: 'incoming',
            text: msg.text,
            timestamp: Date.now(),
          });
        } else if (msg.type === 'file-cancel' && typeof msg.id === 'string') {
          this.handleFileCancel(managed, msg.id);
        }
      } catch {
        // Ignore invalid control payload
      }
    };
    if (channel.readyState === 'open') {
      this.syncPhaseFromStates(managed);
    }
  }

  private setupFileChannel(managed: ManagedPeer, channel: RTCDataChannel) {
    managed.fileChannel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER_THRESHOLD;

    channel.onopen = () => {
      this.syncPhaseFromStates(managed);
    };
    channel.onclose = () => {
      this.emitDiagnostics(managed);
    };

    channel.onmessage = (event) => {
      if (typeof event.data === 'string') {
        try {
          const meta = JSON.parse(event.data);
          if (meta.type === 'file-meta') {
            managed.incomingCurrent = {
              id: meta.id,
              name: meta.name,
              size: meta.size,
              mimeType: meta.mimeType || 'application/octet-stream',
              chunks: [],
              bytesReceived: 0,
              startedAt: Date.now(),
              lastTickAt: performance.now(),
              lastTickBytes: 0,
              speedBytesPerSec: 0,
            };
            this.callbacks.onTransferUpdate({
              id: meta.id,
              peerId: managed.peerId,
              peerName: managed.peerName,
              direction: 'incoming',
              name: meta.name,
              size: meta.size,
              mimeType: meta.mimeType || 'application/octet-stream',
              bytesTransferred: 0,
              speedBytesPerSec: 0,
              status: 'transferring',
              startedAt: managed.incomingCurrent.startedAt,
            });

            if (meta.size === 0) {
              this.finalizeIncomingFile(managed);
            }
          }
        } catch {
          // Ignore malformed metadata
        }
        return;
      }

      const buf = managed.incomingCurrent;
      if (!buf) return;

      const chunk = event.data as ArrayBuffer;
      buf.chunks.push(chunk);
      buf.bytesReceived += chunk.byteLength;

      const now = performance.now();
      const dt = (now - buf.lastTickAt) / 1000;
      if (dt >= 0.25 || buf.bytesReceived >= buf.size) {
        const deltaBytes = buf.bytesReceived - buf.lastTickBytes;
        buf.speedBytesPerSec = dt > 0 ? deltaBytes / dt : buf.speedBytesPerSec;
        buf.lastTickAt = now;
        buf.lastTickBytes = buf.bytesReceived;

        this.callbacks.onTransferUpdate({
          id: buf.id,
          peerId: managed.peerId,
          peerName: managed.peerName,
          direction: 'incoming',
          name: buf.name,
          size: buf.size,
          mimeType: buf.mimeType,
          bytesTransferred: Math.min(buf.bytesReceived, buf.size),
          speedBytesPerSec: buf.speedBytesPerSec,
          status: 'transferring',
          startedAt: buf.startedAt,
        });
      }

      if (buf.bytesReceived >= buf.size) {
        this.finalizeIncomingFile(managed);
      }
    };

    if (channel.readyState === 'open') {
      this.syncPhaseFromStates(managed);
    }
  }

  private finalizeIncomingFile(managed: ManagedPeer) {
    const buf = managed.incomingCurrent;
    if (!buf) return;
    const blob = new Blob(buf.chunks, { type: buf.mimeType });
    const downloadUrl = URL.createObjectURL(blob);
    const elapsedSec = Math.max((Date.now() - buf.startedAt) / 1000, 0.05);

    this.callbacks.onTransferUpdate({
      id: buf.id,
      peerId: managed.peerId,
      peerName: managed.peerName,
      direction: 'incoming',
      name: buf.name,
      size: buf.size,
      mimeType: buf.mimeType,
      bytesTransferred: buf.size,
      speedBytesPerSec: buf.size / elapsedSec,
      status: 'completed',
      startedAt: buf.startedAt,
      completedAt: Date.now(),
      downloadUrl,
    });
    managed.incomingCurrent = null;
  }

  private async waitForFileChannelOpen(managed: ManagedPeer, timeoutMs = 3500): Promise<RTCDataChannel | null> {
    const ch = managed.fileChannel;
    if (!ch) return null;
    if (ch.readyState === 'open') return ch;
    if (ch.readyState === 'closing' || ch.readyState === 'closed') return null;

    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        ch.removeEventListener('open', onOpen);
        resolve(ch.readyState === 'open' ? ch : null);
      }, timeoutMs);

      const onOpen = () => {
        window.clearTimeout(timer);
        ch.removeEventListener('open', onOpen);
        resolve(ch);
      };
      ch.addEventListener('open', onOpen);
    });
  }

  async sendFiles(peerId: string, files: File[]) {
    const managed = this.peers.get(peerId);
    if (!managed) return;

    for (const file of files) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      managed.outgoingQueue.push({ id, file, cancelled: false });
      this.callbacks.onTransferUpdate({
        id,
        peerId,
        peerName: managed.peerName,
        direction: 'outgoing',
        name: file.name,
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        bytesTransferred: 0,
        speedBytesPerSec: 0,
        status: 'queued',
        startedAt: Date.now(),
      });
    }

    if (!managed.isSendingFile) {
      void this.processOutgoingQueue(managed);
    }
  }

  cancelTransfer(peerId: string, transferId: string) {
    const managed = this.peers.get(peerId);
    if (!managed) return;
    managed.cancelledIds.add(transferId);
    const queued = managed.outgoingQueue.find((q) => q.id === transferId);
    if (queued) queued.cancelled = true;
    if (managed.controlChannel && managed.controlChannel.readyState === 'open') {
      managed.controlChannel.send(JSON.stringify({ type: 'file-cancel', id: transferId }));
    } else if (managed.relayFallbackActive) {
      this.sendSignalToPeer(managed, managed.peerId, {
        sessionId: managed.sessionId,
        relay: { kind: 'file-cancel', id: transferId },
      });
    }
  }

  sendSnippet(peerId: string, text: string) {
    const managed = this.peers.get(peerId);
    if (!managed) return false;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (managed.controlChannel && managed.controlChannel.readyState === 'open') {
      managed.controlChannel.send(JSON.stringify({ type: 'snippet', id, text }));
    } else if (managed.relayFallbackActive) {
      this.sendSignalToPeer(managed, managed.peerId, {
        sessionId: managed.sessionId,
        relay: { kind: 'snippet', id, text },
      });
    } else {
      return false;
    }

    this.callbacks.onTextSnippet({
      id,
      peerId,
      peerName: managed.peerName,
      direction: 'outgoing',
      text,
      timestamp: Date.now(),
    });
    return true;
  }

  private async processOutgoingQueue(managed: ManagedPeer) {
    managed.isSendingFile = true;

    while (managed.outgoingQueue.length > 0) {
      const item = managed.outgoingQueue.shift()!;
      if (item.cancelled || managed.cancelledIds.has(item.id)) {
        this.callbacks.onTransferUpdate({
          id: item.id,
          peerId: managed.peerId,
          peerName: managed.peerName,
          direction: 'outgoing',
          name: item.file.name,
          size: item.file.size,
          mimeType: item.file.type || 'application/octet-stream',
          bytesTransferred: 0,
          speedBytesPerSec: 0,
          status: 'cancelled',
          startedAt: Date.now(),
        });
        continue;
      }

      const ch = managed.relayFallbackActive
        ? managed.fileChannel?.readyState === 'open'
          ? managed.fileChannel
          : null
        : await this.waitForFileChannelOpen(managed, 3500);

      if (ch && ch.readyState === 'open') {
        await this.sendFileOverDataChannel(managed, ch, item);
      } else if (managed.relayFallbackActive) {
        await this.sendFileOverRelay(managed, item);
      } else {
        this.callbacks.onTransferUpdate({
          id: item.id,
          peerId: managed.peerId,
          peerName: managed.peerName,
          direction: 'outgoing',
          name: item.file.name,
          size: item.file.size,
          mimeType: item.file.type || 'application/octet-stream',
          bytesTransferred: 0,
          speedBytesPerSec: 0,
          status: 'error',
          startedAt: Date.now(),
          error: 'Data channel not open',
        });
      }
    }

    managed.isSendingFile = false;
  }

  private async sendFileOverDataChannel(
    managed: ManagedPeer,
    ch: RTCDataChannel,
    item: OutgoingQueueItem
  ) {
    const startedAt = Date.now();
    let offset = 0;
    let lastTickAt = performance.now();
    let lastTickBytes = 0;
    let speed = 0;

    ch.send(
      JSON.stringify({
        type: 'file-meta',
        id: item.id,
        name: item.file.name,
        size: item.file.size,
        mimeType: item.file.type || 'application/octet-stream',
      })
    );

    this.callbacks.onTransferUpdate({
      id: item.id,
      peerId: managed.peerId,
      peerName: managed.peerName,
      direction: 'outgoing',
      name: item.file.name,
      size: item.file.size,
      mimeType: item.file.type || 'application/octet-stream',
      bytesTransferred: 0,
      speedBytesPerSec: 0,
      status: 'transferring',
      startedAt,
    });

    while (offset < item.file.size) {
      if (item.cancelled || managed.cancelledIds.has(item.id) || ch.readyState !== 'open') {
        break;
      }

      if (ch.bufferedAmount >= HIGH_WATER_MARK) {
        await new Promise<void>((resolve) => {
          const onLow = () => {
            ch.removeEventListener('bufferedamountlow', onLow);
            resolve();
          };
          ch.addEventListener('bufferedamountlow', onLow);
          window.setTimeout(() => {
            ch.removeEventListener('bufferedamountlow', onLow);
            resolve();
          }, 120);
        });
      }

      const slice = item.file.slice(offset, offset + CHUNK_SIZE);
      const buf = await slice.arrayBuffer();
      if (ch.readyState !== 'open') break;
      ch.send(buf);
      offset += buf.byteLength;

      const now = performance.now();
      const dt = (now - lastTickAt) / 1000;
      if (dt >= 0.25 || offset >= item.file.size) {
        speed = dt > 0 ? (offset - lastTickBytes) / dt : speed;
        lastTickAt = now;
        lastTickBytes = offset;
        this.callbacks.onTransferUpdate({
          id: item.id,
          peerId: managed.peerId,
          peerName: managed.peerName,
          direction: 'outgoing',
          name: item.file.name,
          size: item.file.size,
          mimeType: item.file.type || 'application/octet-stream',
          bytesTransferred: offset,
          speedBytesPerSec: speed,
          status: 'transferring',
          startedAt,
        });
      }
    }

    this.emitFileFinishState(managed, item, offset, startedAt);
  }

  private async sendFileOverRelay(managed: ManagedPeer, item: OutgoingQueueItem) {
    const startedAt = Date.now();
    let offset = 0;
    let seq = 0;
    let lastTickAt = performance.now();
    let lastTickBytes = 0;
    let speed = 0;

    this.sendSignalToPeer(managed, managed.peerId, {
      sessionId: managed.sessionId,
      relay: {
        kind: 'file-meta',
        id: item.id,
        name: item.file.name,
        size: item.file.size,
        mimeType: item.file.type || 'application/octet-stream',
      },
    });

    this.callbacks.onTransferUpdate({
      id: item.id,
      peerId: managed.peerId,
      peerName: managed.peerName,
      direction: 'outgoing',
      name: item.file.name,
      size: item.file.size,
      mimeType: item.file.type || 'application/octet-stream',
      bytesTransferred: 0,
      speedBytesPerSec: 0,
      status: 'transferring',
      startedAt,
    });

    while (offset < item.file.size) {
      if (item.cancelled || managed.cancelledIds.has(item.id) || managed.phase === 'disconnected') {
        break;
      }

      const slice = item.file.slice(offset, offset + RELAY_CHUNK_SIZE);
      const buf = await slice.arrayBuffer();
      this.sendSignalToPeer(managed, managed.peerId, {
        sessionId: managed.sessionId,
        relay: {
          kind: 'file-chunk',
          id: item.id,
          seq: seq++,
          dataB64: arrayBufferToBase64(buf),
        },
      });
      offset += buf.byteLength;

      const now = performance.now();
      const dt = (now - lastTickAt) / 1000;
      if (dt >= 0.2 || offset >= item.file.size) {
        speed = dt > 0 ? (offset - lastTickBytes) / dt : speed;
        lastTickAt = now;
        lastTickBytes = offset;
        this.callbacks.onTransferUpdate({
          id: item.id,
          peerId: managed.peerId,
          peerName: managed.peerName,
          direction: 'outgoing',
          name: item.file.name,
          size: item.file.size,
          mimeType: item.file.type || 'application/octet-stream',
          bytesTransferred: offset,
          speedBytesPerSec: speed,
          status: 'transferring',
          startedAt,
        });
      }

      // Gentle pacing so signaling WebSocket stays responsive
      await new Promise((r) => window.setTimeout(r, 14));
    }

    this.emitFileFinishState(managed, item, offset, startedAt);
  }

  private emitFileFinishState(
    managed: ManagedPeer,
    item: OutgoingQueueItem,
    offset: number,
    startedAt: number
  ) {
    if (item.cancelled || managed.cancelledIds.has(item.id)) {
      this.callbacks.onTransferUpdate({
        id: item.id,
        peerId: managed.peerId,
        peerName: managed.peerName,
        direction: 'outgoing',
        name: item.file.name,
        size: item.file.size,
        mimeType: item.file.type || 'application/octet-stream',
        bytesTransferred: offset,
        speedBytesPerSec: 0,
        status: 'cancelled',
        startedAt,
      });
    } else if (offset >= item.file.size) {
      const elapsed = Math.max((Date.now() - startedAt) / 1000, 0.05);
      this.callbacks.onTransferUpdate({
        id: item.id,
        peerId: managed.peerId,
        peerName: managed.peerName,
        direction: 'outgoing',
        name: item.file.name,
        size: item.file.size,
        mimeType: item.file.type || 'application/octet-stream',
        bytesTransferred: item.file.size,
        speedBytesPerSec: item.file.size / elapsed,
        status: 'completed',
        startedAt,
        completedAt: Date.now(),
      });
    } else {
      this.callbacks.onTransferUpdate({
        id: item.id,
        peerId: managed.peerId,
        peerName: managed.peerName,
        direction: 'outgoing',
        name: item.file.name,
        size: item.file.size,
        mimeType: item.file.type || 'application/octet-stream',
        bytesTransferred: offset,
        speedBytesPerSec: 0,
        status: 'error',
        startedAt,
        error: 'Connection interrupted',
      });
    }
  }

  setScreenQualityPreset(preset: ScreenQualityPreset) {
    this.screenPreset = preset;
    for (const managed of this.peers.values()) {
      for (const sender of managed.pc.getSenders()) {
        if (sender.track?.kind === 'video') {
          this.applySenderPreset(sender, 'video');
        }
      }
    }
  }

  attachLocalScreenStream(stream: MediaStream | null) {
    this.localScreenStream = stream;

    for (const managed of this.peers.values()) {
      const { pc } = managed;
      const existingSenders = pc.getSenders();

      if (!stream) {
        for (const sender of existingSenders) {
          if (sender.track) {
            pc.removeTrack(sender);
          }
        }
        if (managed.controlChannel && managed.controlChannel.readyState === 'open') {
          managed.controlChannel.send(JSON.stringify({ type: 'screen-stopped' }));
        } else if (managed.relayFallbackActive) {
          this.sendSignalToPeer(managed, managed.peerId, {
            sessionId: managed.sessionId,
            relay: { kind: 'screen-stopped' },
          });
        }
        continue;
      }

      for (const track of stream.getTracks()) {
        const matchingSender = existingSenders.find((s) => s.track?.kind === track.kind);
        if (matchingSender) {
          matchingSender.replaceTrack(track);
          this.applySenderPreset(matchingSender, track.kind);
        } else {
          const sender = pc.addTrack(track, stream);
          this.applySenderPreset(sender, track.kind);
        }
      }
    }

    this.ensureRelayScreenCaptureRunning();
  }

  private async applySenderPreset(sender: RTCRtpSender, kind: string) {
    if (kind !== 'video') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      if (this.screenPreset === 'crisp') {
        params.encodings[0].maxBitrate = 4_500_000;
        params.encodings[0].maxFramerate = 30;
        params.degradationPreference = 'maintain-resolution';
      } else if (this.screenPreset === 'smooth') {
        params.encodings[0].maxBitrate = 6_500_000;
        params.encodings[0].maxFramerate = 60;
        params.degradationPreference = 'maintain-framerate';
      } else {
        params.encodings[0].maxBitrate = 1_500_000;
        params.encodings[0].maxFramerate = 24;
        params.degradationPreference = 'balanced';
      }
      await sender.setParameters(params);
    } catch {
      // Some browsers restrict certain encoding parameters
    }
  }

  // Zero-Server Manual QR / Pairing Code SDP Handshake
  async createManualOffer(): Promise<{ peerId: string; token: string }> {
    const manualPeerId = `manual-${Math.random().toString(36).slice(2, 8)}`;
    const managed = this.createManagedPeer(manualPeerId, 'Direct Paired Device', manualPeerId, true, true);
    managed.polite = false;
    managed.diag.polite = false;

    this.peers.set(manualPeerId, managed);
    this.wireManualPeer(managed);

    const control = managed.pc.createDataChannel('control', { ordered: true });
    this.setupControlChannel(managed, control);
    const fileCh = managed.pc.createDataChannel('file-transfer', { ordered: true });
    this.setupFileChannel(managed, fileCh);

    if (this.localScreenStream) {
      for (const track of this.localScreenStream.getTracks()) {
        managed.pc.addTrack(track, this.localScreenStream);
      }
    }

    const offer = await managed.pc.createOffer();
    await managed.pc.setLocalDescription(offer);
    await this.waitForIceComplete(managed.pc, 2000);

    const token = encodePairingToken({
      v: 1,
      kind: 'offer',
      peerId: this.myPeerId,
      name: this.myName,
      sdp: serializeDescription(managed.pc.localDescription!),
    } satisfies ManualPairingTokenPayload);

    return { peerId: manualPeerId, token };
  }

  async acceptManualOfferAndCreateAnswer(
    offerToken: string
  ): Promise<{ peerId: string; peerName: string; answerToken: string }> {
    const parsed = decodePairingToken<ManualPairingTokenPayload>(offerToken);
    if (parsed.v !== 1 || parsed.kind !== 'offer' || !parsed.sdp) {
      throw new Error('Invalid pairing offer token');
    }

    const remotePeerId = parsed.peerId || `manual-${Math.random().toString(36).slice(2, 8)}`;
    const remoteName = parsed.name || 'Direct Paired Device';

    const managed = this.createManagedPeer(remotePeerId, remoteName, remotePeerId, false, true);
    managed.polite = true;
    managed.diag.polite = true;

    this.peers.set(remotePeerId, managed);
    this.wireManualPeer(managed);

    await managed.pc.setRemoteDescription(parsed.sdp);
    const answer = await managed.pc.createAnswer();
    await managed.pc.setLocalDescription(answer);
    await this.waitForIceComplete(managed.pc, 2000);

    const answerToken = encodePairingToken({
      v: 1,
      kind: 'answer',
      peerId: this.myPeerId,
      name: this.myName,
      sdp: serializeDescription(managed.pc.localDescription!),
    } satisfies ManualPairingTokenPayload);

    return { peerId: remotePeerId, peerName: remoteName, answerToken };
  }

  async completeManualAnswer(manualPeerId: string, answerToken: string): Promise<string> {
    const parsed = decodePairingToken<ManualPairingTokenPayload>(answerToken);
    if (parsed.v !== 1 || parsed.kind !== 'answer' || !parsed.sdp) {
      throw new Error('Invalid pairing answer token');
    }
    const managed = this.peers.get(manualPeerId);
    if (!managed) {
      throw new Error('Pending manual pairing session not found');
    }
    managed.peerName = parsed.name || managed.peerName;
    await managed.pc.setRemoteDescription(parsed.sdp);
    this.syncPhaseFromStates(managed);
    return managed.peerName;
  }

  private wireManualPeer(managed: ManagedPeer) {
    const { pc, peerId } = managed;

    pc.onnegotiationneeded = async () => {
      if (!managed.controlChannel || managed.controlChannel.readyState !== 'open') {
        return;
      }
      if (managed.makingOffer || pc.signalingState !== 'stable') return;
      try {
        managed.makingOffer = true;
        const offer = await pc.createOffer();
        if (pc.signalingState !== 'stable') return;
        await pc.setLocalDescription(offer);
        if (pc.localDescription) {
          managed.controlChannel.send(
            JSON.stringify({
              type: 'rtc-signal',
              payload: { sdp: serializeDescription(pc.localDescription) },
            })
          );
        }
      } catch {
        // Ignore negotiation errors
      } finally {
        managed.makingOffer = false;
      }
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate && managed.controlChannel && managed.controlChannel.readyState === 'open') {
        managed.controlChannel.send(
          JSON.stringify({ type: 'rtc-signal', payload: { candidate: candidate.toJSON() } })
        );
      }
    };

    pc.onconnectionstatechange = () => {
      this.syncPhaseFromStates(managed);
    };

    pc.oniceconnectionstatechange = () => {
      this.syncPhaseFromStates(managed);
    };

    pc.ondatachannel = (event) => {
      if (event.channel.label === 'control') this.setupControlChannel(managed, event.channel);
      else if (event.channel.label === 'file-transfer') this.setupFileChannel(managed, event.channel);
    };

    pc.ontrack = (event) => {
      const stream = event.streams[0] || new MediaStream([event.track]);
      managed.remoteStream = stream;
      this.callbacks.onRemoteStream(peerId, stream);
    };
  }

  private waitForIceComplete(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }, timeoutMs);

      const onState = () => {
        if (pc.iceGatheringState === 'complete') {
          window.clearTimeout(timer);
          pc.removeEventListener('icegatheringstatechange', onState);
          resolve();
        }
      };
      pc.addEventListener('icegatheringstatechange', onState);
    });
  }

  private startStatsLoop(managed: ManagedPeer) {
    this.stopStatsLoop(managed);
    managed.statsTimer = window.setInterval(async () => {
      if (managed.pc.connectionState !== 'connected' && managed.pc.iceConnectionState !== 'connected') {
        return;
      }
      try {
        const report = await managed.pc.getStats();
        let activePairId = '';
        const candidates = new Map<string, Record<string, unknown>>();
        const stats: IcePathStats = {
          candidateType: 'unknown',
          protocol: 'udp',
          rttMs: null,
          availableBitrateKbps: null,
        };

        let bytesSent = 0;
        let bytesRecv = 0;

        report.forEach((entry) => {
          if (entry.type === 'transport' && entry.selectedCandidatePairId) {
            activePairId = entry.selectedCandidatePairId;
          } else if (entry.type === 'local-candidate' || entry.type === 'remote-candidate') {
            candidates.set(entry.id, entry as Record<string, unknown>);
          } else if (entry.type === 'inbound-rtp' && entry.kind === 'video') {
            stats.videoWidth = entry.frameWidth;
            stats.videoHeight = entry.frameHeight;
            stats.videoFps = entry.framesPerSecond ? Math.round(entry.framesPerSecond) : undefined;
            bytesRecv += entry.bytesReceived || 0;
          } else if (entry.type === 'outbound-rtp' && entry.kind === 'video') {
            stats.videoWidth = entry.frameWidth;
            stats.videoHeight = entry.frameHeight;
            stats.videoFps = entry.framesPerSecond ? Math.round(entry.framesPerSecond) : undefined;
            bytesSent += entry.bytesSent || 0;
          }
        });

        report.forEach((entry) => {
          if (entry.type === 'candidate-pair' && (entry.id === activePairId || entry.nominated)) {
            const localCand = candidates.get(entry.localCandidateId);
            const remoteCand = candidates.get(entry.remoteCandidateId);
            const cType = (localCand?.candidateType as IcePathStats['candidateType']) || 'unknown';
            stats.candidateType = cType;
            stats.protocol = String(localCand?.protocol || 'udp').toLowerCase();
            stats.localAddress = localCand?.address ? String(localCand.address) : undefined;
            stats.remoteAddress = remoteCand?.address ? String(remoteCand.address) : undefined;
            stats.rttMs =
              typeof entry.currentRoundTripTime === 'number'
                ? Math.round(entry.currentRoundTripTime * 1000)
                : null;
            stats.availableBitrateKbps =
              typeof entry.availableOutgoingBitrate === 'number'
                ? Math.round(entry.availableOutgoingBitrate / 1000)
                : null;
          }
        });

        const now = performance.now();
        const dt = (now - managed.prevStatsTs) / 1000;
        if (dt > 0.2) {
          const totalDelta = bytesSent - managed.prevBytesSent + (bytesRecv - managed.prevBytesRecv);
          if (totalDelta > 0) {
            stats.videoBitrateKbps = Math.round((totalDelta * 8) / dt / 1000);
          }
          managed.prevBytesSent = bytesSent;
          managed.prevBytesRecv = bytesRecv;
          managed.prevStatsTs = now;
        }

        this.callbacks.onStatsUpdate(managed.peerId, stats);
      } catch {
        // Ignore stats errors during teardown
      }
    }, 1500);
  }

  private stopStatsLoop(managed: ManagedPeer) {
    if (managed.statsTimer) {
      window.clearInterval(managed.statsTimer);
      managed.statsTimer = null;
    }
  }

  closePeer(peerId: string) {
    const managed = this.peers.get(peerId);
    if (!managed) return;
    this.clearTimers(managed);
    this.stopStatsLoop(managed);
    this.cleanupRelayScreenReceiver(managed);
    try {
      managed.controlChannel?.close();
      managed.fileChannel?.close();
      managed.pc.close();
    } catch {
      // Ignore
    }
    this.peers.delete(peerId);
    this.ensureRelayScreenCaptureRunning();
    this.callbacks.onRemoteStream(peerId, null);
    this.callbacks.onPhaseChange(peerId, 'disconnected');
  }

  destroyAll() {
    this.stopRelayScreenCapture();
    for (const peerId of Array.from(this.peers.keys())) {
      this.closePeer(peerId);
    }
  }
}
