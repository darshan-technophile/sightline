import { useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Download,
  FileUp,
  X,
} from 'lucide-react';
import { formatBytes, formatSpeed } from '@/src/lib/device';
import type {
  FileTransferItem,
  PeerConnectionPhase,
  PeerInfo,
} from '@/src/types/p2p';

interface FileTransferPanelProps {
  activePeer: PeerInfo | null;
  connectionPhase: PeerConnectionPhase;
  transfers: FileTransferItem[];
  autoDownload: boolean;
  onToggleAutoDownload: (next: boolean) => void;
  onSendFiles: (files: File[]) => void;
  onCancelTransfer: (transferId: string) => void;
  onClearCompleted: () => void;
}

export function FileTransferPanel({
  activePeer,
  connectionPhase,
  transfers,
  autoDownload,
  onToggleAutoDownload,
  onSendFiles,
  onCancelTransfer,
  onClearCompleted,
}: FileTransferPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(false);

  const isReady = Boolean(activePeer && connectionPhase === 'connected');

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (!isReady) return;
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length > 0) {
      onSendFiles(dropped);
    }
  };

  const hasCompleted = transfers.some(
    (t) => t.status === 'completed' || t.status === 'cancelled' || t.status === 'error'
  );

  return (
    <section id="file-drop" className="brutal-panel p-4 sm:p-5 flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-baseline gap-2.5">
            <h2 className="font-display text-xl font-bold tracking-tight text-[#F4F4F5]">
              P2P File Transfer
            </h2>
            {transfers.length > 0 ? (
              <span className="font-mono tabular-nums text-xs text-[#A1A1AA]">
                {`· ${transfers.length}`}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-[#A1A1AA] mt-0.5">
            Streamed directly via RTCDataChannel in 16 KB chunks with zero server upload
          </p>
        </div>

        <div className="flex items-center gap-3">
          {!isCollapsed ? (
            <>
              <label className="min-h-[40px] sm:min-h-[32px] inline-flex items-center gap-2 text-xs text-[#E4E4E7] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoDownload}
                  onChange={(e) => onToggleAutoDownload(e.target.checked)}
                  className="h-4 w-4 border-2 border-[#52525B] bg-[#09090B] accent-[#FACC15]"
                />
                <span>Auto-save incoming</span>
              </label>

              {hasCompleted ? (
                <button
                  type="button"
                  onClick={onClearCompleted}
                  className="min-h-[40px] sm:min-h-[32px] px-2 text-xs font-semibold text-[#A1A1AA] hover:text-[#FACC15] transition-colors cursor-pointer"
                >
                  Clear finished
                </button>
              ) : null}
            </>
          ) : null}

          <button
            type="button"
            onClick={() => setIsCollapsed((c) => !c)}
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? 'Expand P2P File Transfer' : 'Collapse P2P File Transfer'}
            className="min-h-[38px] min-w-[38px] flex items-center justify-center border-2 border-[#3F3F46] bg-[#09090B] text-[#E4E4E7] hover:border-[#FACC15] hover:text-[#FACC15] shrink-0 cursor-pointer"
          >
            {isCollapsed ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {!isCollapsed ? (
        <>
          {/* Neo-Brutalist Drop Target */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (isReady) setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-4 border-2 border-dashed px-4 sm:px-5 py-5 transition-colors ${
              !isReady
                ? 'border-[#27272A] bg-[#09090B]/60 opacity-75'
                : isDragging
                  ? 'border-[#FACC15] bg-[#1E1E24] shadow-[4px_4px_0_0_#FACC15]'
                  : 'border-[#52525B] bg-[#09090B] hover:border-[#A1A1AA]'
            }`}
          >
            <div className="flex items-center gap-3.5 min-w-0">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center border-2 border-[#3F3F46] bg-[#18181B] text-[#FACC15]">
                <FileUp className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[#F4F4F5] truncate">
                  {isReady
                    ? `Drop files to send to ${activePeer?.name}`
                    : 'Connect to a device to send files'}
                </p>
                <p className="text-xs text-[#A1A1AA] mt-0.5">
                  Any file type or size · Direct DTLS local transfer
                </p>
              </div>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const selected = e.target.files ? Array.from(e.target.files) : [];
                if (selected.length > 0 && isReady) {
                  onSendFiles(selected);
                }
                e.target.value = '';
              }}
            />

            <button
              type="button"
              disabled={!isReady}
              onClick={() => fileInputRef.current?.click()}
              className="brutal-btn min-h-[44px] w-full sm:w-auto px-5 py-2.5 text-xs font-bold bg-[#FACC15] text-[#09090B] hover:bg-[#FDE047] disabled:border-[#27272A] disabled:bg-[#27272A] disabled:text-[#71717A] disabled:shadow-none whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
            >
              Choose Files
            </button>
          </div>

          {/* Transfers Queue: Mobile Cards (< md) + Desktop Table (>= md) */}
          <div className="border-2 border-[#3F3F46] bg-[#09090B] overflow-hidden">
            {transfers.length === 0 ? (
              <div className="px-5 py-7 text-center text-xs text-[#71717A]">
                No file transfers in this session yet.
              </div>
            ) : (
              <>
                <ul className="md:hidden divide-y-2 divide-[#27272A]">
                  {transfers.map((item) => {
                    const pct =
                      item.size > 0
                        ? Math.min(100, Math.round((item.bytesTransferred / item.size) * 100))
                        : 100;
                    return (
                      <li key={item.id} className="p-4 flex flex-col gap-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-sm font-semibold text-[#F4F4F5] truncate">
                              {item.name}
                            </div>
                            <div className="mt-0.5 text-xs text-[#A1A1AA] font-mono tabular-nums">
                              {item.direction === 'outgoing' ? 'Sent' : 'Received'}
                              {' · '}
                              {formatBytes(item.size)}
                              {item.status === 'transferring' || item.status === 'completed'
                                ? ` · ${formatSpeed(item.speedBytesPerSec)}`
                                : ''}
                            </div>
                          </div>
                          <span className="font-mono tabular-nums text-xs font-semibold text-[#FACC15] shrink-0">
                            {pct}%
                          </span>
                        </div>

                        <div className="h-2 w-full overflow-hidden border border-[#3F3F46] bg-[#141418]">
                          <div
                            className={`h-full transition-all duration-150 ${
                              item.status === 'completed'
                                ? 'bg-[#22C55E]'
                                : item.status === 'error' || item.status === 'cancelled'
                                  ? 'bg-[#EF4444]'
                                  : 'bg-[#FACC15]'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>

                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs text-[#A1A1AA] truncate">{item.peerName}</span>
                          {item.status === 'transferring' || item.status === 'queued' ? (
                            <button
                              type="button"
                              onClick={() => onCancelTransfer(item.id)}
                              className="min-h-[44px] px-3 inline-flex items-center gap-1.5 border-2 border-[#3F3F46] bg-[#18181B] text-xs font-semibold text-[#F4F4F5] hover:border-[#EF4444] hover:text-[#EF4444] cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>Cancel</span>
                            </button>
                          ) : item.status === 'completed' && item.downloadUrl ? (
                            <a
                              href={item.downloadUrl}
                              download={item.name}
                              className="brutal-btn min-h-[44px] px-4 inline-flex items-center gap-1.5 bg-[#FACC15] text-xs font-bold text-[#09090B]"
                            >
                              <Download className="w-3.5 h-3.5" />
                              <span>Save File</span>
                            </a>
                          ) : (
                            <span
                              className={`text-xs font-semibold ${
                                item.status === 'completed'
                                  ? 'text-[#4ADE80]'
                                  : 'text-[#F87171]'
                              }`}
                            >
                              {item.status === 'completed'
                                ? 'Delivered'
                                : item.status === 'cancelled'
                                  ? 'Cancelled'
                                  : item.error || 'Failed'}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>

                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b-2 border-[#3F3F46] bg-[#18181B] text-[12px] font-semibold text-[#A1A1AA]">
                        <th className="py-2.5 pl-4 pr-3">File</th>
                        <th className="py-2.5 px-3">Direction</th>
                        <th className="py-2.5 px-3 text-right">Size</th>
                        <th className="py-2.5 px-3 text-right">Speed</th>
                        <th className="py-2.5 px-3 w-36">Progress</th>
                        <th className="py-2.5 pl-3 pr-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#27272A] text-xs">
                      {transfers.map((item) => {
                        const pct =
                          item.size > 0
                            ? Math.min(100, Math.round((item.bytesTransferred / item.size) * 100))
                            : 100;
                        return (
                          <tr key={item.id} className="hover:bg-[#1C1C22] transition-colors">
                            <td className="py-2.5 pl-4 pr-3 max-w-[240px]">
                              <div className="font-semibold text-[#F4F4F5] truncate" title={item.name}>
                                {item.name}
                              </div>
                              <div className="text-[11px] text-[#71717A] truncate">
                                {item.peerName}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 text-[#D4D4D8] whitespace-nowrap">
                              {item.direction === 'outgoing' ? 'Sent' : 'Received'}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#E4E4E7] whitespace-nowrap">
                              {formatBytes(item.size)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#A1A1AA] whitespace-nowrap">
                              {item.status === 'transferring' || item.status === 'completed'
                                ? formatSpeed(item.speedBytesPerSec)
                                : '—'}
                            </td>
                            <td className="py-2.5 px-3">
                              <div className="flex items-center gap-2">
                                <div className="h-2 flex-1 overflow-hidden border border-[#3F3F46] bg-[#141418]">
                                  <div
                                    className={`h-full transition-all duration-150 ${
                                      item.status === 'completed'
                                        ? 'bg-[#22C55E]'
                                        : item.status === 'error' || item.status === 'cancelled'
                                          ? 'bg-[#EF4444]'
                                          : 'bg-[#FACC15]'
                                    }`}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                                <span className="w-8 text-right font-mono tabular-nums text-[11px] text-[#E4E4E7]">
                                  {pct}%
                                </span>
                              </div>
                            </td>
                            <td className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">
                              {item.status === 'transferring' || item.status === 'queued' ? (
                                <button
                                  type="button"
                                  onClick={() => onCancelTransfer(item.id)}
                                  className="inline-flex items-center gap-1 text-[#A1A1AA] hover:text-[#F87171] transition-colors cursor-pointer"
                                >
                                  <X className="w-3.5 h-3.5" />
                                  <span>Cancel</span>
                                </button>
                              ) : item.status === 'completed' && item.downloadUrl ? (
                                <a
                                  href={item.downloadUrl}
                                  download={item.name}
                                  className="inline-flex items-center gap-1 font-semibold text-[#FACC15] hover:underline transition-colors"
                                >
                                  <Download className="w-3.5 h-3.5" />
                                  <span>Save</span>
                                </a>
                              ) : (
                                <span
                                  className={
                                    item.status === 'completed'
                                      ? 'text-[#4ADE80] font-semibold'
                                      : 'text-[#F87171]'
                                  }
                                >
                                  {item.status === 'completed'
                                    ? 'Delivered'
                                    : item.status === 'cancelled'
                                      ? 'Cancelled'
                                      : item.error || 'Failed'}
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
