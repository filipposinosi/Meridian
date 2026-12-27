// Plain id list, kept free of JSON imports so Node-side tooling (Playwright specs)
// can import it. renderPresets.ts re-exports it and a unit test keeps it in sync
// with presets/*.json.
export const RENDER_PRESET_IDS = ['planning-safe', 'cinematic'] as const;
export type RenderPresetId = (typeof RENDER_PRESET_IDS)[number];
