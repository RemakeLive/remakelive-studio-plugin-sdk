/**
 * Minimal TikTools process plugin compiled with PerryTS.
 *
 * Build:
 *   perry compile src/index.ts -o dist/perry-process-plugin
 */

import {
  hostRemoteExecute,
  log,
  runProcessPlugin,
  type JsonValue,
  type PluginContext,
} from "./process-runtime.ts";

function asObject(value: JsonValue): { [key: string]: JsonValue } | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return null;
}

function actionType(payload: { [key: string]: JsonValue }): string {
  const action = asObject(payload.action ?? null);
  if (!action) return "";
  if (typeof action.typeId === "string") return action.typeId;
  if (typeof action.type === "string") return action.type;
  return "";
}

function actionConfig(payload: { [key: string]: JsonValue }): { [key: string]: JsonValue } {
  const action = asObject(payload.action ?? null);
  const config = action ? asObject(action.config ?? null) : null;
  return config ?? {};
}

async function handleCall(payload: JsonValue, context: PluginContext): Promise<JsonValue> {
  const call = asObject(payload);
  if (!call || typeof call.type !== "string") {
    throw new Error("invalid plugin call");
  }

  if (call.type === "poll") {
    return { events: [], logs: [] };
  }

  if (call.type === "event") {
    const event = asObject(call.event ?? null);
    const topic = event && typeof event.topic === "string" ? event.topic : "unknown";
    log(`observed event ${topic}`);
    return {};
  }

  if (call.type === "enrich") {
    const request = asObject(call.request ?? null);
    const event = request ? asObject(request.event ?? null) : null;
    const data = event ? asObject(event.data ?? null) : null;
    const comment =
      event && typeof event.comment === "string"
        ? event.comment
        : data && typeof data.comment === "string"
          ? data.comment
          : "";
    return {
      annotations: {
        perry: {
          pluginId: context.pluginId,
          commentLength: comment.length,
        },
      },
      logs: [],
    };
  }

  if (call.type !== "action") {
    throw new Error(`unsupported call type ${call.type}`);
  }

  const typeId = actionType(call);
  if (typeId === "perry.host-status") {
    const status = await hostRemoteExecute("remote.host.status", {});
    return {
      summary: `host status for ${context.pluginId}`,
      logs: [],
      intents: [],
      events: [],
      result: status,
    };
  }

  const config = actionConfig(call);
  const message = typeof config.message === "string" ? config.message : "Hello from the Perry plugin";
  return {
    summary: `${message} (${context.pluginId})`,
    logs: [],
    intents: [],
    events: [],
  };
}

await runProcessPlugin({ call: handleCall });
