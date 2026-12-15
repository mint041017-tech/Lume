<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  api,
  copyText,
  formatDate,
  formatDateTime,
  initialOf,
  moderationActionLabel,
  moderationDecisionLabel,
  normalizeError,
  presenceDot,
  presenceLabel,
  reportCategoryLabel,
  roleLabel,
  visibilityLabel,
  type ArchiveExportResult,
  type GroupDetail,
  type GroupModeration,
  type GroupReport,
  type Invite,
  type Member,
  type User,
} from "../lib/api";
import type { VoiceConnection, VoiceParticipantView } from "../lib/voice";
import ChatPanel from "./ChatPanel.vue";
import GroupIcon from "./GroupIcon.vue";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";
import UserAvatar from "./UserAvatar.vue";
import { readImageFile } from "../lib/avatarCache";

const props = defineProps<{
  detail: GroupDetail | null;
  user: User;
  loading: boolean;
  selectedChannelId: string | null;
  voiceChannelId: string | null;
  voiceChannelName: string | null;
  voiceJoiningChannelId: string | null;
  voiceStatus: VoiceConnection;
  voiceMuted: boolean;
  voiceParticipants: VoiceParticipantView[];
  voiceNotice: string | null;
  voiceError: string | null;
}>();

const emit = defineEmits<{
  refresh: [];
  left: [];
  toast: [message: string, tone?: "ok" | "bad"];
  unauthorized: [];
  openCreate: [];
  openJoin: [];
  back: [];
  joinVoice: [groupId: string, channelId: string, channelName: string];
  leaveVoice: [];
  toggleMute: [];
  openDm: [userId: string];
}>();

const busy = ref(false);
const actionError = ref<string | null>(null);

const invite = ref<Invite | null>(null);
const inviteBusy = ref(false);
const inviteCopied = ref(false);

const showChannelForm = ref(false);
const newChannelName = ref("");
const channelBusy = ref(false);

const confirmRemoveId = ref<string | null>(null);
const confirmTransferId = ref<string | null>(null);
const confirmLeave = ref(false);
const showRetention = ref(false);
const retentionDays = ref<number | null>(null);
const retentionBusy = ref(false);
const showGroupManage = ref(false);
const dissolveChoice = ref<number>(3600);
const dissolveArmed = ref(false);
const dissolveBusy = ref(false);
const archiveBusy = ref(false);
const archiveResult = ref<ArchiveExportResult | null>(null);
const iconBusy = ref(false);
const iconInput = ref<HTMLInputElement | null>(null);
let dissolveArmTimer: ReturnType<typeof setTimeout> | null = null;
let dissolveExpiryTimer: ReturnType<typeof setTimeout> | null = null;

const memberMenuId = ref<string | null>(null);
const mobileMembersOpen = ref(false);
const now = ref(Date.now());
const MUTE_OPTIONS = [
  { duration: 3600, label: "1 小时" },
  { duration: 86400, label: "24 小时" },
  { duration: 604800, label: "7 天" },
] as const;
const REPORT_CATEGORIES = [
  { value: "spam", label: "垃圾广告" },
  { value: "abuse", label: "辱骂攻击" },
  { value: "harassment", label: "骚扰" },
  { value: "other", label: "其他" },
] as const;
const DECISION_OPTIONS = [
  { value: "warning", label: "警告" },
  { value: "mute", label: "禁言" },
  { value: "remove", label: "移除成员" },
  { value: "no_action", label: "无需处理" },
] as const;
const DISSOLVE_OPTIONS = [
  { duration: 3600, label: "1 小时后", hint: "最短预告期，适合立刻处理" },
  { duration: 86400, label: "24 小时后", hint: "给成员一天的安排与告别时间" },
  { duration: 604800, label: "7 天后", hint: "最长预告期，适合长期群组收尾" },
] as const;

const reportTarget = ref<{ userId: string; displayName: string; username: string } | null>(null);
const reportCategory = ref<string>("spam");
const reportDetail = ref("");
const reportMessageId = ref<string | null>(null);
const reportBusy = ref(false);

const showNote = ref(false);
const noteTarget = ref<Member | null>(null);
const noteText = ref("");
const noteBusy = ref(false);

const showModeration = ref(false);
const moderation = ref<GroupModeration | null>(null);
const moderationLoading = ref(false);
const moderationError = ref<string | null>(null);
const resolveTargetId = ref<string | null>(null);
const resolveDecision = ref<string>("warning");
const resolveDuration = ref<number>(3600);
const resolveNote = ref("");
const resolveBusy = ref(false);

let confirmTimer: ReturnType<typeof setTimeout> | null = null;
let copiedTimer: ReturnType<typeof setTimeout> | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;

function resetLocal() {
  actionError.value = null;
  invite.value = null;
  inviteBusy.value = false;
  inviteCopied.value = false;
  showChannelForm.value = false;
  newChannelName.value = "";
  confirmRemoveId.value = null;
  confirmTransferId.value = null;
  confirmLeave.value = false;
  showRetention.value = false;
  retentionBusy.value = false;
  showGroupManage.value = false;
  dissolveArmed.value = false;
  dissolveBusy.value = false;
  archiveBusy.value = false;
  archiveResult.value = null;
  iconBusy.value = false;
  if (dissolveArmTimer) {
    clearTimeout(dissolveArmTimer);
    dissolveArmTimer = null;
  }
  memberMenuId.value = null;
  mobileMembersOpen.value = false;
  reportTarget.value = null;
  showNote.value = false;
  noteTarget.value = null;
  showModeration.value = false;
  moderation.value = null;
  resolveTargetId.value = null;
}

watch(
  () => props.detail?.group.id,
  () => resetLocal(),
);

watch(
  () => props.detail?.group.dissolveAt,
  () => {
    now.value = Date.now();
  },
);

watch(
  () => props.selectedChannelId,
  () => {
    memberMenuId.value = null;
    mobileMembersOpen.value = false;
  },
);

onBeforeUnmount(() => {
  if (confirmTimer) clearTimeout(confirmTimer);
  if (copiedTimer) clearTimeout(copiedTimer);
  if (dissolveArmTimer) clearTimeout(dissolveArmTimer);
  if (dissolveExpiryTimer) clearTimeout(dissolveExpiryTimer);
  if (clockTimer) clearInterval(clockTimer);
});

onMounted(() => {
  armDissolveExpiry();
  clockTimer = setInterval(() => {
    now.value = Date.now();
  }, 15000);
});

function armDissolveExpiry() {
  if (dissolveExpiryTimer) {
    clearTimeout(dissolveExpiryTimer);
    dissolveExpiryTimer = null;
  }
  const current = props.detail?.group;
  if (!current?.dissolveAt) return;
  const delay = current.dissolveAt - Date.now();
  if (delay <= 0) {
    now.value = Date.now();
    emit("refresh");
    return;
  }
  dissolveExpiryTimer = setTimeout(() => {
    dissolveExpiryTimer = null;
    now.value = Date.now();
    emit("refresh");
  }, delay + 500);
}

watch(
  () => [props.detail?.group.id, props.detail?.group.dissolveAt],
  () => armDissolveExpiry(),
);

const group = computed(() => props.detail?.group ?? null);
const role = computed(() => group.value?.role ?? "member");
const isOwner = computed(() => role.value === "owner");
const isManager = computed(() => role.value === "owner" || role.value === "admin");
const retentionLabel = computed(() =>
  group.value?.retentionDays ? `${group.value.retentionDays} 天` : "永久",
);
const dissolveRemainingLabel = computed(() => remainingLabel(group.value?.dissolveAt ?? null));

