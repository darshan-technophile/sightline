import { decodePairingToken, encodePairingToken } from '@/src/lib/device';
import type {
  FileTransferItem,
  IcePathStats,
  PeerConnectionPhase,
  PeerDiagnostics,
  ScreenQualityPreset,
  SignalPayload,
  TextSnippetItem,
} from '@/src/types/p2p';

const CHUNK_SIZE = 16384; // 16 KB: universally safe max message size across all WebRTC browsers
const HIGH_WATER_MARK = 1024 * 1024; // 1 MB buffer ceiling
const LOW_WATER_THRESHOLD = 262144; // 256 KB resume threshold
const RECOVERY_DELAY_MS = 6_500;
const CONNECT_TIMEOUT_MS = 20_000;

const STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:openrelay.metered.ca:80' },
];

const TURN_FALLBACK_SERVERS: RTCIceServer[] = [
  {
    urls: 'turn:openrelay.metered.ca:80',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turn:openrelay.metered.ca:443',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turns:openrelay.metered.ca:443',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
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
  pc: RTCPeerConnection;
  controlChannel: RTCDataChannel | null;
  fileChannel: RTCDataChannel | null;
  makingOffer: boolean;
  ignoreOffer: boolean;
  polite: boolean;
  isCaller: boolean;
  isManual: boolean;
  needsNegotiation: boolean;
  bundledSent: boolean;
  phase: PeerConnectionPhase;
  remoteStream: MediaStream | null;
  localCandidates: RTCIceCandidateInit[];
  pendingCandidates: RTCIceCandidateInit[];
  signalQueue: Promise<void>;
  recoveryTimer: number | null;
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

export class WebRTCManager {
  private myPeerId: string;
  private myName: string;
  private lanOnlyIce = false;
  private allowTurnFallback = true;
  private callbacks: PeerConnectionCallbacks;
  private peers = new Map<string, ManagedPeer>();
  private localScreenStream: MediaStream | null = null;
  private screenPreset: ScreenQualityPreset = 'crisp';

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

  setAllowTurnFallback(allow: boolean) {
    this.allowTurnFallback = allow;
  }

  getIceConfig(includeTurn = false): RTCConfiguration {
    if (this.lanOnlyIce) {
      // Strictly local host / mDNS .local ICE candidates — zero external STUN/TURN touched
      return { iceServers: [], iceCandidatePoolSize: 2 };
    }
    const iceServers = includeTurn
      ? [...STUN_SERVERS, ...TURN_FALLBACK_SERVERS]
      : [...STUN_SERVERS];
    return {
      iceServers,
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

    const managed = this.createManagedPeer(peerId, peerName, true, false);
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

    // Ensure initial offer fires deterministically even if a browser delays onnegotiationneeded
    queueMicrotask(() => {
      if (
        this.peers.get(peerId) === managed &&
        managed.diag.offersSent === 0 &&
        !managed.makingOffer &&
        managed.pc.signalingState === 'stable'
      ) {
        this.triggerNegotiation(managed, false);
      }
    });

    return managed;
  }

  private createManagedPeer(
    peerId: string,
    peerName: string,
    isCaller: boolean,
    isManual: boolean
  ): ManagedPeer {
    const pc = new RTCPeerConnection(this.getIceConfig(false));
    const polite = this.myPeerId < peerId;

    return {
      peerId,
      peerName,
      pc,
      controlChannel: null,
      fileChannel: null,
      makingOffer: false,
      ignoreOffer: false,
      polite,
      isCaller,
      isManual,
      needsNegotiation: false,
      bundledSent: false,
      phase: 'connecting',
      remoteStream: null,
      localCandidates: [],
      pendingCandidates: [],
      signalQueue: Promise.resolve(),
      recoveryTimer: null,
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
    if (!managed) {
      managed = this.createReceiverPeer(fromPeerId, fromName);
    }

    // Serialize signaling per peer so early ICE candidates are never processed out-of-order
    // before setRemoteDescription completes.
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

    if (payload.enableTurn && !this.lanOnlyIce && this.allowTurnFallback && !managed.diag.turnFallbackActive) {
      this.applyTurnConfig(managed);
    }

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

        // Explicit rollback on polite peer prevents InvalidStateError in Safari/Chromium glare
        if (offerCollision && pc.signalingState !== 'stable') {
          try {
            await pc.setLocalDescription({ type: 'rollback' });
          } catch {
            // Browser handles implicit rollback on setRemoteDescription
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

  private createReceiverPeer(peerId: string, peerName: string): ManagedPeer {
    const managed = this.createManagedPeer(peerId, peerName, false, false);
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
          sdp: serializeDescription(pc.localDescription),
          enableTurn: managed.diag.turnFallbackActive || undefined,
        });
      }
    } catch (err) {
      managed.diag.lastError = err instanceof Error ? err.message : 'Offer creation failed';
    } finally {
      managed.makingOffer = false;
      this.emitDiagnostics(managed);
    }
  }

  private applyTurnConfig(managed: ManagedPeer) {
    if (this.lanOnlyIce || !this.allowTurnFallback) return;
    try {
      managed.pc.setConfiguration(this.getIceConfig(true));
      managed.diag.turnFallbackActive = true;
    } catch {
      // Some older browsers do not allow setConfiguration mid-session
    }
  }

  private setPeerPhase(managed: ManagedPeer, phase: PeerConnectionPhase) {
    managed.phase = phase;
    if (phase === 'connected') {
      this.clearTimers(managed);
      this.startStatsLoop(managed);
    } else if (phase === 'failed' || phase === 'disconnected') {
      this.clearTimers(managed);
      this.stopStatsLoop(managed);
    }
    this.emitDiagnostics(managed);
    this.callbacks.onPhaseChange(managed.peerId, phase);
  }

  private startTimers(managed: ManagedPeer) {
    this.clearTimers(managed);

    // Stage 2 automatic recovery: if direct host + STUN hasn't connected after 6.5s,
    // escalate with TURN relay fallback (if enabled) and trigger a fresh ICE restart.
    managed.recoveryTimer = window.setTimeout(() => {
      if (
        this.peers.get(managed.peerId) !== managed ||
        managed.phase === 'connected' ||
        managed.pc.connectionState === 'connected'
      ) {
        return;
      }

      if (!this.lanOnlyIce && this.allowTurnFallback && !managed.diag.turnFallbackActive) {
        this.applyTurnConfig(managed);
      }

      if (managed.isCaller || !managed.polite) {
        this.triggerNegotiation(managed, true);
      } else {
        this.sendSignalToPeer(managed, managed.peerId, {
          enableTurn: managed.diag.turnFallbackActive || undefined,
          requestRestart: true,
        });
      }
      this.emitDiagnostics(managed);
    }, RECOVERY_DELAY_MS);

    managed.connectTimer = window.setTimeout(() => {
      if (
        this.peers.get(managed.peerId) === managed &&
        managed.phase === 'connecting' &&
        managed.pc.connectionState !== 'connected'
      ) {
        this.setPeerPhase(managed, 'failed');
      }
    }, CONNECT_TIMEOUT_MS);
  }

  private clearTimers(managed: ManagedPeer) {
    if (managed.recoveryTimer) {
      window.clearTimeout(managed.recoveryTimer);
      managed.recoveryTimer = null;
    }
    if (managed.connectTimer) {
      window.clearTimeout(managed.connectTimer);
      managed.connectTimer = null;
    }
  }

  private buildDiagnosticsHint(managed: ManagedPeer): string | undefined {
    const { diag } = managed;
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
      diag.hostMdnsCandidates > 0 &&
      diag.relayCandidates === 0
    ) {
      return this.lanOnlyIce
        ? 'Only .local mDNS candidates exist and Strict LAN-Only ICE is on. Uncheck Strict LAN-Only ICE to allow STUN/TURN.'
        : 'Browser masked LAN IPs with .local mDNS; escalating to TURN relay if router blocks mDNS or NAT hairpinning.';
    }
    if (managed.phase === 'failed') {
      return this.lanOnlyIce
        ? 'Direct LAN handshake timed out. Uncheck Strict LAN-Only ICE and click Retry.'
        : 'Handshake timed out across local & STUN/TURN paths. Check Wi-Fi AP/Client Isolation or use Direct Pair.';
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
    managed.diag.hint = this.buildDiagnosticsHint(managed);
    this.callbacks.onDiagnosticsUpdate(managed.peerId, { ...managed.diag });
  }

  private syncPhaseFromStates(managed: ManagedPeer) {
    const connState = managed.pc.connectionState;
    const iceState = managed.pc.iceConnectionState;

    if (
      connState === 'connected' ||
      iceState === 'connected' ||
      iceState === 'completed' ||
      managed.controlChannel?.readyState === 'open' ||
      managed.fileChannel?.readyState === 'open'
    ) {
      if (managed.phase !== 'connected') {
        this.setPeerPhase(managed, 'connected');
      } else {
        this.emitDiagnostics(managed);
      }
      return;
    }

    if (connState === 'failed' || iceState === 'failed') {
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
      this.triggerNegotiation(managed, false);
    };

    pc.onsignalingstatechange = () => {
      this.emitDiagnostics(managed);
      if (pc.signalingState === 'stable' && managed.needsNegotiation && !managed.makingOffer) {
        this.triggerNegotiation(managed, false);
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
        this.sendSignalToPeer(managed, peerId, { candidate: json });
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
          managed.cancelledIds.add(msg.id);
          const queued = managed.outgoingQueue.find((q) => q.id === msg.id);
          if (queued) queued.cancelled = true;
          if (managed.incomingCurrent && managed.incomingCurrent.id === msg.id) {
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

  private async waitForFileChannelOpen(managed: ManagedPeer, timeoutMs = 4000): Promise<RTCDataChannel | null> {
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
      this.processOutgoingQueue(managed);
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
    }
  }

  sendSnippet(peerId: string, text: string) {
    const managed = this.peers.get(peerId);
    if (!managed || !managed.controlChannel || managed.controlChannel.readyState !== 'open') return false;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    managed.controlChannel.send(JSON.stringify({ type: 'snippet', id, text }));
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

      const ch = await this.waitForFileChannelOpen(managed, 4000);
      if (!ch || ch.readyState !== 'open') {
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
          error: 'Data channel not open yet',
        });
        continue;
      }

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

    managed.isSendingFile = false;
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
    const managed = this.createManagedPeer(manualPeerId, 'Direct Paired Device', true, true);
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

    const managed = this.createManagedPeer(remotePeerId, remoteName, false, true);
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
    try {
      managed.controlChannel?.close();
      managed.fileChannel?.close();
      managed.pc.close();
    } catch {
      // Ignore
    }
    this.peers.delete(peerId);
    this.callbacks.onRemoteStream(peerId, null);
    this.callbacks.onPhaseChange(peerId, 'disconnected');
  }

  destroyAll() {
    for (const peerId of Array.from(this.peers.keys())) {
      this.closePeer(peerId);
    }
  }
}
