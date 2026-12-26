/** Only explicitly selected display data crosses the host boundary. */
export const overlayEvent = 'tiktools:overlay';
export const overlayAction = 'overlay.show-alert';
export const overlayVersion = 1;
const liveTypes = new Set(['follow', 'gift', 'chat', 'like', 'share', 'subscription', 'join', 'emote_chat']);
const row = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};
const text = (v: unknown, limit = 300) => typeof v === 'string' ? v.slice(0, limit) : '';
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0;

export interface OverlayAlert {
  document: string;
  eventId: string;
  text: string;
  durationMs: number;
}

export function parseAlert(input: unknown): OverlayAlert | undefined {
  const { document, eventId, text, durationMs } = row(input);
  if (typeof document !== 'string' || (document && !/^[a-zA-Z0-9_-]{1,64}$/.test(document)) ||
      typeof eventId !== 'string' || !eventId || eventId.length > 256 ||
      typeof text !== 'string' || !text.trim() || new TextEncoder().encode(text).length > 512 ||
      typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 1 || durationMs > 60000) return;
  return { document, eventId, text: text.trim(), durationMs };
}

/** Accept the canonical api events shape and strip metadata, raw payloads and secrets. */
export function projectLive(input: unknown) {
  const frame = row(input);
  if (frame.topic !== 'live.event') return;
  const payload = row(frame.data);
  const event = row(payload.event);
  const data = row(event.data);
  const user = row(event.user);
  const type = event.type ?? payload.eventType;
  if (typeof type !== 'string' || !type.startsWith('live.') || !liveTypes.has(type.slice(5)) ||
      (payload.eventType !== undefined && payload.eventType !== type) ||
      typeof event.id !== 'string' || !event.id.trim() || event.id.length > 256 ||
      !event.data || typeof event.data !== 'object' || Array.isArray(event.data) ||
      (data.isHistory !== undefined && data.isHistory !== false)) return;
  return {
    topic: 'live.event' as const,
    data: { eventType: type, event: {
      id: event.id, type, timestamp: count(event.timestamp),
      user: { nickname: text(user.nickname), uniqueId: text(user.uniqueId), secUid: '' },
      data: {
        comment: text(data.comment), giftName: text(data.giftName), giftId: text(data.giftId),
        repeatCount: count(data.repeatCount), diamondCount: count(data.diamondCount),
        comboCount: count(data.comboCount), groupId: text(data.groupId),
        streakable: data.streakable === true, repeatEnd: data.repeatEnd === true,
        action: count(data.action), followCount: count(data.followCount), shareCount: count(data.shareCount),
        count: count(data.count), total: count(data.total), memberCount: count(data.memberCount),
        method: '', msgId: text(data.msgId), isHistory: false,
      },
    } },
  };
}

export type LiveFrame = NonNullable<ReturnType<typeof projectLive>>;
export interface OverlaySignal {
  name: string;
  id: string;
  data: { name: string; message: string; gift: string; count: number };
}

export function toSignal(input: unknown): OverlaySignal | undefined {
  const event = projectLive(input)?.data.event;
  if (!event) return;
  const { type, user, data, id } = event;
  return {
    id, name: type === 'live.subscription' ? 'subscribe' : type.slice(5),
    data: { name: user.nickname || user.uniqueId, message: data.comment, gift: data.giftName,
      count: type === 'live.gift' ? data.repeatCount : data.count },
  };
}

/** Cloud adapters own authorization and supply only their granted events. */
export interface OverlaySource {
  subscribe(receive: (input: unknown) => void): () => void;
}

export function webViewSource(target: EventTarget = window): OverlaySource {
  return { subscribe(receive) {
    const listener = (event: Event) => receive((event as CustomEvent<unknown>).detail);
    target.addEventListener(overlayEvent, listener);
    return () => target.removeEventListener(overlayEvent, listener);
  } };
}

