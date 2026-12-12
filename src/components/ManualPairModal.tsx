import { useState } from 'react';
import { Check, Copy, Link2, QrCode, X } from 'lucide-react';
import { QrCodeBox } from '@/src/components/QrCodeBox';

interface RoomQrModalProps {
  open: boolean;
  roomUrl: string;
  roomCode: string;
  onClose: () => void;
}

export function RoomQrModal({ open, roomUrl, roomCode, onClose }: RoomQrModalProps) {
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(roomUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Room QR Invite"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 p-0 sm:p-4 backdrop-blur-xs"
    >
      <div className="brutal-panel-accent w-full sm:max-w-sm p-5 sm:p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="font-display text-lg font-bold text-[#F4F4F5]">
              Scan to Join Room {roomCode}
            </h3>
            <p className="mt-1 text-xs text-[#A1A1AA]">
              Open this link on any phone or computer on your network to pair immediately.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center border-2 border-[#3F3F46] bg-[#18181B] text-[#A1A1AA] hover:border-[#F4F4F5] hover:text-[#F4F4F5] cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="my-5 flex justify-center">
          <QrCodeBox value={roomUrl} size={200} label={`Room Code: ${roomCode}`} />
        </div>

        <div className="flex items-center gap-2 border-2 border-[#3F3F46] bg-[#09090B] pl-3 pr-1.5 py-1.5">
          <Link2 className="w-4 h-4 text-[#A1A1AA] shrink-0" />
          <span className="flex-1 truncate font-mono text-xs text-[#E4E4E7]">
            {roomUrl}
          </span>
          <button
            type="button"
            onClick={copyLink}
            className="brutal-btn min-h-[40px] inline-flex items-center gap-1.5 bg-[#FACC15] px-3 text-xs font-bold text-[#09090B] hover:bg-[#FDE047] cursor-pointer shrink-0"
          >
            {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

interface ManualPairModalProps {
  open: boolean;
  onClose: () => void;
  onCreateOffer: () => Promise<{ peerId: string; token: string }>;
  onAcceptOffer: (
    offerToken: string
  ) => Promise<{ peerId: string; peerName: string; answerToken: string }>;
  onCompleteAnswer: (peerId: string, answerToken: string) => Promise<string>;
  onPairedPeerCreated: (peerId: string, name: string) => void;
}

export function ManualPairModal({
  open,
  onClose,
  onCreateOffer,
  onAcceptOffer,
  onCompleteAnswer,
  onPairedPeerCreated,
}: ManualPairModalProps) {
  const [role, setRole] = useState<'host' | 'guest'>('host');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<'offer' | 'answer' | null>(null);

  const [pendingPeerId, setPendingPeerId] = useState('');
  const [offerToken, setOfferToken] = useState('');
  const [answerInput, setAnswerInput] = useState('');

  const [offerInput, setOfferInput] = useState('');
  const [answerToken, setAnswerToken] = useState('');

  if (!open) return null;

  const handleGenerateOffer = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await onCreateOffer();
      setPendingPeerId(res.peerId);
      setOfferToken(res.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create pairing offer');
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteHost = async () => {
    if (!pendingPeerId || !answerInput.trim()) return;
    setBusy(true);
    setError('');
    try {
      const name = await onCompleteAnswer(pendingPeerId, answerInput.trim());
      onPairedPeerCreated(pendingPeerId, name);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid answer token');
    } finally {
      setBusy(false);
    }
  };

  const handleAcceptGuest = async () => {
    if (!offerInput.trim()) return;
    setBusy(true);
    setError('');
    try {
      const res = await onAcceptOffer(offerInput.trim());
      setAnswerToken(res.answerToken);
      onPairedPeerCreated(res.peerId, res.peerName);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid offer token');
    } finally {
      setBusy(false);
    }
  };

  const copyToken = async (kind: 'offer' | 'answer', val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopied(kind);
      window.setTimeout(() => setCopied(null), 1600);
    } catch {
      // Ignore
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Direct Serverless Pairing"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 p-0 sm:p-4 backdrop-blur-xs"
    >
      <div className="brutal-panel-accent w-full sm:max-w-lg p-5 sm:p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="font-display text-lg font-bold text-[#F4F4F5]">
              Direct Serverless Pairing
            </h3>
            <p className="mt-1 text-xs text-[#A1A1AA]">
              Exchange a one-time WebRTC offer and answer token directly between two devices—works even with zero signaling server.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center border-2 border-[#3F3F46] bg-[#18181B] text-[#A1A1AA] hover:border-[#F4F4F5] hover:text-[#F4F4F5] cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="mt-4 grid grid-cols-2 border-2 border-[#3F3F46] bg-[#09090B] p-0.5">
          <button
            type="button"
            onClick={() => {
              setRole('host');
              setError('');
            }}
            className={`min-h-[44px] px-2 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              role === 'host'
                ? 'bg-[#FACC15] text-[#09090B]'
                : 'text-[#A1A1AA] hover:text-[#F4F4F5]'
            }`}
          >
            1. Start (Device A)
          </button>
          <button
            type="button"
            onClick={() => {
              setRole('guest');
              setError('');
            }}
            className={`min-h-[44px] px-2 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              role === 'guest'
                ? 'bg-[#FACC15] text-[#09090B]'
                : 'text-[#A1A1AA] hover:text-[#F4F4F5]'
            }`}
          >
            2. Accept (Device B)
          </button>
        </div>

        {error ? (
          <div className="mt-3 border-2 border-[#EF4444] bg-[#450A0A] px-3 py-2 text-xs text-[#FECACA]">
            {error}
          </div>
        ) : null}

        {role === 'host' ? (
          <div className="mt-4 flex flex-col gap-4">
            {!offerToken ? (
              <div className="border-2 border-dashed border-[#52525B] bg-[#09090B] p-5 text-center">
                <QrCode className="w-7 h-7 text-[#FACC15] mx-auto mb-2" />
                <p className="text-xs text-[#D4D4D8] mb-3">
                  Generate an encrypted local ICE offer token to share with your second device.
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleGenerateOffer}
                  className="brutal-btn min-h-[44px] bg-[#FACC15] px-5 py-2 text-xs font-bold text-[#09090B] hover:bg-[#FDE047] disabled:opacity-60 cursor-pointer"
                >
                  {busy ? 'Gathering LAN candidates...' : 'Generate Offer Token'}
                </button>
              </div>
            ) : (
              <>
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="text-xs font-semibold text-[#E4E4E7]">
                      Step 1: Send Offer Token to Device B
                    </span>
                    <button
                      type="button"
                      onClick={() => copyToken('offer', offerToken)}
                      className="min-h-[36px] inline-flex items-center gap-1 text-xs font-semibold text-[#FACC15] hover:underline cursor-pointer"
                    >
                      {copied === 'offer' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copied === 'offer' ? 'Copied' : 'Copy Offer'}</span>
                    </button>
                  </div>
                  <textarea
                    readOnly
                    rows={3}
                    value={offerToken}
                    className="w-full border-2 border-[#3F3F46] bg-[#09090B] p-2.5 font-mono text-[11px] text-[#D4D4D8] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#E4E4E7] mb-1.5">
                    Step 2: Paste Answer Token from Device B
                  </label>
                  <textarea
                    rows={3}
                    value={answerInput}
                    onChange={(e) => setAnswerInput(e.target.value)}
                    placeholder="Paste Device B answer token here..."
                    className="w-full border-2 border-[#3F3F46] bg-[#09090B] p-2.5 font-mono text-[11px] text-[#F4F4F5] focus:border-[#FACC15] focus:outline-none"
                  />
                </div>

                <div className="flex flex-col sm:flex-row justify-end gap-2">
                  <button
                    type="button"
                    onClick={handleGenerateOffer}
                    className="brutal-btn-outline min-h-[44px] bg-[#18181B] px-4 py-2 text-xs font-semibold text-[#E4E4E7] cursor-pointer"
                  >
                    Regenerate
                  </button>
                  <button
                    type="button"
                    disabled={busy || !answerInput.trim()}
                    onClick={handleCompleteHost}
                    className="brutal-btn min-h-[44px] bg-[#FACC15] px-5 py-2 text-xs font-bold text-[#09090B] hover:bg-[#FDE047] disabled:border-[#27272A] disabled:bg-[#27272A] disabled:text-[#71717A] disabled:shadow-none cursor-pointer"
                  >
                    {busy ? 'Connecting...' : 'Complete Connection'}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-4">
            <div>
              <label className="block text-xs font-semibold text-[#E4E4E7] mb-1.5">
                Step 1: Paste Offer Token from Device A
              </label>
              <textarea
                rows={3}
                value={offerInput}
                onChange={(e) => setOfferInput(e.target.value)}
                placeholder="Paste Device A offer token here..."
                className="w-full border-2 border-[#3F3F46] bg-[#09090B] p-2.5 font-mono text-[11px] text-[#F4F4F5] focus:border-[#FACC15] focus:outline-none"
              />
            </div>

            {!answerToken ? (
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busy || !offerInput.trim()}
                  onClick={handleAcceptGuest}
                  className="brutal-btn min-h-[44px] w-full sm:w-auto bg-[#FACC15] px-5 py-2 text-xs font-bold text-[#09090B] hover:bg-[#FDE047] disabled:border-[#27272A] disabled:bg-[#27272A] disabled:text-[#71717A] disabled:shadow-none cursor-pointer"
                >
                  {busy ? 'Creating Answer...' : 'Create Answer Token'}
                </button>
              </div>
            ) : (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-semibold text-[#E4E4E7]">
                    Step 2: Send Answer Token back to Device A
                  </span>
                  <button
                    type="button"
                    onClick={() => copyToken('answer', answerToken)}
                    className="min-h-[36px] inline-flex items-center gap-1 text-xs font-semibold text-[#FACC15] hover:underline cursor-pointer"
                  >
                    {copied === 'answer' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copied === 'answer' ? 'Copied' : 'Copy Answer'}</span>
                  </button>
                </div>
                <textarea
                  readOnly
                  rows={3}
                  value={answerToken}
                  className="w-full border-2 border-[#3F3F46] bg-[#09090B] p-2.5 font-mono text-[11px] text-[#D4D4D8] focus:outline-none"
                />
                <p className="mt-2 text-xs text-[#4ADE80]">
                  Once Device A pastes this answer, the local P2P link will open automatically. You can close this dialog.
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
