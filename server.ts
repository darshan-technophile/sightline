import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);

interface ConnectedPeer {
  peerId: string;
  name: string;
  deviceKind: string;
  os: string;
  browser: string;
  roomId: string;
  networkKey: string;
  networkLabel: string;
  joinedAt: number;
  lastSeen: number;
  ws?: WebSocket;
  inbox: Array<{ from: string; payload: unknown; ts: number }>;
}

const peers = new Map<string, ConnectedPeer>();
const signalMailbox = new Map<string, Array<{ from: string; payload: unknown; ts: number }>>();

function queueMailboxSignal(to: string, from: string, payload: unknown) {
  let box = signalMailbox.get(to);
  if (!box) {
    box = [];
    signalMailbox.set(to, box);
  }
  box.push({ from, payload, ts: Date.now() });
  if (box.length > 120) box.shift();
}

function drainMailboxSignals(peerId: string) {
  const box = signalMailbox.get(peerId);
  if (!box) return [];
  signalMailbox.delete(peerId);
  const cutoff = Date.now() - 25_000;
  return box.filter((m) => m.ts >= cutoff);
}

function extractClientIp(req: http.IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  let raw = '';
  if (typeof xff === 'string' && xff.length > 0) {
    raw = xff.split(',')[0].trim();
  } else if (Array.isArray(xff) && xff.length > 0) {
    raw = xff[0].split(',')[0].trim();
  } else if (typeof req.headers['x-real-ip'] === 'string') {
    raw = req.headers['x-real-ip'].trim();
  } else {
    raw = req.socket.remoteAddress || '127.0.0.1';
  }

  if (raw.startsWith('::ffff:')) {
    raw = raw.slice(7);
  }
  return raw;
}

function deriveNetworkGroup(ip: string): { networkKey: string; networkLabel: string } {
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') {
    return {
      networkKey: 'lan-local',
      networkLabel: 'Local Network (Loopback / Host)',
    };
  }

  // Private IPv4 ranges (RFC 1918)
  if (ip.startsWith('192.168.')) {
    const parts = ip.split('.');
    const subnet = parts.length >= 3 ? `${parts[0]}.${parts[1]}.${parts[2]}.x` : '192.168.x';
    return {
      networkKey: `lan-${subnet}`,
      networkLabel: `LAN ${subnet}`,
    };
  }
  if (ip.startsWith('10.')) {
    const parts = ip.split('.');
    const subnet = parts.length >= 2 ? `10.${parts[1]}.x.x` : '10.x';
    return {
      networkKey: `lan-${subnet}`,
      networkLabel: `LAN ${subnet}`,
    };
  }
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) {
    const parts = ip.split('.');
    const subnet = `172.${parts[1]}.x.x`;
    return {
      networkKey: `lan-${subnet}`,
      networkLabel: `LAN ${subnet}`,
    };
  }

  // IPv6 prefix grouping (/64) or shared NAT public IPv4
  if (ip.includes(':')) {
    const prefix = ip.split(':').slice(0, 4).join(':');
    const shortHash = crypto.createHash('sha256').update(prefix).digest('hex').slice(0, 4).toUpperCase();
    return {
      networkKey: `v6-${prefix}`,
      networkLabel: `Network Segment #${shortHash}`,
    };
  }

  const shortHash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 4).toUpperCase();
  return {
    networkKey: `net-${ip}`,
    networkLabel: `Same Wi-Fi / NAT #${shortHash}`,
  };
}

