import { definePluginApi, command } from '../packages/plugin-sdk/dist/web.js';

const number = (value: unknown) => typeof value === 'number' ? value : undefined;
const api = definePluginApi({ commands: { double: command(number, number) }, events: { total: number } });
declare const port: MessagePort;
const client = api.connect(port);
const result: Promise<number> = client.call('double', 3);
client.on('total', count => count.toFixed());
// @ts-expect-error Unsupported command name.
client.call('unknown', 1);
// @ts-expect-error Incorrect input.
client.call('double', 'one');
// @ts-expect-error Incorrect callback payload.
client.on('total', (value: string) => value);
// @ts-expect-error Incorrect host result.
api.serve(port, { double: () => 'two' });
