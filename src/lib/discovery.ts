import type { DiscoveryTransportMode, PeerInfo, SignalPayload } from '@/src/types/p2p';

interface DiscoveryCallbacks {
  onPeersChanged: (peers: PeerInfo[], networkLabel: string) => void;
  onSignal: (from: string, payload: SignalPayload) => void;
  onModeChanged: (mode: DiscoveryTransportMode) => void;
}

interface SelfIdentity {
  peerId: string;
  name: string;
  deviceKind: PeerInfo['deviceKind'];
  os: string;
  browser: string;
  roomId: string;
}

export class DiscoveryClient {
  private identity: SelfIdentity;
  private callbacks: DiscoveryCallbacks;
  private ws: WebSocket | null = null;
  private mode: DiscoveryTransportMode = 'offline';
  private wsFailures = 0;
  private destroyed = false;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private pollTimer: number | null = null;
  private bc: BroadcastChannel | null = null;

  private remotePeers: PeerInfo[] = [];
  private localTabPeers = new Map<string, PeerInfo & { lastSeen: number }>();
  private networkLabel = 'Scanning local network';

  constructor(identity: SelfIdentity, callbacks: DiscoveryCallbacks) {
    this.identity = identity;
    this.callbacks = callbacks;
    this.initBroadcastChannel();
  }

  start() {
    this.destroyed = false;
    this.connectWebSocket();
  }

  updateIdentity(partial: Partial<SelfIdentity>) {
    this.identity = { ...this.identity, ...partial };
    this.announce();
    this.broadcastLocalTab('announce');
  }

