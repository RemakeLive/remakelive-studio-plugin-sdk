import { test, expect } from 'bun:test';
import { command, definePluginApi, webEntry } from '../../packages/plugin-sdk/src/web.ts';

const label = (x: unknown) => typeof x === 'string' && x.length < 10 ? x : undefined;
const size = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) ? x : undefined;
const api = definePluginApi({
  commands: { measure: command(label, size), omitted: command(size, size) },
  events: { changed: label },
});

test('custom host methods, events, unsubscription and revocation', async () => {
  const { port1, port2 } = new MessageChannel();
  const host = api.serve(port1, { measure: text => text.length });
  const client = api.connect(port2);
  const seen: string[] = [];
  const off = client.on('changed', text => seen.push(text));
  try {
    host.emit('changed', 'one');
    expect(await client.call('measure', 'four')).toBe(4);
    off();
    host.emit('changed', 'two');
    expect(await client.call('omitted', 1).catch(error => error)).toBeInstanceOf(Error);
    await expect(client.call('measure', 'long string')).rejects.toThrow();
    expect(seen).toEqual(['one']);
  } finally { host.dispose(); client.dispose(); }
  await expect(client.call('measure', 'end')).rejects.toThrow();
});

test('a browser entry needs a local explicit UI and no permission list', () => {
  const ui = { mode: 'webview', apiVersion: 1, entry: 'ui/dist/index.html' };
  expect(webEntry({ targets: ['web'], ui })).toBe(ui.entry);
  expect(webEntry({ targets: ['linux'], ui })).toBeUndefined();
  expect(webEntry({ targets: ['web'], ui: { ...ui, entry: 'ui/../index.html' } })).toBeUndefined();
});

test('unknown names and repeated request IDs never invoke handlers', async () => {
  const { port1, port2 } = new MessageChannel();
  let calls = 0;
  const host = api.serve(port1, { measure: () => ++calls });
  const replies: boolean[] = [];
  try {
    const done = new Promise<void>(resolve => {
      port2.onmessage = ({ data }) => {
        replies.push(data.ok);
        if (replies.length === 3) resolve();
      };
    });
    for (const [id, name, value] of [[1, 'constructor', 'a'], [2, 'measure', 'b'], [2, 'measure', 'c'], [3, 'measure', false]]) {
      port2.postMessage({ id, name, value });
    }
    await done;
    expect(calls).toBe(1);
    expect(replies.filter(Boolean)).toHaveLength(1);
  } finally { host.dispose(); port2.close(); }
});
