<script setup lang="ts">
import { computed, ref } from "vue";
import type { FriendEntry } from "../lib/api";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";
import UserAvatar from "./UserAvatar.vue";

const props = defineProps<{
  friends: FriendEntry[];
  groupName: string;
  channelName: string;
  invitedIds: string[];
  busyId: string | null;
}>();

const emit = defineEmits<{
  invite: [friendId: string];
  close: [];
}>();

const query = ref("");

const filtered = computed(() => {
  const keyword = query.value.trim().toLowerCase();
  const list = props.friends.slice().sort((a, b) => {
    const nameA = (a.remark || a.user.displayName || a.user.username).toLowerCase();
    const nameB = (b.remark || b.user.displayName || b.user.username).toLowerCase();
    return nameA.localeCompare(nameB, "zh-CN");
  });
  if (!keyword) return list;
  return list.filter((friend) => {
    const name = (friend.remark || "").toLowerCase();
    const display = (friend.user.displayName || "").toLowerCase();
    const username = (friend.user.username || "").toLowerCase();
    return name.includes(keyword) || display.includes(keyword) || username.includes(keyword);
  });
});

function nameOf(friend: FriendEntry): string {
  return friend.remark || friend.user.displayName || friend.user.username;
}
</script>

<template>
  <Modal
    title="邀请好友加入语音"
    :subtitle="`${groupName} · #${channelName}`"
    @close="emit('close')"
  >
    <div class="voice-invite-dialog">
      <div class="voice-invite-search">
        <Icon name="search" :size="16" />
        <input
          v-model="query"
          class="dc-input"
          type="text"
          placeholder="搜索好友"
          aria-label="搜索好友"
        />
      </div>
      <div v-if="filtered.length === 0" class="voice-invite-empty">
        {{ friends.length === 0 ? "你还没有好友，先去添加好友吧。" : "没有匹配的好友。" }}
      </div>
      <ul v-else class="voice-invite-list">
        <li v-for="friend in filtered" :key="friend.user.id" class="voice-invite-row">
          <UserAvatar :user="friend.user" size="md" />
          <div class="voice-invite-main">
            <strong>{{ nameOf(friend) }}</strong>
            <span>
              @{{ friend.user.username }}
              <template v-if="friend.remark && friend.user.displayName">
                · {{ friend.user.displayName }}
              </template>
            </span>
          </div>
          <button
            class="btn small"
            :class="invitedIds.includes(friend.user.id) ? 'ghost' : 'primary'"
            type="button"
            :disabled="invitedIds.includes(friend.user.id) || busyId === friend.user.id"
            @click="emit('invite', friend.user.id)"
          >
            {{
              invitedIds.includes(friend.user.id)
                ? "已邀请"
                : busyId === friend.user.id
                  ? "发送中…"
                  : "邀请"
            }}
          </button>
        </li>
      </ul>
    </div>
    <template #footer>
      <button class="btn ghost" type="button" @click="emit('close')">关闭</button>
    </template>
  </Modal>
</template>
