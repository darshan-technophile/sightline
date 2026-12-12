import type { DeviceKind } from '@/src/types/p2p';

const NAME_STORAGE_KEY = 'sightline_device_name_v1';

export function detectDeviceEnvironment(): {
  os: string;
  browser: string;
  deviceKind: DeviceKind;
  defaultName: string;
} {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const platform = typeof navigator !== 'undefined' ? navigator.platform || '' : '';

  let os = 'Desktop';
  let deviceKind: DeviceKind = 'desktop';

  if (/iPad/i.test(ua) || (platform === 'MacIntel' && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1)) {
    os = 'iPadOS';
    deviceKind = 'tablet';
  } else if (/iPhone/i.test(ua)) {
    os = 'iOS';
    deviceKind = 'mobile';
  } else if (/Android/i.test(ua)) {
    os = 'Android';
    deviceKind = /Mobile/i.test(ua) ? 'mobile' : 'tablet';
  } else if (/Mac/i.test(platform) || /Mac OS X/i.test(ua)) {
    os = 'macOS';
    deviceKind = 'laptop';
  } else if (/Win/i.test(platform) || /Windows/i.test(ua)) {
    os = 'Windows';
    deviceKind = 'desktop';
  } else if (/Linux/i.test(platform) || /Linux/i.test(ua)) {
    os = 'Linux';
    deviceKind = 'desktop';
  }

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  const labelPrefix =
    os === 'macOS' ? 'Mac' : os === 'Windows' ? 'Windows PC' : os === 'iOS' ? 'iPhone' : os;

  return {
    os,
    browser,
    deviceKind,
    defaultName: `${labelPrefix} · ${browser}`,
  };
}

export function getSavedDeviceName(fallback: string): string {
  try {
    const saved = localStorage.getItem(NAME_STORAGE_KEY);
    if (saved && saved.trim().length > 0) {
      return saved.trim().slice(0, 48);
    }
  } catch {
    // Ignore storage errors
  }
  return fallback;
}

export function saveDeviceName(name: string): void {
  try {
    localStorage.setItem(NAME_STORAGE_KEY, name.trim().slice(0, 48));
  } catch {
    // Ignore storage errors
  }
}

export function createPeerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 8);
  }
  return Math.random().toString(36).slice(2, 10);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exp);
  return `${value >= 100 || exp === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exp]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function encodePairingToken(data: unknown): string {
  const json = JSON.stringify(data);
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodePairingToken<T>(token: string): T {
  const cleaned = token.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const json = new TextDecoder().decode(bytes);
  return JSON.parse(json) as T;
}
