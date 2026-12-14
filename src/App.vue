<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
  bridge,
  describeError,
  type AppInfo,
  type NativeInfo,
  type NativeSelfTest,
} from "./lib/bridge";
import logoLight from "./assets/lume-logo-light.png";

interface RoadmapItem {
  step: number;
  title: string;
  desc: string;
}

const ROADMAP: RoadmapItem[] = [
  { step: 1, title: "工程骨架", desc: "Tauri 2 + Vue 3 + Rust + 原生模块" },
  { step: 2, title: "账号与群组闭环", desc: "注册登录、建群、频道、一次性链接、权限" },
  { step: 3, title: "Agora 语音闭环", desc: "Windows 与 Android 同频道通话、掉线重连" },
  { step: 4, title: "Token 与多设备规则", desc: "1 小时续签、换设备替换、权限撤销失效" },
  { step: 5, title: "屏幕分享闭环", desc: "整屏/单窗口、Android 观看、多路切换、暂停停止" },
  { step: 6, title: "声音采集边界", desc: "系统声音、指定应用声音、音乐模式限制" },
  { step: 7, title: "聊天与文件", desc: "游标分页、搜索筛选、保留期限、附件上传" },
  { step: 8, title: "悬浮层与 Android 后台", desc: "窗口化游戏覆盖、前台服务、来电处理" },
];

const CURRENT_STEP = 1;

const loading = ref(true);
const fatalError = ref<string | null>(null);
const appInfo = ref<AppInfo | null>(null);
const nativeInfo = ref<NativeInfo | null>(null);
const selfTest = ref<NativeSelfTest | null>(null);
const testing = ref(false);
const testError = ref<string | null>(null);

const platformLabel = computed(() => labelPlatform(appInfo.value?.platform));
const nativePlatformLabel = computed(() => labelPlatform(nativeInfo.value?.platform));
const archLabel = computed(() => labelArch(appInfo.value?.arch ?? nativeInfo.value?.arch));
const cxxLabel = computed(() => labelCxxStandard(nativeInfo.value?.cxxStandard));
const statusLabel = computed(() => {
  if (loading.value) return "正在读取运行状态";
  if (fatalError.value) return "状态读取失败";
  if (selfTest.value?.passed) return "骨架运行中 · 原生链路正常";
  return "骨架运行中 · 自检未通过";
});

const statusTone = computed(() => {
  if (loading.value) return "pending";
  if (fatalError.value || !selfTest.value?.passed) return "bad";
  return "ok";
});

function labelPlatform(value?: string): string {
  switch (value) {
    case "windows":
      return "Windows";
    case "android":
      return "Android";
    case "macos":
      return "macOS";
    case "linux":
      return "Linux";
    case "ios":
      return "iOS";
    default:
      return value || "—";
  }
}

function labelArch(value?: string): string {
  switch (value) {
    case "x86_64":
      return "x86_64";
    case "aarch64":
      return "aarch64";
    case "arm":
      return "arm";
    case "x86":
      return "x86";
    default:
      return value || "—";
  }
}

function labelCxxStandard(value?: number): string {
  switch (value) {
    case 201703:
      return "C++17 (201703)";
    case 202002:
      return "C++20 (202002)";
    case 202302:
      return "C++23 (202302)";
    default:
      return value ? `C++ (${value})` : "—";
  }
}

function formatHex(value?: number): string {
  if (value === undefined) return "—";
  return `0x${value.toString(16).padStart(8, "0").toUpperCase()}`;
}

function formatMicros(value?: number): string {
  if (value === undefined) return "—";
  if (value === 0) return "< 1 µs";
  if (value < 1000) return `${value} µs`;
  return `${(value / 1000).toFixed(2)} ms`;
}

async function runSelfTest() {
  if (testing.value) return;
  testing.value = true;
  testError.value = null;
  try {
    selfTest.value = await bridge.nativeSelfTest();
  } catch (error) {
    testError.value = describeError(error);
  } finally {
    testing.value = false;
  }
}

async function loadAll() {
  loading.value = true;
  fatalError.value = null;
  try {
    const [app, info] = await Promise.all([bridge.appInfo(), bridge.nativeInfo()]);
    appInfo.value = app;
    nativeInfo.value = info;
    await runSelfTest();
  } catch (error) {
    fatalError.value = describeError(error);
  } finally {
    loading.value = false;
  }
}

onMounted(loadAll);
</script>

