import { MqttWsClient } from '@/src/lib/mqttWs';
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

const PUBLIC_MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

function sanitizeSignalPayload(payload: SignalPayload): SignalPayload {
  const clean: SignalPayload = {};
  if (payload.sessionId) {
    clean.sessionId = payload.sessionId;
  }
  if (payload.sdp) {
    clean.sdp = {
      type: payload.sdp.type,
      sdp: payload.sdp.sdp,
    };
  }
  if (payload.candidate) {
    clean.candidate = {
      candidate: payload.candidate.candidate,
      sdpMid: payload.candidate.sdpMid ?? null,
      sdpMLineIndex: payload.candidate.sdpMLineIndex ?? null,
      usernameFragment: payload.candidate.usernameFragment ?? null,
    };
  }
  if (Array.isArray(payload.bundledCandidates)) {
    clean.bundledCandidates = payload.bundledCandidates.map((c) => ({
      candidate: c.candidate,
      sdpMid: c.sdpMid ?? null,
      sdpMLineIndex: c.sdpMLineIndex ?? null,
      usernameFragment: c.usernameFragment ?? null,
    }));
  }
  if (payload.requestRestart) clean.requestRestart = true;
  if (payload.enableTurn) clean.enableTurn = true;
  if (payload.relay) clean.relay = payload.relay;
  if (payload.hangup) clean.hangup = true;
  return clean;
}

export class DiscoveryClient {
  private identity: SelfIdentity;
  private callbacks: DiscoveryCallbacks;
  private ws: WebSocket | null = null;
  private mqtt: MqttWsClient | null = null;
  private mode: DiscoveryTransportMode = 'offline';
  private wsFailures = 0;
  private destroyed = false;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private pollTimer: number | null = null;
  private relayPruneTimer: number | null = null;
  private bc: BroadcastChannel | null = null;

