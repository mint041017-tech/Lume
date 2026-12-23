<script setup lang="ts">
import { computed, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { api, errorMessage, type AppConfig, type LocalIdentity } from "../lib/room";
import { toast } from "../lib/toast";
import { useTheme } from "../lib/theme";
import logoColor from "../assets/lume-logo-color.png";
import logoLight from "../assets/lume-logo-light.png";

const props = defineProps<{
  identity: LocalIdentity;
  config: AppConfig | null;
  apiBaseUrl: string;
}>();

const emit = defineEmits<{
  (e: "enter", code: string): void;
  (e: "identity-updated", identity: LocalIdentity): void;
}>();

const { theme, toggleTheme } = useTheme();
const logoSrc = computed(() => (theme.value === "dark" ? logoLight : logoColor));

const createCode = ref("");
const joinCode = ref("");
const busy = ref<"create" | "join" | null>(null);

const editingName = ref(false);
const nameDraft = ref(props.identity.name);
const savingName = ref(false);

watch(
  () => props.identity.name,
  (name) => {
    if (!editingName.value) nameDraft.value = name;
  },
);

const watchUrl = computed(() => {
  const base = (props.apiBaseUrl || "").replace(/\/+$/, "");
  if (!base) return "";
  try {
    const url = new URL(base);
    if (url.hostname.endsWith("chimu-claw.xyz")) {
      return `${url.protocol}//watch.chimu-claw.xyz/?room=`;
    }
    return `${base}/?room=`;
  } catch {
    return `${base}/?room=`;
  }
});

function normalizeCode(value: string): string {
  return value.trim();
}

async function createRoom() {
  if (busy.value) return;
  const code = normalizeCode(createCode.value);
  busy.value = "create";
  try {
    const created = await api.roomCreate(code);
    emit("enter", created.code);
  } catch (err) {
    const codeName = err && typeof err === "object" ? (err as { code?: string }).code : "";
    if (codeName === "room_exists") {
      toast("该房间码已被使用，请换一个，或直接在右侧加入该房间。", "warn");
    } else if (codeName === "invalid_room_code") {
      toast("房间码只能包含中文、英文和数字，且不能为空。", "warn");
    } else {
      toast(errorMessage(err, "创建房间失败，请稍后重试"), "bad");
    }
  } finally {
    busy.value = null;
  }
}

async function joinRoom() {
  if (busy.value) return;
  const code = normalizeCode(joinCode.value);
  if (!code) {
    toast("请输入要加入的房间码。", "warn");
    return;
  }
  busy.value = "join";
  try {
    const status = await api.roomGet(code);
    emit("enter", status.code);
  } catch (err) {
    const codeName = err && typeof err === "object" ? (err as { code?: string }).code : "";
    if (codeName === "room_not_found") {
      toast("房间不存在或已关闭，请确认房间码是否正确。", "warn");
    } else if (codeName === "invalid_room_code") {
      toast("房间码只能包含中文、英文和数字，且不能为空。", "warn");
    } else {
      toast(errorMessage(err, "加入房间失败，请稍后重试"), "bad");
    }
  } finally {
    busy.value = null;
  }
}

function startEditName() {
  nameDraft.value = props.identity.name;
  editingName.value = true;
}

async function saveName() {
  if (savingName.value) return;
  const name = nameDraft.value.trim();
  if (!name) {
    toast("昵称不能为空。", "warn");
    return;
  }
  savingName.value = true;
  try {
    const updated = await api.identitySetName(name);
    emit("identity-updated", updated);
    editingName.value = false;
  } catch (err) {
    toast(errorMessage(err, "保存昵称失败"), "bad");
  } finally {
    savingName.value = false;
  }
}

function cancelEditName() {
  editingName.value = false;
  nameDraft.value = props.identity.name;
}
</script>

<template>
  <div class="home">
    <header class="home-top">
      <div class="brand">
        <img :src="logoSrc" class="brand-mark" alt="" />
        <div class="brand-text">
          <strong>天天开心！</strong>
          <span>语音 · 屏幕分享</span>
        </div>
      </div>

      <div class="home-tools">
        <div v-if="editingName" class="name-edit">
          <input
            v-model="nameDraft"
            class="input sm name-input"
            maxlength="32"
            placeholder="输入昵称"
            @keyup.enter="saveName"
            @keyup.esc="cancelEditName"
          />
          <button class="icon-btn sm" title="保存" :disabled="savingName" @click="saveName">
            <Icon name="check" :size="15" />
          </button>
          <button class="icon-btn sm" title="取消" :disabled="savingName" @click="cancelEditName">
            <Icon name="x" :size="15" />
          </button>
        </div>
        <button v-else class="name-chip" title="修改昵称" @click="startEditName">
          <Icon name="user" :size="14" />
          <span class="truncate">{{ identity.name }}</span>
          <Icon name="pencil" :size="12" />
        </button>
        <button class="icon-btn" :title="theme === 'dark' ? '切换到浅色' : '切换到深色'" @click="toggleTheme">
          <Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="16" />
        </button>
      </div>
    </header>

    <main class="home-main">
      <div class="hero">
        <p class="eyebrow">开黑语音 · 屏幕分享</p>
        <h1>开个房间，直接开黑。</h1>
        <p class="hero-sub">
          不用注册登录。创建或加入一个房间，就能语音聊天和分享屏幕——屏幕分享优先声网，声网不可用时桌面端自动改用 P2P 直连兜底。
        </p>
      </div>

      <div class="cards">
        <section class="card card-pad action-card action-create">
          <div class="action-head">
            <span class="action-icon"><Icon name="plus" :size="18" /></span>
            <div>
              <h2 class="action-title">创建房间</h2>
              <p>起个喜欢的房间码，马上开门</p>
            </div>
          </div>
          <input
            v-model="createCode"
            class="input code-input"
            placeholder="自定义房间码（留空 = 随机 6 位）"
            autocomplete="off"
            spellcheck="false"
            @keyup.enter="createRoom"
          />
          <button class="btn btn-primary btn-lg btn-block" :disabled="busy !== null" @click="createRoom">
            <span v-if="busy === 'create'" class="spinner sm" />
            <Icon v-else name="arrow-right" :size="16" />
            {{ busy === "create" ? "正在创建…" : "创建并进入房间" }}
          </button>
        </section>

        <section class="card card-pad action-card action-join">
          <div class="action-head">
            <span class="action-icon"><Icon name="log-in" :size="18" /></span>
            <div>
              <h2 class="action-title">加入房间</h2>
              <p>输入房间码，一起玩呀</p>
            </div>
          </div>
          <input
            v-model="joinCode"
            class="input code-input"
            placeholder="输入房间码"
            autocomplete="off"
            spellcheck="false"
            @keyup.enter="joinRoom"
          />
          <button class="btn btn-secondary btn-lg btn-block" :disabled="busy !== null" @click="joinRoom">
            <span v-if="busy === 'join'" class="spinner sm" />
            <Icon v-else name="log-in" :size="16" />
            {{ busy === "join" ? "正在加入…" : "加入房间" }}
          </button>
        </section>
      </div>

      <section class="watch-note">
        <Icon name="globe" :size="16" />
        <div>
          <strong>Web 仅观看端</strong>
          <span>
            浏览器打开
            <a :href="watchUrl" target="_blank" rel="noreferrer">{{ watchUrl.replace(/\?room=$/, "") }}</a>
            输入同一个房间码，即可观看屏幕分享并收听语音（不能说话、不能分享）。
          </span>
        </div>
      </section>
    </main>

    <footer class="home-foot">
      <span>Lume · 本地运行，无账号无群组</span>
      <span v-if="config">已加载 {{ config.agoraCredentials?.length ?? 0 }} 套声网凭据</span>
    </footer>
  </div>
</template>

<style scoped>
.home {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  min-height: 0;
  overflow: auto;
  background: var(--bg);
}

.home-top {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 26px 8px;
  flex: none;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}

.brand-mark {
  width: auto;
  height: 34px;
  object-fit: contain;
}

.brand-text {
  display: flex;
  flex-direction: column;
  line-height: 1.2;
}

.brand-text strong {
  font-family: var(--font-display);
  font-size: 20px;
  font-weight: 700;
  letter-spacing: 0.01em;
  color: var(--text);
}

.brand-text span {
  font-size: 11.5px;
  color: var(--text-3);
}

.home-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.name-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 190px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  font-size: 12.5px;
  cursor: pointer;
}

