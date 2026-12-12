export type DeviceKind = 'desktop' | 'laptop' | 'mobile' | 'tablet';

export interface PeerInfo {
  peerId: string;
  name: string;
  deviceKind: DeviceKind;
  os: string;
  browser: string;
  roomId: string;
  networkLabel: string;
  sameSubnet: boolean;
  joinedAt: number;
  source: 'ws' | 'relay-wss' | 'http' | 'broadcast' | 'manual';
}

export type PeerConnectionPhase =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed';

export interface IcePathStats {
  candidateType: 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown';
  protocol: string;
  localAddress?: string;
  remoteAddress?: string;
  rttMs: number | null;
  availableBitrateKbps: number | null;
  videoWidth?: number;
  videoHeight?: number;
  videoFps?: number;
  videoBitrateKbps?: number;
}

export interface PeerDiagnostics {
  peerId: string;
  signalingState: RTCSignalingState | 'closed';
  iceGatheringState: RTCIceGatheringState;
  iceConnectionState: RTCIceConnectionState;
  connectionState: RTCPeerConnectionState;
  polite: boolean;
  offersSent: number;
  offersReceived: number;
  answersSent: number;
  answersReceived: number;
  candidatesSent: number;
  candidatesReceived: number;
  hostIpCandidates: number;
  hostMdnsCandidates: number;
  srflxCandidates: number;
  relayCandidates: number;
  iceRestarted: boolean;
  turnFallbackActive: boolean;
  relayFallbackActive: boolean;
  controlChannelState: RTCDataChannelState | 'none';
  fileChannelState: RTCDataChannelState | 'none';
  lastError?: string;
  hint?: string;
}

export type TransferDirection = 'outgoing' | 'incoming';
export type TransferStatus =
  | 'queued'
  | 'transferring'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface FileTransferItem {
  id: string;
  peerId: string;
  peerName: string;
  direction: TransferDirection;
  name: string;
  size: number;
  mimeType: string;
  bytesTransferred: number;
  speedBytesPerSec: number;
  status: TransferStatus;
  startedAt: number;
  completedAt?: number;
  downloadUrl?: string;
  error?: string;
}

export interface TextSnippetItem {
  id: string;
  peerId: string;
  peerName: string;
  direction: TransferDirection;
  text: string;
  timestamp: number;
}

export type ScreenQualityPreset = 'crisp' | 'smooth' | 'compact';

export interface RelayPayload {
  kind:
    | 'relay-activate'
    | 'relay-ack'
    | 'snippet'
    | 'file-meta'
    | 'file-chunk'
    | 'file-ack'
    | 'file-cancel'
    | 'screen-frame'
    | 'screen-stopped';
  id?: string;
  text?: string;
  name?: string;
  size?: number;
  mimeType?: string;
  seq?: number;
  dataB64?: string;
  dataUrl?: string;
}

export interface SignalPayload {
  sessionId?: string;
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  bundledCandidates?: RTCIceCandidateInit[];
  requestRestart?: boolean;
  enableTurn?: boolean;
  relay?: RelayPayload;
  hangup?: boolean;
}

export type DiscoveryTransportMode =
  | 'websocket'
  | 'relay-wss'
  | 'http-poll'
  | 'local-tab'
  | 'offline';
