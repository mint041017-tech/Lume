<script setup lang="ts">
import { computed, ref } from "vue";
import { api, normalizeError, type User } from "../lib/api";
import logoLight from "../assets/lume-logo-light.png";

const props = defineProps<{ apiBase: string }>();
const emit = defineEmits<{ authenticated: [user: User] }>();

const mode = ref<"login" | "register">("login");
const username = ref("");
const password = ref("");
const displayName = ref("");
const loading = ref(false);
const error = ref<string | null>(null);

const heading = computed(() =>
  mode.value === "login" ? "回到你的开黑搭子身边" : "创建你的 Lume 账号",
);
const subheading = computed(() =>
  mode.value === "login"
    ? "登录后查看你的群组、频道与成员。"
    : "注册后即可建群、邀请朋友、管理频道与成员。",
);

function switchMode(next: "login" | "register") {
  if (loading.value || mode.value === next) return;
  mode.value = next;
  error.value = null;
}

async function submit() {
  if (loading.value) return;
  error.value = null;

  const name = username.value.trim().toLowerCase();
  if (!name) {
    error.value = "请输入账号";
    return;
  }
  if (!password.value) {
    error.value = "请输入密码";
    return;
  }
  if (mode.value === "register") {
    if (!/^[a-z0-9_]{3,20}$/.test(name)) {
      error.value = "账号需为 3–20 位小写字母、数字或下划线";
      return;
    }
    if (password.value.length < 8 || password.value.length > 72) {
      error.value = "密码长度需为 8–72 位";
      return;
    }
    if (displayName.value.trim().length > 32) {
      error.value = "昵称不能超过 32 个字符";
      return;
    }
  }

  loading.value = true;
  try {
    const user =
      mode.value === "login"
        ? await api.login({ username: name, password: password.value })
        : await api.register({
            username: name,
            password: password.value,
            displayName: displayName.value.trim(),
          });
    emit("authenticated", user);
  } catch (err) {
    error.value = normalizeError(err).message;
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="auth-page">
    <div class="auth-card">
      <div class="auth-brand">
        <img class="brand-logo" :src="logoLight" alt="Lume" width="552" height="283" />
        <span class="brand-tagline">开黑语音 · 群组 · 屏幕分享</span>
      </div>

      <p class="eyebrow">固定群组 · 长期语音频道</p>
      <h1>{{ heading }}</h1>
      <p class="lede">{{ subheading }}</p>

      <div class="auth-tabs" role="tablist" aria-label="登录或注册">
        <button
          type="button"
          role="tab"
          class="auth-tab"
          :class="{ active: mode === 'login' }"
          :aria-selected="mode === 'login'"
          @click="switchMode('login')"
        >
          登录
        </button>
        <button
          type="button"
          role="tab"
          class="auth-tab"
          :class="{ active: mode === 'register' }"
          :aria-selected="mode === 'register'"
          @click="switchMode('register')"
        >
          注册
        </button>
      </div>

      <form class="auth-form" @submit.prevent="submit">
        <label class="field">
          <span>账号</span>
          <input
            v-model="username"
            name="username"
            type="text"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            maxlength="20"
            placeholder="3–20 位小写字母、数字或下划线"
            :disabled="loading"
          />
        </label>

        <label v-if="mode === 'register'" class="field">
          <span>昵称</span>
          <input
            v-model="displayName"
            name="displayName"
            type="text"
            autocomplete="nickname"
            maxlength="32"
            placeholder="群里显示的名字（留空则同账号）"
            :disabled="loading"
          />
        </label>

        <label class="field">
          <span>密码</span>
          <input
            v-model="password"
            name="password"
            type="password"
            :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
            :maxlength="mode === 'register' ? 72 : undefined"
            :placeholder="mode === 'register' ? '至少 8 位' : '输入密码'"
            :disabled="loading"
          />
        </label>

        <p v-if="error" class="form-error" role="alert">{{ error }}</p>

        <button class="btn primary auth-submit" type="submit" :disabled="loading">
          <span class="btn-glow" aria-hidden="true"></span>
          {{
            loading
              ? mode === "login"
                ? "正在登录…"
                : "正在注册…"
              : mode === "login"
                ? "登录"
                : "注册并进入"
          }}
        </button>
      </form>

      <p class="auth-foot">
        服务地址：<code>{{ props.apiBase || "读取中…" }}</code>
      </p>
    </div>
    <p class="auth-note">账号、群组与权限由 Cloudflare Worker 校验 · 语音由 Agora RTC 承载</p>
  </div>
</template>
