<script setup lang="ts">
import Icon from "./Icon.vue";
import { useToastList } from "../lib/toast";

const items = useToastList();

const icons: Record<string, string> = {
  ok: "check-circle",
  warn: "alert-triangle",
  bad: "alert-circle",
  info: "info",
};
</script>

<template>
  <TransitionGroup name="toast" tag="div" class="toast-region" aria-live="polite">
    <div
      v-for="item in items"
      :key="item.id"
      class="toast"
      :class="{ error: item.tone === 'bad' }"
      role="status"
    >
      <Icon :name="icons[item.tone] ?? 'info'" :size="15" />
      <span>{{ item.text }}</span>
    </div>
  </TransitionGroup>
</template>

<style scoped>
.toast-enter-active,
.toast-leave-active {
  transition:
    opacity 180ms var(--ease-out),
    transform 180ms var(--ease-out);
}

.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(-8px) scale(0.98);
}
</style>
