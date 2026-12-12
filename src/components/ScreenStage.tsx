import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Maximize2,
  Minimize2,
  Monitor,
  MonitorUp,
  PictureInPicture2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  IcePathStats,
  PeerConnectionPhase,
  PeerInfo,
  ScreenQualityPreset,
} from '@/src/types/p2p';

interface ScreenStageProps {
  activePeer: PeerInfo | null;
  connectionPhase: PeerConnectionPhase;
  remoteStream: MediaStream | null;
  localStream: MediaStream | null;
  iceStats: IcePathStats | null;
  qualityPreset: ScreenQualityPreset;
  onQualityChange: (preset: ScreenQualityPreset) => void;
  onStartShare: () => void;
  onStopShare: () => void;
}

export function ScreenStage({
  activePeer,
  connectionPhase,
  remoteStream,
  localStream,
  iceStats,
  qualityPreset,
  onQualityChange,
  onStartShare,
  onStopShare,
}: ScreenStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pipPreviewRef = useRef<HTMLVideoElement | null>(null);

  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isStreamFullscreen, setIsStreamFullscreen] = useState(false);
  const [showLocalOnMain, setShowLocalOnMain] = useState(false);

  const primaryStream =
    remoteStream && !showLocalOnMain ? remoteStream : localStream || remoteStream;
  const isViewingRemote = Boolean(remoteStream && primaryStream === remoteStream);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || isCollapsed) return;
    if (video.srcObject !== primaryStream) {
      video.srcObject = primaryStream || null;
    }
    if (primaryStream) {
      video.play().catch(() => {});
    }
  }, [primaryStream, isCollapsed]);

  useEffect(() => {
    const pip = pipPreviewRef.current;
    if (!pip || isCollapsed) return;
    const secondary =
      remoteStream && localStream && isViewingRemote
        ? localStream
        : remoteStream && localStream
          ? remoteStream
          : null;
    if (pip.srcObject !== secondary) {
      pip.srcObject = secondary;
    }
    if (secondary) {
      pip.play().catch(() => {});
    }
  }, [remoteStream, localStream, isViewingRemote, isCollapsed]);

  useEffect(() => {
    const onFsChange = () => {
      setIsStreamFullscreen(
        Boolean(stageRef.current && document.fullscreenElement === stageRef.current)
      );
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleStreamFullscreen = async () => {
    if (isCollapsed) {
      setIsCollapsed(false);
      return;
    }
    if (!stageRef.current) return;
    if (document.fullscreenElement === stageRef.current) {
      await document.exitFullscreen().catch(() => {});
    } else {
      await stageRef.current.requestFullscreen().catch(() => {});
    }
  };

  const togglePip = async () => {
    const video = videoRef.current;
    if (!video || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await video.requestPictureInPicture();
      }
    } catch {
      // Ignore PiP rejection
    }
  };

  const icePathLabel =
    iceStats?.candidateType === 'host'
      ? 'Direct LAN (host)'
      : iceStats?.candidateType === 'srflx'
        ? 'NAT Traversal (srflx)'
        : iceStats?.candidateType === 'relay'
          ? 'Relay Fallback'
          : 'P2P Link';

  const resolutionLabel =
    iceStats?.videoWidth && iceStats?.videoHeight
      ? `${iceStats.videoWidth}×${iceStats.videoHeight}`
      : null;

  return (
    <section id="screen-stage" className="brutal-panel p-4 sm:p-5 flex flex-col gap-3.5">
      {/* Stage Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start justify-between gap-2 min-w-0">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="font-display text-xl font-bold tracking-tight text-[#F4F4F5]">
                Screen Stage
              </h2>
              {activePeer ? (
                <span className="text-xs text-[#A1A1AA] font-mono tabular-nums truncate max-w-full">
                  {activePeer.name}
                  {' · '}
                  {connectionPhase === 'connected'
                    ? icePathLabel
                    : connectionPhase === 'connecting'
                      ? 'Negotiating P2P'
                      : connectionPhase === 'reconnecting'
                        ? 'Reconnecting'
                        : 'Ready'}
                  {iceStats?.rttMs !== null && iceStats?.rttMs !== undefined
                    ? ` · ${iceStats.rttMs} ms`
                    : ''}
                  {resolutionLabel ? ` · ${resolutionLabel}` : ''}
                  {iceStats?.videoFps ? ` · ${iceStats.videoFps} fps` : ''}
                </span>
              ) : (
                <span className="text-xs text-[#A1A1AA]">
                  Connect a nearby device to mirror screens directly
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setIsCollapsed((c) => !c)}
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? 'Expand Screen Stage' : 'Collapse Screen Stage'}
            className="sm:hidden min-h-[40px] min-w-[40px] flex items-center justify-center border-2 border-[#3F3F46] bg-[#09090B] text-[#E4E4E7] hover:border-[#FACC15] hover:text-[#FACC15] shrink-0 cursor-pointer"
          >
            {isCollapsed ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {/* Quality Preset Segmented Control */}
          <div
            role="group"
            aria-label="Screen sharing quality preset"
            className="flex items-center border-2 border-[#3F3F46] bg-[#09090B] p-0.5"
          >
            {(
              [
                { id: 'crisp', label: 'Crisp' },
                { id: 'smooth', label: '60 fps' },
                { id: 'compact', label: '720p' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => onQualityChange(opt.id)}
                className={`min-h-[38px] sm:min-h-[34px] px-3 py-1 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  qualityPreset === opt.id
                    ? 'bg-[#FACC15] text-[#09090B]'
                    : 'text-[#A1A1AA] hover:text-[#F4F4F5]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {localStream && remoteStream ? (
            <button
              type="button"
              onClick={() => setShowLocalOnMain((v) => !v)}
              className="brutal-btn-outline min-h-[44px] sm:min-h-[38px] px-3.5 py-2 text-xs font-semibold text-[#F4F4F5] bg-[#18181B] whitespace-nowrap shrink-0 cursor-pointer"
            >
              {isViewingRemote ? 'View My Share' : 'View Remote'}
            </button>
          ) : null}

          <button
            type="button"
            onClick={toggleStreamFullscreen}
            title="Fullscreen only the stream"
            className="brutal-btn-outline min-h-[44px] sm:min-h-[38px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-[#F4F4F5] bg-[#18181B] whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isStreamFullscreen ? (
              <Minimize2 className="w-3.5 h-3.5 text-[#FACC15]" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5 text-[#FACC15]" />
            )}
            <span>{isStreamFullscreen ? 'Exit Stream' : 'Stream FS'}</span>
          </button>

          {localStream ? (
            <button
              type="button"
              onClick={onStopShare}
              className="brutal-btn min-h-[44px] sm:min-h-[38px] px-4 py-2 text-xs font-bold text-white bg-[#DC2626] hover:bg-[#EF4444] whitespace-nowrap shrink-0 cursor-pointer"
            >
              Stop Sharing
            </button>
          ) : (
            <button
              type="button"
              onClick={onStartShare}
              className="brutal-btn min-h-[44px] sm:min-h-[38px] inline-flex items-center gap-2 px-4 py-2 text-xs font-bold text-[#09090B] bg-[#FACC15] hover:bg-[#FDE047] whitespace-nowrap shrink-0 cursor-pointer"
            >
              <MonitorUp className="w-4 h-4" />
              <span>Share Screen</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setIsCollapsed((c) => !c)}
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? 'Expand Screen Stage' : 'Collapse Screen Stage'}
            className="hidden sm:flex min-h-[38px] min-w-[38px] items-center justify-center border-2 border-[#3F3F46] bg-[#09090B] text-[#E4E4E7] hover:border-[#FACC15] hover:text-[#FACC15] shrink-0 cursor-pointer"
          >
            {isCollapsed ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Collapsible Video Viewport */}
      {!isCollapsed ? (
        <div
          ref={stageRef}
          className="brutal-panel-accent relative aspect-video w-full min-h-[220px] sm:min-h-[340px] max-h-[540px] overflow-hidden bg-[#050507]"
        >
          {primaryStream ? (
            <>
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted={!isViewingRemote || isMuted}
                className="h-full w-full object-contain"
              />

              {/* Secondary local/remote PiP thumbnail when both are sharing */}
              {remoteStream && localStream ? (
                <button
                  type="button"
                  onClick={() => setShowLocalOnMain((v) => !v)}
                  title="Swap primary video"
                  className="absolute bottom-14 right-3 sm:right-4 w-28 sm:w-44 aspect-video overflow-hidden border-2 border-[#FACC15] bg-[#09090B] shadow-[3px_3px_0_0_#000000] cursor-pointer transition-transform hover:scale-[1.02]"
                >
                  <video
                    ref={pipPreviewRef}
                    autoPlay
                    playsInline
                    muted
                    className="h-full w-full object-cover"
                  />
                  <span className="absolute bottom-1 left-1.5 bg-[#09090B]/85 px-1.5 py-0.5 text-[10px] font-semibold text-[#F4F4F5]">
                    {isViewingRemote ? 'You' : activePeer?.name}
                  </span>
                </button>
              ) : null}

              {/* Measured contrast scrim overlay for video controls */}
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/90 via-black/45 to-transparent" />
              <div className="absolute inset-x-0 bottom-0 flex items-center justify-between px-3 sm:px-4 py-2 text-[#F4F4F5]">
                <div className="flex items-center gap-2 text-xs text-[#E4E4E7] font-mono tabular-nums truncate">
                  <span className="truncate">
                    {isViewingRemote
                      ? `Viewing ${activePeer?.name || 'Remote Device'}`
                      : 'Broadcasting Screen'}
                  </span>
                  {iceStats?.videoBitrateKbps ? (
                    <span className="shrink-0">{`· ${(iceStats.videoBitrateKbps / 1000).toFixed(1)} Mbps`}</span>
                  ) : null}
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  {isViewingRemote ? (
                    <button
                      type="button"
                      onClick={() => setIsMuted((m) => !m)}
                      aria-label={isMuted ? 'Unmute remote audio' : 'Mute remote audio'}
                      className="min-h-[44px] min-w-[44px] flex items-center justify-center text-[#E4E4E7] hover:text-[#FACC15] hover:bg-white/10 transition-colors cursor-pointer"
                    >
                      {isMuted ? (
                        <VolumeX className="w-4 h-4" />
                      ) : (
                        <Volume2 className="w-4 h-4" />
                      )}
                    </button>
                  ) : null}

                  {typeof document !== 'undefined' && document.pictureInPictureEnabled ? (
                    <button
                      type="button"
                      onClick={togglePip}
                      aria-label="Picture in Picture"
                      className="min-h-[44px] min-w-[44px] flex items-center justify-center text-[#E4E4E7] hover:text-[#FACC15] hover:bg-white/10 transition-colors cursor-pointer"
                    >
                      <PictureInPicture2 className="w-4 h-4" />
                    </button>
                  ) : null}

                  <button
                    type="button"
                    onClick={toggleStreamFullscreen}
                    aria-label={isStreamFullscreen ? 'Exit stream fullscreen' : 'Fullscreen stream'}
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center text-[#E4E4E7] hover:text-[#FACC15] hover:bg-white/10 transition-colors cursor-pointer"
                  >
                    {isStreamFullscreen ? (
                      <Minimize2 className="w-4 h-4" />
                    ) : (
                      <Maximize2 className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>
            </>
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center px-5 py-6 text-center">
              <div className="mb-3 flex h-12 w-12 items-center justify-center border-2 border-[#3F3F46] bg-[#18181B] text-[#FACC15] shadow-[3px_3px_0_0_#000000]">
                <Monitor className="w-6 h-6" />
              </div>
              <h3 className="font-display text-base sm:text-lg font-bold text-[#F4F4F5]">
                {connectionPhase === 'connected'
                  ? `Connected to ${activePeer?.name}`
                  : 'No active screen stream'}
              </h3>
              <p className="mt-1.5 max-w-md text-xs sm:text-sm text-[#A1A1AA] leading-relaxed">
                {connectionPhase === 'connected'
                  ? 'Start sharing your screen or view the connected device feed in real time over your local network.'
                  : 'Connect to a device from Nearby Devices to stream screens directly over WebRTC.'}
              </p>
              {connectionPhase === 'connected' ? (
                <button
                  type="button"
                  onClick={onStartShare}
                  className="brutal-btn mt-4 min-h-[44px] inline-flex items-center gap-2 bg-[#FACC15] px-5 py-2.5 text-xs sm:text-sm font-bold text-[#09090B] hover:bg-[#FDE047] cursor-pointer"
                >
                  <MonitorUp className="w-4 h-4" />
                  <span>Start Screen Share</span>
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
