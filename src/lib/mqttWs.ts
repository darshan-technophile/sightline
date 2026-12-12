// Minimal, zero-dependency MQTT v3.1.1 over WebSocket client for serverless WebRTC signaling
// Enables instant cross-device signaling on static hosts like Vercel with zero shared server state.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeUtf8(str: string): Uint8Array<ArrayBuffer> {
  const bytes = encoder.encode(str);
  const out = new Uint8Array(new ArrayBuffer(2 + bytes.length));
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function encodeRemainingLength(len: number): number[] {
  const bytes: number[] = [];
  let x = len;
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encodedByte |= 128;
    bytes.push(encodedByte);
  } while (x > 0);
  return bytes;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function buildPacket(headerByte: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const rem = encodeRemainingLength(payload.length);
  const out = new Uint8Array(new ArrayBuffer(1 + rem.length + payload.length));
  out[0] = headerByte;
  out.set(rem, 1);
  out.set(payload, 1 + rem.length);
  return out;
}

function buildConnectPacket(clientId: string, keepAliveSec = 25): Uint8Array<ArrayBuffer> {
  const protoName = encodeUtf8('MQTT');
  const protoLevel = new Uint8Array([4]); // MQTT 3.1.1
  const connectFlags = new Uint8Array([0x02]); // Clean session
  const keepAlive = new Uint8Array([(keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]);
  const clientIdPart = encodeUtf8(clientId);
  return buildPacket(
    0x10,
    concatBytes(protoName, protoLevel, connectFlags, keepAlive, clientIdPart)
  );
}

function buildSubscribePacket(packetId: number, topic: string): Uint8Array<ArrayBuffer> {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicFilter = encodeUtf8(topic);
  const qos = new Uint8Array([0x00]);
  return buildPacket(0x82, concatBytes(pid, topicFilter, qos));
}

function buildPublishPacket(topic: string, message: string): Uint8Array<ArrayBuffer> {
  const topicBytes = encodeUtf8(topic);
  const payloadBytes = encoder.encode(message);
  return buildPacket(0x30, concatBytes(topicBytes, payloadBytes));
}

function buildPingPacket(): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(2));
  out[0] = 0xc0;
  out[1] = 0x00;
  return out;
}

function buildDisconnectPacket(): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(2));
  out[0] = 0xe0;
  out[1] = 0x00;
  return out;
}

export interface MqttWsOptions {
  brokers: string[];
  clientId: string;
  onConnect: (brokerUrl: string) => void;
  onMessage: (topic: string, payload: string) => void;
  onDisconnect: () => void;
}