const channels = computed(() => props.detail?.channels ?? []);
const selectedChannel = computed(
  () => channels.value.find((channel) => channel.id === props.selectedChannelId) ?? channels.value[0] ?? null,
);
const isVoiceActive = computed(
  () => !!selectedChannel.value && props.voiceChannelId === selectedChannel.value.id,
);
const isVoiceJoining = computed(
  () => !!selectedChannel.value && props.voiceJoiningChannelId === selectedChannel.value.id,
);

const voiceStageTitle = computed(() => {
  switch (props.voiceStatus) {
    case "connected":
      return "语音已连接";
    case "reconnecting":
      return "正在重新连接…";
    case "failed":
      return "语音连接失败";
    default:
      return "正在连接语音…";
  }
});

const ownerMembers = computed(() => props.detail?.members.filter((m) => m.role === "owner") ?? []);
const adminMembers = computed(() => props.detail?.members.filter((m) => m.role === "admin") ?? []);
const plainMembers = computed(() => props.detail?.members.filter((m) => m.role === "member") ?? []);
const memberSections = computed(() => [
  { key: "owner", title: "群主", list: ownerMembers.value },
  { key: "admin", title: "管理员", list: adminMembers.value },
  { key: "member", title: "成员", list: plainMembers.value },
]);
const selfMuted = computed(() => {
  const self = props.detail?.members.find((member) => member.id === props.user.id);
  return typeof self?.mutedUntil === "number" && self.mutedUntil > now.value;
});

interface EventView {
  id: string;
  text: string;
  time: number;
}

const eventViews = computed<EventView[]>(() => {
  const events = props.detail?.events ?? [];
  return events.map((event) => {
    let text = event.content;
    try {
      const payload = JSON.parse(event.content) as {
        type?: string;
        actorName?: string;
        targetName?: string;
        role?: string;
        dissolveAt?: number;
      };
      if (payload.type === "invite_joined") {
        text = `${payload.actorName ?? "新成员"} 通过一次性邀请链接加入了群组`;
      } else if (payload.type === "public_joined") {
        text = `${payload.actorName ?? "新成员"} 通过公开搜索加入了群组`;
      } else if (payload.type === "dissolve_scheduled") {
        text = `${payload.actorName ?? "群主"} 发起了群组解散预告${
          payload.dissolveAt ? `，群组将在 ${formatDateTime(payload.dissolveAt)} 解散` : ""
        }`;
      } else if (payload.type === "dissolve_revoked" || payload.type === "dissolve_canceled") {
        text = `${payload.actorName ?? "群主"} 撤销了群组解散预告`;
      } else if (payload.type === "ownership_transfer") {
        text = `${payload.actorName ?? "原群主"} 将群主转让给 ${
          payload.targetName ?? "新群主"
        }，自己成为管理员`;
      } else if (payload.type === "member_role") {
        const targetName = payload.targetName ?? "该成员";
        text =
          payload.role === "admin"
            ? `${payload.actorName ?? "群主"} 将 ${targetName} 设为管理员`
            : `${payload.actorName ?? "群主"} 将 ${targetName} 设为成员`;
      } else if (typeof payload.type === "string") {
        text = "群组设置发生了变更";
      }
    } catch {
      // 保留原始内容
    }
    return { id: event.id, text, time: event.createdAt };
  });
});

const openReports = computed(
  () => moderation.value?.reports.filter((report) => report.status === "open") ?? [],
);
const resolvedReports = computed(
  () => moderation.value?.reports.filter((report) => report.status === "resolved") ?? [],
);

function clearConfirm() {
  if (confirmTimer) {
    clearTimeout(confirmTimer);
    confirmTimer = null;
  }
  confirmRemoveId.value = null;
  confirmTransferId.value = null;
  confirmLeave.value = false;
}

function armConfirm(kind: "remove" | "transfer", id: string) {
  if (confirmTimer) clearTimeout(confirmTimer);
  confirmRemoveId.value = kind === "remove" ? id : null;
  confirmTransferId.value = kind === "transfer" ? id : null;
  confirmTimer = setTimeout(() => {
    confirmRemoveId.value = null;
    confirmTransferId.value = null;
  }, 3500);
}

function fail(error: unknown, fallback: string) {
  const normalized = normalizeError(error);
  if (normalized.code === "unauthorized") {
    emit("unauthorized");
    return;
  }
  actionError.value = normalized.message || fallback;
  emit("toast", normalized.message || fallback, "bad");
}

function canManageMember(member: Member): boolean {
  if (!isManager.value) return false;
  if (member.id === props.user.id) return false;
  if (member.role === "owner") return false;
  if (isOwner.value) return true;
  return member.role === "member";
}

function canChangeRole(member: Member): boolean {
  return isOwner.value && member.id !== props.user.id && member.role !== "owner";
}

function canTransfer(member: Member): boolean {
  return isOwner.value && member.id !== props.user.id && member.role !== "owner";
}

function canOpenMenu(member: Member): boolean {
  return member.id !== props.user.id || isManager.value;
}

function isMuted(member: Member): boolean {
  return typeof member.mutedUntil === "number" && member.mutedUntil > now.value;
}

function muteRemaining(until: number | null | undefined): string {
  if (typeof until !== "number") return "";
  const ms = until - now.value;
  if (ms <= 0) return "";
  const totalMinutes = Math.max(1, Math.round(ms / 60000));
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours} 小时 ${minutes} 分钟` : `${totalHours} 小时`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

function toggleMemberMenu(member: Member) {
  if (!canOpenMenu(member)) return;
  if (memberMenuId.value === member.id) {
    memberMenuId.value = null;
    return;
  }
  clearConfirm();
  memberMenuId.value = member.id;
}

function durationShortLabel(seconds: number | null | undefined): string {
  const option = MUTE_OPTIONS.find((item) => item.duration === seconds);
  if (option) return option.label;
  if (!seconds) return "";
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`;
  return `${Math.round(seconds / 3600)} 小时`;
}