.name-chip:hover {
  border-color: var(--border-strong);
  color: var(--text);
}

.name-edit {
  display: flex;
  align-items: center;
  gap: 4px;
}

.name-input {
  width: 170px;
}

.home-main {
  position: relative;
  z-index: 1;
  flex: 1;
  width: 100%;
  max-width: 880px;
  margin: 0 auto;
  padding: 36px 26px 20px;
  display: flex;
  flex-direction: column;
  gap: 28px;
}

.hero {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.eyebrow {
  font-size: 12px;
  letter-spacing: 0.08em;
  color: var(--text-3);
  font-weight: 600;
}

.hero h1 {
  font-family: var(--font-display);
  font-size: clamp(32px, 4.5vw, 46px);
  font-weight: 700;
  letter-spacing: 0.01em;
  line-height: 1.2;
  color: var(--text);
}

.hero-sub {
  max-width: 640px;
  color: var(--text-2);
  font-size: 13.5px;
  line-height: 1.7;
}

.cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

.action-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: var(--shadow-sm);
  transition: border-color 0.18s var(--ease-out), box-shadow 0.18s var(--ease-out);
}

.action-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--shadow-md);
}

.action-head {
  display: flex;
  gap: 12px;
  align-items: flex-start;
}

.action-icon {
  flex: none;
  width: 40px;
  height: 40px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-2);
  color: var(--text-2);
  border: 1px solid var(--border);
}

.action-head h2 {
  margin-bottom: 2px;
}

.action-title {
  font-family: var(--font-display);
  font-size: 26px;
  font-weight: 700;
  letter-spacing: 0.02em;
  line-height: 1.25;
  color: var(--text);
}

.action-head p {
  font-size: 12.5px;
  color: var(--text-3);
  line-height: 1.55;
}

.code-input {
  height: 42px;
  font-size: 14px;
  border-radius: 10px;
  background: var(--surface-2);
}

.code-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.home-error {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}

.watch-note {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: 12px;
  color: var(--text-2);
  font-size: 12.5px;
  background: var(--surface);
}

.watch-note strong {
  display: block;
  color: var(--text);
  font-size: 12.5px;
  margin-bottom: 2px;
}

.watch-note a {
  color: var(--accent);
  text-decoration: underline;
  word-break: break-all;
}

.home-foot {
  position: relative;
  z-index: 1;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 26px 14px;
  font-size: 11.5px;
  color: var(--text-3);
}

@media (max-width: 760px) {
  .cards {
    grid-template-columns: 1fr;
  }
  .home-top {
    padding: 14px 16px 6px;
  }
  .home-main {
    padding: 18px 16px 14px;
    gap: 18px;
  }
  .home-foot {
    padding: 8px 16px 12px;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }
}
</style>
