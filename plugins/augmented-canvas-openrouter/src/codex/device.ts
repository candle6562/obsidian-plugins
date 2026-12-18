// The single per-device Codex store used by the plugin. Device-local: this is
// localStorage on the Obsidian desktop app, never the synced vault data.json.

import { createDeviceStateStore, defaultDeviceStorage } from "./deviceState.ts";

export const deviceState = createDeviceStateStore(defaultDeviceStorage());
