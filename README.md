# SightLIne — Local Network P2P Screen Sharing & File Transfer

**SightLIne** is a browser-based, peer-to-peer (P2P) screen sharing and file transfer web application built with React, TypeScript, Express, and WebRTC. Open it on two devices connected to the same Wi-Fi or LAN to discover nearby devices automatically and stream screens, share files, or send text snippets directly between devices—without uploading files or video to a server.

---

## Key Features

- **Automatic Local Network Discovery**: Devices on the same LAN subnet or shared Wi-Fi network discover each other automatically over WebSockets (`/ws`) with seamless fallback to serverless HTTP polling (`/api/signal`) and same-device browser tab discovery (`BroadcastChannel`).
- **Real-Time P2P Screen Sharing**: Share an entire display, application window, or browser tab with system/tab audio over WebRTC (`getDisplayMedia`), complete with quality presets (**Crisp 1080p**, **60 fps Smooth**, **Compact 720p**), Fullscreen, and Picture-in-Picture support.
- **Direct Peer-to-Peer File Sharing**: Drag and drop files of any type or size to stream directly over an encrypted `RTCDataChannel` in 16 KB chunks with backpressure flow control, live transfer speed, progress bars, cancellation, and optional auto-save.
- **Quick Text & Link Beam**: Send URLs, pairing notes, or code snippets between paired devices with one-click clipboard copy.
- **Cross-Subnet Room Codes & QR Invites**: Generate a scannable QR code (`?room=XXXX`) to pair mobile phones, tablets, or devices across isolated VLANs or guest Wi-Fi networks.
- **Zero-Server Manual P2P Pairing**: Exchange compact WebRTC offer/answer tokens directly between devices when no signaling server is available, including in-band renegotiation over the data channel.
- **Strict LAN-Only ICE Privacy Mode**: Optionally restrict WebRTC ICE candidates (`iceServers: []`) to local host / `.local` mDNS paths so media and file traffic never touch external STUN servers, with live `RTCPeerConnection.getStats()` path and latency readouts.

---

## How Local P2P Discovery & Transfer Work

1. **Lightweight Discovery Only**: When two devices open SightLIne, the signaling layer groups peers sharing the same local subnet or network segment (or matching room PIN) so they can exchange WebRTC SDP offers and ICE candidates.
2. **Direct LAN Connection**: Using WebRTC **Perfect Negotiation**, both devices establish a direct peer-to-peer connection (`host` / mDNS candidate pair) over UDP or TCP on the local network.
3. **Zero Media or File Uploads**: Screen video frames and file chunks flow exclusively between the two browsers over DTLS/SRTP and `RTCDataChannel`.

---

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide Icons, `qrcode`
- **Backend & Signaling**: Node.js, Express, `ws` (WebSocket server in `server.ts`), plus Vercel Serverless Function (`/api/signal.ts`)
- **Transport**: WebRTC (`RTCPeerConnection`, `RTCDataChannel`, `getDisplayMedia`, `getStats`)

---

## Getting Started Locally

### Prerequisites

- **Node.js 20+** (tested on Node 22)
- **npm**

### Installation & Development

```bash
npm install
npm run dev
```

The server starts on `http://0.0.0.0:3000`, making it reachable from other devices on your local network via your machine's LAN IP address (for example, `http://192.168.1.42:3000`).

> **Note on Browser Screen Capture Permissions**: Modern browsers require a secure context (`https://` or `http://localhost`) for `navigator.mediaDevices.getDisplayMedia`. When testing across two separate devices on a LAN, serve the app over HTTPS (such as a Vercel deployment or a local HTTPS reverse proxy) so both devices can share screens seamlessly. File sharing and text beaming work in any modern browser.

### Production Build & Self-Hosting

```bash
npm run build
NODE_ENV=production npm start
```

---

## Deploying to Vercel

SightLIne is ready to deploy directly to Vercel:

1. Push this repository to GitHub, GitLab, or Bitbucket.
2. Import the project in **Vercel** (`vercel.json` is preconfigured with `npm run build`, `dist` output, and `/api/signal` rewrites).
3. Deploy. Devices on the same Wi-Fi/LAN can discover each other via `/api/signal` or pair instantly via **Room QR** and **Direct Pair** tokens while keeping all screen sharing and file transfers 100% peer-to-peer.

---

## Project Structure

```text
├── api/
│   └── signal.ts                  # Vercel serverless signaling fallback (/api/signal)
├── src/
│   ├── components/
│   │   ├── FileTransferPanel.tsx  # Drag-and-drop P2P file queue & text beam
│   │   ├── ManualPairModal.tsx    # Room QR invite & serverless SDP pairing UI
│   │   ├── QrCodeBox.tsx          # Local QR code generator component
│   │   └── ScreenStage.tsx        # Live WebRTC screen viewer & stats bar
│   ├── lib/
│   │   ├── device.ts              # OS/browser detection & token encoding
│   │   ├── discovery.ts           # WebSocket + HTTP poll + BroadcastChannel client
│   │   └── webrtc.ts              # Perfect Negotiation, screen & file WebRTC engine
│   ├── types/
│   │   └── p2p.ts                 # Shared TypeScript interfaces
│   └── App.tsx                    # Main workspace shell & About section
├── server.ts                      # Express + WebSocket (/ws) + Vite dev/prod server
├── vercel.json                    # Vercel build & routing configuration
└── package.json
```

---

## Available Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start Express + WebSocket + Vite development server on port `3000` |
| `npm run build` | Build production static assets into `dist/` |
| `npm start` | Start the Node.js production server (`server.ts`) |
| `npm run lint` | Run TypeScript type checking (`tsc --noEmit`) |

---

## About

Made by **Darshan**

- GitHub: [github.com/darshan-technophile](https://github.com/darshan-technophile)
- LinkedIn: [linkedin.com/in/darshan-saravanan](https://linkedin.com/in/darshan-saravanan)
