<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  initialOf,
  type Channel,
  type Group,
  type PresenceSettings,
  type PresenceStatus,
  type Role,
  type User,
} from "../lib/api";
import type { VoiceConnection, VoiceParticipantView } from "../lib/voice";
import Icon from "./Icon.vue";
import PresenceMenu from "./PresenceMenu.vue";

const props = defineProps<{
  group: Group | null;
  channels: Channel[];
  selectedChannelId: string | null;
  voiceChannelId: string | null;
  voiceChannelName: string | null;
  voiceStatus: VoiceConnection;
  voiceMuted: boolean;
  voiceNotice: string | null;
  voiceError: string | null;
  voiceJoiningChannelId: string | null;
  voiceParticipants: VoiceParticipantView[];
  user: User;
  role: Role;
  presence: PresenceSettings | null;
  unreadChannelIds: string[];
  ignoreDnd?: boolean;
}>();

const emit = defineEmits<{
  selectChannel: [channelId: string];
  joinVoice: [channel: Channel];
  leaveVoice: [];
  toggleMute: [];
  inviteFriends: [];
  openInvite: [];
  openCreateChannel: [];
  leaveGroup: [];
  openProfile: [];
  logout: [];
  statusChange: [status: PresenceStatus];
  voiceVisible: [visible: boolean];
  ignoreDnd: [enabled: boolean];
}>();

const menuOpen = ref(false);
const canManage = computed(() => props.role === "owner" || props.role === "admin");
const isOwner = computed(() => props.role === "owner");

const voiceStateLabel = computed(() => {
  switch (props.voiceStatus) {
    case "connected":
      return "语音已连接";
    case "reconnecting":
      return "正在重新连接…";
    case "failed":
      return "连接失败";
    default:
      return "正在连接…";
  }
});

watch(
  () => props.group?.id,
  () => {
    menuOpen.value = false;
  },
);

function pick(action: "invite" | "create" | "leave") {
  menuOpen.value = false;
  if (action === "invite") emit("openInvite");
  else if (action === "create") emit("openCreateChannel");
  else if (!isOwner.value) emit("leaveGroup");
}
</script>