function getVisiblePeersFor(target: ConnectedPeer) {
  const result: Array<{
    peerId: string;
    name: string;
    deviceKind: string;
    os: string;
    browser: string;
    roomId: string;
    networkLabel: string;
    sameSubnet: boolean;
    joinedAt: number;
  }> = [];

  for (const peer of peers.values()) {
    if (peer.peerId === target.peerId) continue;

    // Match if both share the same custom room OR both are in the default LAN auto-discovery group
    const sameRoom = Boolean(target.roomId && peer.roomId && target.roomId === peer.roomId);
    const bothAutoLan = target.roomId === '' && peer.roomId === '' && target.networkKey === peer.networkKey;

    if (sameRoom || bothAutoLan) {
      result.push({
        peerId: peer.peerId,
        name: peer.name,
        deviceKind: peer.deviceKind,
        os: peer.os,
        browser: peer.browser,
        roomId: peer.roomId,
        networkLabel: sameRoom ? `Room ${peer.roomId}` : peer.networkLabel,
        sameSubnet: target.networkKey === peer.networkKey,
        joinedAt: peer.joinedAt,
      });
    }
  }

  return result.sort((a, b) => a.joinedAt - b.joinedAt);
}

function broadcastPeerLists() {
  for (const peer of peers.values()) {
    if (peer.ws && peer.ws.readyState === WebSocket.OPEN) {
      const visible = getVisiblePeersFor(peer);
      peer.ws.send(
        JSON.stringify({
          type: 'peers',
          networkLabel: peer.roomId ? `Room ${peer.roomId}` : peer.networkLabel,
          peers: visible,
        })
      );
    }
  }
}

// Prune stale HTTP-polling peers periodically
setInterval(() => {
  const now = Date.now();
  let removed = false;
  for (const [id, peer] of peers.entries()) {
    if (!peer.ws && now - peer.lastSeen > 12_000) {
      peers.delete(id);
      removed = true;
    }
  }
  if (removed) {
    broadcastPeerLists();
  }
}, 5000);