  private remotePeers: PeerInfo[] = [];
  private relayPeers = new Map<string, PeerInfo & { lastSeen: number }>();
  private localTabPeers = new Map<string, PeerInfo & { lastSeen: number }>();
  private networkKey = 'lan-shared';
  private networkLabel = 'Scanning local network';
  private pendingSignals: Array<{ to: string; payload: SignalPayload; ts: number }> = [];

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
    const prevRoom = this.identity.roomId;
    this.identity = { ...this.identity, ...partial };
    if (prevRoom !== this.identity.roomId) {
      this.relayPeers.clear();
      this.remotePeers = [];
      if (this.mqtt) {
        this.mqtt.unsubscribeAll();
        this.mqtt.subscribe(this.getRelayPresenceTopic());
        this.mqtt.subscribe(this.getRelayInboxTopic(this.identity.peerId));
      }
      this.emitMergedPeers();
    }
    this.announce();
    this.broadcastLocalTab('announce');
  }

  sendSignal(to: string, rawPayload: SignalPayload) {
    const payload = sanitizeSignalPayload(rawPayload);

    // Same-browser tab direct delivery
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

    if (this.mode === 'relay-wss' && this.mqtt && this.mqtt.isConnected()) {
      const ok = this.mqtt.publish(
        this.getRelayInboxTopic(to),
        JSON.stringify({
          kind: 'signal',
          from: this.identity.peerId,
          to,
          payload,
        })
      );
      if (ok) return;
    }

    if (this.mode === 'http-poll') {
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
      return;
    }

    // Buffer briefly if signaling transport is reconnecting
    this.pendingSignals.push({ to, payload, ts: Date.now() });
    if (this.pendingSignals.length > 60) {
      this.pendingSignals.shift();
    }
  }

  destroy() {
    this.destroyed = true;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) window.clearInterval(this.heartbeatTimer);
    if (this.pollTimer) window.clearInterval(this.pollTimer);
    if (this.relayPruneTimer) window.clearInterval(this.relayPruneTimer);

    this.bc?.postMessage({ kind: 'leave', peerId: this.identity.peerId });
    this.bc?.close();

    if (this.mqtt) {
      if (this.mqtt.isConnected()) {
        this.mqtt.publish(
          this.getRelayPresenceTopic(),
          JSON.stringify({ kind: 'leave', peerId: this.identity.peerId })
        );
      }
      this.mqtt.destroy();
      this.mqtt = null;
    }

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

  private flushPendingSignals() {
    if (this.pendingSignals.length === 0) return;
    const cutoff = Date.now() - 10_000;
    const queued = this.pendingSignals.splice(0, this.pendingSignals.length);
    for (const item of queued) {
      if (item.ts >= cutoff) {
        this.sendSignal(item.to, item.payload);
      }
    }
  }

  private getRelayPresenceTopic(): string {
    const scope = this.identity.roomId
      ? `room-${encodeURIComponent(this.identity.roomId)}`
      : `net-${encodeURIComponent(this.networkKey)}`;
    return `sightline/v1/presence/${scope}`;
  }

  private getRelayInboxTopic(peerId: string): string {
    return `sightline/v1/inbox/${encodeURIComponent(peerId)}`;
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
        } else if (this.localTabPeers.delete(msg.peerId)) {
          this.emitMergedPeers();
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

      const openTimeout = window.setTimeout(() => {
        if (!opened && this.ws === ws) {
          try {
            ws.close();
          } catch {
            // Ignore
          }
        }
      }, 2500);

      ws.onopen = () => {
        window.clearTimeout(openTimeout);
        if (this.destroyed) {
          ws.close();
          return;
        }
        opened = true;
        this.wsFailures = 0;
        this.setMode('websocket');
        this.announce();
        this.flushPendingSignals();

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
        window.clearTimeout(openTimeout);
        if (this.heartbeatTimer) {
          window.clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (this.destroyed) return;
        if (!opened) {
          this.wsFailures += 1;
        }
        if (this.wsFailures >= 1 && !opened) {
          // Serverless/static deployment (e.g., Vercel) has no /ws upgrade -> switch directly to Serverless WSS Relay
          this.startServerlessWssRelay();
          return;
        }
        this.setMode('offline');
        this.reconnectTimer = window.setTimeout(() => this.connectWebSocket(), 1500);
      };

      ws.onerror = () => {
        // Error triggers onclose
      };
    } catch {
      this.startServerlessWssRelay();
    }
  }

  private async startServerlessWssRelay() {
    if (this.destroyed) return;

    // Step 1: Statelessly identify our public IP / subnet group (zero shared server state needed)
    try {
      const res = await fetch('/api/signal', { method: 'GET', cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data.networkKey) this.networkKey = String(data.networkKey);
        if (data.networkLabel) this.networkLabel = String(data.networkLabel);
      }
    } catch {
      // Fallback to host-based key if offline/static
      this.networkKey = `origin-${window.location.host}`;
      this.networkLabel = 'Room / Network Discovery';
    }

    if (this.destroyed) return;

    let connectedOnce = false;
    const fallbackTimer = window.setTimeout(() => {
      if (!connectedOnce && !this.destroyed && this.mode !== 'relay-wss') {
        this.startHttpPolling();
      }
    }, 6500);

    const mqtt = new MqttWsClient({
      brokers: PUBLIC_MQTT_BROKERS,
      clientId: `sightline-${this.identity.peerId}-${Math.random().toString(36).slice(2, 6)}`,
      onConnect: () => {
        connectedOnce = true;
        window.clearTimeout(fallbackTimer);
        if (this.destroyed) return;
        this.setMode('relay-wss');
        mqtt.subscribe(this.getRelayPresenceTopic());
        mqtt.subscribe(this.getRelayInboxTopic(this.identity.peerId));
        this.announce();
        this.flushPendingSignals();

        if (this.heartbeatTimer) window.clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = window.setInterval(() => {
          this.publishRelayPresence('announce');
          this.broadcastLocalTab('pong');
        }, 4000);
      },
      onMessage: (_topic, rawPayload) => {
        try {
          const msg = JSON.parse(rawPayload);
          if (!msg || typeof msg !== 'object') return;
          if (msg.peerId === this.identity.peerId || msg.from === this.identity.peerId) return;

          if (msg.kind === 'announce' || msg.kind === 'pong') {
            if (!msg.peerId) return;
            const sameRoom =
              Boolean(this.identity.roomId && msg.roomId && this.identity.roomId === msg.roomId) ||
              (this.identity.roomId === '' && (msg.roomId || '') === '');
            if (!sameRoom) return;

            this.relayPeers.set(msg.peerId, {
              peerId: msg.peerId,
              name: String(msg.name || 'Device'),
              deviceKind: msg.deviceKind || 'desktop',
              os: String(msg.os || 'Unknown OS'),
              browser: String(msg.browser || 'Browser'),
              roomId: msg.roomId || '',
              networkLabel: msg.roomId ? `Room ${msg.roomId}` : this.networkLabel,
              sameSubnet: true,
              joinedAt: msg.joinedAt || Date.now(),
              source: 'relay-wss',
              lastSeen: Date.now(),
            });
            this.emitMergedPeers();

            if (msg.kind === 'announce') {
              this.publishRelayPresence('pong');
            }
          } else if (msg.kind === 'leave') {
            if (this.relayPeers.delete(msg.peerId)) {
              this.emitMergedPeers();
            }
          } else if (msg.kind === 'signal' && msg.to === this.identity.peerId) {
            this.callbacks.onSignal(msg.from, msg.payload);
          }
        } catch {
          // Ignore invalid relay message
        }
      },
      onDisconnect: () => {
        if (!this.destroyed) {
          this.setMode('offline');
        }
      },
    });

    this.mqtt = mqtt;
    mqtt.subscribe(this.getRelayPresenceTopic());
    mqtt.subscribe(this.getRelayInboxTopic(this.identity.peerId));
    mqtt.connect();

    if (this.relayPruneTimer) window.clearInterval(this.relayPruneTimer);
    this.relayPruneTimer = window.setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [id, peer] of this.relayPeers.entries()) {
        if (now - peer.lastSeen > 12_500) {
          this.relayPeers.delete(id);
          changed = true;
        }
      }
      if (changed) {
        this.emitMergedPeers();
      }
    }, 3500);
  }

  private publishRelayPresence(kind: 'announce' | 'pong') {
    if (!this.mqtt || !this.mqtt.isConnected()) return;
    this.mqtt.publish(
      this.getRelayPresenceTopic(),
      JSON.stringify({
        kind,
        peerId: this.identity.peerId,
        name: this.identity.name,
        deviceKind: this.identity.deviceKind,
        os: this.identity.os,
        browser: this.identity.browser,
        roomId: this.identity.roomId,
        joinedAt: Date.now(),
      })
    );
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
        this.flushPendingSignals();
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
    }, 1000);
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

    if (this.mode === 'relay-wss' && this.mqtt && this.mqtt.isConnected()) {
      this.publishRelayPresence('announce');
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
    for (const relayPeer of this.relayPeers.values()) {
      if (!map.has(relayPeer.peerId)) {
        map.set(relayPeer.peerId, relayPeer);
      }
    }
    for (const remote of this.remotePeers) {
      if (!map.has(remote.peerId)) {
        map.set(remote.peerId, remote);
      }
    }
    const activeLabel = this.identity.roomId ? `Room ${this.identity.roomId}` : this.networkLabel;
    this.callbacks.onPeersChanged(Array.from(map.values()), activeLabel);
  }
}
