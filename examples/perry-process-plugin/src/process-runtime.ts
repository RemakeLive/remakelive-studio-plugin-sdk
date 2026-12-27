/**
 * Process-runtime adapter for TikTools plugins compiled with PerryTS.
 *
 * The host speaks length-prefixed JSON on stdin/stdout (protocol version 1)
 * and offers reverse `host.call` on a loopback socket. Diagnostic output must
 * go to stderr: a single byte on stdout desynchronizes the frame stream.
 */

import { readSync } from "node:fs";
import net from "node:net";

export const PLUGIN_PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const METHOD_CALL = "call";
export const METHOD_HOST_CALL = "host.call";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface PluginContext {
  pluginId: string;
  version: string;
  directory: string;
  dataDir: string;
  storageFile: string;
  capabilities: string[];
  permissions: string[];
}

export interface PluginRequest {
  protocolVersion: number;
  id: string;
  method: string;
  payload: JsonValue;
}

export interface PluginResponse {
  protocolVersion: number;
  id: string;
  ok: boolean;
  result?: JsonValue;
  error?: string;
}

export interface ProcessPlugin {
  call(payload: JsonValue, context: PluginContext): JsonValue | Promise<JsonValue>;
}

export function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

export function pluginContextFromEnv(): PluginContext {
  return {
    pluginId: process.env.TIKTOOLS_PLUGIN_ID ?? "unknown",
    version: process.env.TIKTOOLS_PLUGIN_VERSION ?? "0.0.0",
    directory: process.env.TIKTOOLS_PLUGIN_DIRECTORY ?? "",
    dataDir: process.env.TIKTOOLS_PLUGIN_DATA_DIR ?? "",
    storageFile: process.env.TIKTOOLS_PLUGIN_STORAGE_FILE ?? "",
    capabilities: splitList(process.env.TIKTOOLS_PLUGIN_CAPABILITIES),
    permissions: splitList(process.env.TIKTOOLS_PLUGIN_PERMISSIONS),
  };
}

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function readExact(fd: number, size: number): Buffer | null {
  const buf = Buffer.alloc(size);
  let got = 0;
  while (got < size) {
    const n = readSync(fd, buf, got, size - got, null);
    if (n <= 0) return got === 0 ? null : null;
    got += n;
  }
  return buf;
}

export function readFrame(fd = 0): JsonValue | null {
  const header = readExact(fd, 4);
  if (!header) return null;
  const length = header.readUInt32LE(0);
  if (length > MAX_FRAME_BYTES) {
    throw new Error(`plugin frame is larger than ${MAX_FRAME_BYTES} bytes`);
  }
  const payload = readExact(fd, length);
  if (!payload) return null;
  return JSON.parse(payload.toString("utf8")) as JsonValue;
}

export function encodeFrame(value: JsonValue): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.length > MAX_FRAME_BYTES) {
    throw new Error(`plugin frame is larger than ${MAX_FRAME_BYTES} bytes`);
  }
  const frame = Buffer.alloc(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export function writeFrame(value: JsonValue): void {
  process.stdout.write(encodeFrame(value));
}

function asObject(value: JsonValue): { [key: string]: JsonValue } | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return null;
}

function readSocketFrame(socket: net.Socket): Promise<JsonValue> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const length = buf.readUInt32LE(0);
      if (length > MAX_FRAME_BYTES) {
        socket.off("data", onData);
        reject(new Error(`plugin frame is larger than ${MAX_FRAME_BYTES} bytes`));
        return;
      }
      if (buf.length < 4 + length) return;
      socket.off("data", onData);
      try {
        resolve(JSON.parse(buf.subarray(4, 4 + length).toString("utf8")) as JsonValue);
      } catch (error) {
        reject(error);
      }
    };
    socket.on("data", onData);
    socket.on("error", reject);
    socket.on("end", () => reject(new Error("host call channel closed")));
  });
}

let reverseSocket: net.Socket | null = null;
let reverseReady: Promise<net.Socket> | null = null;
let nextHostCallId = 0;

