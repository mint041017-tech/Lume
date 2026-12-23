<script setup lang="ts">
import logoColor from "../assets/lume-logo-color.png";
import logoLight from "../assets/lume-logo-light.png";
</script>

<template>
  <div class="splash" role="status" aria-label="Lume 正在启动">
    <div class="splash-core">
      <div class="splash-mark">
        <img :src="logoColor" class="splash-logo logo-color" alt="Lume" draggable="false" />
        <img :src="logoLight" class="splash-logo logo-light" alt="Lume" draggable="false" />
      </div>
      <div class="splash-word">Lume</div>
      <div class="splash-tagline">语音 · 屏幕分享</div>
      <div class="splash-bar" aria-hidden="true"><span /></div>
    </div>
  </div>
</template>

<style scoped>
.splash {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text);
  background: var(--bg);
  user-select: none;
  pointer-events: none;
}

.splash-core {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  animation: splashCoreIn 0.5s var(--ease-out) both;
}

.splash-mark {
  width: 172px;
  height: 106px;
  border-radius: 20px;
  display: grid;
  place-items: center;
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-sm);
}

.splash-logo {
  width: 136px;
  height: auto;
  object-fit: contain;
}

.splash-logo.logo-light {
  display: none;
}

:global(html[data-theme="dark"]) .splash-logo.logo-color {
  display: none;
}

:global(html[data-theme="dark"]) .splash-logo.logo-light {
  display: block;
}

.splash-word {
  font-family: var(--font-display);
  font-size: 30px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--text);
}

.splash-tagline {
  font-size: 13px;
  color: var(--text-3);
}

.splash-bar {
  width: 168px;
  height: 3px;
  margin-top: 6px;
  border-radius: 99px;
  background: var(--surface-3);
  overflow: hidden;
}

.splash-bar span {
  display: block;
  height: 100%;
  width: 36%;
  border-radius: inherit;
  background: var(--accent);
  animation: splashBar 1.2s ease-in-out infinite;
}

@keyframes splashCoreIn {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes splashBar {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(300%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .splash-core,
  .splash-bar span {
    animation: none;
  }
}
</style>
