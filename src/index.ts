import {
  emptyPluginConfigSchema,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk";
import { kakaoPlugin } from "./channel.js";
import { setKakaoRuntime } from "./runtime.js";

const plugin = {
  id: "kakao",
  name: "카카오톡",
  description: "카카오톡 채널 챗봇 플러그인",
  configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    setKakaoRuntime(api.runtime);
    api.registerChannel({ plugin: kakaoPlugin });
  },
};

export default plugin;
export { kakaoPlugin } from "./channel.js";
export { setKakaoRuntime } from "./runtime.js";
