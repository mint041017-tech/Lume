<script setup lang="ts">
import { computed } from "vue";

export interface VoiceParticipantView {
  uid: number;
  label: string;
  volume: number;
  speaking: boolean;
  isSelf: boolean;
}

const props = defineProps<{
  channelName: string;
  status: "connecting" | "connected" | "reconnecting" | "failed";
  muted: boolean;
  participants: VoiceParticipantView[];
  notice: string | null;
  error: string | null;
  busy: boolean;
}>();

const emit = defineEmits<{
  leave: [];
  toggleMute: [];
}>();

const statusLabel = computed(() => {
  switch (props.status) {
    case "connected":
      return "已连接";
    case "reconnecting":
      return "连接异常，正在重连";
    case "failed":
      return "连接失败";
    default:
      return "正在连接…";
  }
});
</script>

<template>
  <aside class="voice-dock" aria-label="语音状态">
    <div class="voice-dock-head">
      <div class="voice-title">
        <span class="voice-dot" :class="status" aria-hidden="true"></span>
        <strong># {{ channelName }}</strong>
      </div>
      <span class="voice-status" :class="status">{{ statusLabel }}</span>
    </div>

    <p v-if="notice" class="voice-notice">{{ notice }}</p>
    <p v-if="error" class="voice-error" role="alert">{{ error }}</p>

    <ul v-if="participants.length" class="voice-participants">
      <li
        v-for="participant in participants"
        :key="participant.uid"
        :class="{ speaking: participant.speaking }"
      >
        <span class="voice-name">
          {{ participant.label }}
          <em v-if="participant.isSelf">我</em>
        </span>
        <span class="voice-meter" aria-hidden="true">
          <i :style="{ width: `${Math.min(100, Math.max(0, participant.volume))}%` }"></i>
        </span>
      </li>
    </ul>
    <p v-else-if="status === 'connected'" class="voice-empty">频道里暂时只有你</p>

    <div class="voice-dock-actions">
      <button class="btn small ghost" type="button" :class="{ active: muted }" :disabled="busy" @click="emit('toggleMute')">
        {{ muted ? "取消静音" : "静音" }}
      </button>
      <button class="btn small danger" type="button" :disabled="busy" @click="emit('leave')">离开语音</button>
    </div>
  </aside>
</template>
