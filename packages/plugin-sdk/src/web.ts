/** An undefined result rejects the payload. Return a projected value for untrusted input. */
export type Decoder<T> = (value: unknown) => T | undefined;
export interface Command<I, O> { input: Decoder<I>; output: Decoder<O> }
export function command<I, O>(input: Decoder<I>, output: Decoder<O>): Command<I, O> {
  return { input, output };
}
type Commands = Record<string, Command<unknown, unknown>>;
type Events = Record<string, Decoder<unknown>>;
type Value<D extends Decoder<unknown>> = Exclude<ReturnType<D>, undefined>;
type Key<T> = Extract<keyof T, string>;
export type Handlers<C extends Commands> = {
  [K in keyof C]?: (input: Value<C[K]['input']>, signal: AbortSignal) =>
    Value<C[K]['output']> | Promise<Value<C[K]['output']>>;
};
export interface PluginClient<C extends Commands, E extends Events> {
  call<K extends Key<C>>(name: K, value: Value<C[K]['input']>): Promise<Value<C[K]['output']>>;
  on<K extends Key<E>>(name: K, callback: (value: Value<E[K]>) => void): () => void;
  dispose(): void;
}
export interface PluginHost<E extends Events> {
  emit<K extends Key<E>>(name: K, value: Value<E[K]>): void;
  dispose(): void;
}
export interface PluginApi<C extends Commands, E extends Events> {
  connect(port: MessagePort): PluginClient<C, E>;
  serve(port: MessagePort, handlers: Handlers<C>): PluginHost<E>;
}

function decode<D extends Decoder<unknown>>(parser: D, payload: unknown): Value<D> {
  const value = parser(payload);
  if (value === undefined) throw new Error('Invalid plugin payload');
  return value as Value<D>;
}

function lookup<T>(table: Record<string, T>, key: unknown): T {
  if (typeof key !== 'string' || !Object.hasOwn(table, key) || table[key] === undefined) {
    throw new Error('Unsupported plugin operation');
  }
  return table[key];
}

const maxPending = 32;
const timeoutMs = 15000;

/** One channel per instance. The host supplies exactly the operations it supports.
 * No ambient command registry, network access, automatic retries or global listeners. */
export function definePluginApi<C extends Commands, E extends Events>(
  { commands, events }: { commands: C; events: E },
): PluginApi<C, E> {
  return {
    serve(port, handlers) {
      const owner = new AbortController();
      let last = 0;
      let running = 0;
      port.onmessage = async ({ data, ports }) => {
        const id = data?.id;
        if (owner.signal.aborted || ports.length || !Number.isSafeInteger(id) || id <= last) return;
        last = id;
        if (running >= maxPending) {
          port.postMessage({ id, ok: false });
          return;
        }
        running++;
        try {
          const spec = lookup(commands, data.name);
          const handle = lookup(handlers, data.name);
          if (!handle) throw new Error('Missing handler');
          const input = decode(spec.input, data.value);
          const result = await handle(input as Value<C[Key<C>]['input']>, owner.signal);
          if (!owner.signal.aborted) port.postMessage({ id, ok: true, value: decode(spec.output, result) });
        } catch {
          if (!owner.signal.aborted) port.postMessage({ id, ok: false });
        } finally { running--; }
      };
      return {
        emit(name, value) {
          if (!owner.signal.aborted) port.postMessage({ event: name, value: decode(lookup(events, name), value) });
        },
        dispose() { owner.abort(); port.onmessage = null; port.close(); },
      };
    },
    connect(port) {
      let next = 0;
      let closed = false;
      const pending = new Map<number, (ok: boolean, value?: unknown) => void>();
      const listeners = new Map<string, Set<(value: unknown) => void>>();
      port.onmessage = ({ data, ports }) => {
        if (closed || !data || ports.length) return;
        if (typeof data.event === 'string') {
          for (const notify of listeners.get(data.event) ?? []) notify(data.value);
          return;
        }
        pending.get(data.id)?.(data.ok === true, data.value);
      };
      return {
        async call(name, value) {
          if (closed || pending.size >= maxPending) throw new Error('Plugin channel unavailable');
          const spec = lookup(commands, name);
          const input = decode(spec.input, value);
          const id = ++next;
          const result = await new Promise<unknown>((resolve, reject) => {
            function finish(ok: boolean, response?: unknown) {
              clearTimeout(timer);
              pending.delete(id);
              if (ok) resolve(response);
              else reject(new Error('Plugin command failed'));
            }
            const timer = setTimeout(() => finish(false), timeoutMs);
            pending.set(id, finish);
            try { port.postMessage({ id, name, value: input }); }
            catch { finish(false); }
          });
          return decode(spec.output, result) as Value<C[typeof name]['output']>;
        },
        on(name, callback) {
          if (closed) throw new Error('Plugin channel closed');
          const parse = lookup(events, name);
          const group = listeners.get(name) ?? new Set<(value: unknown) => void>();
          const notify = (input: unknown) => {
            const value = parse(input);
            if (value !== undefined) callback(value as Value<E[typeof name]>);
          };
          group.add(notify);
          listeners.set(name, group);
          return () => { group.delete(notify); };
        },
        dispose() {
          closed = true;
          for (const finish of pending.values()) finish(false);
          listeners.clear();
          port.onmessage = null;
          port.close();
        },
      };
    },
  };
}

/** Resolve only a local UI entry. The desktop guest is never a browser entry. */
export function webEntry(manifest: unknown): string | undefined {
  if (!manifest || typeof manifest !== 'object' || !('targets' in manifest)
    || !Array.isArray(manifest.targets) || !manifest.targets.includes('web') || !('ui' in manifest)) return;
  const ui = manifest.ui;
  if (!ui || typeof ui !== 'object' || !('apiVersion' in ui) || ui.apiVersion !== 1
    || !('mode' in ui) || ui.mode !== 'webview' || !('entry' in ui) || typeof ui.entry !== 'string') return;
  if (/^ui\/(?:[a-zA-Z0-9_-]+\/)*index\.html$/.test(ui.entry)) return ui.entry;
}

/** Optional port injected by a sandbox bootstrap. Tests and custom hosts can pass their own port. */
export function pluginPort(): MessagePort | undefined {
  const port = (globalThis as { tiktoolsPort?: MessagePort }).tiktoolsPort;
  return typeof MessagePort !== 'undefined' && port instanceof MessagePort ? port : undefined;
}
