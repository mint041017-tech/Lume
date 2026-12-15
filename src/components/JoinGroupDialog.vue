<script setup lang="ts">
import { ref } from "vue";
import Modal from "./Modal.vue";
import {
  api,
  normalizeError,
  type Group,
  type LeastActiveGroup,
  type SearchGroup,
} from "../lib/api";
import GroupLimitList from "./GroupLimitList.vue";

const emit = defineEmits<{ close: []; joined: [result: { group: Group; alreadyMember: boolean }] }>();

const tab = ref<"invite" | "search">("invite");
const inviteInput = ref("");
const inviteLoading = ref(false);
const inviteError = ref<string | null>(null);

const query = ref("");
const searching = ref(false);
const searchDone = ref(false);
const searchError = ref<string | null>(null);
const results = ref<SearchGroup[]>([]);
const joiningId = ref<string | null>(null);
const joinError = ref<string | null>(null);
const leastActive = ref<LeastActiveGroup[]>([]);

function captureQuota(err: unknown): string {
  const normalized = normalizeError(err);
  leastActive.value = Array.isArray(normalized.leastActiveGroups)
    ? normalized.leastActiveGroups
    : [];
  return normalized.message;
}

function removeLeastActive(groupId: string) {
  leastActive.value = leastActive.value.filter((item) => item.id !== groupId);
}

function switchTab(next: "invite" | "search") {
  if (tab.value === next) return;
  tab.value = next;
  inviteError.value = null;
  joinError.value = null;
  searchError.value = null;
  leastActive.value = [];
}

function extractInviteCode(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1).trim() : trimmed;
}

async function redeem() {
  if (inviteLoading.value) return;
  inviteError.value = null;
  leastActive.value = [];
  const code = extractInviteCode(inviteInput.value);
  if (!code) {
    inviteError.value = "请输入一次性入群链接或邀请码";
    return;
  }
  inviteLoading.value = true;
  try {
    const result = await api.redeemInvite(code);
    emit("joined", { group: result.group, alreadyMember: result.alreadyMember });
  } catch (err) {
    inviteError.value = captureQuota(err);
  } finally {
    inviteLoading.value = false;
  }
}

async function search() {
  if (searching.value) return;
  searchError.value = null;
  const q = query.value.trim();
  if (!q) {
    searchError.value = "请输入要搜索的群组名称或简介关键词";
    return;
  }
  searching.value = true;
  try {
    results.value = await api.searchGroups(q);
    searchDone.value = true;
  } catch (err) {
    searchError.value = normalizeError(err).message;
  } finally {
    searching.value = false;
  }
}

async function join(group: SearchGroup) {
  if (joiningId.value) return;
  joinError.value = null;
  leastActive.value = [];
  joiningId.value = group.id;
  try {
    const result = await api.joinGroup(group.id);
    emit("joined", { group: result.group, alreadyMember: result.alreadyMember });
  } catch (err) {
    joinError.value = captureQuota(err);
  } finally {
    joiningId.value = null;
  }
}
</script>

<template>
  <Modal
    title="加入群组"
    subtitle="通过朋友发来的一次性链接，或搜索公开群组直接加入。"
    wide
    @close="emit('close')"
  >
    <div class="auth-tabs join-tabs" role="tablist" aria-label="加入方式">
      <button
        type="button"
        role="tab"
        class="auth-tab"
        :class="{ active: tab === 'invite' }"
        :aria-selected="tab === 'invite'"
        @click="switchTab('invite')"
      >
        一次性链接
      </button>
      <button
        type="button"
        role="tab"
        class="auth-tab"
        :class="{ active: tab === 'search' }"
        :aria-selected="tab === 'search'"
        @click="switchTab('search')"
      >
        搜索公开群组
      </button>
    </div>

    <form v-if="tab === 'invite'" class="dialog-form" @submit.prevent="redeem">
      <label class="field">
        <span>入群链接或邀请码</span>
        <input
          v-model="inviteInput"
          type="text"
          spellcheck="false"
          autocapitalize="none"
          placeholder="lume://invite/… 或直接粘贴邀请码"
          :disabled="inviteLoading"
          autofocus
        />
        <small>一次性链接使用后即失效；如果你已在群组中，会直接进入该群组。</small>
      </label>
      <div v-if="inviteError" class="form-error" role="alert">
        <span>{{ inviteError }}</span>
        <GroupLimitList
          v-if="leastActive.length"
          :groups="leastActive"
          action-label="加入群组"
          @left="removeLeastActive"
        />
      </div>
      <div class="dialog-actions">
        <button class="btn ghost" type="button" :disabled="inviteLoading" @click="emit('close')">
          取消
        </button>
        <button class="btn primary" type="submit" :disabled="inviteLoading">
          {{ inviteLoading ? "正在加入…" : "加入群组" }}
        </button>
      </div>
    </form>

    <div v-else class="dialog-form">
      <form class="search-row" @submit.prevent="search">
        <label class="field grow">
          <span>搜索公开群组</span>
          <input
            v-model="query"
            type="text"
            maxlength="48"
            placeholder="输入群组名称或简介关键词"
            :disabled="searching"
            autofocus
          />
        </label>
        <button class="btn primary search-btn" type="submit" :disabled="searching">
          {{ searching ? "搜索中…" : "搜索" }}
        </button>
      </form>
      <p v-if="searchError" class="form-error" role="alert">{{ searchError }}</p>
      <div v-if="joinError" class="form-error" role="alert">
        <span>{{ joinError }}</span>
        <GroupLimitList
          v-if="leastActive.length"
          :groups="leastActive"
          action-label="加入群组"
          @left="removeLeastActive"
        />
      </div>

      <div v-if="searchDone" class="search-results">
        <p v-if="results.length === 0" class="empty-inline">
          没有找到匹配的公开群组。私密群组不会出现在搜索结果中。
        </p>
        <ul v-else class="result-list">
          <li v-for="item in results" :key="item.id" class="result-item">
            <div class="result-main">
              <strong>{{ item.name }}</strong>
              <p>{{ item.description || "这个群组还没有填写简介" }}</p>
              <span class="result-meta">{{ item.memberCount }} 位成员</span>
            </div>
            <button
              v-if="item.joined"
              class="btn small ghost"
              type="button"
              disabled
            >
              已加入
            </button>
            <button
              v-else
              class="btn small primary"
              type="button"
              :disabled="joiningId !== null"
              @click="join(item)"
            >
              {{ joiningId === item.id ? "加入中…" : "加入" }}
            </button>
          </li>
        </ul>
      </div>
      <p v-else class="empty-inline search-hint">
        公开群组可被搜索到并直接加入；搜索结果显示名称、简介与成员数，不显示语音状态。
      </p>
    </div>
  </Modal>
</template>
