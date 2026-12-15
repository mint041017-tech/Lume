<script setup lang="ts">
import { computed, watchEffect } from "vue";
import { initialOf } from "../lib/api";
import { ensureMedia, mediaKey, mediaState } from "../lib/avatarCache";

const props = withDefaults(
  defineProps<{
    /** 任何含 id/displayName/avatarUpdatedAt 的用户对象（自己、成员、好友、私信对象） */
    user: {
      id: string;
      displayName?: string;
      username?: string;
      avatarUpdatedAt?: number;
    };
    size?: "xs" | "sm" | "md" | "lg" | "xl";
    /** 旧样式里的角色名（owner/admin/member），用于生成背景色 */
    variant?: string;
  }>(),
  { size: "md", variant: "member" },
);

const url = computed(() => {
  const key = mediaKey("user", props.user.id, props.user.avatarUpdatedAt);
  return mediaState[key]?.url ?? null;
});

const initial = computed(() => initialOf(props.user.displayName || props.user.username || "?"));

watchEffect(() => {
  if (!props.user.id) return;
  void ensureMedia("user", props.user.id, props.user.avatarUpdatedAt);
});
</script>

<template>
  <span
    class="dc-avatar"
    :class="[size, variant || 'member', { 'has-image': !!url }]"
    aria-hidden="true"
  >
    <img v-if="url" class="dc-avatar-img" :src="url" alt="" draggable="false" />
    <template v-else>{{ initial }}</template>
    <slot />
  </span>
</template>