async function startServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, activePeers: peers.size });
  });

  app.get('/api/signal', (req, res) => {
    const ip = extractClientIp(req);
    const { networkKey, networkLabel } = deriveNetworkGroup(ip);
    res.json({ ok: true, networkKey, networkLabel });
  });

  // HTTP signaling & discovery endpoint (also mirrored by /api/signal.ts for Vercel)
  app.post('/api/signal', (req, res) => {
    const body = req.body || {};
    const action = body.action;
    const ip = extractClientIp(req);
    const { networkKey, networkLabel } = deriveNetworkGroup(ip);

    if (action === 'whoami') {
      res.json({ ok: true, networkKey, networkLabel });
      return;
    }

    if (action === 'announce') {
      const peerId = String(body.peerId || '').slice(0, 32);
      if (!peerId) {
        res.status(400).json({ error: 'Missing peerId' });
        return;
      }

      const existing = peers.get(peerId);
      const roomId = typeof body.roomId === 'string' ? body.roomId.trim().slice(0, 32) : '';
      const updated: ConnectedPeer = {
        peerId,
        name: String(body.name || 'Device').slice(0, 48),
        deviceKind: String(body.deviceKind || 'desktop').slice(0, 16),
        os: String(body.os || 'Unknown OS').slice(0, 24),
        browser: String(body.browser || 'Browser').slice(0, 24),
        roomId,
        networkKey,
        networkLabel,
        joinedAt: existing?.joinedAt || Date.now(),
        lastSeen: Date.now(),
        ws: existing?.ws,
        inbox: existing?.inbox || [],
      };
      peers.set(peerId, updated);
      broadcastPeerLists();

      const buffered = drainMailboxSignals(peerId);
      const messages = [...buffered, ...updated.inbox.splice(0, updated.inbox.length)];
      res.json({
        ok: true,
        networkLabel: roomId ? `Room ${roomId}` : networkLabel,
        peers: getVisiblePeersFor(updated),
        messages,
      });
      return;
    }

    if (action === 'poll') {
      const peerId = String(body.peerId || '').slice(0, 32);
      const peer = peers.get(peerId);
      if (!peer) {
        res.status(404).json({ error: 'Peer not registered' });
        return;
      }
      peer.lastSeen = Date.now();
      const messages = peer.inbox.splice(0, peer.inbox.length);
      res.json({
        ok: true,
        networkLabel: peer.roomId ? `Room ${peer.roomId}` : peer.networkLabel,
        peers: getVisiblePeersFor(peer),
        messages,
      });
      return;
    }

    if (action === 'signal') {
      const from = String(body.from || '').slice(0, 32);
      const to = String(body.to || '').slice(0, 32);
      const target = peers.get(to);
      if (!target) {
        queueMailboxSignal(to, from, body.payload);
        res.json({ ok: true, buffered: true });
        return;
      }
      if (target.ws && target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(JSON.stringify({ type: 'signal', from, to, payload: body.payload }));
      } else {
        target.inbox.push({ from, payload: body.payload, ts: Date.now() });
        if (target.inbox.length > 100) {
          target.inbox.shift();
        }
      }
      res.json({ ok: true });
      return;
    }

    if (action === 'leave') {
      const peerId = String(body.peerId || '').slice(0, 32);
      if (peers.delete(peerId)) {
        broadcastPeerLists();
      }
      res.json({ ok: true });
      return;
    }

    res.status(400).json({ error: 'Unknown action' });
  });

  const server = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: {
          server,
          path: '/__vite_hmr',
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (reqUrl.pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    }
  });

  wss.on('connection', (ws, req) => {
    const ip = extractClientIp(req);
    const { networkKey, networkLabel } = deriveNetworkGroup(ip);
    let currentPeerId: string | null = null;

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'announce') {
          const peerId = String(msg.peerId || '').slice(0, 32);
          if (!peerId) return;
          currentPeerId = peerId;
          const roomId = typeof msg.roomId === 'string' ? msg.roomId.trim().slice(0, 32) : '';
          const existing = peers.get(peerId);

          const peerRecord: ConnectedPeer = {
            peerId,
            name: String(msg.name || 'Device').slice(0, 48),
            deviceKind: String(msg.deviceKind || 'desktop').slice(0, 16),
            os: String(msg.os || 'Unknown OS').slice(0, 24),
            browser: String(msg.browser || 'Browser').slice(0, 24),
            roomId,
            networkKey,
            networkLabel,
            joinedAt: existing?.joinedAt || Date.now(),
            lastSeen: Date.now(),
            ws,
            inbox: [],
          };

          peers.set(peerId, peerRecord);

          ws.send(
            JSON.stringify({
              type: 'welcome',
              peerId,
              networkLabel: roomId ? `Room ${roomId}` : networkLabel,
              peers: getVisiblePeersFor(peerRecord),
            })
          );
          const buffered = drainMailboxSignals(peerId);
          for (const item of buffered) {
            ws.send(
              JSON.stringify({
                type: 'signal',
                from: item.from,
                to: peerId,
                payload: item.payload,
              })
            );
          }
          broadcastPeerLists();
        } else if (msg.type === 'signal' && currentPeerId) {
          const to = String(msg.to || '').slice(0, 32);
          const target = peers.get(to);
          if (!target) {
            queueMailboxSignal(to, currentPeerId, msg.payload);
            return;
          }
          if (target.ws && target.ws.readyState === WebSocket.OPEN) {
            target.ws.send(
              JSON.stringify({
                type: 'signal',
                from: currentPeerId,
                to,
                payload: msg.payload,
              })
            );
          } else {
            target.inbox.push({ from: currentPeerId, payload: msg.payload, ts: Date.now() });
          }
        } else if (msg.type === 'ping' && currentPeerId) {
          const peer = peers.get(currentPeerId);
          if (peer) peer.lastSeen = Date.now();
        }
      } catch {
        // Ignore malformed messages
      }
    });

    ws.on('close', () => {
      if (currentPeerId) {
        const peer = peers.get(currentPeerId);
        if (peer && peer.ws === ws) {
          peers.delete(currentPeerId);
          broadcastPeerLists();
        }
      }
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SightLIne signaling & app server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
