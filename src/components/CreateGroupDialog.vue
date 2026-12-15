<script setup lang="ts">
import { ref } from "vue";
import Modal from "./Modal.vue";
import {
  api,
  normalizeError,
  type Group,
  type LeastActiveGroup,
  type Visibility,
} from "../lib/api";
import GroupLimitList from "./GroupLimitList.vue";

const emit = defineEmits<{ close: []; created: [group: Group] }>();

const name = ref("");
const description = ref("");
const visibility = ref<Visibility>("private");
const retentionDays = ref<number | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const leastActive = ref<LeastActiveGroup[]>([]);

function removeLeastActive(groupId: string) {
  leastActive.value = leastActive.value.filter((item) => item.id !== groupId);
}

async function submit() {
  if (loading.value) return;
  error.value = null;
  leastActive.value = [];

  const trimmedName = name.value.trim();
  if (!trimmedName) {
    error.value = "请输入群组名称";
    return;
  }
  if (trimmedName.length > 48) {
    error.value = "群组名称不能超过 48 个字符";
    return;
  }
  if (description.value.trim().length > 200) {
    error.value = "群组简介不能超过 200 个字符";
    return;
  }

  loading.value = true;
  try {
    const group = await api.createGroup({
      name: trimmedName,
      description: description.value.trim(),
      visibility: visibility.value,
      retentionDays: retentionDays.value,
    });
    emit("created", group);
  } catch (err) {
    const normalized = normalizeError(err);
    error.value = normalized.message;
    if (Array.isArray(normalized.leastActiveGroups)) {
      leastActive.value = normalized.leastActiveGroups;
    }
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <Modal
    title="新建群组"
    subtitle="创建后自动生成默认频道「大厅」，你将成为群主。"
    @close="emit('close')"
  >
    <form class="dialog-form" @submit.prevent="submit">
      <label class="field">
        <span>群组名称</span>
        <input
          v-model="name"
          type="text"
          maxlength="48"
          placeholder="例如：周末开黑小队"
          :disabled="loading"
          autofocus
        />
      </label>

      <label class="field">
        <span>群组简介（可选）</span>
        <textarea
          v-model="description"
          rows="3"
          maxlength="200"
          placeholder="一句话介绍这个群组"
          :disabled="loading"
        ></textarea>
        <small>{{ description.length }} / 200</small>
      </label>

      <fieldset class="segmented-field">
        <legend>可见范围</legend>
        <div class="segmented">
          <button
            type="button"
            class="segmented-item"
            :class="{ active: visibility === 'private' }"
            :disabled="loading"
            @click="visibility = 'private'"
          >
            <strong>私密</strong>
            <span>仅能通过一次性入群链接加入</span>
          </button>
          <button
            type="button"
            class="segmented-item"
            :class="{ active: visibility === 'public' }"
            :disabled="loading"
            @click="visibility = 'public'"
          >
            <strong>公开</strong>
            <span>可被搜索，结果显示名称、简介与成员数</span>
          </button>
        </div>
      </fieldset>

      <fieldset class="segmented-field">
        <legend>消息保留期限</legend>
        <div class="segmented segmented-three">
          <button
            type="button"
            class="segmented-item"
            :class="{ active: retentionDays === 30 }"
            :disabled="loading"
            @click="retentionDays = 30"
          >
            <strong>30 天</strong>
            <span>到期后自动清理消息与附件</span>
          </button>
          <button
            type="button"
            class="segmented-item"
            :class="{ active: retentionDays === 90 }"
            :disabled="loading"
            @click="retentionDays = 90"
          >
            <strong>90 天</strong>
            <span>到期后自动清理消息与附件</span>
          </button>
          <button
            type="button"
            class="segmented-item"
            :class="{ active: retentionDays === null }"
            :disabled="loading"
            @click="retentionDays = null"
          >
            <strong>永久</strong>
            <span>不自动清理历史消息</span>
          </button>
        </div>
      </fieldset>

      <div v-if="error" class="form-error" role="alert">
        <span>{{ error }}</span>
        <GroupLimitList
          v-if="leastActive.length"
          :groups="leastActive"
          action-label="创建群组"
          @left="removeLeastActive"
        />
      </div>
    </form>

    <template #footer>
      <button class="btn ghost" type="button" :disabled="loading" @click="emit('close')">
        取消
      </button>
      <button class="btn primary" type="button" :disabled="loading" @click="submit">
        {{ loading ? "创建中…" : "创建群组" }}
      </button>
    </template>
  </Modal>
</template>
