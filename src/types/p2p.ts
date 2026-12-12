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
  source: 'ws' | 'http' | 'broadcast' | 'manual';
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

export interface SignalPayload {
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  hangup?: boolean;
}

export type DiscoveryTransportMode = 'websocket' | 'http-poll' | 'local-tab' | 'offline';
