import { createApp } from "vue";
import App from "./App.vue";
import "misans/lib/Normal/MiSansVF.min.css";
import "@fontsource-variable/baloo-2";
import "@fontsource/zcool-kuaile";
import "./tokens.css";
import "./styles.css";

createApp(App).mount("#app");

// Vue 已挂载后移除 index.html 的首帧静态开屏（与客户端一致）。
requestAnimationFrame(() => {
  document.getElementById("initial-splash")?.remove();
});
