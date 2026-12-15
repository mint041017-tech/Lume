<script setup lang="ts">
import {
  formatDateTime,
  presenceDot,
  type DmThread,
  type FriendsResponse,
  type FriendsTab,
  type PresenceSettings,
  type PresenceStatus,
  type User,
} from "../lib/api";
import Icon from "./Icon.vue";
import PresenceMenu from "./PresenceMenu.vue";
import UserAvatar from "./UserAvatar.vue";

defineProps<{
  friends: FriendsResponse | null;
  threads: DmThread[];
  tab: FriendsTab;
  selectedThreadId: string | null;
  pendingCount: number;
  unreadTotal: number;
  loading: boolean;
  user: User;
  presence: PresenceSettings | null;
  ignoreDnd?: boolean;
}>();

const emit = defineEmits<{
  selectTab: [tab: FriendsTab];
  selectThread: [thread: DmThread];
  logout: [];
  openProfile: [];
  statusChange: [status: PresenceStatus];
  voiceVisible: [visible: boolean];
  ignoreDnd: [enabled: boolean];
}>();

function displayName(thread: DmThread): string {
  return thread.remark || thread.peer.displayName;
}
</script>

<template>
  <aside class="dc-sidebar dc-fs-sidebar" aria-label="好友与私信">
    <header class="dc-side-head dc-fs-head">
      <div class="dc-side-title dc-fs-title">
        <Icon name="users" :size="18" />
        <span class="dc-side-name">好友</span>
      </div>
    </header>

    <div class="dc-side-scroll">
      <nav class="dc-fs-nav" aria-label="好友导航">
        <button
          class="dc-fs-nav-item"
          :class="{ active: tab === 'friends' }"
          type="button"
          @click="emit('selectTab', 'friends')"
        >
          <Icon name="users" :size="18" />
          <span>好友</span>
          <span v-if="friends" class="dc-fs-nav-count">{{ friends.friends.length }}</span>
        </button>
        <button
          class="dc-fs-nav-item"
          :class="{ active: tab === 'pending' }"
          type="button"
          @click="emit('selectTab', 'pending')"
        >
          <Icon name="inbox" :size="18" />
          <span>待处理</span>
          <span v-if="pendingCount > 0" class="dc-fs-nav-badge">{{ pendingCount }}</span>
        </button>
        <button
          class="dc-fs-nav-item"
          :class="{ active: tab === 'add' }"
          type="button"
          @click="emit('selectTab', 'add')"
        >
          <Icon name="user-plus" :size="18" />
          <span>添加好友</span>
        </button>
      </nav>

      <section class="dc-fs-dm-section" aria-label="私信列表">
        <div class="dc-ch-cat">
          <span>私信</span>
          <span v-if="unreadTotal > 0" class="dc-fs-nav-badge">{{ unreadTotal }}</span>
        </div>
        <p v-if="threads.length === 0" class="dc-side-empty">
          还没有私信。在好友或用户资料卡上点「发消息」开始聊天。
        </p>
        <button
          v-for="thread in threads"
          :key="thread.id"
          class="dc-fs-dm"
          :class="{ active: thread.id === selectedThreadId }"
          type="button"
          @click="emit('selectThread', thread)"
        >
          <UserAvatar :user="thread.peer" size="xs">
            <i class="dc-avatar-dot" :class="presenceDot(thread.peer.status)"></i>
          </UserAvatar>
          <span class="dc-fs-dm-body">
            <span class="dc-fs-dm-top">
              <span class="dc-fs-dm-name">{{ displayName(thread) }}</span>
              <span class="dc-fs-dm-time">{{ formatDateTime(thread.lastMessageAt) }}</span>
            </span>
            <span class="dc-fs-dm-preview">{{ thread.lastMessage.content }}</span>
          </span>
          <span v-if="thread.unreadCount > 0" class="dc-fs-unread">
            {{ thread.unreadCount > 99 ? "99+" : thread.unreadCount }}
          </span>
        </button>
      </section>
    </div>

    <div class="dc-side-bottom">
      <div class="dc-user-panel">
        <PresenceMenu
          :presence="presence"
          :display-name="user.displayName"
          :username="user.username"
          :user-id="user.id"
          :avatar-updated-at="user.avatarUpdatedAt"
          :ignore-dnd="ignoreDnd"
          @change="emit('statusChange', $event)"
          @voice-visible="emit('voiceVisible', $event)"
          @ignore-dnd="emit('ignoreDnd', $event)"
        />
        <button
          class="dc-icon-btn"
          type="button"
          title="个人资料与隐私设置"
          aria-label="个人资料与隐私设置"
          @click="emit('openProfile')"
        >
          <Icon name="settings" :size="17" />
        </button>
        <button
          class="dc-icon-btn"
          type="button"
          title="退出登录"
          aria-label="退出登录"
          @click="emit('logout')"
        >
          <Icon name="logout" :size="17" />
        </button>
      </div>
    </div>
  </aside>
</template>