export function subscribeLive(source: OverlaySource, receive: (frame: LiveFrame) => void) {
  const seen = new Set<string>();
  let closed = false;
  const stop = source.subscribe(input => {
    if (closed) return;
    const frame = projectLive(input);
    if (!frame) return;
    const id = frame.data.event.id;
    if (seen.has(id)) return;
    seen.add(id);
    if (seen.size > 512) seen.delete(seen.values().next().value!);
    receive(frame);
  });
  return () => {
    if (closed) return;
    closed = true;
    stop();
    seen.clear();
  };
}

export function connectOverlay(source: OverlaySource, signal: (value: OverlaySignal) => void) {
  return subscribeLive(source, frame => {
    const value = toSignal(frame);
    if (value) signal(value);
  });
}

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'denied' | 'closed';

/** The capability stays in memory. Never forward it to redirects or arbitrary hosts. */
export function localSource(sourceUrl: string, status?: (state: ConnectionState) => void,
  onGap?: (lost: number) => void): OverlaySource {
  const url = new URL(sourceUrl);
  const key = new URLSearchParams(url.hash.slice(1)).get('key');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || !key || !/^[a-f0-9]{64}$/.test(key)) {
    throw new TypeError('Expected a private loopback overlay URL');
  }
  const endpoint = url.origin + '/v1/events';
  return { subscribe(receive) {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 500;
    async function open() {
      status?.('connecting');
      try {
        const response = await fetch(endpoint, {
          redirect: 'error', credentials: 'omit', cache: 'no-store', signal: abort.signal,
          headers: { Authorization: 'Bearer ' + key },
        });
        if (response.status === 401 || response.status === 403) {
          status?.('denied');
          return;
        }
        if (!response.ok || !response.body) throw new Error('Stream unavailable');
        status?.('connected');
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let line = '';
        try {
          while (!abort.signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            const lines = (line + chunk.value).split('\n');
            line = lines.pop() ?? '';
            if (line.length > 65536) throw new Error('Oversized event');
            for (const value of lines) {
              if (!value || value.length > 65536 || abort.signal.aborted) continue;
              const frame = row(JSON.parse(value));
              if (frame.version !== overlayVersion) continue;
              delay = 500;
              if (frame.topic === 'event.gap') onGap?.(count(row(frame.data).lost));
              else if (frame.topic === 'live.event') receive(frame);
            }
          }
        } finally {
          await reader.cancel();
        }
      } catch {
        // A reconnect only reads new frames. It never requests history.
      }
      if (!abort.signal.aborted) {
        status?.('reconnecting');
        timer = setTimeout(open, delay);
        delay = Math.min(10000, delay * 2);
      }
    }
    void open();
    return () => {
      abort.abort();
      clearTimeout(timer);
      status?.('closed');
    };
  } };
}

/** The browser runs only a reviewed UI entry. Desktop grants do not transfer. */
export const webCapabilities = ['settings.session', 'overlay.receive', 'overlay.preview', 'document.export'] as const;
export type WebCapability = typeof webCapabilities[number];

export function webTarget(manifest: unknown, allowed: readonly WebCapability[] = webCapabilities) {
  const { targets, ui, web } = row(manifest);
  const { entry, mode, apiVersion } = row(ui);
  const profile = row(web);
  if (!Array.isArray(targets) || !targets.includes('web') || profile.apiVersion !== 1 ||
      mode !== 'webview' || apiVersion !== 1 || typeof entry !== 'string' ||
      !/^ui\/(?:[a-zA-Z0-9_-]+\/)*index\.html$/.test(entry) || !Array.isArray(profile.capabilities)) return;
  const capabilities: WebCapability[] = [];
  for (const name of profile.capabilities) {
    const grant = webCapabilities.find(key => key === name && allowed.includes(key));
    if (!grant || capabilities.includes(grant)) return;
    capabilities.push(grant);
  }
  return { target: 'web' as const, entry, capabilities };
}

