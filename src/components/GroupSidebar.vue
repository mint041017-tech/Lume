<script setup lang="ts">
import { initialOf, roleLabel, visibilityLabel, type Group, type User } from "../lib/api";

defineProps<{
  groups: Group[];
  selectedId: string | null;
  loading: boolean;
  user: User;
}>();

const emit = defineEmits<{
  select: [groupId: string];
  create: [];
  join: [];
  logout: [];
}>();

function subtitle(group: Group): string {
  return `${visibilityLabel(group.visibility)} · ${group.memberCount} 位成员`;
}
</script>

<template>
  <aside class="sidebar">
    <div class="sidebar-head">
      <div>
        <p class="eyebrow">我的群组</p>
        <h2>固定群组 <span class="tag">{{ groups.length }}</span></h2>
      </div>
      <div class="sidebar-head-actions">
        <button class="btn small primary" type="button" @click="emit('create')">新建群组</button>
        <button class="btn small ghost" type="button" @click="emit('join')">加入群组</button>
      </div>
    </div>

    <div class="group-list" :aria-busy="loading">
      <p v-if="loading && groups.length === 0" class="sidebar-empty">正在读取群组…</p>
      <template v-else-if="groups.length > 0">
        <button
          v-for="group in groups"
          :key="group.id"
          class="group-item"
          :class="{ active: group.id === selectedId }"
          type="button"
          @click="emit('select', group.id)"
        >
          <span class="avatar group-avatar" aria-hidden="true">{{ initialOf(group.name) }}</span>
          <span class="group-item-main">
            <strong>{{ group.name }}</strong>
            <span>{{ subtitle(group) }}</span>
          </span>
          <span class="role-chip" :class="group.role">{{ roleLabel(group.role) }}</span>
        </button>
      </template>
      <div v-else class="sidebar-empty-state">
        <span class="empty-glyph" aria-hidden="true">＋</span>
        <strong>还没有群组</strong>
        <p>创建第一个群组，或通过朋友的链接 / 公开搜索加入。</p>
        <div class="sidebar-empty-actions">
          <button class="btn small primary" type="button" @click="emit('create')">新建群组</button>
          <button class="btn small ghost" type="button" @click="emit('join')">加入群组</button>
        </div>
      </div>
    </div>

    <div class="sidebar-foot">
      <div class="user-chip">
        <span class="avatar user-avatar" aria-hidden="true">{{ initialOf(user.displayName) }}</span>
        <div class="user-chip-main">
          <strong>{{ user.displayName }}</strong>
          <span>@{{ user.username }}</span>
        </div>
      </div>
      <button class="btn small ghost" type="button" @click="emit('logout')">退出登录</button>
    </div>
  </aside>
</template>