function remainingLabel(target: number | null): string {
  if (typeof target !== "number") return "";
  const ms = target - now.value;
  if (ms <= 0) return "即将解散";
  const totalMinutes = Math.max(1, Math.ceil(ms / 60000));
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours} 小时 ${minutes} 分钟` : `${totalHours} 小时`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

function openReportDialog(userId: string, messageId?: string) {
  const member = props.detail?.members.find((item) => item.id === userId);
  reportTarget.value = {
    userId,
    displayName: member?.displayName ?? "该成员",
    username: member?.username ?? "",
  };
  reportCategory.value = "spam";
  reportDetail.value = "";
  reportMessageId.value = messageId ?? null;
  clearActionError();
}

function closeReportDialog() {
  if (reportBusy.value) return;
  reportTarget.value = null;
  clearActionError();
}

async function submitReport() {
  if (!group.value || !reportTarget.value || reportBusy.value) return;
  const detail = reportDetail.value.trim();
  if (reportCategory.value === "other" && !detail) {
    actionError.value = "请填写举报说明";
    return;
  }
  reportBusy.value = true;
  clearActionError();
  try {
    await api.reportMember(
      group.value.id,
      reportTarget.value.userId,
      reportCategory.value,
      detail,
      reportMessageId.value,
    );
    const name = reportTarget.value.displayName;
    reportTarget.value = null;
    emit("toast", `已举报 ${name}，群主与管理员会尽快处理`, "ok");
    if (showModeration.value) void loadModeration();
  } catch (error) {
    fail(error, "提交举报失败");
  } finally {
    reportBusy.value = false;
  }
}

function openNoteDialog(member: Member) {
  if (!isManager.value) return;
  noteTarget.value = member;
  noteText.value = "";
  showNote.value = true;
  clearActionError();
  memberMenuId.value = null;
}

function closeNoteDialog() {
  if (noteBusy.value) return;
  showNote.value = false;
  noteTarget.value = null;
  clearActionError();
}

async function submitNote() {
  if (!group.value || !noteTarget.value || noteBusy.value) return;
  const text = noteText.value.trim();
  if (!text) {
    actionError.value = "请输入处理备注";
    return;
  }
  noteBusy.value = true;
  clearActionError();
  try {
    const name = noteTarget.value.displayName;
    await api.moderationNote(group.value.id, noteTarget.value.id, text);
    showNote.value = false;
    noteTarget.value = null;
    emit("toast", `已为 ${name} 添加处理备注`, "ok");
    if (showModeration.value) void loadModeration();
  } catch (error) {
    fail(error, "添加处理备注失败");
  } finally {
    noteBusy.value = false;
  }
}

async function loadModeration() {
  if (!group.value || moderationLoading.value) return;
  moderationLoading.value = true;
  moderationError.value = null;
  try {
    moderation.value = await api.groupModeration(group.value.id);
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      emit("unauthorized");
      return;
    }
    moderationError.value = normalized.message || "加载处理记录失败";
  } finally {
    moderationLoading.value = false;
  }
}

function openModeration() {
  if (!group.value || !isManager.value) return;
  clearActionError();
  moderationError.value = null;
  resolveTargetId.value = null;
  showModeration.value = true;
  void loadModeration();
}

function closeModeration() {
  if (resolveBusy.value) return;
  showModeration.value = false;
  resolveTargetId.value = null;
  moderationError.value = null;
}

function startResolve(report: GroupReport) {
  resolveTargetId.value = report.id;
  resolveDecision.value = "warning";
  resolveDuration.value = 3600;
  resolveNote.value = "";
  moderationError.value = null;
}

function cancelResolve() {
  if (resolveBusy.value) return;
  resolveTargetId.value = null;
}

async function submitResolve(report: GroupReport) {
  if (!group.value || resolveBusy.value) return;
  resolveBusy.value = true;
  moderationError.value = null;
  try {
    const decision = resolveDecision.value;
    const duration = decision === "mute" ? resolveDuration.value : null;
    await api.resolveReport(group.value.id, report.id, decision, resolveNote.value.trim(), duration);
    resolveTargetId.value = null;
    const name = report.target.displayName;
    const label =
      decision === "mute"
        ? `已禁言 ${name} ${durationShortLabel(duration)}`
        : `已处理对 ${name} 的举报：${moderationDecisionLabel(decision)}`;
    emit("toast", label, "ok");
    await loadModeration();
    emit("refresh");
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      emit("unauthorized");
      return;
    }
    moderationError.value = normalized.message || "处理举报失败";
  } finally {
    resolveBusy.value = false;
  }
}

function clearActionError() {
  actionError.value = null;
}

function openInvite() {
  if (!group.value) return;
  clearActionError();
  if (invite.value) return;
  void generateInvite();
}

async function generateInvite() {
  if (!group.value || inviteBusy.value) return;
  inviteBusy.value = true;
  clearActionError();
  inviteCopied.value = false;
  try {
    invite.value = await api.createInvite(group.value.id);
  } catch (error) {
    fail(error, "生成邀请链接失败");
  } finally {
    inviteBusy.value = false;
  }
}

function closeInvite() {
  if (inviteBusy.value) return;
  invite.value = null;
  clearActionError();
}

async function copyInvite() {
  if (!invite.value) return;
  const ok = await copyText(invite.value.url);
  if (!ok) {
    emit("toast", "复制失败，请手动选择链接复制", "bad");
    return;
  }
  inviteCopied.value = true;
  emit("toast", "入群链接已复制", "ok");
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => {
    inviteCopied.value = false;
  }, 2000);
}

function openCreateChannel() {
  if (!group.value || !isManager.value) return;
  clearActionError();
  newChannelName.value = "";
  showChannelForm.value = true;
}

function closeChannelForm() {
  if (channelBusy.value) return;
  showChannelForm.value = false;
  clearActionError();
}

async function createChannel() {
  if (!group.value || channelBusy.value) return;
  const name = newChannelName.value.trim();
  if (!name) {
    actionError.value = "请输入频道名称";
    return;
  }
  channelBusy.value = true;
  clearActionError();
  try {
    await api.createChannel(group.value.id, name);
    newChannelName.value = "";
    showChannelForm.value = false;
    emit("toast", `频道「${name}」已创建`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "创建频道失败");
  } finally {
    channelBusy.value = false;
  }
}

async function removeMember(member: Member) {
  if (!group.value || busy.value) return;
  if (confirmRemoveId.value !== member.id) {
    armConfirm("remove", member.id);
    return;
  }
  clearConfirm();
  busy.value = true;
  clearActionError();
  try {
    await api.removeMember(group.value.id, member.id);
    memberMenuId.value = null;
    emit("toast", `已将 ${member.displayName} 移出群组并加入黑名单`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "移除成员失败");
  } finally {
    busy.value = false;
  }
}

async function toggleRole(member: Member) {
  if (!group.value || busy.value) return;
  const nextRole = member.role === "admin" ? "member" : "admin";
  busy.value = true;
  clearActionError();
  try {
    await api.setMemberRole(group.value.id, member.id, nextRole);
    emit(
      "toast",
      nextRole === "admin"
        ? `${member.displayName} 已设为管理员`
        : `${member.displayName} 已设为普通成员`,
      "ok",
    );
    emit("refresh");
  } catch (error) {
    fail(error, "调整角色失败");
  } finally {
    busy.value = false;
  }
}

async function transferOwnership(member: Member) {
  if (!group.value || busy.value) return;
  if (confirmTransferId.value !== member.id) {
    armConfirm("transfer", member.id);
    return;
  }
  clearConfirm();
  busy.value = true;
  clearActionError();
  try {
    await api.transferOwnership(group.value.id, member.id);
    memberMenuId.value = null;
    emit("toast", `已将群主转让给 ${member.displayName}，你成为管理员`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "转让群主失败");
  } finally {
    busy.value = false;
  }
}

async function muteMember(member: Member, durationSeconds: number) {
  if (!group.value || busy.value) return;
  const option = MUTE_OPTIONS.find((item) => item.duration === durationSeconds);
  busy.value = true;
  clearActionError();
  try {
    await api.muteMember(group.value.id, member.id, durationSeconds);
    memberMenuId.value = null;
    emit("toast", `已将 ${member.displayName} 禁言 ${option?.label ?? ""}`.trim(), "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "禁言成员失败");
  } finally {
    busy.value = false;
  }
}

async function unmuteMember(member: Member) {
  if (!group.value || busy.value) return;
  busy.value = true;
  clearActionError();
  try {
    await api.unmuteMember(group.value.id, member.id);
    memberMenuId.value = null;
    emit("toast", `已解除 ${member.displayName} 的禁言`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "解除禁言失败");
  } finally {
    busy.value = false;
  }
}

function requestLeave() {
  if (!group.value || isOwner.value) return;
  clearActionError();
  clearConfirm();
  confirmLeave.value = true;
}

function forwardToast(message: string, tone?: "ok" | "bad") {
  emit("toast", message, tone);
}

function openRetention() {
  if (!group.value || !isManager.value) return;
  clearActionError();
  retentionDays.value = group.value.retentionDays ?? null;
  showRetention.value = true;
}

function closeRetention() {
  if (retentionBusy.value) return;
  showRetention.value = false;
  clearActionError();
}

async function saveRetention() {
  if (!group.value || retentionBusy.value) return;
  retentionBusy.value = true;
  clearActionError();
  try {
    await api.setRetention(group.value.id, retentionDays.value);
    showRetention.value = false;
    emit("toast", `消息保留期限已设为 ${retentionDays.value ? `${retentionDays.value} 天` : "永久"}`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "保存保留期限失败");
  } finally {
    retentionBusy.value = false;
  }
}

function openGroupManage() {
  if (!group.value || !isOwner.value) return;
  clearActionError();
  dissolveChoice.value = 3600;
  dissolveArmed.value = false;
  archiveResult.value = null;
  showGroupManage.value = true;
}

function closeGroupManage() {
  if (dissolveBusy.value || archiveBusy.value) return;
  showGroupManage.value = false;
  dissolveArmed.value = false;
  clearActionError();
}

async function scheduleDissolve() {
  if (!group.value || !isOwner.value || dissolveBusy.value) return;
  clearActionError();
  if (!dissolveArmed.value) {
    dissolveArmed.value = true;
    if (dissolveArmTimer) clearTimeout(dissolveArmTimer);
    dissolveArmTimer = setTimeout(() => {
      dissolveArmed.value = false;
      dissolveArmTimer = null;
    }, 4000);
    return;
  }
  if (dissolveArmTimer) {
    clearTimeout(dissolveArmTimer);
    dissolveArmTimer = null;
  }
  dissolveArmed.value = false;
  dissolveBusy.value = true;
  const option = DISSOLVE_OPTIONS.find((item) => item.duration === dissolveChoice.value);
  try {
    await api.scheduleDissolve(group.value.id, dissolveChoice.value);
    showGroupManage.value = false;
    emit("toast", `已发起解散预告，群组将在${option?.label ?? "稍后"}解散`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "发起解散预告失败");
  } finally {
    dissolveBusy.value = false;
  }
}

async function revokeDissolve() {
  if (!group.value || !isOwner.value || dissolveBusy.value) return;
  dissolveBusy.value = true;
  clearActionError();
  try {
    await api.cancelDissolve(group.value.id);
    showGroupManage.value = false;
    emit("toast", "已撤销群组解散预告", "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "撤销解散预告失败");
  } finally {
    dissolveBusy.value = false;
  }
}

async function exportArchive() {
  if (!group.value || !isOwner.value || archiveBusy.value) return;
  archiveBusy.value = true;
  clearActionError();
  archiveResult.value = null;
  try {
    archiveResult.value = await api.exportGroupArchive(group.value.id);
    emit(
      "toast",
      `归档已保存到本机（附件 ${archiveResult.value.fileCount}/${archiveResult.value.attachmentCount}）`,
      archiveResult.value.failedAttachments.length ? "bad" : "ok",
    );
  } catch (error) {
    fail(error, "导出归档失败");
  } finally {
    archiveBusy.value = false;
  }
}

async function handleGroupIconPick(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || !group.value || !isOwner.value || iconBusy.value) return;
  clearActionError();
  iconBusy.value = true;
  try {
    let image: { contentType: string; dataBase64: string };
    try {
      image = await readImageFile(file);
    } catch (error) {
      emit("toast", error instanceof Error ? error.message : "读取图片失败", "bad");
      return;
    }
    await api.groupIconUpload(group.value.id, image.contentType, image.dataBase64);
    emit("toast", "群组图标已更新", "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "更新群组图标失败");
  } finally {
    iconBusy.value = false;
  }
}

async function removeGroupIcon() {
  if (!group.value || !isOwner.value || iconBusy.value) return;
  clearActionError();
  iconBusy.value = true;
  try {
    await api.groupIconDelete(group.value.id);
    emit("toast", "已移除群组图标", "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "移除群组图标失败");
  } finally {
    iconBusy.value = false;
  }
}

async function leaveGroup() {
  if (!group.value || busy.value || isOwner.value) return;
  busy.value = true;
  clearActionError();
  try {
    await api.leaveGroup(group.value.id);
    confirmLeave.value = false;
    emit("toast", `已退出「${group.value.name}」`, "ok");
    emit("left");
  } catch (error) {
    fail(error, "退出群组失败");
  } finally {
    busy.value = false;
  }
}

defineExpose({ openInvite, openCreateChannel, requestLeave });
</script>

<template>
  <section class="dc-main">
    <div v-if="loading && !detail" class="dc-stage">
      <span class="spinner" aria-hidden="true"></span>
      <p>正在加载群组…</p>
    </div>

    <div v-else-if="!detail || !group" class="dc-stage">
      <div class="dc-stage-mark" aria-hidden="true">
        <Icon name="hash" :size="34" />
      </div>
      <h2>还没有选中群组</h2>
      <p>从左侧选择一个群组，或新建 / 加入一个群组开始。</p>
      <div class="dc-stage-actions">
        <button class="btn primary" type="button" @click="emit('openCreate')">新建群组</button>
        <button class="btn ghost" type="button" @click="emit('openJoin')">加入群组</button>
      </div>
    </div>

    <template v-else>
      <header class="dc-chat-head">
        <button
          class="dc-icon-btn dc-mobile-back"
          type="button"
          aria-label="返回频道列表"
          title="返回频道列表"
          @click="emit('back')"
        >
          <Icon name="arrow-left" :size="20" />
        </button>
        <Icon name="hash" :size="22" class="dc-head-hash" />
        <div class="dc-head-text">
          <h1>{{ selectedChannel?.name ?? group.name }}</h1>
          <span>
            {{ visibilityLabel(group.visibility) }}群组 · {{ group.memberCount }} 位成员
            · 消息保留 {{ retentionLabel }}
            <em class="dc-head-role" :class="group.role">{{ roleLabel(group.role) }}</em>
          </span>
        </div>
        <div class="dc-head-actions">
          <button
            v-if="isOwner"
            class="dc-head-btn"
            type="button"
            title="群组管理与归档"
            @click="openGroupManage"
          >
            <Icon name="settings" :size="16" />
            <span>群组</span>
          </button>
          <button
            v-if="isManager"
            class="dc-head-btn"
            type="button"
            title="举报与处理记录"
            @click="openModeration"
          >
            <Icon name="shield" :size="16" />
            <span>处理记录</span>
          </button>
          <button
            v-if="isManager"
            class="dc-head-btn"
            type="button"
            title="消息保留期限"
            @click="openRetention"
          >
            <Icon name="settings" :size="16" />
            <span>保留</span>
          </button>
          <button
            class="dc-head-btn"
            type="button"
            :title="group.dissolveAt ? '群组即将解散，无法邀请新成员' : '邀请好友'"
            :disabled="!!group.dissolveAt"
            @click="openInvite"
          >
            <Icon name="user-plus" :size="16" />
            <span>邀请</span>
          </button>
          <button
            class="dc-head-btn dc-members-toggle"
            type="button"
            aria-label="群组成员"
            title="群组成员"
            :aria-expanded="mobileMembersOpen"
            @click="mobileMembersOpen = !mobileMembersOpen"
          >
            <Icon name="users" :size="16" />
            <span>成员 {{ detail.members.length }}</span>
          </button>
        </div>
      </header>

      <section v-if="group.dissolveAt" class="dc-dissolve-banner" role="status">
        <Icon name="clock" :size="18" />
        <div class="dc-dissolve-text">
          <strong>群组即将解散</strong>
          <p>
            将于 {{ formatDateTime(group.dissolveAt ?? 0) }} 永久解散（剩余
            {{ dissolveRemainingLabel }}）。预告期间成员可以随时退出群组；到期后群组、文字消息、文件与频道结构会被永久删除。
          </p>
          <p v-if="isOwner && group.dissolveRevoked" class="dc-dissolve-locked">
            解散预告已撤销过一次，无法再次撤销。
          </p>
        </div>
        <button
          v-if="isOwner && group.canRevokeDissolve"
          class="btn ghost sm"
          type="button"
          :disabled="dissolveBusy"
          @click="revokeDissolve"
        >
          {{ dissolveBusy ? "撤销中…" : "撤销预告" }}
        </button>
      </section>

      <p
        v-if="actionError && !showChannelForm && !invite && !inviteBusy && !confirmLeave && !showRetention && !showGroupManage"
        class="form-error dc-banner"
        role="alert"
      >
        {{ actionError }}
      </p>

      <div class="dc-body">
        <div class="dc-chat-col">
          <ChatPanel
            v-if="selectedChannel"
            :channel-id="selectedChannel.id"
            :channel-name="selectedChannel.name"
            :group="group"
            :user="user"
            :members="detail.members"
            @toast="forwardToast"
            @unauthorized="emit('unauthorized')"
            @report="openReportDialog"
          >
            <template #top>
            <section class="dc-welcome">
              <div class="dc-welcome-mark" aria-hidden="true">
                <Icon name="hash" :size="32" />
              </div>
              <div>
                <h2>欢迎来到 #{{ selectedChannel?.name ?? "频道" }}</h2>
                <p>{{ group.description || "这是频道的开始。叫上群友，随时开黑或语音聊天。" }}</p>
                <p class="dc-welcome-meta">
                  {{ group.memberCount }} 位成员 · {{ detail.channels.length }} 个频道 · 创建于
                  {{ formatDate(group.createdAt) }} · {{ visibilityLabel(group.visibility) }}群组
                </p>
              </div>
            </section>

            <section v-if="isVoiceActive && selectedChannel" class="dc-voice-stage">
              <div class="dc-stage-head">
                <div class="dc-stage-title">
                  <span class="dc-live-dot" :class="voiceStatus" aria-hidden="true"></span>
                  <div>
                    <strong>{{ voiceStageTitle }}</strong>
                    <span># {{ voiceChannelName ?? selectedChannel.name }}</span>
                  </div>
                </div>
                <div class="dc-stage-actions">
                  <button
                    class="dc-stage-btn"
                    :class="{ off: voiceMuted }"
                    type="button"
                    @click="emit('toggleMute')"
                  >
                    <Icon :name="voiceMuted ? 'mic-off' : 'mic'" :size="16" />
                    <span>{{ voiceMuted ? "取消静音" : "静音" }}</span>
                  </button>
                  <button
                    class="dc-stage-btn danger"
                    type="button"
                    @click="emit('leaveVoice')"
                  >
                    <Icon name="phone-off" :size="16" />
                    <span>离开语音</span>
                  </button>
                </div>
              </div>

              <p v-if="voiceError" class="dc-voice-msg err" role="alert">{{ voiceError }}</p>
              <p v-else-if="voiceNotice" class="dc-voice-msg">{{ voiceNotice }}</p>

              <ul v-if="voiceParticipants.length" class="dc-stage-grid">
                <li
                  v-for="participant in voiceParticipants"
                  :key="participant.uid"
                  class="dc-stage-tile"
                  :class="{ speaking: participant.speaking }"
                >
                  <span class="dc-stage-avatar" :class="{ speaking: participant.speaking }">
                    {{ initialOf(participant.label) }}
                    <span
                      v-if="participant.isSelf && voiceMuted"
                      class="dc-stage-mute"
                      aria-label="已静音"
                    >
                      <Icon name="mic-off" :size="12" />
                    </span>
                  </span>
                  <div class="dc-stage-meta">
                    <strong>{{ participant.label }}</strong>
                    <span v-if="participant.isSelf">我</span>
                    <span v-else-if="participant.speaking" class="talking">正在说话</span>
                  </div>
                  <span v-if="participant.speaking" class="dc-vol" aria-hidden="true">
                    <i :style="{ width: `${Math.min(100, Math.max(0, participant.volume))}%` }"></i>
                  </span>
                </li>
              </ul>
              <p
                v-else-if="voiceStatus === 'connecting'"
                class="dc-stage-hint"
              >
                正在连接语音频道…
              </p>
              <p v-else class="dc-stage-hint">频道里暂时只有你，等待群友加入。</p>
            </section>

            <section v-else-if="selectedChannel" class="dc-voice-cta">
              <div class="dc-cta-icon" aria-hidden="true">
                <Icon name="phone" :size="22" />
              </div>
              <div class="dc-cta-text">
                <strong>在 #{{ selectedChannel.name }} 中语音</strong>
                <p>加入后即可与群组成员开黑、聊天。麦克风只在你加入语音后启用。</p>
              </div>
              <button
                class="dc-btn-primary"
                type="button"
                :disabled="voiceJoiningChannelId !== null || selfMuted"
                :title="selfMuted ? '你已被禁言，暂时无法加入语音' : undefined"
                @click="emit('joinVoice', group.id, selectedChannel.id, selectedChannel.name)"
              >
                <span v-if="isVoiceJoining" class="spinner sm" aria-hidden="true"></span>
                {{ isVoiceJoining ? "正在连接…" : selfMuted ? "禁言中" : "加入语音" }}
              </button>
            </section>

            <details v-if="eventViews.length" class="dc-events-fold">
              <summary>群组动态 <span>{{ eventViews.length }}</span></summary>
              <section class="dc-events">
                <ol>
                  <li v-for="event in eventViews" :key="event.id">
                    <span class="dc-event-dot" aria-hidden="true"></span>
                    <p>{{ event.text }}</p>
                    <time>{{ formatDateTime(event.time) }}</time>
                  </li>
                </ol>
              </section>
            </details>
            </template>
          </ChatPanel>
          <div v-else class="dc-stage">
            <p>该群组还没有频道，请先创建一个频道。</p>
          </div>
        </div>

        <div
          v-if="mobileMembersOpen"
          class="dc-members-scrim"
          aria-hidden="true"
          @click="mobileMembersOpen = false"
        ></div>
        <aside class="dc-members" :class="{ open: mobileMembersOpen }" aria-label="群组成员">
          <div class="dc-members-head">
            <strong>成员</strong>
            <span>{{ detail.members.length }}</span>
            <button
              class="dc-icon-btn dc-members-close"
              type="button"
              aria-label="关闭成员列表"
              @click="mobileMembersOpen = false"
            >
              <Icon name="x" :size="16" />
            </button>
          </div>
          <div class="dc-members-scroll" @click="memberMenuId = null">
            <section v-for="section in memberSections" :key="section.key" class="dc-role-group">
              <h4>
                {{ section.title }}
                <span>{{ section.list.length }}</span>
              </h4>
              <p v-if="section.list.length === 0" class="dc-empty-line">暂无{{ section.title }}</p>
              <ul v-else>
                <li
                  v-for="member in section.list"
                  :key="member.id"
                  class="dc-member"
                  :class="{ self: member.id === user.id }"
                >
                  <button
                    class="dc-member-row"
                    type="button"
                    :disabled="!canOpenMenu(member)"
                    :title="canOpenMenu(member) ? '成员操作' : undefined"
                    @click.stop="toggleMemberMenu(member)"
                  >
                    <UserAvatar :user="member" size="md" :variant="member.role" />
                    <span class="dc-member-main">
                      <strong>
                        {{ member.displayName }}
                        <em v-if="member.id === user.id">我</em>
                      </strong>
                      <span class="dc-member-status">
                        <i class="dc-presence-dot" :class="presenceDot(member.status)"></i>
                        {{ presenceLabel(member.status) }} · @{{ member.username }}
                        <em v-if="member.inVoice" class="dc-fs-voice-tag">语音中</em>
                      </span>
                      <em
                        v-if="isMuted(member)"
                        class="dc-mute-tag"
                        :title="`禁言中 · 剩余 ${muteRemaining(member.mutedUntil)}`"
                      >禁言中 · {{ muteRemaining(member.mutedUntil) }}</em>
                    </span>
                    <span v-if="canOpenMenu(member)" class="dc-member-more" aria-hidden="true">
                      <Icon name="more" :size="16" />
                    </span>
                  </button>

                  <div
                    v-if="memberMenuId === member.id"
                    class="dc-member-menu"
                    role="menu"
                    @click.stop
                  >
                    <button
                      v-if="member.id !== user.id"
                      class="dc-menu-item"
                      type="button"
                      role="menuitem"
                      @click="emit('openDm', member.id); memberMenuId = null"
                    >
                      <span>发消息</span>
                    </button>
                    <button
                      v-if="member.id !== user.id"
                      class="dc-menu-item"
                      type="button"
                      role="menuitem"
                      @click="openReportDialog(member.id); memberMenuId = null"
                    >
                      <span>举报</span>
                    </button>
                    <button
                      v-if="isManager && member.id !== user.id"
                      class="dc-menu-item"
                      type="button"
                      role="menuitem"
                      @click="openNoteDialog(member)"
                    >
                      <span>添加处理备注</span>
                    </button>
                    <button
                      v-if="canChangeRole(member)"
                      class="dc-menu-item"
                      type="button"
                      role="menuitem"
                      :disabled="busy"
                      @click="toggleRole(member); memberMenuId = null"
                    >
                      <span>{{ member.role === "admin" ? "设为成员" : "设为管理员" }}</span>
                    </button>
                    <button
                      v-if="canTransfer(member)"
                      class="dc-menu-item"
                      type="button"
                      role="menuitem"
                      :disabled="busy"
                      @click="transferOwnership(member)"
                    >
                      <span>{{
                        confirmTransferId === member.id ? "再次点击确认转让" : "转让群主"
                      }}</span>
                    </button>
                    <template v-if="canManageMember(member)">
                      <div class="dc-menu-sep"></div>
                      <p v-if="isMuted(member)" class="dc-menu-label">
                        禁言中 · 剩余 {{ muteRemaining(member.mutedUntil) }}
                      </p>
                      <p v-else class="dc-menu-label">禁言</p>
                      <button
                        v-if="isMuted(member)"
                        class="dc-menu-item"
                        type="button"
                        role="menuitem"
                        :disabled="busy"
                        @click="unmuteMember(member)"
                      >
                        <span>解除禁言</span>
                      </button>
                      <template v-else>
                        <button
                          v-for="option in MUTE_OPTIONS"
                          :key="option.duration"
                          class="dc-menu-item"
                          type="button"
                          role="menuitem"
                          :disabled="busy"
                          @click="muteMember(member, option.duration)"
                        >
                          <span>禁言 {{ option.label }}</span>
                        </button>
                      </template>
                    </template>
                    <button
                      v-if="canManageMember(member)"
                      class="dc-menu-item danger"
                      type="button"
                      role="menuitem"
                      :disabled="busy"
                      @click="removeMember(member)"
                    >
                      <span>{{ confirmRemoveId === member.id ? "再次点击确认移出" : "移出群组" }}</span>
                    </button>
                  </div>
                </li>
              </ul>
            </section>
            <p class="dc-members-hint">
              被移出的成员会进入黑名单：期间看不到该群组，也不能通过链接或公开搜索重新加入。
            </p>
          </div>
        </aside>
      </div>
    </template>

    <Modal
      v-if="(invite || inviteBusy) && group"
      title="邀请好友"
      subtitle="生成一次性入群链接，首次使用即自动入群并失效。"
      @close="closeInvite"
    >
      <div v-if="inviteBusy && !invite" class="dc-modal-loading">
        <span class="spinner" aria-hidden="true"></span>
        <p>正在生成邀请链接…</p>
      </div>
      <div v-else-if="invite" class="dc-invite">
        <div class="dc-invite-link">
          <code>{{ invite.url }}</code>
        </div>
        <button class="btn primary dc-invite-copy" type="button" @click="copyInvite">
          <Icon :name="inviteCopied ? 'check' : 'copy'" :size="16" />
          <span>{{ inviteCopied ? "已复制" : "复制链接" }}</span>
        </button>
        <p class="hint">所有群组成员都可以生成邀请链接。朋友在「加入群组」中粘贴即可。</p>
      </div>
      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="inviteBusy" @click="closeInvite">
          关闭
        </button>
      </template>
    </Modal>

    <Modal
      v-if="showChannelForm && isManager"
      title="新建频道"
      subtitle="每个频道同时具备文字与语音能力。"
      @close="closeChannelForm"
    >
      <form id="dc-channel-form" class="dialog-form" @submit.prevent="createChannel">
        <label class="field">
          <span>频道名称</span>
          <input
            v-model="newChannelName"
            type="text"
            maxlength="32"
            placeholder="例如：开黑 / 观赛 / 日常"
            :disabled="channelBusy"
            autofocus
          />
        </label>
        <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      </form>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="channelBusy" @click="closeChannelForm">
          取消
        </button>
        <button class="btn primary" type="submit" form="dc-channel-form" :disabled="channelBusy">
          {{ channelBusy ? "创建中…" : "创建频道" }}
        </button>
      </template>
    </Modal>

    <Modal
      v-if="confirmLeave && group"
      title="退出群组"
      :subtitle="`确定要退出「${group.name}」吗？`"
      @close="confirmLeave = false"
    >
      <p class="dc-modal-text">
        退出后将不再看到该群组；如果你正在该群组语音中，也会同时断开连接。重新加入需要新的邀请链接或通过公开搜索。
      </p>
      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="busy" @click="confirmLeave = false">
          取消
        </button>
        <button class="btn danger" type="button" :disabled="busy || isOwner" @click="leaveGroup">
          {{ busy ? "退出中…" : "确认退出" }}
        </button>
      </template>
    </Modal>

    <Modal
      v-if="showRetention && group && isManager"
      title="消息保留期限"
      subtitle="到期后自动清理该群组的历史消息正文、搜索索引与附件，引用中会显示「消息已过期」。"
      @close="closeRetention"
    >
      <div class="retention-options">
        <button
          type="button"
          class="retention-option"
          :class="{ active: retentionDays === 30 }"
          :disabled="retentionBusy"
          @click="retentionDays = 30"
        >
          <strong>30 天</strong>
          <span>保留最近 30 天的消息与附件</span>
        </button>
        <button
          type="button"
          class="retention-option"
          :class="{ active: retentionDays === 90 }"
          :disabled="retentionBusy"
          @click="retentionDays = 90"
        >
          <strong>90 天</strong>
          <span>保留最近 90 天的消息与附件</span>
        </button>
        <button
          type="button"
          class="retention-option"
          :class="{ active: retentionDays === null }"
          :disabled="retentionBusy"
          @click="retentionDays = null"
        >
          <strong>永久</strong>
          <span>不自动清理历史消息</span>
        </button>
      </div>
      <p class="hint">
        保存后会立即清理已经超过新期限的历史消息，且无法恢复；其他成员下次打开频道时生效。
      </p>
      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="retentionBusy" @click="closeRetention">
          取消
        </button>
        <button class="btn primary" type="button" :disabled="retentionBusy" @click="saveRetention">
          {{ retentionBusy ? "保存中…" : "保存" }}
        </button>
      </template>
    </Modal>

    <Modal
      v-if="showGroupManage && group && isOwner"
      title="群组管理"
      subtitle="仅群主可用。解散预告只能撤销一次；归档只保存到当前设备。"
      wide
      @close="closeGroupManage"
    >
      <div class="dc-group-manage">
        <section class="dc-manage-section">
          <h3>群组图标</h3>
          <div class="dc-icon-editor">
            <GroupIcon :group="group" />
            <div class="dc-icon-editor-main">
              <p class="dc-manage-note">
                图标会显示在左侧群组栏，支持 PNG、JPEG 或 WebP，大小不超过 2 MB。
              </p>
              <div class="dc-icon-editor-actions">
                <button
                  class="btn primary"
                  type="button"
                  :disabled="iconBusy"
                  @click="iconInput?.click()"
                >
                  {{ iconBusy ? "处理中…" : group.iconUpdatedAt ? "更换图标" : "上传图标" }}
                </button>
                <button
                  v-if="group.iconUpdatedAt"
                  class="btn ghost"
                  type="button"
                  :disabled="iconBusy"
                  @click="removeGroupIcon"
                >
                  移除图标
                </button>
                <input
                  ref="iconInput"
                  class="dc-file-input"
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  @change="handleGroupIconPick"
                />
              </div>
            </div>
          </div>
        </section>

        <section class="dc-manage-section">
          <h3>解散群组</h3>
          <template v-if="group.dissolveAt">
            <p class="dc-manage-note">
              已发起解散预告：<strong>{{ formatDateTime(group.dissolveAt ?? 0) }}</strong>
              （剩余 {{ dissolveRemainingLabel }}）。
            </p>
            <p class="hint">
              解散预告只能撤销一次。{{
                group.dissolveRevoked
                  ? "你已使用过撤销机会，当前预告无法撤销。"
                  : "撤销后群组将恢复正常。"
              }}预告期间成员可以随时退出群组；到期后群组、文字消息、文件与频道结构会被永久删除。
            </p>
            <button
              v-if="group.canRevokeDissolve"
              class="btn ghost"
              type="button"
              :disabled="dissolveBusy"
              @click="revokeDissolve"
            >
              {{ dissolveBusy ? "撤销中…" : "撤销解散预告" }}
            </button>
          </template>
          <template v-else>
            <p class="dc-manage-note">
              发起后群组会立即向所有成员显示解散预告，倒计时结束后永久删除群组、文字消息、文件与频道结构，无法恢复。
            </p>
            <div class="retention-options">
              <button
                v-for="option in DISSOLVE_OPTIONS"
                :key="option.duration"
                type="button"
                class="retention-option"
                :class="{ active: dissolveChoice === option.duration }"
                :disabled="dissolveBusy"
                @click="dissolveChoice = option.duration; dissolveArmed = false"
              >
                <strong>{{ option.label }}</strong>
                <span>{{ option.hint }}</span>
              </button>
            </div>
            <p class="hint">
              预告发出后成员可随时退出群组，且只能撤销一次。建议先导出完整归档，再发起解散预告。
            </p>
            <p v-if="group.dissolveRevoked" class="hint dc-dissolve-warning" role="alert">
              该群组已使用过唯一一次撤销机会。再次发起预告后无法撤销，到期将永久解散。
            </p>
            <button
              class="btn danger"
              type="button"
              :disabled="dissolveBusy"
              @click="scheduleDissolve"
            >
              {{
                dissolveBusy
                  ? "提交中…"
                  : dissolveArmed
                    ? "再次点击确认发起解散预告"
                    : "发起解散预告"
              }}
            </button>
          </template>
        </section>

        <section class="dc-manage-section">
          <h3>本机归档导出</h3>
          <p class="dc-manage-note">
            导出当前群组的完整文字消息、附件文件、频道结构、成员列表、角色与处理记录、语音频道历史状态，并写入一份可读的 JSON 清单。
          </p>
          <p class="hint">
            归档只在当前设备生成，服务端不留存归档文件；群组删除后客户端本地缓存与消息会被清空，请先妥善保存导出的归档。
          </p>
          <button
            class="btn primary"
            type="button"
            :disabled="archiveBusy"
            @click="exportArchive"
          >
            {{ archiveBusy ? "正在导出归档…" : "导出完整归档到本机" }}
          </button>
          <div v-if="archiveResult" class="dc-archive-result">
            <strong>已保存到本机</strong>
            <code>{{ archiveResult.path }}</code>
            <p>
              附件：成功 {{ archiveResult.fileCount }} / {{ archiveResult.attachmentCount }} 个 · 清单
              lume-group-archive.json
            </p>
            <p v-if="archiveResult.failedAttachments.length" class="form-error" role="alert">
              以下附件导出失败：{{ archiveResult.failedAttachments.join("、") }}
            </p>
          </div>
        </section>
      </div>
      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <button
          class="btn ghost"
          type="button"
          :disabled="dissolveBusy || archiveBusy"
          @click="closeGroupManage"
        >
          关闭
        </button>
      </template>
    </Modal>

    <Modal
      v-if="reportTarget && group"
      title="举报成员"
      subtitle="举报只提交给本群组群主与管理员，形成组内处理记录。"
      @close="closeReportDialog"
    >
      <div class="dc-report-target">
        <UserAvatar
          :user="{
            id: reportTarget.userId,
            displayName: reportTarget.displayName,
            username: reportTarget.username,
          }"
          size="md"
        />
        <div>
          <strong>{{ reportTarget.displayName }}</strong>
          <span v-if="reportTarget.username">@{{ reportTarget.username }}</span>
        </div>
      </div>
      <p v-if="reportMessageId" class="dc-report-context">
        <Icon name="flag" :size="14" />
        <span>已附带被举报的消息作为处理上下文</span>
      </p>
      <div class="dc-report-cats" role="group" aria-label="举报分类">
        <button
          v-for="item in REPORT_CATEGORIES"
          :key="item.value"
          type="button"
          class="dc-chip"
          :class="{ active: reportCategory === item.value }"
          :disabled="reportBusy"
          @click="reportCategory = item.value"
        >
          {{ item.label }}
        </button>
      </div>
      <label class="field">
        <span>补充说明（可选）</span>
        <textarea
          v-model="reportDetail"
          rows="3"
          maxlength="500"
          placeholder="描述发生了什么，方便群主与管理员判断…"
          :disabled="reportBusy"
        ></textarea>
      </label>
      <p class="hint">
        被举报者看不到举报人与举报说明；举报记录保留至问题被处理、被举报成员被移除或群组解散。
      </p>
      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="reportBusy" @click="closeReportDialog">
          取消
        </button>
        <button class="btn primary" type="button" :disabled="reportBusy" @click="submitReport">
          {{ reportBusy ? "提交中…" : "提交举报" }}
        </button>
      </template>
    </Modal>

    <Modal
      v-if="showNote && noteTarget && group && isManager"
      title="添加处理备注"
      :subtitle="`为 ${noteTarget.displayName} 添加一条仅群主与管理员可见的处理备注。`"
      @close="closeNoteDialog"
    >
      <label class="field">
        <span>处理备注</span>
        <textarea
          v-model="noteText"
          rows="3"
          maxlength="500"
          placeholder="记录你对该成员的处理情况或观察…"
          :disabled="noteBusy"
          autofocus
        ></textarea>
      </label>
      <p class="hint">处理备注会写入本群组的处理日志，并保留至群组解散。</p>
      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="noteBusy" @click="closeNoteDialog">
          取消
        </button>
        <button class="btn primary" type="button" :disabled="noteBusy" @click="submitNote">
          {{ noteBusy ? "保存中…" : "保存备注" }}
        </button>
      </template>
    </Modal>

    <Modal
      v-if="showModeration && group && isManager"
      title="处理记录"
      subtitle="仅群主与管理员可见。举报、处理决定与处理备注都会保留在本群组记录中。"
      wide
      @close="closeModeration"
    >
      <div class="dc-moderation">
        <div v-if="moderationLoading && !moderation" class="dc-modal-loading">
          <span class="spinner" aria-hidden="true"></span>
          <p>正在加载处理记录…</p>
        </div>
        <template v-else>
          <p v-if="moderationError" class="form-error" role="alert">{{ moderationError }}</p>
          <div class="dc-mod-toolbar">
            <span>共 {{ moderation?.reports.length ?? 0 }} 条举报 · {{ moderation?.log.length ?? 0 }} 条日志</span>
            <button
              class="btn ghost sm"
              type="button"
              :disabled="moderationLoading"
              @click="loadModeration"
            >
              {{ moderationLoading ? "刷新中…" : "刷新" }}
            </button>
          </div>

          <section class="dc-mod-section">
            <h3>待处理举报 <span>{{ openReports.length }}</span></h3>
            <p v-if="openReports.length === 0" class="dc-empty-line">暂无待处理举报</p>
            <article v-for="report in openReports" :key="report.id" class="dc-report-card">
              <header>
                <span class="dc-report-cat">{{ reportCategoryLabel(report.category) }}</span>
                <strong>{{ report.target.displayName }}</strong>
                <span class="dc-report-handle">@{{ report.target.username }}</span>
                <em class="dc-report-status open">待处理</em>
              </header>
              <p v-if="report.detail" class="dc-report-detail">{{ report.detail }}</p>
              <blockquote v-if="report.message" class="dc-report-message">
                <span>{{ report.message.content || "（消息内容已过期或为空）" }}</span>
                <time v-if="report.message.createdAt">
                  {{ formatDateTime(report.message.createdAt) }}
                </time>
              </blockquote>
              <p class="dc-report-meta">
                举报人：{{ report.reporter.displayName }} · {{ formatDateTime(report.createdAt) }}
              </p>

              <div v-if="resolveTargetId === report.id" class="dc-resolve-form">
                <div class="dc-report-cats" role="group" aria-label="处理决定">
                  <button
                    v-for="item in DECISION_OPTIONS"
                    :key="item.value"
                    type="button"
                    class="dc-chip"
                    :class="{ active: resolveDecision === item.value }"
                    :disabled="resolveBusy"
                    @click="resolveDecision = item.value"
                  >
                    {{ item.label }}
                  </button>
                </div>
                <div v-if="resolveDecision === 'mute'" class="dc-report-cats" role="group" aria-label="禁言时长">
                  <button
                    v-for="option in MUTE_OPTIONS"
                    :key="option.duration"
                    type="button"
                    class="dc-chip"
                    :class="{ active: resolveDuration === option.duration }"
                    :disabled="resolveBusy"
                    @click="resolveDuration = option.duration"
                  >
                    禁言 {{ option.label }}
                  </button>
                </div>
                <label class="field">
                  <span>处理说明（可选）</span>
                  <textarea
                    v-model="resolveNote"
                    rows="2"
                    maxlength="500"
                    placeholder="说明处理依据，会展示在处理记录中…"
                    :disabled="resolveBusy"
                  ></textarea>
                </label>
                <div class="dc-resolve-actions">
                  <button class="btn ghost sm" type="button" :disabled="resolveBusy" @click="cancelResolve">
                    取消
                  </button>
                  <button
                    class="btn primary sm"
                    type="button"
                    :disabled="resolveBusy"
                    @click="submitResolve(report)"
                  >
                    {{ resolveBusy ? "处理中…" : "提交处理" }}
                  </button>
                </div>
              </div>
              <button
                v-else
                class="btn ghost sm dc-report-resolve-btn"
                type="button"
                @click="startResolve(report)"
              >
                处理这条举报
              </button>
            </article>
          </section>

          <section v-if="resolvedReports.length" class="dc-mod-section">
            <h3>已处理举报 <span>{{ resolvedReports.length }}</span></h3>
            <article
              v-for="report in resolvedReports"
              :key="report.id"
              class="dc-report-card resolved"
            >
              <header>
                <span class="dc-report-cat">{{ reportCategoryLabel(report.category) }}</span>
                <strong>{{ report.target.displayName }}</strong>
                <em class="dc-report-status resolved">
                  {{ moderationDecisionLabel(report.decision) }}
                </em>
              </header>
              <p v-if="report.detail" class="dc-report-detail">{{ report.detail }}</p>
              <blockquote v-if="report.message" class="dc-report-message">
                <span>{{ report.message.content || "（消息内容已过期或为空）" }}</span>
              </blockquote>
              <p v-if="report.decisionNote" class="dc-report-decision">
                处理说明：{{ report.decisionNote }}
              </p>
              <p class="dc-report-meta">
                举报人：{{ report.reporter.displayName }}
                <template v-if="report.resolvedAt">
                  · 处理于 {{ formatDateTime(report.resolvedAt) }}
                </template>
              </p>
            </article>
          </section>

          <section class="dc-mod-section">
            <h3>处理日志 <span>{{ moderation?.log.length ?? 0 }}</span></h3>
            <p v-if="!moderation?.log.length" class="dc-empty-line">暂无处理记录</p>
            <ul v-else class="dc-mod-log">
              <li v-for="entry in moderation?.log ?? []" :key="entry.id">
                <div class="dc-mod-log-head">
                  <strong>{{ moderationActionLabel(entry.action) }}</strong>
                  <span>
                    {{ entry.actor.displayName }}
                    <template v-if="entry.target"> → {{ entry.target.displayName }}</template>
                    <template v-if="entry.durationSeconds">
                      · {{ durationShortLabel(entry.durationSeconds) }}
                    </template>
                  </span>
                  <time>{{ formatDateTime(entry.createdAt) }}</time>
                </div>
                <p v-if="entry.note">{{ entry.note }}</p>
              </li>
            </ul>
          </section>
        </template>
      </div>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="resolveBusy" @click="closeModeration">
          关闭
        </button>
      </template>
    </Modal>
  </section>
</template>
