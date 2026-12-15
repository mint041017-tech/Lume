<script setup lang="ts">
import { ref } from "vue";
import { api, formatDateTime, normalizeError, type LeastActiveGroup } from "../lib/api";

const props = defineProps<{
  groups: LeastActiveGroup[];
  actionLabel: string;
}>();

const emit = defineEmits<{ left: [groupId: string] }>();

const leavingId = ref<string | null>(null);
const notice = ref<string | null>(null);

async function leave(group: LeastActiveGroup) {
  if (leavingId.value) return;
  notice.value = null;
  leavingId.value = group.id;
  try {
    await api.leaveGroup(group.id);
    notice.value = `已退出「${group.name}」，现在可以重新${props.actionLabel}。`;
    emit("left", group.id);
  } catch (err) {
    const normalized = normalizeError(err);
    notice.value =
      normalized.code === "owner_must_transfer"
        ? `「${group.name}」是你拥有的群组，需要先转让群主或解散该群组后才能退出。`
        : normalized.message;
  } finally {
    leavingId.value = null;
  }
}
</script>

<template>
  <div class="group-limit-notice" role="region" aria-label="最不活跃的群组">
    <ul class="least-active">
      <li v-for="item in groups" :key="item.id">
        <span class="least-active-main">
          <strong>{{ item.name }}</strong>
          <small>最近活跃 {{ formatDateTime(item.lastActiveAt) }}</small>
        </span>
        <button
          class="btn small ghost"
          type="button"
          :disabled="leavingId !== null"
          @click="leave(item)"
        >
          {{ leavingId === item.id ? "退出中…" : "退出群组" }}
        </button>
      </li>
    </ul>
    <p v-if="notice" class="group-limit-note" role="status">{{ notice }}</p>
    <small v-if="!notice">退出以上任意不活跃群组后，请重新{{ actionLabel }}。</small>
  </div>
</template>