  sendSignal(to: string, payload: SignalPayload) {
    // If peer is a same-browser tab, route directly over BroadcastChannel for zero-latency tab testing
    if (this.localTabPeers.has(to)) {
      this.bc?.postMessage({
        kind: 'signal',
        from: this.identity.peerId,
        to,
        payload,
      });
      return;
    }

    if (this.mode === 'websocket' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: 'signal',
          to,
          payload,
        })
      );
      return;
    }

    fetch('/api/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'signal',
        from: this.identity.peerId,
        to,
        payload,
      }),
    }).catch(() => {
      // Ignore transient signaling errors
    });
  }

  destroy() {
    this.destroyed = true;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) window.clearInterval(this.heartbeatTimer);
    if (this.pollTimer) window.clearInterval(this.pollTimer);

    this.bc?.postMessage({ kind: 'leave', peerId: this.identity.peerId });
    this.bc?.close();

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }

    if (this.mode === 'http-poll') {
      fetch('/api/signal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'leave', peerId: this.identity.peerId }),
        keepalive: true,
      }).catch(() => {});
    }
  }

  private setMode(next: DiscoveryTransportMode) {
    if (this.mode !== next) {
      this.mode = next;
      this.callbacks.onModeChanged(next);
    }
  }

  private initBroadcastChannel() {
    if (typeof BroadcastChannel === 'undefined') return;
    this.bc = new BroadcastChannel('sightline-discovery-v1');
    this.bc.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.peerId === this.identity.peerId || msg.from === this.identity.peerId) return;

      if (msg.kind === 'announce' || msg.kind === 'pong') {
        const sameRoom =
          Boolean(this.identity.roomId && msg.roomId && this.identity.roomId === msg.roomId) ||
          (this.identity.roomId === '' && (msg.roomId || '') === '');

        if (sameRoom) {
          this.localTabPeers.set(msg.peerId, {
            peerId: msg.peerId,
            name: msg.name,
            deviceKind: msg.deviceKind,
            os: msg.os,
            browser: msg.browser,
            roomId: msg.roomId || '',
            networkLabel: msg.roomId ? `Room ${msg.roomId}` : 'Same Device (Browser Tab)',
            sameSubnet: true,
            joinedAt: msg.joinedAt || Date.now(),
            source: 'broadcast',
            lastSeen: Date.now(),
          });
          this.emitMergedPeers();
        } else {
          if (this.localTabPeers.delete(msg.peerId)) {
            this.emitMergedPeers();
          }
        }

        if (msg.kind === 'announce') {
          this.broadcastLocalTab('pong');
        }
      } else if (msg.kind === 'leave') {
        if (this.localTabPeers.delete(msg.peerId)) {
          this.emitMergedPeers();
        }
      } else if (msg.kind === 'signal' && msg.to === this.identity.peerId) {
        this.callbacks.onSignal(msg.from, msg.payload);
      }
    };

    this.broadcastLocalTab('announce');
  }

  private broadcastLocalTab(kind: 'announce' | 'pong') {
    this.bc?.postMessage({
      kind,
      peerId: this.identity.peerId,
      name: this.identity.name,
      deviceKind: this.identity.deviceKind,
      os: this.identity.os,
      browser: this.identity.browser,
      roomId: this.identity.roomId,
      joinedAt: Date.now(),
    });
  }

  private connectWebSocket() {
    if (this.destroyed) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    let opened = false;
    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        if (this.destroyed) {
          ws.close();
          return;
        }
        opened = true;
        this.wsFailures = 0;
        this.setMode('websocket');
        this.announce();

        if (this.heartbeatTimer) window.clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
          this.broadcastLocalTab('pong');
        }, 5000);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'welcome' || msg.type === 'peers') {
            this.networkLabel = msg.networkLabel || this.networkLabel;
            const list: PeerInfo[] = Array.isArray(msg.peers)
              ? msg.peers.map((p: PeerInfo) => ({ ...p, source: 'ws' as const }))
              : [];
            this.remotePeers = list;
            this.emitMergedPeers();
          } else if (msg.type === 'signal') {
            this.callbacks.onSignal(msg.from, msg.payload);
          }
        } catch {
          // Ignore malformed message
        }
      };

      ws.onclose = () => {
        if (this.heartbeatTimer) {
          window.clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (this.destroyed) return;
        if (!opened) {
          this.wsFailures += 1;
        }
        if (this.wsFailures >= 2) {
          // Likely deployed on Vercel serverless without WebSocket upgrade support -> fall back to HTTP polling
          this.startHttpPolling();
          return;
        }
        this.setMode('offline');
        this.reconnectTimer = window.setTimeout(() => this.connectWebSocket(), 1500);
      };

      ws.onerror = () => {
        // Error triggers onclose
      };
    } catch {
      this.startHttpPolling();
    }
  }

  private async startHttpPolling() {
    if (this.destroyed) return;
    this.setMode('http-poll');

    const doAnnounce = async () => {
      try {
        const res = await fetch('/api/signal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'announce',
            ...this.identity,
          }),
        });
        if (!res.ok) throw new Error('HTTP signal unavailable');
        const data = await res.json();
        this.networkLabel = data.networkLabel || this.networkLabel;
        this.remotePeers = Array.isArray(data.peers)
          ? data.peers.map((p: PeerInfo) => ({ ...p, source: 'http' as const }))
          : [];
        this.emitMergedPeers();
        if (Array.isArray(data.messages)) {
          for (const m of data.messages) {
            this.callbacks.onSignal(m.from, m.payload);
          }
        }
      } catch {
        this.setMode('local-tab');
      }
    };

    await doAnnounce();

    if (this.pollTimer) window.clearInterval(this.pollTimer);
    this.pollTimer = window.setInterval(async () => {
      if (this.destroyed) return;
      try {
        const res = await fetch('/api/signal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'poll',
            peerId: this.identity.peerId,
          }),
        });
        if (res.status === 404) {
          await doAnnounce();
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        this.setMode('http-poll');
        this.networkLabel = data.networkLabel || this.networkLabel;
        this.remotePeers = Array.isArray(data.peers)
          ? data.peers.map((p: PeerInfo) => ({ ...p, source: 'http' as const }))
          : [];
        this.emitMergedPeers();
        if (Array.isArray(data.messages)) {
          for (const m of data.messages) {
            this.callbacks.onSignal(m.from, m.payload);
          }
        }
      } catch {
        // Keep trying silently
      }
    }, 1200);
  }

  private announce() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: 'announce',
          ...this.identity,
        })
      );
      return;
    }

    if (this.mode === 'http-poll') {
      fetch('/api/signal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'announce',
          ...this.identity,
        }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!data) return;
          this.networkLabel = data.networkLabel || this.networkLabel;
          this.remotePeers = Array.isArray(data.peers)
            ? data.peers.map((p: PeerInfo) => ({ ...p, source: 'http' as const }))
            : [];
          this.emitMergedPeers();
        })
        .catch(() => {});
    }
  }

  private emitMergedPeers() {
    const map = new Map<string, PeerInfo>();
    for (const tabPeer of this.localTabPeers.values()) {
      map.set(tabPeer.peerId, tabPeer);
    }
    for (const remote of this.remotePeers) {
      if (!map.has(remote.peerId)) {
        map.set(remote.peerId, remote);
      }
    }
    this.callbacks.onPeersChanged(Array.from(map.values()), this.networkLabel);
  }
}
