import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

interface ServerlessPeer {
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
  inbox: Array<{ from: string; payload: unknown; ts: number }>;
}

// Warm-instance in-memory signaling store for Vercel Serverless deployments.
// Paired with direct serverless QR/SDP manual pairing for zero-server reliability across cold starts.
const globalStore = globalThis as typeof globalThis & {
  __sightlinePeers?: Map<string, ServerlessPeer>;
};
const peers: Map<string, ServerlessPeer> =
  globalStore.__sightlinePeers ?? (globalStore.__sightlinePeers = new Map());

function extractIp(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  let raw = '';
  if (typeof xff === 'string' && xff.length > 0) {
    raw = xff.split(',')[0].trim();
  } else if (Array.isArray(xff) && xff.length > 0) {
    raw = xff[0].split(',')[0].trim();
  } else if (typeof req.headers['x-real-ip'] === 'string') {
    raw = req.headers['x-real-ip'].trim();
  } else {
    raw = req.socket?.remoteAddress || '127.0.0.1';
  }
  if (raw.startsWith('::ffff:')) raw = raw.slice(7);
  return raw;
}

function deriveNetwork(ip: string): { networkKey: string; networkLabel: string } {
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') {
    return { networkKey: 'lan-local', networkLabel: 'Local Network (Host)' };
  }
  if (ip.startsWith('192.168.')) {
    const parts = ip.split('.');
    const subnet = parts.length >= 3 ? `${parts[0]}.${parts[1]}.${parts[2]}.x` : '192.168.x';
    return { networkKey: `lan-${subnet}`, networkLabel: `LAN ${subnet}` };
  }
  if (ip.startsWith('10.')) {
    const parts = ip.split('.');
    const subnet = parts.length >= 2 ? `10.${parts[1]}.x.x` : '10.x';
    return { networkKey: `lan-${subnet}`, networkLabel: `LAN ${subnet}` };
  }
  if (ip.includes(':')) {
    const prefix = ip.split(':').slice(0, 4).join(':');
    const shortHash = crypto.createHash('sha256').update(prefix).digest('hex').slice(0, 4).toUpperCase();
    return { networkKey: `v6-${prefix}`, networkLabel: `Network Segment #${shortHash}` };
  }
  const shortHash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 4).toUpperCase();
  return { networkKey: `net-${ip}`, networkLabel: `Same Wi-Fi / NAT #${shortHash}` };
}

function pruneStale() {
  const now = Date.now();
  for (const [id, peer] of peers.entries()) {
    if (now - peer.lastSeen > 15_000) {
      peers.delete(id);
    }
  }
}

function visiblePeers(target: ServerlessPeer) {
  const out = [];
  for (const peer of peers.values()) {
    if (peer.peerId === target.peerId) continue;
    const sameRoom = Boolean(target.roomId && peer.roomId && target.roomId === peer.roomId);
    const bothAuto = target.roomId === '' && peer.roomId === '' && target.networkKey === peer.networkKey;
    if (sameRoom || bothAuto) {
      out.push({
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
  return out.sort((a, b) => a.joinedAt - b.joinedAt);
}

async function readJsonBody(req: IncomingMessage & { body?: unknown }): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object') {
    return req.body as Record<string, unknown>;
  }
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

export default async function handler(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  pruneStale();
  const ip = extractIp(req);
  const { networkKey, networkLabel } = deriveNetwork(ip);

  if (req.method === 'GET') {
    sendJson(res, 200, { ok: true, networkKey, networkLabel });
    return;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  const body = await readJsonBody(req);
  const action = String(body.action || '');

  if (action === 'whoami') {
    sendJson(res, 200, { ok: true, networkKey, networkLabel });
    return;
  }

  if (action === 'announce') {
    const peerId = String(body.peerId || '').slice(0, 32);
    if (!peerId) {
      sendJson(res, 400, { error: 'Missing peerId' });
      return;
    }
    const existing = peers.get(peerId);
    const roomId = typeof body.roomId === 'string' ? body.roomId.trim().slice(0, 32) : '';
    const record: ServerlessPeer = {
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
      inbox: existing?.inbox || [],
    };
    peers.set(peerId, record);
    const messages = record.inbox.splice(0, record.inbox.length);
    sendJson(res, 200, {
      ok: true,
      networkLabel: roomId ? `Room ${roomId}` : networkLabel,
      peers: visiblePeers(record),
      messages,
    });
    return;
  }

  if (action === 'poll') {
    const peerId = String(body.peerId || '').slice(0, 32);
    const peer = peers.get(peerId);
    if (!peer) {
      sendJson(res, 404, { error: 'Peer not registered' });
      return;
    }
    peer.lastSeen = Date.now();
    const messages = peer.inbox.splice(0, peer.inbox.length);
    sendJson(res, 200, {
      ok: true,
      networkLabel: peer.roomId ? `Room ${peer.roomId}` : peer.networkLabel,
      peers: visiblePeers(peer),
      messages,
    });
    return;
  }

  if (action === 'signal') {
    const from = String(body.from || '').slice(0, 32);
    const to = String(body.to || '').slice(0, 32);
    const target = peers.get(to);
    if (!target) {
      sendJson(res, 404, { error: 'Target peer not found' });
      return;
    }
    target.inbox.push({ from, payload: body.payload, ts: Date.now() });
    if (target.inbox.length > 100) target.inbox.shift();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (action === 'leave') {
    const peerId = String(body.peerId || '').slice(0, 32);
    peers.delete(peerId);
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 400, { error: 'Unknown action' });
}
