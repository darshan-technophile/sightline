import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  GripHorizontal,
  MessageSquareText,
  Send,
  X,
} from 'lucide-react';
import type { PeerConnectionPhase, PeerInfo, TextSnippetItem } from '@/src/types/p2p';

interface FloatingTextBeamProps {
  activePeer: PeerInfo | null;
  connectionPhase: PeerConnectionPhase;
  snippets: TextSnippetItem[];
  onSendSnippet: (text: string) => void;
}

export function FloatingTextBeam({
  activePeer,
  connectionPhase,
  snippets,
  onSendSnippet,
}: FloatingTextBeamProps) {
  const [isOpen, setIsOpen] = useState(true);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [snippetInput, setSnippetInput] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);

  // Drag offset relative to default bottom-right anchor (x <= 0 moves left, y <= 0 moves up)
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  }>({ active: false, startX: 0, startY: 0, origX: 0, origY: 0 });

  const prevCountRef = useRef(snippets.length);
  useEffect(() => {
    if (snippets.length > prevCountRef.current) {
      const latest = snippets[0];
      if (latest?.direction === 'incoming' && (!isOpen || isCollapsed)) {
        setUnreadCount((c) => c + (snippets.length - prevCountRef.current));
      }
    }
    prevCountRef.current = snippets.length;
  }, [snippets, isOpen, isCollapsed]);

  const isReady = Boolean(activePeer && connectionPhase === 'connected');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = snippetInput.trim();
    if (!trimmed || !isReady) return;
    onSendSnippet(trimmed);
    setSnippetInput('');
  };

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    } catch {
      // Ignore clipboard errors
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    const maxLeft = -Math.max(0, window.innerWidth - 360);
    const maxUp = -Math.max(0, window.innerHeight - 160);
    setOffset({
      x: Math.min(0, Math.max(maxLeft, dragRef.current.origX + dx)),
      y: Math.min(0, Math.max(maxUp, dragRef.current.origY + dy)),
    });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current.active) {
      dragRef.current.active = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
  };

  if (!isOpen) {
    return (
      <button
        type="button"
        onClick={() => {
          setIsOpen(true);
          setIsCollapsed(false);
          setUnreadCount(0);
        }}
        aria-label="Open Floating Text Beam"
        className="brutal-btn fixed bottom-20 right-4 lg:bottom-6 lg:right-6 z-40 min-h-[44px] inline-flex items-center gap-2 bg-[#FACC15] px-4 py-2.5 text-xs font-bold text-[#09090B] hover:bg-[#FDE047] cursor-pointer"
      >
        <MessageSquareText className="w-4 h-4" />
        <span>
          Text Beam{unreadCount > 0 ? ` (${unreadCount})` : snippets.length > 0 ? ` (${snippets.length})` : ''}
        </span>
      </button>
    );
  }

  return (
    <aside
      aria-label="Floating Text Beam Window"
      style={{
        transform: `translate3d(${offset.x}px, ${offset.y}px, 0)`,
      }}
      className="brutal-panel-accent fixed bottom-20 inset-x-3 md:inset-x-auto md:bottom-5 md:right-5 md:w-[356px] z-40 flex flex-col"
    >
      {/* Draggable Title Bar */}
      <div
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className="flex items-center justify-between gap-2 border-b-2 border-[#3F3F46] bg-[#18181B] px-3 py-2 cursor-grab active:cursor-grabbing select-none touch-none"
      >
        <div className="flex items-center gap-2 min-w-0">
          <GripHorizontal className="w-4 h-4 text-[#FACC15] shrink-0 hidden md:block" />
          <MessageSquareText className="w-4 h-4 text-[#FACC15] shrink-0 md:hidden" />
          <span className="font-display text-sm font-bold text-[#F4F4F5] truncate">
            Text Beam
          </span>
          {unreadCount > 0 ? (
            <span className="text-xs font-mono font-bold text-[#FACC15] tabular-nums shrink-0">
              {`· ${unreadCount} new`}
            </span>
          ) : activePeer && isReady ? (
            <span className="text-[11px] text-[#4ADE80] truncate">
              {`· ${activePeer.name}`}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => {
              setIsCollapsed((c) => !c);
              setUnreadCount(0);
            }}
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? 'Expand Text Beam' : 'Collapse Text Beam'}
            className="min-h-[36px] min-w-[36px] flex items-center justify-center border border-[#3F3F46] bg-[#09090B] text-[#E4E4E7] hover:border-[#FACC15] hover:text-[#FACC15] cursor-pointer"
          >
            {isCollapsed ? (
              <ChevronUp className="w-4 h-4" />
            ) : (
              <ChevronDown className="w-4 h-4" />
            )}
          </button>
          <button
            type="button"
            onClick={() => setIsOpen(false)}
            aria-label="Close Text Beam window"
            className="min-h-[36px] min-w-[36px] flex items-center justify-center border border-[#3F3F46] bg-[#09090B] text-[#E4E4E7] hover:border-[#EF4444] hover:text-[#EF4444] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Collapsible Window Body */}
      {!isCollapsed ? (
        <div className="p-3.5 flex flex-col gap-3 bg-[#141418]">
          <form onSubmit={handleSubmit} className="flex gap-2">
            <input
              type="text"
              value={snippetInput}
              onChange={(e) => setSnippetInput(e.target.value)}
              disabled={!isReady}
              placeholder={isReady ? 'Beam link or text to peer...' : 'Connect a device to beam text'}
              className="min-h-[44px] flex-1 min-w-0 border-2 border-[#3F3F46] bg-[#09090B] px-3 py-2 text-xs text-[#F4F4F5] placeholder:text-[#71717A] focus:border-[#FACC15] focus:outline-none disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={!isReady || !snippetInput.trim()}
              aria-label="Send snippet"
              className="brutal-btn min-h-[44px] min-w-[44px] inline-flex items-center justify-center bg-[#FACC15] px-3 text-[#09090B] hover:bg-[#FDE047] disabled:border-[#27272A] disabled:bg-[#27272A] disabled:text-[#71717A] disabled:shadow-none cursor-pointer disabled:cursor-not-allowed"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>

          <div className="max-h-[210px] overflow-y-auto divide-y divide-[#27272A] border-t-2 border-[#27272A] pt-1">
            {snippets.length === 0 ? (
              <div className="py-5 text-center text-xs text-[#71717A]">
                No text snippets exchanged yet.
              </div>
            ) : (
              snippets.map((s) => (
                <div key={s.id} className="py-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[11px] text-[#71717A]">
                      {s.direction === 'outgoing' ? 'You' : s.peerName}
                      {' · '}
                      <span className="font-mono tabular-nums">
                        {new Date(s.timestamp).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-[#F4F4F5] break-words select-all">
                      {s.text}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText(s.id, s.text)}
                    aria-label="Copy text"
                    className="min-h-[40px] min-w-[40px] flex items-center justify-center text-[#A1A1AA] hover:text-[#FACC15] hover:bg-[#1E1E24] transition-colors shrink-0 cursor-pointer"
                  >
                    {copiedId === s.id ? (
                      <Check className="w-4 h-4 text-[#4ADE80]" />
                    ) : (
                      <Copy className="w-4 h-4" />
                    )}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </aside>
  );
}
