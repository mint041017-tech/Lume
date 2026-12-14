import { createApp } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App.vue";
import DmWindow from "./DmWindow.vue";
import "./styles.css";
import "./discord.css";

let windowLabel = "main";
try {
  windowLabel = getCurrentWindow().label;
} catch {
  // 浏览器预览环境没有 Tauri 窗口元数据，按主窗口处理
}

createApp(windowLabel === "dm" ? DmWindow : App).mount("#app");
