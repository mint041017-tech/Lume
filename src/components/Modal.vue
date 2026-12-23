<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from "reka-ui";
import Icon from "./Icon.vue";
import { registerBackDismiss } from "../lib/backGuard";
import { registerModalLayer } from "../lib/modalStack";

withDefaults(
  defineProps<{
    title: string;
    subtitle?: string;
    wide?: boolean;
    size?: "sm" | "md" | "lg" | "xl";
  }>(),
  { size: "md" },
);

const emit = defineEmits<{ close: [] }>();

let releaseBack: (() => void) | null = null;
let releaseModal: (() => void) | null = null;
const contentEl = ref<HTMLElement | null>(null);

function onOpenChange(open: boolean) {
  if (!open) emit("close");
}

// 打开时把焦点放在弹窗本身，避免关闭按钮吃到 focus-visible 光圈
function onOpenAutoFocus(event: Event) {
  event.preventDefault();
  contentEl.value?.focus();
}

onMounted(() => {
  releaseBack = registerBackDismiss(() => emit("close"));
  releaseModal = registerModalLayer();
});

onBeforeUnmount(() => {
  releaseBack?.();
  releaseBack = null;
  releaseModal?.();
  releaseModal = null;
});
</script>

<template>
  <DialogRoot :open="true" @update:open="onOpenChange">
    <DialogPortal>
      <DialogOverlay class="lm-overlay" />
      <DialogContent
        ref="contentEl"
        class="lm-dialog"
        :class="[size, { wide, xl: size === 'xl' }]"
        tabindex="-1"
        @open-auto-focus="onOpenAutoFocus"
      >
        <header class="lm-dialog-head">
          <div class="lm-dialog-heading">
            <DialogTitle class="lm-dialog-title">{{ title }}</DialogTitle>
            <DialogDescription v-if="subtitle" class="lm-dialog-subtitle">
              {{ subtitle }}
            </DialogDescription>
          </div>
          <DialogClose as-child>
            <button type="button" class="icon-btn lm-dialog-close" aria-label="关闭">
              <Icon name="x" :size="17" />
            </button>
          </DialogClose>
        </header>
        <div class="lm-dialog-body">
          <slot />
        </div>
        <footer v-if="$slots.footer" class="lm-dialog-foot">
          <slot name="footer" />
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