<template>
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <img class="brand-logo" :src="logoLight" alt="Lume" width="552" height="283" />
        <span class="brand-divider" aria-hidden="true"></span>
        <span class="brand-tagline">开黑语音 · 群组 · 屏幕分享</span>
      </div>
      <div class="status-pill" :class="statusTone">
        <i aria-hidden="true"></i>
        <span>{{ statusLabel }}</span>
      </div>
    </header>

    <main class="content">
      <section class="hero">
        <p class="eyebrow">工程骨架 · 第 1 步 / 8</p>
        <h1>
          骨架已就绪，<br class="mobile-break" />原生链路<span class="accent">已连通</span>。
        </h1>
        <p class="lede">
          Vue 3 界面通过 Tauri IPC 读取 Rust 核心状态，Rust 再经窄 C ABI 调用 C++ 补充模块。
          实时音视频帧不会经过这条通道，它只传递状态与控制消息。
        </p>
        <ul class="chips" aria-label="骨架范围">
          <li>Tauri 2</li>
          <li>Vue 3 + TypeScript</li>
          <li>Rust 核心</li>
          <li>C++17 原生模块</li>
          <li>Windows + Android</li>
        </ul>
      </section>

      <div v-if="fatalError" class="alert" role="alert">
        <strong>无法读取应用状态</strong>
        <span>{{ fatalError }}</span>
      </div>

      <section class="grid">
        <article class="card">
          <div class="card-head">
            <h2>运行环境</h2>
            <span class="tag">Tauri IPC</span>
          </div>
          <dl class="kv">
            <div>
              <dt>应用版本</dt>
              <dd>{{ appInfo ? `${appInfo.name} ${appInfo.version}` : "—" }}</dd>
            </div>
            <div>
              <dt>目标平台</dt>
              <dd>{{ platformLabel }}</dd>
            </div>
            <div>
              <dt>处理器架构</dt>
              <dd>{{ archLabel }}</dd>
            </div>
            <div>
              <dt>构建类型</dt>
              <dd>
                <span v-if="appInfo" class="state-dot" :class="appInfo.debug ? 'warn' : 'ok'"></span>
                {{ appInfo ? (appInfo.debug ? "调试构建" : "发布构建") : "—" }}
              </dd>
            </div>
            <div>
              <dt>界面运行时</dt>
              <dd>Vue 3 · WebView</dd>
            </div>
            <div>
              <dt>状态通道</dt>
              <dd>Rust 房间状态 → 单一快照/增量事件</dd>
            </div>
          </dl>
        </article>

        <article class="card">
          <div class="card-head">
            <h2>原生模块</h2>
            <span class="tag" :class="{ ok: nativeInfo }">{{ nativeInfo ? "FFI 已连通" : "等待读取" }}</span>
          </div>
          <dl class="kv">
            <div>
              <dt>模块标识</dt>
              <dd class="mono">{{ nativeInfo ? `${nativeInfo.name} v${nativeInfo.version}` : "—" }}</dd>
            </div>
            <div>
              <dt>编译目标</dt>
              <dd>{{ nativePlatformLabel }} / {{ nativeInfo?.arch ?? "—" }}</dd>
            </div>
            <div>
              <dt>编译器</dt>
              <dd class="mono">{{ nativeInfo?.compiler ?? "—" }}</dd>
            </div>
            <div>
              <dt>语言标准</dt>
              <dd class="mono">{{ cxxLabel }}</dd>
            </div>
            <div>
              <dt>C ABI 版本</dt>
              <dd class="mono">v{{ nativeInfo?.abiVersion ?? "—" }}</dd>
            </div>
            <div>
              <dt>边界形态</dt>
              <dd>稳定窄 C ABI · 无 STL 类型穿越</dd>
            </div>
          </dl>
        </article>

        <article class="card selftest">
          <div class="card-head">
            <h2>原生桥接自检</h2>
            <span class="tag" :class="selfTest?.passed ? 'ok' : testError ? 'bad' : ''">
              {{ selfTest?.passed ? "通过" : testError ? "失败" : "待运行" }}
            </span>
          </div>
          <p class="hint">
            Rust 与 C++ 独立计算同一测试载荷的 FNV-1a 校验值并比对，一致即证明 FFI 往返正常。
          </p>
          <div class="checksum">
            <div>
              <span>Rust 参考值</span>
              <code>{{ formatHex(selfTest?.expectedChecksum) }}</code>
            </div>
            <div>
              <span>C++ 返回值</span>
              <code>{{ formatHex(selfTest?.nativeChecksum) }}</code>
            </div>
            <div>
              <span>往返耗时</span>
              <code>{{ formatMicros(selfTest?.elapsedMicros) }}</code>
            </div>
            <div>
              <span>测试载荷</span>
              <code class="payload">{{ selfTest?.payload ?? "lume-native/self-test/v1" }}</code>
            </div>
          </div>
          <p v-if="testError" class="error-line">{{ testError }}</p>
          <div v-else-if="selfTest" class="verdict" :class="selfTest.passed ? 'pass' : 'fail'">
            <span class="verdict-dot" aria-hidden="true"></span>
            {{ selfTest.passed ? "校验一致 · 原生模块可用" : "校验不一致 · 原生模块异常" }}
          </div>
          <button class="btn" type="button" :disabled="testing || loading" @click="runSelfTest">
            <span class="btn-glow" aria-hidden="true"></span>
            {{ testing ? "自检中…" : "重新运行自检" }}
          </button>
        </article>

        <article class="card roadmap-card">
          <div class="card-head">
            <h2>逐项验证路线</h2>
            <span class="tag">docs/project-memory.md §5</span>
          </div>
          <ol class="roadmap">
            <li
              v-for="item in ROADMAP"
              :key="item.step"
              :class="{ done: item.step < CURRENT_STEP, current: item.step === CURRENT_STEP }"
            >
              <span class="num">{{ String(item.step).padStart(2, "0") }}</span>
              <div class="roadmap-text">
                <strong>{{ item.title }}</strong>
                <span>{{ item.desc }}</span>
              </div>
              <em>{{ item.step < CURRENT_STEP ? "完成" : item.step === CURRENT_STEP ? "当前" : "待开始" }}</em>
            </li>
          </ol>
        </article>
      </section>
    </main>

    <footer class="foot">
      <span>Lume 0.1.0 · 工程骨架</span>
      <span>设计决策唯一来源：docs/project-memory.md</span>
    </footer>
  </div>
</template>
