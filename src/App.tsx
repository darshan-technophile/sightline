import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  FileUp,
  Info,
  Laptop,
  Maximize,
  Minimize,
  Monitor,
  Pencil,
  QrCode,
  Radio,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Tablet,
  Wifi,
  X,
} from 'lucide-react';
import { FileTransferPanel } from '@/src/components/FileTransferPanel';
import { FloatingTextBeam } from '@/src/components/FloatingTextBeam';
import { ManualPairModal, RoomQrModal } from '@/src/components/ManualPairModal';
import { ScreenStage } from '@/src/components/ScreenStage';
import {
  createPeerId,
  detectDeviceEnvironment,
  getSavedDeviceName,
  saveDeviceName,
} from '@/src/lib/device';
import { DiscoveryClient } from '@/src/lib/discovery';
import { WebRTCManager } from '@/src/lib/webrtc';
import type {
  DeviceKind,
  DiscoveryTransportMode,
  FileTransferItem,
  IcePathStats,
  PeerConnectionPhase,
  PeerDiagnostics,
  PeerInfo,
  ScreenQualityPreset,
  TextSnippetItem,
} from '@/src/types/p2p';

type MobileTab = 'devices' | 'screen' | 'files' | 'about';

function DeviceIcon({ kind }: { kind: DeviceKind }) {
  if (kind === 'mobile') return <Smartphone className="w-4 h-4" />;
  if (kind === 'tablet') return <Tablet className="w-4 h-4" />;
  if (kind === 'laptop') return <Laptop className="w-4 h-4" />;
  return <Monitor className="w-4 h-4" />;
}