<template>
  <aside class="dc-sidebar" aria-label="群组频道">
    <header class="dc-side-head">
      <button
        class="dc-side-title"
        type="button"
        :disabled="!group"
        :aria-expanded="menuOpen"
        aria-haspopup="menu"
        @click="menuOpen = !menuOpen"
      >
        <span class="dc-side-name">{{ group?.name ?? "Lume" }}</span>
        <span v-if="group?.dissolveAt" class="dc-side-dissolving" title="群组解散预告中">
          待解散
        </span>
        <Icon v-if="group" name="chevron-down" :size="16" />
      </button>

      <div v-if="menuOpen && group" class="dc-menu-scrim" @click="menuOpen = false"></div>
      <div v-if="menuOpen && group" class="dc-group-menu" role="menu">
        <button
          class="dc-menu-item"
          type="button"
          role="menuitem"
          :disabled="!!group.dissolveAt"
          :title="group.dissolveAt ? '群组即将解散，无法邀请新成员' : undefined"
          @click="pick('invite')"
        >
          <Icon name="user-plus" :size="16" />
          <span>邀请链接</span>
        </button>
        <button
          v-if="canManage"
          class="dc-menu-item"
          type="button"
          role="menuitem"
          @click="pick('create')"
        >
          <Icon name="hash-plus" :size="16" />
          <span>新建频道</span>
        </button>
        <div class="dc-menu-sep" role="separator"></div>
        <button
          class="dc-menu-item danger"
          type="button"
          role="menuitem"
          :disabled="isOwner"
          :title="isOwner ? '群主需先转让群主才能退出' : undefined"
          @click="pick('leave')"
        >
          <Icon name="logout" :size="16" />
          <span>{{ isOwner ? "群主需先转让群主" : "退出群组" }}</span>
        </button>
      </div>
    </header>

    <div class="dc-side-scroll">
      <template v-if="group">
        <section class="dc-ch-section" aria-label="频道列表">
          <div class="dc-ch-cat">
            <span>频道</span>
            <span class="dc-ch-cat-count">{{ channels.length }}</span>
          </div>

          <p v-if="channels.length === 0" class="dc-side-empty">这个群组还没有频道</p>

          <div v-for="channel in channels" :key="channel.id" class="dc-ch-block">
            <div
              class="dc-ch-row"
              :class="{
                active: selectedChannelId === channel.id,
                voiced: voiceChannelId === channel.id,
              }"
            >
              <button
                class="dc-ch"
                type="button"
                :title="`#${channel.name}`"
                :aria-current="selectedChannelId === channel.id ? 'page' : undefined"
                @click="emit('selectChannel', channel.id)"
              >
                <Icon name="hash" :size="18" class="dc-ch-icon" />
                <span class="dc-ch-name">{{ channel.name }}</span>
                <span
                  v-if="unreadChannelIds.includes(channel.id) && selectedChannelId !== channel.id"
                  class="dc-ch-unread"
                  title="有新消息"
                  aria-label="有新消息"
                ></span>
                <span v-if="voiceChannelId === channel.id" class="dc-ch-live" aria-hidden="true">
                  <Icon :name="voiceStatus === 'connected' ? 'speaker' : 'phone'" :size="14" />
                </span>
              </button>
              <button
                v-if="voiceChannelId === channel.id"
                class="dc-ch-btn hangup"
                type="button"
                title="断开语音"
                aria-label="断开语音"
                @click="emit('leaveVoice')"
              >
                <Icon name="phone-off" :size="15" />
              </button>
              <button
                v-else-if="voiceJoiningChannelId === channel.id"
                class="dc-ch-btn"
                type="button"
                disabled
                title="正在连接语音"
                aria-label="正在连接语音"
              >
                <span class="spinner sm" aria-hidden="true"></span>
              </button>
              <button
                v-else
                class="dc-ch-btn join"
                type="button"
                :disabled="voiceJoiningChannelId !== null"
                :title="`在「${channel.name}」加入语音`"
                :aria-label="`在「${channel.name}」加入语音`"
                @click="emit('joinVoice', channel)"
              >
                <Icon name="phone" :size="15" />
              </button>
            </div>

            <ul
              v-if="voiceChannelId === channel.id && voiceParticipants.length > 0"
              class="dc-ch-participants"
            >
              <li
                v-for="participant in voiceParticipants"
                :key="participant.uid"
                :class="{ speaking: participant.speaking }"
              >
                <span class="dc-mini-avatar" :class="{ speaking: participant.speaking }">
                  {{ initialOf(participant.label) }}
                  <span v-if="participant.isSelf && voiceMuted" class="dc-mini-mute">
                    <Icon name="mic-off" :size="9" />
                  </span>
                </span>
                <span class="dc-mini-name">{{ participant.label }}</span>
                <span v-if="participant.isSelf" class="dc-mini-tag">我</span>
              </li>
            </ul>
          </div>
        </section>

        <section v-if="!canManage" class="dc-side-note">
          <Icon name="hash" :size="14" />
          <p>只有群主与管理员可以创建频道。每个频道同时具备文字与语音能力。</p>
        </section>
      </template>

      <div v-else class="dc-side-blank">
        <span class="dc-side-blank-mark" aria-hidden="true">Lume</span>
        <p>从左侧选择或创建一个群组</p>
      </div>
    </div>

    <div class="dc-side-bottom">
      <div v-if="voiceChannelId" class="dc-voice-panel">
        <div class="dc-voice-panel-head">
          <span class="dc-voice-dot" :class="voiceStatus" aria-hidden="true"></span>
          <div class="dc-voice-text">
            <strong>{{ voiceStateLabel }}</strong>
            <span># {{ voiceChannelName }}</span>
          </div>
        </div>
        <p v-if="voiceError" class="dc-voice-msg err" role="alert">{{ voiceError }}</p>
        <p v-else-if="voiceNotice" class="dc-voice-msg">{{ voiceNotice }}</p>
        <div class="dc-voice-controls">
          <button
            class="dc-voice-ctrl"
            :class="{ off: voiceMuted }"
            type="button"
            :title="voiceMuted ? '取消静音' : '静音'"
            @click="emit('toggleMute')"
          >
            <Icon :name="voiceMuted ? 'mic-off' : 'mic'" :size="17" />
            <span>{{ voiceMuted ? "取消静音" : "静音" }}</span>
          </button>
          <button
            class="dc-voice-ctrl"
            type="button"
            title="邀请好友加入语音"
            @click="emit('inviteFriends')"
          >
            <Icon name="user-plus" :size="17" />
            <span>邀请好友</span>
          </button>
          <button
            class="dc-voice-ctrl danger"
            type="button"
            title="离开语音"
            @click="emit('leaveVoice')"
          >
            <Icon name="phone-off" :size="17" />
            <span>离开语音</span>
          </button>
        </div>
      </div>

      <div class="dc-user-panel">
        <PresenceMenu
          :presence="presence"
          :display-name="user.displayName"
          :username="user.username"
          :user-id="user.id"
          :avatar-updated-at="user.avatarUpdatedAt"
          :avatar-class="role"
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
