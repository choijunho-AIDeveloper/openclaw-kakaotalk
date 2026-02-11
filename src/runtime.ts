import type { PluginRuntime } from "openclaw/plugin-sdk";

let runtime: PluginRuntime | null = null;

export function setKakaoRuntime(r: PluginRuntime): void {
  runtime = r;
}

export function getKakaoRuntime(): PluginRuntime {
  if (!runtime) {
    throw new Error("Kakao runtime not initialized - plugin not registered");
  }
  return runtime;
}