function generateRoomCode(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

export default function App() {
  const env = useMemo(() => detectDeviceEnvironment(), []);
  const myPeerId = useMemo(() => createPeerId(), []);

  const initialRoom = useMemo(() => {
    if (typeof window === 'undefined') return '';
    return new URLSearchParams(window.location.search).get('room')?.trim() || '';
  }, []);

  const [mobileTab, setMobileTab] = useState<MobileTab>('devices');

  // Collapsible UI states across every workspace section
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [thisDeviceOpen, setThisDeviceOpen] = useState(true);
  const [discoveryOpen, setDiscoveryOpen] = useState(true);
  const [peersOpen, setPeersOpen] = useState(true);
  const [aboutOpen, setAboutOpen] = useState(true);

  const [isSiteFullscreen, setIsSiteFullscreen] = useState(false);

  const [deviceName, setDeviceName] = useState<string>(() =>
    getSavedDeviceName(env.defaultName)
  );
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(deviceName);

  const [discoveryScope, setDiscoveryScope] = useState<'lan' | 'room'>(
    initialRoom ? 'room' : 'lan'
  );
  const [roomCode, setRoomCode] = useState<string>(initialRoom || generateRoomCode());
  const [activeRoomId, setActiveRoomId] = useState<string>(initialRoom);
  const [lanOnlyIce, setLanOnlyIce] = useState<boolean>(false);
  const [allowRelayFallback, setAllowRelayFallback] = useState<boolean>(true);

  const [transportMode, setTransportMode] = useState<DiscoveryTransportMode>('offline');
  const [networkLabel, setNetworkLabel] = useState<string>('Scanning local network');
  const [discoveredPeers, setDiscoveredPeers] = useState<PeerInfo[]>([]);
  const [manualPeers, setManualPeers] = useState<PeerInfo[]>([]);

  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const [peerPhases, setPeerPhases] = useState<Record<string, PeerConnectionPhase>>({});
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream | null>>({});
  const [iceStatsByPeer, setIceStatsByPeer] = useState<Record<string, IcePathStats>>({});
  const [diagnosticsByPeer, setDiagnosticsByPeer] = useState<Record<string, PeerDiagnostics>>({});
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(false);

  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(null);
  const [qualityPreset, setQualityPreset] = useState<ScreenQualityPreset>('crisp');

  const [transfers, setTransfers] = useState<FileTransferItem[]>([]);
  const [snippets, setSnippets] = useState<TextSnippetItem[]>([]);
  const [autoDownload, setAutoDownload] = useState<boolean>(true);

  const [roomQrOpen, setRoomQrOpen] = useState(false);
  const [manualPairOpen, setManualPairOpen] = useState(false);
  const [bannerError, setBannerError] = useState<string>('');

  const autoDownloadRef = useRef(autoDownload);
  autoDownloadRef.current = autoDownload;
  const triggeredDownloadsRef = useRef<Set<string>>(new Set());

  const allPeers = useMemo(() => {
    const map = new Map<string, PeerInfo>();
    for (const p of discoveredPeers) map.set(p.peerId, p);
    for (const p of manualPeers) {
      if (!map.has(p.peerId)) map.set(p.peerId, p);
    }
    return Array.from(map.values());
  }, [discoveredPeers, manualPeers]);

  const allPeersRef = useRef(allPeers);
  allPeersRef.current = allPeers;

  const discoveryRef = useRef<DiscoveryClient | null>(null);
  const rtcRef = useRef<WebRTCManager | null>(null);

  useEffect(() => {
    const onFsChange = () => {
      setIsSiteFullscreen(document.fullscreenElement === document.documentElement);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleSiteFullscreen = async () => {
    try {
      if (document.fullscreenElement === document.documentElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen rejection if restricted by browser/iframe
    }
  };

  useEffect(() => {
    const rtc = new WebRTCManager(myPeerId, deviceName, {
      onPhaseChange: (peerId, phase) => {
        setPeerPhases((prev) => ({ ...prev, [peerId]: phase }));
        if (phase === 'connected') {
          setSelectedPeerId((curr) => curr || peerId);
          setBannerError('');
        } else if (phase === 'failed') {
          setInspectorOpen(true);
          setBannerError(
            'Peer link timed out before completing ICE handshake. Expand Connection Inspector in the Devices panel to see which stage blocked, or try Direct Pair.'
          );
        }
      },
      onRemoteStream: (peerId, stream) => {
        setRemoteStreams((prev) => ({ ...prev, [peerId]: stream }));
        if (stream) {
          setSelectedPeerId((curr) => curr || peerId);
          setMobileTab('screen');
        }
      },
      onStatsUpdate: (peerId, stats) => {
        setIceStatsByPeer((prev) => ({ ...prev, [peerId]: stats }));
      },
      onDiagnosticsUpdate: (peerId, diag) => {
        setDiagnosticsByPeer((prev) => ({ ...prev, [peerId]: diag }));
      },
      onTransferUpdate: (item) => {
        setTransfers((prev) => {
          const idx = prev.findIndex((t) => t.id === item.id);
          if (idx === -1) return [item, ...prev];
          const copy = [...prev];
          copy[idx] = item;
          return copy;
        });

        if (
          item.direction === 'incoming' &&
          item.status === 'completed' &&
          item.downloadUrl &&
          autoDownloadRef.current &&
          !triggeredDownloadsRef.current.has(item.id)
        ) {
          triggeredDownloadsRef.current.add(item.id);
          const a = document.createElement('a');
          a.href = item.downloadUrl;
          a.download = item.name;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        }
      },
      onTextSnippet: (snippet) => {
        setSnippets((prev) => [snippet, ...prev]);
        setSelectedPeerId((curr) => curr || snippet.peerId);
      },
      onSendSignal: (peerId, payload) => {
        discoveryRef.current?.sendSignal(peerId, payload);
      },
    });

    rtcRef.current = rtc;

    const discovery = new DiscoveryClient(
      {
        peerId: myPeerId,
        name: deviceName,
        deviceKind: env.deviceKind,
        os: env.os,
        browser: env.browser,
        roomId: activeRoomId,
      },
      {
        onPeersChanged: (peers, netLabel) => {
          setDiscoveredPeers(peers);
          setNetworkLabel(netLabel);
        },
        onSignal: (from, payload) => {
          const matched = allPeersRef.current.find((p) => p.peerId === from);
          rtc.handleSignal(from, matched?.name || 'Nearby Device', payload);
        },
        onModeChanged: (mode) => {
          setTransportMode(mode);
        },
      }
    );

    discoveryRef.current = discovery;
    discovery.start();

    return () => {
      discovery.destroy();
      rtc.destroyAll();
    };
    // Initialize once per session; identity & room updates flow via updateIdentity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myPeerId]);

  useEffect(() => {
    rtcRef.current?.setIdentity(deviceName);
    discoveryRef.current?.updateIdentity({
      name: deviceName,
      roomId: activeRoomId,
    });
  }, [deviceName, activeRoomId]);

  useEffect(() => {
    rtcRef.current?.setLanOnlyIce(lanOnlyIce);
    rtcRef.current?.setAllowRelayFallback(allowRelayFallback && !lanOnlyIce);
  }, [lanOnlyIce, allowRelayFallback]);

  const handleSaveName = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = nameDraft.trim() || env.defaultName;
    setDeviceName(cleaned);
    setNameDraft(cleaned);
    saveDeviceName(cleaned);
    setEditingName(false);
  };

  const handleScopeSwitch = (scope: 'lan' | 'room') => {
    setDiscoveryScope(scope);
    if (scope === 'lan') {
      setActiveRoomId('');
    } else {
      const code = roomCode.trim() || generateRoomCode();
      setRoomCode(code);
      setActiveRoomId(code);
    }
  };

  const handleJoinRoom = (e: React.FormEvent) => {
    e.preventDefault();
    const code = roomCode.trim();
    if (!code) return;
    setDiscoveryScope('room');
    setActiveRoomId(code);
  };

  const handleConnectPeer = useCallback(
    (peer: PeerInfo) => {
      setSelectedPeerId(peer.peerId);
      const currentPhase = peerPhases[peer.peerId] || 'idle';
      if (currentPhase === 'connected' || currentPhase === 'connecting') return;
      rtcRef.current?.connectToPeer(peer.peerId, peer.name);
    },
    [peerPhases]
  );

  const handleDisconnectPeer = (peerId: string) => {
    discoveryRef.current?.sendSignal(peerId, { hangup: true });
    rtcRef.current?.closePeer(peerId);
  };

  const handleStartScreenShare = async () => {
    setBannerError('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      setBannerError(
        'Screen capture is not supported by this mobile/browser engine. You can still view shared desktop screens and transfer files P2P.'
      );
      setMobileTab('screen');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: qualityPreset === 'smooth' ? { ideal: 60, max: 60 } : { ideal: 30, max: 60 },
        },
        audio: true,
      });

      stream.getVideoTracks().forEach((track) => {
        track.onended = () => {
          setLocalScreenStream(null);
          rtcRef.current?.attachLocalScreenStream(null);
        };
      });

      setLocalScreenStream(stream);
      rtcRef.current?.attachLocalScreenStream(stream);
      setMobileTab('screen');
    } catch (err) {
      if (err instanceof Error && err.name !== 'NotAllowedError') {
        setBannerError(err.message || 'Could not start screen sharing.');
      }
    }
  };

  const handleStopScreenShare = () => {
    if (localScreenStream) {
      localScreenStream.getTracks().forEach((t) => t.stop());
      setLocalScreenStream(null);
      rtcRef.current?.attachLocalScreenStream(null);
    }
  };

  const handleQualityChange = (preset: ScreenQualityPreset) => {
    setQualityPreset(preset);
    rtcRef.current?.setScreenQualityPreset(preset);
  };

  const activePeer = useMemo(
    () => allPeers.find((p) => p.peerId === selectedPeerId) || null,
    [allPeers, selectedPeerId]
  );

  const activePhase: PeerConnectionPhase = activePeer
    ? peerPhases[activePeer.peerId] || 'idle'
    : 'idle';

  const activeRemoteStream = activePeer ? remoteStreams[activePeer.peerId] || null : null;
  const activeStats = activePeer ? iceStatsByPeer[activePeer.peerId] || null : null;
  const activeDiag = activePeer ? diagnosticsByPeer[activePeer.peerId] || null : null;

  const roomInviteUrl = useMemo(() => {
    if (typeof window === 'undefined') return '';
    const url = new URL(window.location.href);
    url.searchParams.set('room', activeRoomId || roomCode);
    return url.toString();
  }, [activeRoomId, roomCode]);

  const transportLabel =
    transportMode === 'websocket'
      ? 'Live LAN Discovery'
      : transportMode === 'relay-wss'
        ? 'Serverless Relay (WSS)'
        : transportMode === 'http-poll'
          ? 'Network Poll Discovery'
          : transportMode === 'local-tab'
            ? 'Local Tab Discovery'
            : 'Reconnecting';

  return (
    <div className="brutal-canvas min-h-screen flex flex-col text-[#F4F4F5] pb-24 lg:pb-16">
      {/* Top Bar Contract: 3 zones separated by gap-8 */}
      <header className="lg:sticky lg:top-0 z-30 border-b-2 border-[#3F3F46] bg-[#09090B]/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-4 sm:gap-8 px-4 sm:px-6 py-3">
          <a
            href="/"
            className="font-display text-xl font-extrabold tracking-tight text-[#F4F4F5] whitespace-nowrap shrink-0"
          >
            SightLIne
          </a>

          <nav className="hidden lg:flex items-center gap-6 text-sm font-medium text-[#A1A1AA]">
            <a
              href="#nearby-devices"
              className="hover:text-[#FACC15] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
            >
              Nearby Devices
            </a>
            <a
              href="#screen-stage"
              className="hover:text-[#FACC15] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
            >
              Screen Stage
            </a>
            <a
              href="#file-drop"
              className="hover:text-[#FACC15] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
            >
              File Drop
            </a>
            <button
              type="button"
              onClick={() => setManualPairOpen(true)}
              className="hover:text-[#FACC15] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Direct Pair
            </button>
            <a
              href="#about-section"
              className="hover:text-[#FACC15] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0"
            >
              About
            </a>
          </nav>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={toggleSiteFullscreen}
              aria-label={isSiteFullscreen ? 'Exit website fullscreen' : 'Fullscreen entire website'}
              title="Fullscreen entire website"
              className="brutal-btn-outline min-h-[40px] inline-flex items-center gap-1.5 bg-[#18181B] px-3 py-2 text-xs font-semibold text-[#F4F4F5] whitespace-nowrap shrink-0 cursor-pointer"
            >
              {isSiteFullscreen ? (
                <Minimize className="w-3.5 h-3.5 text-[#FACC15]" />
              ) : (
                <Maximize className="w-3.5 h-3.5 text-[#FACC15]" />
              )}
              <span className="hidden sm:inline">
                {isSiteFullscreen ? 'Exit Fullscreen' : 'Site Fullscreen'}
              </span>
            </button>

            {localScreenStream ? (
              <button
                type="button"
                onClick={handleStopScreenShare}
                className="brutal-btn min-h-[40px] px-4 py-2 text-xs font-bold text-white bg-[#DC2626] hover:bg-[#EF4444] whitespace-nowrap shrink-0 cursor-pointer"
              >
                Stop Sharing
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStartScreenShare}
                className="brutal-btn min-h-[40px] px-4 py-2 text-xs font-bold text-[#09090B] bg-[#FACC15] hover:bg-[#FDE047] whitespace-nowrap shrink-0 cursor-pointer"
              >
                Share Screen
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main 1440px Responsive Workspace */}
      <main
        className={`mx-auto w-full max-w-[1440px] flex-1 px-4 sm:px-6 py-5 sm:py-7 grid grid-cols-1 gap-6 items-start ${
          sidebarCollapsed ? 'lg:grid-cols-[56px_1fr]' : 'lg:grid-cols-[340px_1fr]'
        }`}
      >
        {/* Left Rail: Collapsible Devices & Discovery Panel */}
        <aside
          id="nearby-devices"
          className={`${mobileTab === 'devices' ? 'block' : 'hidden'} lg:block brutal-panel ${
            sidebarCollapsed ? 'lg:p-2' : 'p-5'
          } flex flex-col gap-4`}
        >
          {/* Sidebar Header + Collapse Toggle */}
          <div className="flex items-center justify-between gap-2">
            {!sidebarCollapsed ? (
              <span className="font-display text-sm font-bold text-[#F4F4F5]">
                Devices & Network
              </span>
            ) : null}

            <button
              type="button"
              onClick={() => setSidebarCollapsed((c) => !c)}
              aria-expanded={!sidebarCollapsed}
              aria-label={sidebarCollapsed ? 'Expand devices sidebar' : 'Collapse devices sidebar'}
              title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              className="hidden lg:flex min-h-[36px] min-w-[36px] items-center justify-center border-2 border-[#3F3F46] bg-[#09090B] text-[#E4E4E7] hover:border-[#FACC15] hover:text-[#FACC15] cursor-pointer"
            >
              {sidebarCollapsed ? (
                <ChevronRight className="w-4 h-4" />
              ) : (
                <ChevronLeft className="w-4 h-4" />
              )}
            </button>
          </div>

          {sidebarCollapsed ? (
            <div className="hidden lg:flex flex-col items-center gap-3 py-2">
              <button
                type="button"
                onClick={() => setSidebarCollapsed(false)}
                title={`${allPeers.length} discovered devices`}
                className="min-h-[36px] min-w-[36px] flex flex-col items-center justify-center border-2 border-[#3F3F46] bg-[#09090B] text-[#FACC15] cursor-pointer"
              >
                <Wifi className="w-4 h-4" />
                <span className="font-mono text-[10px] font-bold tabular-nums">
                  {allPeers.length}
                </span>
              </button>
            </div>
          ) : (
            <>
              {/* Collapsible: This Device */}
              <div className="pb-4 border-b-2 border-[#27272A]">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setThisDeviceOpen((o) => !o)}
                    aria-expanded={thisDeviceOpen}
                    className="min-h-[36px] flex items-center gap-2 text-xs font-semibold text-[#A1A1AA] hover:text-[#F4F4F5] cursor-pointer"
                  >
                    {thisDeviceOpen ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                    <span>This Device</span>
                  </button>
                  <span className="text-xs font-mono tabular-nums text-[#71717A]">
                    {myPeerId}
                  </span>
                </div>

                {thisDeviceOpen ? (
                  <>
                    {editingName ? (
                      <form onSubmit={handleSaveName} className="mt-2 flex items-center gap-1.5">
                        <input
                          type="text"
                          value={nameDraft}
                          onChange={(e) => setNameDraft(e.target.value)}
                          maxLength={40}
                          autoFocus
                          className="min-h-[44px] flex-1 min-w-0 border-2 border-[#FACC15] bg-[#09090B] px-3 py-1.5 text-sm font-medium text-[#F4F4F5] focus:outline-none"
                        />
                        <button
                          type="submit"
                          aria-label="Save name"
                          className="brutal-btn min-h-[44px] min-w-[44px] flex items-center justify-center bg-[#FACC15] text-[#09090B] hover:bg-[#FDE047] cursor-pointer"
                        >
                          <Check className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setNameDraft(deviceName);
                            setEditingName(false);
                          }}
                          aria-label="Cancel rename"
                          className="min-h-[44px] min-w-[44px] flex items-center justify-center border-2 border-[#3F3F46] bg-[#18181B] text-[#A1A1AA] hover:text-[#F4F4F5] cursor-pointer"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </form>
                    ) : (
                      <div className="mt-1.5 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="text-[#FACC15]">
                            <DeviceIcon kind={env.deviceKind} />
                          </span>
                          <span className="text-sm font-bold text-[#F4F4F5] truncate">
                            {deviceName}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setNameDraft(deviceName);
                            setEditingName(true);
                          }}
                          aria-label="Rename this device"
                          className="min-h-[44px] min-w-[44px] flex items-center justify-center text-[#A1A1AA] hover:text-[#FACC15] hover:bg-[#1E1E24] transition-colors cursor-pointer shrink-0"
                        >
                          <Pencil className="w-4 h-4" />
                        </button>
                      </div>
                    )}

                    <div className="mt-1 text-xs text-[#A1A1AA]">
                      {env.os} · {env.browser} · {networkLabel}
                    </div>
                  </>
                ) : null}
              </div>

              {/* Collapsible: Discovery Mode */}
              <div className="pb-4 border-b-2 border-[#27272A] flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => setDiscoveryOpen((o) => !o)}
                    aria-expanded={discoveryOpen}
                    className="min-h-[36px] flex items-center gap-2 text-xs font-semibold text-[#E4E4E7] hover:text-[#FACC15] cursor-pointer"
                  >
                    {discoveryOpen ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                    <span>Discovery Mode</span>
                  </button>
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-[#A1A1AA]">
                    <Radio
                      className={`w-3.5 h-3.5 ${
                        transportMode === 'websocket' || transportMode === 'http-poll'
                          ? 'text-[#4ADE80]'
                          : 'text-[#FACC15]'
                      }`}
                    />
                    <span>{transportLabel}</span>
                  </span>
                </div>

                {discoveryOpen ? (
                  <>
                    <div className="grid grid-cols-2 border-2 border-[#3F3F46] bg-[#09090B] p-0.5">
                      <button
                        type="button"
                        onClick={() => handleScopeSwitch('lan')}
                        className={`min-h-[44px] sm:min-h-[36px] py-1.5 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                          discoveryScope === 'lan'
                            ? 'bg-[#FACC15] text-[#09090B]'
                            : 'text-[#A1A1AA] hover:text-[#F4F4F5]'
                        }`}
                      >
                        Same Network
                      </button>
                      <button
                        type="button"
                        onClick={() => handleScopeSwitch('room')}
                        className={`min-h-[44px] sm:min-h-[36px] py-1.5 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                          discoveryScope === 'room'
                            ? 'bg-[#FACC15] text-[#09090B]'
                            : 'text-[#A1A1AA] hover:text-[#F4F4F5]'
                        }`}
                      >
                        Room / QR
                      </button>
                    </div>

                    {discoveryScope === 'room' ? (
                      <form onSubmit={handleJoinRoom} className="flex items-center gap-2">
                        <input
                          type="text"
                          value={roomCode}
                          onChange={(e) => setRoomCode(e.target.value)}
                          placeholder="Room PIN"
                          maxLength={24}
                          className="min-h-[44px] flex-1 min-w-0 border-2 border-[#3F3F46] bg-[#09090B] px-3 py-1.5 font-mono text-xs text-[#F4F4F5] focus:border-[#FACC15] focus:outline-none"
                        />
                        <button
                          type="submit"
                          className="brutal-btn-outline min-h-[44px] bg-[#18181B] px-3.5 py-1.5 text-xs font-semibold text-[#F4F4F5] cursor-pointer shrink-0"
                        >
                          Join
                        </button>
                        <button
                          type="button"
                          onClick={() => setRoomQrOpen(true)}
                          title="Show QR code for this room"
                          aria-label="Show Room QR code"
                          className="brutal-btn-outline min-h-[44px] min-w-[44px] flex items-center justify-center bg-[#18181B] text-[#FACC15] cursor-pointer shrink-0"
                        >
                          <QrCode className="w-4 h-4" />
                        </button>
                      </form>
                    ) : (
                      <div className="flex items-center justify-between gap-2 text-xs text-[#A1A1AA]">
                        <span>Auto-discovering devices on Wi-Fi / LAN.</span>
                        <button
                          type="button"
                          onClick={() => {
                            handleScopeSwitch('room');
                            setRoomQrOpen(true);
                          }}
                          className="min-h-[36px] font-semibold text-[#FACC15] hover:underline whitespace-nowrap cursor-pointer shrink-0"
                        >
                          QR Invite
                        </button>
                      </div>
                    )}

                    <label className="min-h-[44px] sm:min-h-[32px] flex items-center justify-between gap-2 text-xs text-[#D4D4D8] cursor-pointer select-none">
                      <span className="inline-flex items-center gap-2">
                        <ShieldCheck className="w-4 h-4 text-[#A1A1AA]" />
                        <span>Strict LAN-Only (No STUN/Relay)</span>
                      </span>
                      <input
                        type="checkbox"
                        checked={lanOnlyIce}
                        onChange={(e) => setLanOnlyIce(e.target.checked)}
                        className="h-4 w-4 border-2 border-[#52525B] bg-[#09090B] accent-[#FACC15]"
                      />
                    </label>

                    {!lanOnlyIce ? (
                      <label className="min-h-[40px] sm:min-h-[30px] flex items-center justify-between gap-2 text-xs text-[#A1A1AA] cursor-pointer select-none">
                        <span className="inline-flex items-center gap-2">
                          <Wifi className="w-3.5 h-3.5 text-[#A1A1AA]" />
                          <span>Auto Relay Fallback (if UDP blocked)</span>
                        </span>
                        <input
                          type="checkbox"
                          checked={allowRelayFallback}
                          onChange={(e) => setAllowRelayFallback(e.target.checked)}
                          className="h-4 w-4 border-2 border-[#52525B] bg-[#09090B] accent-[#FACC15]"
                        />
                      </label>
                    ) : null}
                  </>
                ) : null}
              </div>

              {/* Collapsible: Discovered Devices List */}
              <div className="flex-1 flex flex-col gap-3 min-h-0">
                <div className="flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => setPeersOpen((o) => !o)}
                    aria-expanded={peersOpen}
                    className="min-h-[36px] flex items-center gap-2 text-xs font-bold text-[#F4F4F5] hover:text-[#FACC15] cursor-pointer"
                  >
                    {peersOpen ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                    <span>Discovered Devices ({allPeers.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      discoveryRef.current?.updateIdentity({
                        name: deviceName,
                        roomId: activeRoomId,
                      })
                    }
                    aria-label="Refresh discovery"
                    className="min-h-[36px] px-2 inline-flex items-center gap-1.5 text-xs text-[#A1A1AA] hover:text-[#FACC15] cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Scan</span>
                  </button>
                </div>

                {peersOpen ? (
                  <>
                    {allPeers.length === 0 ? (
                      <div className="border-2 border-dashed border-[#3F3F46] bg-[#09090B] p-4 text-center">
                        <Wifi className="w-5 h-5 text-[#FACC15] mx-auto mb-2" />
                        <p className="text-xs font-semibold text-[#F4F4F5]">
                          Waiting for another device
                        </p>
                        <p className="mt-1 text-xs text-[#A1A1AA] leading-relaxed">
                          Open SightLIne on a second device on the same network, or pair via Room QR or Direct Pair token.
                        </p>
                        <div className="mt-4 grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              if (discoveryScope !== 'room') handleScopeSwitch('room');
                              setRoomQrOpen(true);
                            }}
                            className="brutal-btn-outline min-h-[44px] bg-[#18181B] px-3 py-2 text-xs font-semibold text-[#F4F4F5] cursor-pointer"
                          >
                            Room QR
                          </button>
                          <button
                            type="button"
                            onClick={() => setManualPairOpen(true)}
                            className="brutal-btn min-h-[44px] bg-[#FACC15] px-3 py-2 text-xs font-bold text-[#09090B] cursor-pointer"
                          >
                            Direct Pair
                          </button>
                        </div>
                      </div>
                    ) : (
                      <ul className="divide-y-2 divide-[#27272A]">
                        {allPeers.map((peer) => {
                          const phase = peerPhases[peer.peerId] || 'idle';
                          const isSelected = selectedPeerId === peer.peerId;
                          const isConnected = phase === 'connected';
                          const isConnecting =
                            phase === 'connecting' || phase === 'reconnecting';
                          const hasRemoteScreen = Boolean(remoteStreams[peer.peerId]);

                          return (
                            <li
                              key={peer.peerId}
                              className={`py-3 px-2 -mx-2 transition-colors ${
                                isSelected ? 'bg-[#1E1E24]' : 'hover:bg-[#18181B]'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() => handleConnectPeer(peer)}
                                  className="min-h-[48px] flex items-center gap-3 min-w-0 text-left flex-1 cursor-pointer"
                                >
                                  <span
                                    className={`flex h-9 w-9 shrink-0 items-center justify-center border-2 ${
                                      isConnected
                                        ? 'border-[#22C55E] bg-[#052E16] text-[#4ADE80]'
                                        : 'border-[#3F3F46] bg-[#09090B] text-[#E4E4E7]'
                                    }`}
                                  >
                                    <DeviceIcon kind={peer.deviceKind} />
                                  </span>
                                  <div className="min-w-0">
                                    <div className="text-sm font-bold text-[#F4F4F5] truncate">
                                      {peer.name}
                                    </div>
                                    <div className="text-[11px] text-[#A1A1AA] truncate">
                                      {peer.os} · {peer.browser}
                                      {hasRemoteScreen ? ' · Sharing screen' : ''}
                                    </div>
                                  </div>
                                </button>

                                {isConnected ? (
                                  <button
                                    type="button"
                                    onClick={() => handleDisconnectPeer(peer.peerId)}
                                    className="min-h-[44px] px-3 text-xs font-bold text-[#4ADE80] hover:text-[#F87171] transition-colors shrink-0 cursor-pointer"
                                  >
                                    Connected
                                  </button>
                                ) : isConnecting ? (
                                  <button
                                    type="button"
                                    onClick={() => handleDisconnectPeer(peer.peerId)}
                                    title="Cancel linking"
                                    className="min-h-[44px] inline-flex items-center gap-1.5 px-2.5 text-xs font-bold text-[#FACC15] hover:text-[#F87171] shrink-0 cursor-pointer"
                                  >
                                    <span>Linking...</span>
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                ) : phase === 'failed' ? (
                                  <button
                                    type="button"
                                    onClick={() => handleConnectPeer(peer)}
                                    className="brutal-btn min-h-[44px] bg-[#DC2626] px-3.5 py-1.5 text-xs font-bold text-white shrink-0 cursor-pointer"
                                  >
                                    Retry
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => handleConnectPeer(peer)}
                                    className="brutal-btn min-h-[44px] bg-[#FACC15] px-3.5 py-1.5 text-xs font-bold text-[#09090B] shrink-0 cursor-pointer"
                                  >
                                    Connect
                                  </button>
                                )}
                              </div>

                              {isConnected ? (
                                <div className="mt-2 grid grid-cols-2 gap-2 lg:hidden">
                                  <button
                                    type="button"
                                    onClick={() => setMobileTab('screen')}
                                    className="brutal-btn-outline min-h-[40px] bg-[#09090B] text-xs font-semibold text-[#F4F4F5] cursor-pointer"
                                  >
                                    Open Screen
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setMobileTab('files')}
                                    className="brutal-btn-outline min-h-[40px] bg-[#09090B] text-xs font-semibold text-[#F4F4F5] cursor-pointer"
                                  >
                                    Send Files
                                  </button>
                                </div>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    )}

                    <button
                      type="button"
                      onClick={() => setManualPairOpen(true)}
                      className="lg:hidden brutal-btn-outline min-h-[44px] w-full bg-[#18181B] px-4 py-2 text-xs font-semibold text-[#E4E4E7] cursor-pointer"
                    >
                      Direct Serverless Pair (Offer / Answer)
                    </button>
                  </>
                ) : null}
              </div>

              {/* Collapsible: Live WebRTC Connection Inspector */}
              <div className="pt-3 border-t-2 border-[#27272A]">
                <button
                  type="button"
                  onClick={() => setInspectorOpen((o) => !o)}
                  aria-expanded={inspectorOpen}
                  className="min-h-[36px] w-full flex items-center justify-between text-xs font-semibold text-[#A1A1AA] hover:text-[#FACC15] cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    {inspectorOpen ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                    <span>Connection Inspector</span>
                  </span>
                  <span className="font-mono text-[11px] text-[#71717A]">
                    {activeDiag ? activeDiag.iceConnectionState : 'idle'}
                  </span>
                </button>

                {inspectorOpen ? (
                  <div className="mt-2.5 border-2 border-[#27272A] bg-[#09090B] p-3 font-mono text-[11px] text-[#D4D4D8] space-y-1.5">
                    <div className="flex justify-between gap-2">
                      <span className="text-[#71717A]">Signaling:</span>
                      <span className="text-[#F4F4F5]">{transportMode}</span>
                    </div>
                    {activeDiag ? (
                      <>
                        <div className="flex justify-between gap-2">
                          <span className="text-[#71717A]">SDP / ICE:</span>
                          <span>
                            {activeDiag.signalingState} · {activeDiag.iceConnectionState}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[#71717A]">Conn / Gather:</span>
                          <span>
                            {activeDiag.connectionState} · {activeDiag.iceGatheringState}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[#71717A]">Signals O/A:</span>
                          <span>
                            ↑{activeDiag.offersSent}/{activeDiag.answersSent} · ↓
                            {activeDiag.offersReceived}/{activeDiag.answersReceived}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[#71717A]">ICE Cands:</span>
                          <span>
                            ↑{activeDiag.candidatesSent} / ↓{activeDiag.candidatesReceived}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[#71717A]">Local Paths:</span>
                          <span>
                            ip:{activeDiag.hostIpCandidates} mdns:{activeDiag.hostMdnsCandidates} stun:{activeDiag.srflxCandidates} turn:{activeDiag.relayCandidates}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[#71717A]">Channels:</span>
                          <span>
                            ctrl:{activeDiag.controlChannelState} · file:{activeDiag.fileChannelState}
                          </span>
                        </div>
                        {activeDiag.iceRestarted || activeDiag.relayFallbackActive ? (
                          <div className="text-[#FACC15]">
                            Recovery: {activeDiag.iceRestarted ? 'ICE Restarted ' : ''}
                            {activeDiag.relayFallbackActive ? '· Relay Fallback Active' : ''}
                          </div>
                        ) : null}
                        {activeDiag.lastError ? (
                          <div className="text-[#F87171] break-words">
                            Error: {activeDiag.lastError}
                          </div>
                        ) : null}
                        {activeDiag.hint ? (
                          <div className="font-sans text-[11px] text-[#FACC15] leading-snug pt-1 border-t border-[#27272A]">
                            {activeDiag.hint}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="font-sans text-[#71717A]">
                        Select or connect to a peer to inspect live SDP, ICE candidates, and channel states.
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            </>
          )}
        </aside>

        {/* Right Workspace: Screen Stage + File Transfer */}
        <div
          className={`${
            mobileTab === 'screen' || mobileTab === 'files' ? 'flex' : 'hidden'
          } lg:flex flex-col gap-6 min-w-0`}
        >
          {bannerError ? (
            <div className="flex items-center justify-between gap-4 border-2 border-[#EF4444] bg-[#450A0A] px-4 py-3 text-xs text-[#FECACA]">
              <span>{bannerError}</span>
              <button
                type="button"
                onClick={() => setBannerError('')}
                aria-label="Dismiss error"
                className="min-h-[36px] min-w-[36px] flex items-center justify-center text-[#FECACA] hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          ) : null}

          <div className={`${mobileTab === 'screen' ? 'block' : 'hidden'} lg:block`}>
            <ScreenStage
              activePeer={activePeer}
              connectionPhase={activePhase}
              remoteStream={activeRemoteStream}
              localStream={localScreenStream}
              iceStats={activeStats}
              qualityPreset={qualityPreset}
              onQualityChange={handleQualityChange}
              onStartShare={handleStartScreenShare}
              onStopShare={handleStopScreenShare}
            />
          </div>

          <div className={`${mobileTab === 'files' ? 'block' : 'hidden'} lg:block`}>
            <FileTransferPanel
              activePeer={activePeer}
              connectionPhase={activePhase}
              transfers={transfers}
              autoDownload={autoDownload}
              onToggleAutoDownload={setAutoDownload}
              onSendFiles={(files) => {
                if (activePeer) {
                  rtcRef.current?.sendFiles(activePeer.peerId, files);
                }
              }}
              onCancelTransfer={(transferId) => {
                if (activePeer) {
                  rtcRef.current?.cancelTransfer(activePeer.peerId, transferId);
                }
              }}
              onClearCompleted={() => {
                setTransfers((prev) =>
                  prev.filter((t) => t.status === 'queued' || t.status === 'transferring')
                );
              }}
            />
          </div>
        </div>
      </main>

      {/* Collapsible About Section */}
      <footer
        id="about-section"
        className={`${
          mobileTab === 'about' ? 'block' : 'hidden'
        } lg:block mx-auto w-full max-w-[1440px] px-4 sm:px-6 pb-6`}
      >
        <div className="brutal-panel px-5 sm:px-6 py-4 sm:py-5 flex flex-col gap-4">
          <div className="flex items-center justify-between gap-4">
            <h2 className="font-display text-lg font-bold text-[#F4F4F5]">
              About SightLIne
            </h2>
            <button
              type="button"
              onClick={() => setAboutOpen((o) => !o)}
              aria-expanded={aboutOpen}
              aria-label={aboutOpen ? 'Collapse About section' : 'Expand About section'}
              className="min-h-[38px] min-w-[38px] flex items-center justify-center border-2 border-[#3F3F46] bg-[#09090B] text-[#E4E4E7] hover:border-[#FACC15] hover:text-[#FACC15] cursor-pointer"
            >
              {aboutOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
          </div>

          {aboutOpen ? (
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-5 pt-1 border-t-2 border-[#27272A]">
              <p className="text-sm text-[#D4D4D8] leading-relaxed max-w-xl pt-3 md:pt-0">
                Made by <span className="font-bold text-[#FACC15]">Darshan</span> — direct local-network screen mirroring and peer-to-peer file sharing with zero server uploads.
              </p>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 shrink-0">
                <a
                  href="https://github.com/darshan-technophile"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="brutal-btn-outline min-h-[44px] inline-flex items-center justify-between sm:justify-center gap-2 bg-[#18181B] px-4 py-2.5 text-xs font-semibold text-[#F4F4F5] hover:text-[#FACC15] whitespace-nowrap"
                >
                  <span>GitHub · darshan-technophile</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                </a>
                <a
                  href="https://linkedin.com/in/darshan-saravanan"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="brutal-btn-outline min-h-[44px] inline-flex items-center justify-between sm:justify-center gap-2 bg-[#18181B] px-4 py-2.5 text-xs font-semibold text-[#F4F4F5] hover:text-[#FACC15] whitespace-nowrap"
                >
                  <span>LinkedIn · darshan-saravanan</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                </a>
              </div>
            </div>
          ) : null}
        </div>
      </footer>

      {/* Floating Draggable & Collapsible Text Beam Window */}
      <FloatingTextBeam
        activePeer={activePeer}
        connectionPhase={activePhase}
        snippets={snippets}
        onSendSnippet={(text) => {
          if (activePeer) {
            rtcRef.current?.sendSnippet(activePeer.peerId, text);
          }
        }}
      />

      {/* Mobile Bottom Thumb Navigation Bar */}
      <nav
        aria-label="Mobile workspace navigation"
        className="lg:hidden fixed bottom-0 inset-x-0 z-40 h-16 border-t-2 border-[#3F3F46] bg-[#141418]/95 backdrop-blur-md grid grid-cols-4"
      >
        {(
          [
            {
              id: 'devices',
              label: allPeers.length > 0 ? `Devices (${allPeers.length})` : 'Devices',
              icon: Wifi,
            },
            { id: 'screen', label: 'Screen', icon: Monitor },
            { id: 'files', label: 'Files', icon: FileUp },
            { id: 'about', label: 'About', icon: Info },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = mobileTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setMobileTab(tab.id)}
              className={`min-h-[44px] flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
                active
                  ? 'bg-[#FACC15] text-[#09090B] font-bold'
                  : 'text-[#A1A1AA] hover:text-[#F4F4F5]'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span className="text-[11px] leading-none whitespace-nowrap">{tab.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Modals */}
      <RoomQrModal
        open={roomQrOpen}
        roomUrl={roomInviteUrl}
        roomCode={activeRoomId || roomCode}
        onClose={() => setRoomQrOpen(false)}
      />

      <ManualPairModal
        open={manualPairOpen}
        onClose={() => setManualPairOpen(false)}
        onCreateOffer={() => rtcRef.current!.createManualOffer()}
        onAcceptOffer={(token) => rtcRef.current!.acceptManualOfferAndCreateAnswer(token)}
        onCompleteAnswer={(peerId, token) => rtcRef.current!.completeManualAnswer(peerId, token)}
        onPairedPeerCreated={(peerId, name) => {
          setManualPeers((prev) => {
            if (prev.some((p) => p.peerId === peerId)) return prev;
            return [
              ...prev,
              {
                peerId,
                name,
                deviceKind: 'desktop',
                os: 'Direct P2P',
                browser: 'Manual Pair',
                roomId: '',
                networkLabel: 'Direct Serverless Link',
                sameSubnet: true,
                joinedAt: Date.now(),
                source: 'manual',
              },
            ];
          });
          setSelectedPeerId(peerId);
        }}
      />
    </div>
  );
}
