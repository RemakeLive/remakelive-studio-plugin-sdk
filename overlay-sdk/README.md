# RemakeLive Studio Overlay SDK

Install the overlay-sdk release archive from GitHub. The browser entry has no runtime dependencies. Use Node 22+ for the standalone viewer and local proxy.

```sh
bun add https://github.com/RemakeLive/remakelive-studio-plugin-sdk/releases/download/overlay-sdk-v0.2.0/tiktools-overlay-sdk-0.2.0.tgz
bun x --no-install tiktools-overlay --demo
# With a running desktop or IPC host and the RemakeLive Studio CLI on PATH
tiktools api events --topics live.event | bun x --no-install tiktools-overlay --stdin
```

Open the private URL printed in the terminal in a browser source or WebView on the same machine. It contains a read capability in the fragment. Do not share it, record it or paste it into Cloud. The bundled viewer keeps the fragment in tab-scoped session storage for reloads when available. Restarting the command rotates the URL and ends previous subscriptions. Closing the input closes the proxy. No editor, installation, remote account or write permission is required for preview.

The endpoint listens only on 127.0.0.1. Requests outside the same origin are denied by default. For a separate local renderer, pass its exact origin as the second argument, for example `--stdin http://127.0.0.1:4186`. Supply the private URL to a trusted host adapter. Never expose it to a template.

```ts
import { connectOverlay, localSource, webViewSource } from '@tiktools/overlay-sdk'
const stop = connectOverlay(localSource(privateURL), ({ name, data, id }) => player.signal(name, data, id))
// On teardown
stop()
```

A WebView host can instead dispatch a `tiktools:overlay` CustomEvent with a canonical LIVE envelope in detail. Pass `webViewSource(window)` to connectOverlay. A future Cloud provider implements OverlaySource.subscribe(receive) and returns a disposer. Authentication, grants and ownership stay in that provider. No Cloud service is contacted by this library.

The version 1 stream sends bounded, display-only projections of live.event and explicit event.gap markers. Reconnects never replay history. Duplicate IDs are suppressed within the latest 512 accepted events. The supported signals are chat, emote_chat, follow, gift, like, share, subscribe and join. This is a read-only stream. It cannot perform automation or control the host.

## Limited web target

An isolated editor can add `"web"` to its manifest targets, keep the desktop entry and declare a browser profile.

```json
{
  "targets": ["linux", "win32", "darwin", "web"],
  "ui": { "apiVersion": 1, "mode": "webview", "entry": "ui/dist/index.html" },
  "web": { "apiVersion": 1, "capabilities": ["settings.session", "overlay.receive", "overlay.preview", "document.export"] }
}
```

Check the pinned archive digest, plugin ID and version before calling `webTarget(manifest, allowed)`. Reject a missing result. Only mount the reviewed UI in an opaque, script-only sandbox with a hash-restricted CSP. Keep the guest entry, native permissions and credentials outside the frame. The profile describes requirements. The host still has to enforce each grant.

The editor uses PluginBroker for settings and subscribed alerts. A browser host can expose `window.tiktoolsWeb` version 1 with optional preview and export methods on a private channel. Use `webOverlayHost()?.preview?.(alert)` only for an explicit preview. Keep saved settings and PNGs private. Export requires an active gesture and host-side document validation.

Send `displayMessage(instance, ++sequence, alert)` to the exact parent origin. Bind `displayReceiver(iframe.contentWindow, 'null', instance)` to the current sandboxed frame and recreate it on load. Only render the returned display fields as text and fixed presentation choices. Route each alert to one sound owner, unlock audio on user input and dispose the audio context on teardown.
