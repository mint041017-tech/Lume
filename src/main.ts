import { createApp } from "vue";
import App from "./App.vue";
import { detectDesktopHost, initTheme } from "./lib/theme";
import "misans/lib/Normal/MiSansVF.min.css";
import "@fontsource-variable/baloo-2";
import "@fontsource/zcool-kuaile";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";

detectDesktopHost();
initTheme();

createApp(App).mount("#app");

// Vue 的 SplashScreen 已挂载（同为深色极光背景），移除 index.html 的首帧静态开屏。
requestAnimationFrame(() => {
  document.getElementById("initial-splash")?.remove();
});
