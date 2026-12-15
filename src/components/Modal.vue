<script setup lang="ts">
import { onBeforeUnmount, onMounted } from "vue";
import { registerBackDismiss } from "../lib/backGuard";

defineProps<{
  title: string;
  subtitle?: string;
  wide?: boolean;
}>();

const emit = defineEmits<{ close: [] }>();

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") emit("close");
}

let releaseBack: (() => void) | null = null;
onMounted(() => {
  window.addEventListener("keydown", onKeydown);
  releaseBack = registerBackDismiss(() => emit("close"));
});
onBeforeUnmount(() => {
  releaseBack?.();
  releaseBack = null;
  window.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <div class="modal-backdrop" role="presentation" @click.self="emit('close')">
    <div
      class="modal-panel"
      :class="{ wide: wide }"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
    >
      <header class="modal-head">
        <div>
          <h2>{{ title }}</h2>
          <p v-if="subtitle">{{ subtitle }}</p>
        </div>
        <button class="icon-btn" type="button" aria-label="关闭" @click="emit('close')">
          <span aria-hidden="true">✕</span>
        </button>
      </header>
      <div class="modal-body">
        <slot />
      </div>
      <footer v-if="$slots.footer" class="modal-foot">
        <slot name="footer" />
      </footer>
    </div>
  </div>
</template>
