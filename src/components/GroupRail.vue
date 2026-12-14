<script setup lang="ts">
import { initialOf, type Group } from "../lib/api";
import type { VoiceConnection } from "../lib/voice";
import Icon from "./Icon.vue";

defineProps<{
  groups: Group[];
  selectedId: string | null;
  voiceGroupId: string | null;
  voiceStatus: VoiceConnection | null;
  loading: boolean;
  homeActive: boolean;
  dmUnread: number;
  pendingCount: number;
}>();

const emit = defineEmits<{
  select: [groupId: string];
  create: [];
  join: [];
  home: [];
}>();
</script>

<template>
  <nav class="dc-rail" aria-label="群组导航">
    <div class="dc-rail-home" title="Lume" aria-label="Lume">
      <span class="dc-rail-logo" aria-hidden="true"></span>
    </div>
    <div class="dc-rail-divider" aria-hidden="true"></div>

    <div class="dc-rail-list" :aria-busy="loading">
      <button
        class="dc-rail-item dc-rail-home-btn"
        :class="{ active: homeActive }"
        type="button"
        title="好友与私信"
        aria-label="好友与私信"
        :aria-current="homeActive ? 'page' : undefined"
        @click="emit('home')"
      >
        <span class="dc-rail-icon"><Icon name="users" :size="20" /></span>
        <span v-if="dmUnread > 0 || pendingCount > 0" class="dc-rail-badge" aria-hidden="true">
          {{ dmUnread + pendingCount > 99 ? "99+" : dmUnread + pendingCount }}
        </span>
      </button>
      <div class="dc-rail-divider" aria-hidden="true"></div>
      <button
        v-for="group in groups"
        :key="group.id"
        class="dc-rail-item"
        :class="{ active: group.id === selectedId, 'has-voice': group.id === voiceGroupId }"
        type="button"
        :title="group.name"
        :aria-label="group.name"
        :aria-current="group.id === selectedId ? 'page' : undefined"
        @click="emit('select', group.id)"
      >
        <span class="dc-rail-icon">{{ initialOf(group.name) }}</span>
        <span
          v-if="group.id === voiceGroupId && voiceStatus"
          class="dc-rail-voice"
          :class="voiceStatus"
          :title="voiceStatus === 'connected' ? '正在语音中' : '正在连接语音'"
        >
          <Icon :name="voiceStatus === 'connected' ? 'speaker' : 'phone'" :size="13" />
        </span>
      </button>
      <span v-if="loading && groups.length === 0" class="dc-rail-loading" aria-hidden="true"></span>
    </div>

    <div class="dc-rail-divider" aria-hidden="true"></div>
    <div class="dc-rail-actions">
      <button class="dc-rail-add" type="button" title="新建群组" aria-label="新建群组" @click="emit('create')">
        <Icon name="plus" :size="20" />
      </button>
      <button class="dc-rail-add" type="button" title="加入群组" aria-label="加入群组" @click="emit('join')">
        <Icon name="compass" :size="20" />
      </button>
    </div>
  </nav>
</template>
