<script setup lang="ts">
import { computed, watchEffect } from "vue";
import { initialOf } from "../lib/api";
import { ensureMedia, mediaKey, mediaState } from "../lib/avatarCache";

const props = defineProps<{
  group: { id: string; name: string; iconUpdatedAt?: number };
  /** 群组尚未加载图标时显示的文字（通常取群名首字） */
  fallback?: string;
}>();

const url = computed(() => {
  const key = mediaKey("group", props.group.id, props.group.iconUpdatedAt);
  return mediaState[key]?.url ?? null;
});

const initial = computed(() => props.fallback || initialOf(props.group.name || "?"));

watchEffect(() => {
  if (!props.group.id) return;
  void ensureMedia("group", props.group.id, props.group.iconUpdatedAt);
});
</script>

<template>
  <span class="dc-rail-icon dc-group-icon">
    <img v-if="url" class="dc-group-icon-img" :src="url" alt="" draggable="false" />
    <template v-else>{{ initial }}</template>
  </span>
</template>