async function connectReverseChannel(): Promise<net.Socket> {
  const addr = process.env.TIKTOOLS_PLUGIN_HOST_CALL_ADDR;
  const token = process.env.TIKTOOLS_PLUGIN_HOST_CALL_TOKEN;
  if (!addr || !token) {
    throw new Error("host call channel is not available");
  }
  const separator = addr.lastIndexOf(":");
  if (separator <= 0) {
    throw new Error(`invalid host call address: ${addr}`);
  }
  const host = addr.slice(0, separator);
  const port = Number(addr.slice(separator + 1));
  const socket = net.connect({ host, port });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  socket.write(encodeFrame(token));
  reverseSocket = socket;
  return socket;
}

function reverseChannel(): Promise<net.Socket> {
  if (reverseSocket && !reverseSocket.destroyed) {
    return Promise.resolve(reverseSocket);
  }
  if (!reverseReady) {
    reverseReady = connectReverseChannel().catch((error) => {
      reverseReady = null;
      reverseSocket = null;
      throw error;
    });
  }
  return reverseReady;
}

/** Ask the host to run one allowlisted operation on this plugin's behalf. */
export async function hostRemoteExecute(method: string, params: JsonValue = {}): Promise<JsonValue> {
  if (method.length === 0 || method.length > 128) {
    throw new Error("invalid host call method");
  }
  const socket = await reverseChannel();
  nextHostCallId += 1;
  const id = `host-${nextHostCallId}`;
  const request: PluginRequest = {
    protocolVersion: PLUGIN_PROTOCOL_VERSION,
    id,
    method: METHOD_HOST_CALL,
    payload: { method, params },
  };
  const pending = readSocketFrame(socket);
  socket.write(encodeFrame(request as unknown as JsonValue));
  const raw = await pending;
  const response = asObject(raw);
  if (
    !response ||
    response.protocolVersion !== PLUGIN_PROTOCOL_VERSION ||
    response.id !== id
  ) {
    throw new Error("host returned a mismatched call response");
  }
  if (response.ok !== true) {
    const error = typeof response.error === "string" ? response.error : "host rejected the call";
    throw new Error(error);
  }
  return response.result ?? null;
}

function failure(id: string, error: string): PluginResponse {
  return {
    protocolVersion: PLUGIN_PROTOCOL_VERSION,
    id,
    ok: false,
    error,
  };
}

function success(id: string, result: JsonValue): PluginResponse {
  return {
    protocolVersion: PLUGIN_PROTOCOL_VERSION,
    id,
    ok: true,
    result,
  };
}

/** Serve framed `call` requests until the host closes stdin. */
export async function runProcessPlugin(plugin: ProcessPlugin): Promise<void> {
  const context = pluginContextFromEnv();
  log(`perry process plugin ${context.pluginId} ${context.version} ready`);
  while (true) {
    let frame: JsonValue | null;
    try {
      frame = readFrame(0);
    } catch (error) {
      log(`failed to read plugin frame: ${String(error)}`);
      break;
    }
    if (frame === null) break;
    const request = asObject(frame);
    const id = request && typeof request.id === "string" ? request.id : "";
    if (!request) {
      writeFrame(failure(id, "plugin frame is not a request object") as unknown as JsonValue);
      continue;
    }
    if (request.protocolVersion !== PLUGIN_PROTOCOL_VERSION) {
      writeFrame(
        failure(id, `unsupported protocol version ${String(request.protocolVersion)}`) as unknown as JsonValue,
      );
      continue;
    }
    if (request.method !== METHOD_CALL) {
      writeFrame(failure(id, `unsupported method ${String(request.method)}`) as unknown as JsonValue);
      continue;
    }
    try {
      const result = await plugin.call(request.payload ?? null, context);
      writeFrame(success(id, result) as unknown as JsonValue);
    } catch (error) {
      writeFrame(failure(id, error instanceof Error ? error.message : String(error)) as unknown as JsonValue);
    }
  }
  if (reverseSocket) reverseSocket.end();
}
