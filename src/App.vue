<script setup lang="ts">
import { onMounted, ref } from "vue";
import {
  api,
  normalizeError,
  type Group,
  type GroupDetail,
  type User,
} from "./lib/api";
import AuthScreen from "./components/AuthScreen.vue";
import GroupSidebar from "./components/GroupSidebar.vue";
import GroupPanel from "./components/GroupPanel.vue";
import CreateGroupDialog from "./components/CreateGroupDialog.vue";
import JoinGroupDialog from "./components/JoinGroupDialog.vue";
import logoLight from "./assets/lume-logo-light.png";

interface Toast {
  id: number;
  message: string;
  tone: "ok" | "bad";
}

const booting = ref(true);
const bootError = ref<string | null>(null);
const user = ref<User | null>(null);
const apiBase = ref("");
const groups = ref<Group[]>([]);
const selectedId = ref<string | null>(null);
const detail = ref<GroupDetail | null>(null);
const groupsLoading = ref(false);
const detailLoading = ref(false);
const dialog = ref<"create" | "join" | null>(null);
const toasts = ref<Toast[]>([]);
let toastSeq = 0;

function pushToast(message: string, tone: "ok" | "bad" = "ok") {
  const id = ++toastSeq;
  toasts.value.push({ id, message, tone });
  setTimeout(() => {
    toasts.value = toasts.value.filter((item) => item.id !== id);
  }, 3200);
}

function clearSessionState() {
  user.value = null;
  groups.value = [];
  selectedId.value = null;
  detail.value = null;
  dialog.value = null;
}

function handleUnauthorized() {
  clearSessionState();
  pushToast("登录状态已失效，请重新登录", "bad");
}

async function loadDetail(groupId: string, quiet = false) {
  if (!quiet) {
    detailLoading.value = true;
    detail.value = null;
  }
  try {
    detail.value = await api.groupDetail(groupId);
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      handleUnauthorized();
      return;
    }
    if (normalized.code === "group_not_found") {
      pushToast("群组不存在或你已不在其中", "bad");
      await loadGroups();
      return;
    }
    pushToast(normalized.message, "bad");
  } finally {
    detailLoading.value = false;
  }
}

async function refreshGroupsOnly() {
  try {
    groups.value = await api.listGroups();
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      handleUnauthorized();
    }
  }
}

async function loadGroups(preferredId?: string | null) {
  groupsLoading.value = true;
  try {
    const list = await api.listGroups();
    groups.value = list;
    const want = preferredId ?? selectedId.value;
    if (want && list.some((group) => group.id === want)) {
      if (selectedId.value !== want || !detail.value || detail.value.group.id !== want) {
        selectedId.value = want;
        await loadDetail(want);
      } else {
        await loadDetail(want, true);
      }
      return;
    }
    const first = list[0];
    if (first) {
      selectedId.value = first.id;
      await loadDetail(first.id);
    } else {
      selectedId.value = null;
      detail.value = null;
    }
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      handleUnauthorized();
    } else {
      pushToast(normalized.message, "bad");
    }
  } finally {
    groupsLoading.value = false;
  }
}

async function selectGroup(groupId: string) {
  if (selectedId.value === groupId && detail.value?.group.id === groupId) return;
  selectedId.value = groupId;
  await loadDetail(groupId);
}

async function refreshCurrent() {
  if (!selectedId.value) return;
  await Promise.all([loadDetail(selectedId.value, true), refreshGroupsOnly()]);
}

async function handleCreated(group: Group) {
  dialog.value = null;
  pushToast(`群组「${group.name}」已创建`, "ok");
  await loadGroups(group.id);
}

async function handleJoined(result: { group: Group; alreadyMember: boolean }) {
  dialog.value = null;
  pushToast(
    result.alreadyMember
      ? `你已经在「${result.group.name}」中`
      : `已加入群组「${result.group.name}」`,
    "ok",
  );
  await loadGroups(result.group.id);
}

async function handleLeft() {
  selectedId.value = null;
  detail.value = null;
  await loadGroups();
}

async function handleAuthenticated(nextUser: User) {
  user.value = nextUser;
  selectedId.value = null;
  detail.value = null;
  await loadGroups();
}

async function logout() {
  try {
    await api.logout();
  } catch {
    // 本地会话无论如何都会清理
  }
  clearSessionState();
  pushToast("已退出登录", "ok");
}

onMounted(async () => {
  try {
    apiBase.value = await api.baseUrl();
    user.value = await api.authRestore();
    if (user.value) {
      await loadGroups();
    }
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code !== "unauthorized") {
      bootError.value = normalized.message;
    }
  } finally {
    booting.value = false;
  }
});
</script>

<template>
  <div v-if="booting" class="boot-screen">
    <img class="brand-logo" :src="logoLight" alt="Lume" width="552" height="283" />
    <span class="spinner" aria-hidden="true"></span>
    <p>{{ bootError ?? "正在恢复登录状态…" }}</p>
  </div>

  <AuthScreen v-else-if="!user" :api-base="apiBase" @authenticated="handleAuthenticated" />

  <div v-else class="shell app-shell">
    <header class="topbar app-topbar">
      <div class="brand">
        <img class="brand-logo" :src="logoLight" alt="Lume" width="552" height="283" />
        <span class="brand-divider" aria-hidden="true"></span>
        <span class="brand-tagline">开黑语音 · 群组 · 屏幕分享</span>
      </div>
      <div class="topbar-right">
        <span class="base-chip">服务 <code>{{ apiBase }}</code></span>
        <span class="status-pill ok"><i aria-hidden="true"></i><span>第 2 步 · 账号与群组</span></span>
      </div>
    </header>

    <div class="workspace">
      <GroupSidebar
        :groups="groups"
        :selected-id="selectedId"
        :loading="groupsLoading"
        :user="user"
        @select="selectGroup"
        @create="dialog = 'create'"
        @join="dialog = 'join'"
        @logout="logout"
      />
      <GroupPanel
        :detail="detail"
        :user="user"
        :loading="detailLoading"
        @refresh="refreshCurrent"
        @left="handleLeft"
        @toast="pushToast"
        @unauthorized="handleUnauthorized"
        @open-create="dialog = 'create'"
        @open-join="dialog = 'join'"
      />
    </div>

    <footer class="foot">
      <span>Lume 0.1.0 · 账号与群组闭环</span>
      <span>设计决策唯一来源：docs/project-memory.md</span>
    </footer>

    <CreateGroupDialog v-if="dialog === 'create'" @close="dialog = null" @created="handleCreated" />
    <JoinGroupDialog v-if="dialog === 'join'" @close="dialog = null" @joined="handleJoined" />
  </div>

  <div class="toast-stack" aria-live="polite" aria-atomic="false">
    <div v-for="toast in toasts" :key="toast.id" class="toast" :class="toast.tone">
      {{ toast.message }}
    </div>
  </div>
</template>
