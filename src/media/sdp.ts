// SDP mínimo para una sesión de audio G.711 + telephone-event (RFC 4566 / 3264).

import { isIPv4 } from 'node:net';
import type { G711Codec } from './g711.ts';

export interface RemoteMedia {
  address: string;
  port: number;
  codec: G711Codec;
  payloadType: number;
  dtmfPayloadType: number | undefined;
  direction: 'sendrecv' | 'sendonly' | 'recvonly' | 'inactive';
}

const STATIC_PT: Record<number, G711Codec> = { 0: 'PCMU', 8: 'PCMA' };
const DEFAULT_DTMF_PT = 101;

export function parseSdp(sdp: string, prefer: G711Codec[] = ['PCMA', 'PCMU']): RemoteMedia | null {
  const lines = sdp.split(/\r?\n/).map((l) => l.trim());
  let sessionAddr: string | undefined;
  let mediaAddr: string | undefined;
  let port: number | undefined;
  let payloads: number[] = [];
  let inAudio = false;
  let direction: RemoteMedia['direction'] = 'sendrecv';
  const rtpmap = new Map<number, string>();

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inAudio = line.startsWith('m=audio ');
      if (inAudio && port === undefined) {
        const parts = line.slice(2).split(/\s+/);
        port = Number(parts[1]);
        payloads = parts.slice(3).map(Number);
      }
      continue;
    }
    if (line.startsWith('c=')) {
      const addr = line.split(/\s+/)[2];
      if (inAudio) mediaAddr = addr;
      else if (port === undefined) sessionAddr = addr;
      continue;
    }
    if (!inAudio) continue;
    const rm = /^a=rtpmap:(\d+)\s+([^/]+)\//i.exec(line);
    if (rm) rtpmap.set(Number(rm[1]), rm[2]!.toUpperCase());
    const dir = /^a=(sendrecv|sendonly|recvonly|inactive)$/.exec(line);
    if (dir) direction = dir[1] as RemoteMedia['direction'];
  }

  const address = mediaAddr ?? sessionAddr;
  if (!address || !isIPv4(address) || port === undefined) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const codecOf = (pt: number) => (rtpmap.get(pt) as G711Codec | undefined) ?? STATIC_PT[pt];
  let chosen: { pt: number; codec: G711Codec } | undefined;
  for (const want of prefer) {
    const pt = payloads.find((p) => codecOf(p) === want);
    if (pt !== undefined) {
      chosen = { pt, codec: want };
      break;
    }
  }
  if (!chosen) return null;
  const dtmf = payloads.find((p) => rtpmap.get(p) === 'TELEPHONE-EVENT');
  return { address, port, codec: chosen.codec, payloadType: chosen.pt, dtmfPayloadType: dtmf, direction };
}

export interface LocalMediaOptions {
  address: string;
  port: number;
  sessionId: string;
  version: number;
  /** Si se da, se contesta solo con ese códec (respuesta a una oferta). */
  answerTo?: RemoteMedia;
}

export function buildSdp(o: LocalMediaOptions): string {
  const lines = ['v=0', `o=- ${o.sessionId} ${o.version} IN IP4 ${o.address}`, 's=-', `c=IN IP4 ${o.address}`, 't=0 0'];
  if (o.answerTo) {
    const { payloadType, codec, dtmfPayloadType } = o.answerTo;
    const pts = [payloadType, ...(dtmfPayloadType !== undefined ? [dtmfPayloadType] : [])];
    lines.push(`m=audio ${o.port} RTP/AVP ${pts.join(' ')}`, `a=rtpmap:${payloadType} ${codec}/8000`);
    if (dtmfPayloadType !== undefined) {
      lines.push(`a=rtpmap:${dtmfPayloadType} telephone-event/8000`, `a=fmtp:${dtmfPayloadType} 0-15`);
    }
  } else {
    lines.push(
      `m=audio ${o.port} RTP/AVP 8 0 ${DEFAULT_DTMF_PT}`,
      'a=rtpmap:8 PCMA/8000',
      'a=rtpmap:0 PCMU/8000',
      `a=rtpmap:${DEFAULT_DTMF_PT} telephone-event/8000`,
      `a=fmtp:${DEFAULT_DTMF_PT} 0-15`,
    );
  }
  lines.push('a=ptime:20', 'a=sendrecv');
  return lines.join('\r\n') + '\r\n';
}