export class MqttWsClient {
  private options: MqttWsOptions;
  private ws: WebSocket | null = null;
  private brokerIndex = 0;
  private packetId = 1;
  private connected = false;
  private destroyed = false;
  private pingTimer: number | null = null;
  private connectTimeoutTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private rxBuffer: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(0));
  private subscribedTopics = new Set<string>();

  constructor(options: MqttWsOptions) {
    this.options = options;
  }

  connect() {
    if (this.destroyed) return;
    this.cleanupSocket();

    const url = this.options.brokers[this.brokerIndex % this.options.brokers.length];
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, 'mqtt');
    } catch {
      this.scheduleNextBroker();
      return;
    }

    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.rxBuffer = new Uint8Array(new ArrayBuffer(0));

    this.connectTimeoutTimer = window.setTimeout(() => {
      if (!this.connected && this.ws === ws) {
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }
    }, 5500);

    ws.onopen = () => {
      if (this.destroyed || this.ws !== ws) return;
      ws.send(buildConnectPacket(this.options.clientId, 25));
    };

    ws.onmessage = (event) => {
      if (this.destroyed || this.ws !== ws) return;
      if (!(event.data instanceof ArrayBuffer)) return;
      this.handleIncomingBytes(new Uint8Array(event.data), url);
    };

    ws.onerror = () => {
      // Handled in onclose
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      const wasConnected = this.connected;
      this.cleanupTimers();
      this.connected = false;
      this.ws = null;
      if (wasConnected) {
        this.options.onDisconnect();
      }
      if (!this.destroyed) {
        this.scheduleNextBroker(wasConnected ? 1200 : 400);
      }
    };
  }

  isConnected(): boolean {
    return this.connected && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  subscribe(topic: string) {
    if (this.subscribedTopics.has(topic)) return;
    this.subscribedTopics.add(topic);
    if (this.isConnected()) {
      this.ws!.send(buildSubscribePacket(this.nextPacketId(), topic));
    }
  }

  unsubscribeAll() {
    this.subscribedTopics.clear();
  }

  publish(topic: string, message: string): boolean {
    if (!this.isConnected()) return false;
    try {
      this.ws!.send(buildPublishPacket(topic, message));
      return true;
    } catch {
      return false;
    }
  }

  destroy() {
    this.destroyed = true;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.isConnected()) {
      try {
        this.ws!.send(buildDisconnectPacket());
      } catch {
        // Ignore
      }
    }
    this.cleanupSocket();
  }

  private nextPacketId(): number {
    this.packetId = (this.packetId % 65535) + 1;
    return this.packetId;
  }

  private scheduleNextBroker(delayMs = 500) {
    if (this.destroyed) return;
    this.brokerIndex = (this.brokerIndex + 1) % this.options.brokers.length;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(() => this.connect(), delayMs);
  }

  private cleanupTimers() {
    if (this.pingTimer) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.connectTimeoutTimer) {
      window.clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
  }

  private cleanupSocket() {
    this.cleanupTimers();
    this.connected = false;
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // Ignore
      }
    }
  }

  private handleIncomingBytes(chunk: Uint8Array, brokerUrl: string) {
    this.rxBuffer = concatBytes(this.rxBuffer, chunk);

    while (this.rxBuffer.length >= 2) {
      const header = this.rxBuffer[0];
      let multiplier = 1;
      let remLen = 0;
      let offset = 1;
      let lenComplete = false;

      while (offset < this.rxBuffer.length) {
        const byte = this.rxBuffer[offset++];
        remLen += (byte & 0x7f) * multiplier;
        if ((byte & 0x80) === 0) {
          lenComplete = true;
          break;
        }
        multiplier *= 128;
        if (multiplier > 128 * 128 * 128) {
          this.rxBuffer = new Uint8Array(new ArrayBuffer(0));
          return;
        }
      }

      if (!lenComplete || this.rxBuffer.length < offset + remLen) {
        break;
      }

      const body = this.rxBuffer.slice(offset, offset + remLen);
      this.rxBuffer = this.rxBuffer.slice(offset + remLen);

      const packetType = (header >> 4) & 0x0f;
      if (packetType === 2) {
        // CONNACK
        const returnCode = body.length >= 2 ? body[1] : 1;
        if (returnCode === 0) {
          if (this.connectTimeoutTimer) {
            window.clearTimeout(this.connectTimeoutTimer);
            this.connectTimeoutTimer = null;
          }
          this.connected = true;
          for (const topic of this.subscribedTopics) {
            this.ws?.send(buildSubscribePacket(this.nextPacketId(), topic));
          }
          if (this.pingTimer) window.clearInterval(this.pingTimer);
          this.pingTimer = window.setInterval(() => {
            if (this.isConnected()) {
              this.ws!.send(buildPingPacket());
            }
          }, 15_000);
          this.options.onConnect(brokerUrl);
        } else {
          this.ws?.close();
        }
      } else if (packetType === 3) {
        // PUBLISH
        if (body.length < 2) continue;
        const topicLen = (body[0] << 8) | body[1];
        if (body.length < 2 + topicLen) continue;
        const topic = decoder.decode(body.slice(2, 2 + topicLen));
        const qos = (header >> 1) & 0x03;
        const payloadStart = 2 + topicLen + (qos > 0 ? 2 : 0);
        if (payloadStart <= body.length) {
          const payload = decoder.decode(body.slice(payloadStart));
          this.options.onMessage(topic, payload);
        }
      }
    }
  }
}
