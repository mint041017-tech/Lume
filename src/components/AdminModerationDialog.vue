<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import Modal from "./Modal.vue";
import Icon from "./Icon.vue";
import UserAvatar from "./UserAvatar.vue";
import {
  api,
  normalizeError,
  type AdminDmReport,
  type AdminDmReportsResponse,
  type DmReportFlagUser,
  type PublicUser,
} from "../lib/api";

const emit = defineEmits<{
  close: [];
  toast: [message: string, tone?: "ok" | "bad"];
  unauthorized: [];
}>();

const loading = ref(true);
const errorText = ref<string | null>(null);
const data = ref<AdminDmReportsResponse | null>(null);
const filter = ref<"open" | "resolved">("open");
const busyId = ref<string | null>(null);
const notes = ref<Record<string, string>>({});

const categoryLabels: Record<string, string> = {
  spam: "垃圾广告",
  abuse: "辱骂攻击",
  harassment: "骚扰威胁",
  other: "其他",
};
const resolutionLabels: Record<string, string> = {
  warning: "已警告",
  restrict_dm: "已限制私聊",
  dismiss: "已忽略",
};

const reports = computed(() =>
  (data.value?.reports ?? []).filter((report) =>
    filter.value === "open" ? report.status === "open" : report.status !== "open",
  ),
);
const flagged = computed<DmReportFlagUser[]>(() => data.value?.summary.flaggedUsers ?? []);

function display(user: PublicUser | null | undefined) {
  if (!user) return "未知用户";
  return user.displayName || user.username;
}

function formatTime(at?: number | null) {
  if (!at) return "";
  return new Date(at).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function load() {
  loading.value = true;
  errorText.value = null;
  try {
    data.value = await api.adminDmReports();
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      emit("unauthorized");
      return;
    }
    errorText.value = normalized.message;
  } finally {
    loading.value = false;
  }
}

async function resolve(
  report: AdminDmReport,
  decision: "warning" | "restrict_dm" | "dismiss",
  durationSeconds?: number,
) {
  if (busyId.value) return;
  busyId.value = report.id;
  try {
    const note = (notes.value[report.id] ?? "").trim();
    await api.resolveDmReport(report.id, decision, note, durationSeconds);
    delete notes.value[report.id];
    emit("toast", "处理结果已保存", "ok");
    await load();
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      emit("unauthorized");
      return;
    }
    emit("toast", normalized.message, "bad");
  } finally {
    busyId.value = null;
  }
}

onMounted(() => void load());
</script>