/** A display message contains no account, image bytes, URLs, settings or commands. */
export interface WebAlert extends OverlayAlert {
  kind: 'gift' | 'follow' | 'chat' | 'winner';
  accent: 'mint' | 'gold' | 'pink';
  effect: 'rise' | 'fade' | 'none';
  badge: boolean;
  sound: boolean;
  volume: 25 | 50 | 100;
}

export function webAlert(input: unknown): WebAlert | undefined {
  const alert = parseAlert(input);
  const { kind, accent, effect, badge, sound, volume } = row(input);
  if (!alert || !alert.document || alert.durationMs > 10000 ||
    (kind !== 'gift' && kind !== 'follow' && kind !== 'chat' && kind !== 'winner') ||
    (accent !== 'mint' && accent !== 'gold' && accent !== 'pink') ||
    (effect !== 'rise' && effect !== 'fade' && effect !== 'none') ||
    typeof badge !== 'boolean' || typeof sound !== 'boolean' ||
    (volume !== 25 && volume !== 50 && volume !== 100)) return;
  return { ...alert, kind, accent, effect, badge, sound, volume };
}

export const webAlertType = 'tiktools:overlay:display:v1';

export function displayMessage(instance: string, sequence: number, input: unknown) {
  const alert = webAlert(input);
  if (!alert || !/^[\w-]{1,128}$/.test(instance) || !Number.isSafeInteger(sequence) || sequence < 1) return;
  return { type: webAlertType, instance, sequence, alert };
}

/** Create one receiver per frame load. Verify the immediate source and the
 * expected origin (including opaque sandboxes) before interpreting the data. */
export function displayReceiver(source: Window, origin: string, instance: string) {
  let last = 0;
  return (event: MessageEvent): WebAlert | undefined => {
    if (!source || !origin || event.source !== source || event.origin !== origin || event.ports.length) return;
    const data = row(event.data);
    if (data.type !== webAlertType || data.instance !== instance || typeof data.sequence !== 'number'
      || data.sequence <= last || Object.keys(data).length !== 4) return;
    const message = displayMessage(instance, data.sequence, data.alert);
    if (!message) return;
    last = message.sequence;
    return message.alert;
  };
}

/** Optional, host-provided adapter for a sandboxed editor. */
export interface WebOverlayHost {
  apiVersion: 1;
  preview?(alert: WebAlert): Promise<void>;
  exportDocument?(scene: string): Promise<void>;
}

export function webOverlayHost(): WebOverlayHost | undefined {
  const host = (globalThis as { tiktoolsWeb?: WebOverlayHost }).tiktoolsWeb;
  return host?.apiVersion === 1 ? host : undefined;
}

/** One reusable voice per output surface. Unlock in a trusted interaction.
 * Never enqueue missed cues on a suspended device. */
export function createAlertAudio() {
  let context: AudioContext | undefined;
  let voice: OscillatorNode | undefined;
  function stop() {
    voice?.disconnect();
    voice = undefined;
  }
  function unlock(): void {
    try {
      if (!context || context.state === 'closed') context = new AudioContext();
      if (context.state !== 'running') void context.resume().catch(() => {});
    } catch { /* Visual alerts remain available without an audio device. */ }
  }
  function play(volume: WebAlert['volume']): boolean {
    stop();
    if (!context || context.state !== 'running' || ![25, 50, 100].includes(volume)) return false;
    try {
      const start = context.currentTime;
      const tone = context.createOscillator();
      const gain = context.createGain();
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.09 * volume / 100, start + .006);
      gain.gain.exponentialRampToValueAtTime(.0001, start + .22);
      tone.connect(gain).connect(context.destination);
      tone.onended = () => {
        tone.disconnect();
        gain.disconnect();
        if (voice === tone) voice = undefined;
      };
      voice = tone;
      tone.start();
      tone.stop(start + .23);
      return true;
    } catch { stop(); return false; }
  }
  return { unlock, play, stop, dispose() {
    stop();
    void context?.close().catch(() => {});
    context = undefined;
  } };
}
