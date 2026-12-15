<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import {
  presenceDot,
  presenceLabel,
  type PresenceSettings,
  type PresenceStatus,
} from "../lib/api";
import UserAvatar from "./UserAvatar.vue";

const props = defineProps<{
  presence: PresenceSettings | null;
  displayName: string;
  username: string;
  avatarClass?: string;
  userId?: string;
  avatarUpdatedAt?: number;
  ignoreDnd?: boolean;
}>();

const avatarUser = computed(() => ({
  id: props.userId ?? "",
  displayName: props.displayName,
  username: props.username,
  avatarUpdatedAt: props.avatarUpdatedAt,
}));

const emit = defineEmits<{
  change: [status: PresenceStatus];
  voiceVisible: [visible: boolean];
  ignoreDnd: [enabled: boolean];
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

const options: { value: PresenceStatus; label: string; hint: string }[] = [
  { value: "online", label: "在线", hint: "正常显示在线状态" },
  { value: "idle", label: "空闲", hint: "暂时离开或挂机" },
  { value: "dnd", label: "勿扰", hint: "不弹出消息、好友申请与语音邀请提醒" },
  { value: "invisible", label: "隐身", hint: "隐藏自己的状态，仍可查看他人" },
];

function choose(status: PresenceStatus) {
  emit("change", status);
  open.value = false;
}

function toggleVoiceVisible(event: Event) {
  emit("voiceVisible", (event.target as HTMLInputElement).checked);
}

function toggleIgnoreDnd(event: Event) {
  emit("ignoreDnd", (event.target as HTMLInputElement).checked);
}

function handleDocumentClick(event: MouseEvent) {
  if (!open.value) return;
  if (root.value && !root.value.contains(event.target as Node)) open.value = false;
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") open.value = false;
}

onMounted(() => {
  document.addEventListener("click", handleDocumentClick);
  document.addEventListener("keydown", handleKeydown);
});
onBeforeUnmount(() => {
  document.removeEventListener("click", handleDocumentClick);
  document.removeEventListener("keydown", handleKeydown);
});
</script>

<template>
  <div ref="root" class="dc-presence-wrap">
    <button
      class="dc-presence-trigger"
      type="button"
      :title="`设置状态（当前：${presenceLabel(props.presence?.status)}）`"
      :aria-expanded="open"
      @click.stop="open = !open"
    >
      <UserAvatar :user="avatarUser" size="sm" :variant="avatarClass" />
      <span class="dc-user-meta">
        <strong>{{ displayName }}</strong>
        <span class="dc-presence-line">
          <i class="dc-presence-dot" :class="presenceDot(props.presence?.status)"></i>
          {{ presenceLabel(props.presence?.status) }} · @{{ username }}
        </span>
      </span>
    </button>

    <div v-if="open" class="dc-presence-popover" role="menu" @click.stop>
      <p class="dc-presence-heading">设置状态</p>
      <button
        v-for="option in options"
        :key="option.value"
        class="dc-presence-option"
        :class="{ active: props.presence?.status === option.value }"
        type="button"
        role="menuitemradio"
        :aria-checked="props.presence?.status === option.value"
        @click="choose(option.value)"
      >
        <span class="dc-presence-option-dot">
          <i class="dc-presence-dot" :class="presenceDot(option.value)"></i>
        </span>
        <span class="dc-presence-option-text">
          <strong>{{ option.label }}</strong>
          <small>{{ option.hint }}</small>
        </span>
      </button>
      <div class="dc-presence-divider"></div>
      <label class="dc-presence-toggle">
        <input
          type="checkbox"
          :checked="props.presence?.voiceVisible !== false"
          :disabled="!props.presence"
          @change="toggleVoiceVisible"
        />
        <span>
          <strong>向他人显示“语音中”</strong>
          <small>关闭后好友和群成员看不到你在语音中；仍只显示在语音，不显示群组和频道。</small>
        </span>
      </label>
      <div class="dc-presence-divider"></div>
      <label class="dc-presence-toggle">
        <input
          type="checkbox"
          :checked="!!props.ignoreDnd"
          @change="toggleIgnoreDnd"
        />
        <span>
          <strong>在此设备关闭勿扰同步</strong>
          <small>勿扰状态仍与其他设备同步；开启后本设备在勿扰状态下也照常弹出消息与申请提醒。</small>
        </span>
      </label>
    </div>
  </div>
</template>