<template>
  <Modal
    title="私聊安全后台"
    subtitle="管理员处理私聊举报。被举报人不会看到举报人信息，处理结果会通知当事人。"
    wide
    @close="emit('close')"
  >
    <div class="dc-admin-toolbar">
      <div class="dc-admin-summary">
        <span class="dc-admin-stat">
          <strong>{{ data?.summary.openReports ?? "—" }}</strong>
          <em>待处理举报</em>
        </span>
        <span class="dc-admin-stat">
          <strong>{{ data?.summary.resolvedReports ?? "—" }}</strong>
          <em>已处理</em>
        </span>
        <span class="dc-admin-stat">
          <strong>{{ data?.summary.threshold ?? "—" }}</strong>
          <em>风险关注阈值</em>
        </span>
      </div>
      <button class="dc-btn ghost sm" type="button" :disabled="loading" @click="load">
        <span>{{ loading ? "加载中…" : "刷新" }}</span>
      </button>
    </div>

    <p v-if="errorText" class="form-error" role="alert">{{ errorText }}</p>

    <section v-if="flagged.length > 0" class="dc-admin-section">
      <h4>多次被举报的用户</h4>
      <p class="dc-profile-hint">未处理举报达到阈值或仍在限制期内的用户。</p>
      <div class="dc-admin-flagged">
        <div v-for="item in flagged" :key="item.user.id" class="dc-admin-flag-row">
          <UserAvatar :user="item.user" size="sm" />
          <div class="dc-admin-flag-main">
            <strong>{{ display(item.user) }}</strong>
            <span>
              @{{ item.user.username }} · 待处理 {{ item.openCount }} 条 · 最近
              {{ formatTime(item.latestReportAt) }}
            </span>
          </div>
          <span v-if="item.restrictedUntil > Date.now()" class="dc-badge warn">
            限制至 {{ formatTime(item.restrictedUntil) }}
          </span>
        </div>
      </div>
    </section>

    <section class="dc-admin-section">
      <div class="dc-admin-tabs" role="tablist">
        <button
          class="dc-admin-tab"
          :class="{ active: filter === 'open' }"
          type="button"
          role="tab"
          :aria-selected="filter === 'open'"
          @click="filter = 'open'"
        >
          待处理（{{ data?.summary.openReports ?? 0 }}）
        </button>
        <button
          class="dc-admin-tab"
          :class="{ active: filter === 'resolved' }"
          type="button"
          role="tab"
          :aria-selected="filter === 'resolved'"
          @click="filter = 'resolved'"
        >
          已处理（{{ data?.summary.resolvedReports ?? 0 }}）
        </button>
      </div>

      <div v-if="loading" class="dc-empty compact">
        <span class="spinner" aria-hidden="true"></span>
        <p>正在加载举报…</p>
      </div>
      <p v-else-if="reports.length === 0" class="dc-profile-muted">
        {{ filter === "open" ? "没有待处理的私聊举报。" : "还没有已处理的举报记录。" }}
      </p>
      <div v-else class="dc-admin-reports">
        <article v-for="report in reports" :key="report.id" class="dc-admin-report">
          <header class="dc-admin-report-head">
            <span class="dc-badge" :class="report.status === 'open' ? 'warn' : 'ok'">
              {{ report.status === "open" ? "待处理" : resolutionLabels[report.resolution ?? ""] ?? "已处理" }}
            </span>
            <span class="dc-badge">{{ categoryLabels[report.category] ?? report.category }}</span>
            <time>{{ formatTime(report.createdAt) }}</time>
          </header>
          <p class="dc-admin-report-people">
            <UserAvatar
              v-if="report.reporter"
              :user="report.reporter"
              size="xs"
            />
            <span>{{ display(report.reporter) }}</span>
            <span aria-hidden="true">→</span>
            <UserAvatar
              v-if="report.reported"
              :user="report.reported"
              size="xs"
            />
            <strong>{{ display(report.reported) }}</strong>
          </p>
          <p class="dc-admin-report-note">{{ report.note }}</p>
          <p v-if="report.messageId" class="dc-admin-report-meta">
            <Icon name="message" :size="13" />
            <span>举报附带了一条私聊消息作为处理上下文（消息 ID {{ report.messageId.slice(0, 8) }}…）</span>
          </p>
          <p v-if="report.resolutionNote" class="dc-admin-report-meta">
            <span>处理备注：{{ report.resolutionNote }}</span>
          </p>
          <template v-if="report.status === 'open'">
            <input
              v-model="notes[report.id]"
              class="dc-input"
              type="text"
              maxlength="500"
              placeholder="处理备注（选填，会随通知告知当事人）"
              :disabled="busyId === report.id"
            />
            <div class="dc-admin-report-actions">
              <button
                class="dc-btn ghost sm"
                type="button"
                :disabled="busyId === report.id"
                @click="resolve(report, 'warning')"
              >
                警告
              </button>
              <button
                class="dc-btn ghost sm"
                type="button"
                :disabled="busyId === report.id"
                @click="resolve(report, 'restrict_dm', 3600)"
              >
                限制私聊 1 小时
              </button>
              <button
                class="dc-btn ghost sm"
                type="button"
                :disabled="busyId === report.id"
                @click="resolve(report, 'restrict_dm', 86400)"
              >
                1 天
              </button>
              <button
                class="dc-btn ghost sm"
                type="button"
                :disabled="busyId === report.id"
                @click="resolve(report, 'restrict_dm', 604800)"
              >
                7 天
              </button>
              <button
                class="dc-btn ghost sm"
                type="button"
                :disabled="busyId === report.id"
                @click="resolve(report, 'dismiss')"
              >
                忽略
              </button>
            </div>
          </template>
        </article>
      </div>
    </section>

    <template #footer>
      <button class="dc-btn ghost" type="button" @click="emit('close')">关闭</button>
    </template>
  </Modal>
</template>
