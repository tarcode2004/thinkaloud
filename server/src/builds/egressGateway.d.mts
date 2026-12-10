// Types for egressGateway.mjs (plain JavaScript: its source is passed to `node -e` in a container).
import type { Socket } from 'node:net';

export const PROXY_PORT: number;
export const INGRESS_PORT: number;
export class EgressDenied extends Error {
  status: number;
}
export type Lookup = (host: string) => Promise<(string | { address: string })[]>;
export function parseCidr(cidr: string): { base: number; bits: number } | undefined;
export function inCidr(ip: string, cidr: string | { base: number; bits: number }): boolean;
export function isBlockedAddress(ip: string): boolean;
export function resolvePublic(host: string, port: number | string, lookup?: Lookup): Promise<{ host: string; port: number; addresses: string[] }>;
export function splitHostPort(s: string, defaultPort?: number): [string, number] | undefined;
export function parseSni(buf: Buffer): string | null | undefined;
export function parseHttpHost(buf: Buffer): string | null | undefined;
export function dnsAnswer(query: Buffer, ip: string | null): { name: string; qtype: number; response: Buffer } | undefined;
export function connectAny(addresses: string[], port: number, timeoutMs?: number): Promise<Socket>;
export interface GatewayPorts {
  proxy?: number;
  ingress?: number;
  http?: number | null;
  tls?: number | null;
  dns?: number | null;
}
export function startGateway(opts: {
  internalIp: string;
  outsideIp?: string;
  token?: string;
  subnet: string;
  ports?: GatewayPorts;
  lookup?: Lookup;
  log?: (line: string) => void;
}): Promise<{ ports: { proxy: number; ingress?: number; http?: number; tls?: number; dns?: number }; close: () => void }>;
