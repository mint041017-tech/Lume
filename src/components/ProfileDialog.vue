<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  api,
  copyText,
  normalizeError,
  presenceDot,
  presenceLabel,
  type AuthSettings,
  type FriendRequestPolicy,
  type FriendsResponse,
  type MeResponse,
  type OwnedGroup,
  type User,
  type UserProfile,
} from "../lib/api";
import Icon from "./Icon.vue";
import UserAvatar from "./UserAvatar.vue";
import { readImageFile } from "../lib/avatarCache";
import { registerBackDismiss } from "../lib/backGuard";

const props = defineProps<{
  targetId: string | null;
  isSelf: boolean;
  currentUser: User;
  friends: FriendsResponse | null;
  settings: AuthSettings | null;
}>();

const emit = defineEmits<{
  close: [];
  changed: [];
  userUpdated: [me: MeResponse];
  openDm: [peerId: string];
  toast: [message: string, tone?: "ok" | "bad"];
  unauthorized: [];
  accountDeleted: [];
  clearLocal: [logout: boolean];
  openAdmin: [];
}>();

const profile = ref<UserProfile | null>(null);
const selfMe = ref<MeResponse | null>(null);
const loading = ref(false);
const saving = ref(false);
const errorText = ref<string | null>(null);
const confirmRemove = ref(false);
const confirmReject = ref(false);
const deleteOpen = ref(false);
const deletePassword = ref("");
const deleteError = ref<string | null>(null);
const deleteOwnedGroups = ref<OwnedGroup[]>([]);
const deleting = ref(false);
const avatarBusy = ref(false);
const avatarInput = ref<HTMLInputElement | null>(null);
const clearLocalOpen = ref(false);
const clearLocalLogout = ref(false);
const clearLocalConfirming = ref(false);

const displayName = ref("");
const bio = ref("");
const allowStrangerDm = ref(true);
const friendRequestPolicy = ref<FriendRequestPolicy>("1d");

const remark = ref("");
const groupId = ref("");

const relation = computed(() => profile.value?.relation ?? "none");
const incomingRequest = computed(() =>
  props.friends?.incoming.find((request) => request.profile.id === profile.value?.id),
);
const outgoingRequest = computed(() =>
  props.friends?.outgoing.find((request) => request.profile.id === profile.value?.id),
);
const peerName = computed(() => profile.value?.displayName ?? "");
const policyLabels: Record<FriendRequestPolicy, string> = {
  "1d": "拒绝后 1 天内不可再次申请",
  "7d": "拒绝后 7 天内不可再次申请",
  never: "拒绝后不再接收该用户申请",
};

function relationLabel(value: string): string {
  switch (value) {
    case "friend":
      return "好友";
    case "incoming":
      return "对方已发来申请";
    case "outgoing":
      return "已发送申请";
    case "rejected":
      return "对方曾拒绝你的申请";
    case "self":
      return "你自己";
    default:
      return "还不是好友";
  }
}

async function handleError(error: unknown) {
  const normalized = normalizeError(error);
  if (normalized.code === "unauthorized") {
    emit("unauthorized");
    return;
  }
  errorText.value = normalized.message;
  emit("toast", normalized.message, "bad");
}

async function load() {
  loading.value = true;
  errorText.value = null;
  confirmRemove.value = false;
  confirmReject.value = false;
  deleteOpen.value = false;
  deletePassword.value = "";
  deleteError.value = null;
  deleteOwnedGroups.value = [];
  try {
    if (props.isSelf) {
      const [me, own] = await Promise.all([
        api.authProfile(),
        api.userProfile(props.currentUser.id),
      ]);
      selfMe.value = me;
      profile.value = own;
      displayName.value = me.user.displayName;
      bio.value = me.user.bio ?? "";
      allowStrangerDm.value = me.settings.allowStrangerDm;
      friendRequestPolicy.value = me.settings.friendRequestPolicy;
    } else if (props.targetId) {
      const result = await api.userProfile(props.targetId);
      profile.value = result;
      remark.value = result.remark ?? "";
      groupId.value = result.groupId ?? "";
    }
  } catch (error) {
    await handleError(error);
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.targetId, props.isSelf] as const,
  () => {
    if (props.isSelf || props.targetId) void load();
  },
  { immediate: true },
);

async function copyUsername() {
  if (!profile.value) return;
  const ok = await copyText(profile.value.username);
  emit("toast", ok ? "已复制账号" : "复制失败", ok ? "ok" : "bad");
}

async function handleAvatarPick(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || !props.isSelf || avatarBusy.value) return;
  avatarBusy.value = true;
  try {
    let image: { contentType: string; dataBase64: string };
    try {
      image = await readImageFile(file);
    } catch (error) {
      emit("toast", error instanceof Error ? error.message : "读取图片失败", "bad");
      return;
    }
    const me = await api.avatarUpload(image.contentType, image.dataBase64);
    selfMe.value = me;
    emit("userUpdated", me);
    emit("toast", "头像已更新", "ok");
    await load();
  } catch (error) {
    await handleError(error);
  } finally {
    avatarBusy.value = false;
  }
}

async function removeAvatar() {
  if (!props.isSelf || avatarBusy.value) return;
  avatarBusy.value = true;
  try {
    const me = await api.avatarDelete();
    selfMe.value = me;
    emit("userUpdated", me);
    emit("toast", "已移除头像", "ok");
    await load();
  } catch (error) {
    await handleError(error);
  } finally {
    avatarBusy.value = false;
  }
}

async function addFriend() {
  if (!profile.value) return;
  saving.value = true;
  try {
    await api.createFriendRequest(profile.value.id);
    emit("toast", `已向 ${peerName.value} 发送好友申请`, "ok");
    emit("changed");
    await load();
  } catch (error) {
    await handleError(error);
  } finally {
    saving.value = false;
  }
}

async function respondIncoming(accept: boolean) {
  const request = incomingRequest.value;
  if (!request) return;
  saving.value = true;
  try {
    if (accept) await api.acceptFriendRequest(request.id);
    else await api.rejectFriendRequest(request.id);
    emit("toast", accept ? "已接受好友申请" : "已拒绝好友申请", "ok");
    emit("changed");
    await load();
  } catch (error) {
    await handleError(error);
  } finally {
    saving.value = false;
  }
}

async function cancelOutgoing() {
  const request = outgoingRequest.value;
  if (!request) return;
  saving.value = true;
  try {
    await api.cancelFriendRequest(request.id);
    emit("toast", "已撤销好友申请", "ok");
    emit("changed");
    await load();
  } catch (error) {
    await handleError(error);
  } finally {
    saving.value = false;
  }
}

function startDm() {
  if (!profile.value) return;
  emit("openDm", profile.value.id);
  emit("close");
}

async function saveFriend() {
  if (!profile.value) return;
  const nextRemark = remark.value.trim();
  const currentRemark = (profile.value.remark ?? "").trim();
  const nextGroup = groupId.value;
  const currentGroup = profile.value.groupId ?? "";
  if (nextRemark === currentRemark && nextGroup === currentGroup) {
    emit("toast", "没有修改", "ok");
    return;
  }
  saving.value = true;
  try {
    await api.updateFriend(
      profile.value.id,
      nextRemark === currentRemark ? null : nextRemark,
      nextGroup === currentGroup ? null : nextGroup,
    );
    emit("toast", "好友信息已更新", "ok");
    emit("changed");
    await load();
  } catch (error) {
    await handleError(error);
  } finally {
    saving.value = false;
  }
}

async function removeFriend() {
  if (!profile.value) return;
  saving.value = true;
  try {
    await api.deleteFriend(profile.value.id);
    emit("toast", `已删除好友 ${peerName.value}`, "ok");
    emit("changed");
    confirmRemove.value = false;
    await load();
  } catch (error) {
    await handleError(error);
  } finally {
    saving.value = false;
  }
}

async function saveSelf() {
  const me = selfMe.value;
  if (!me) return;
  const nextName = displayName.value.trim();
  if (!nextName) {
    emit("toast", "显示名不能为空", "bad");
    return;
  }
  saving.value = true;
  try {
    const nameArg = nextName === me.user.displayName ? undefined : nextName;
    const bioArg = bio.value.trim() === (me.user.bio ?? "") ? undefined : bio.value.trim();
    let latest = me;
    if (nameArg !== undefined || bioArg !== undefined) {
      latest = await api.updateProfile(nameArg, bioArg);
      selfMe.value = latest;
      emit("userUpdated", latest);
    }
    const settings = me.settings;
    const allowArg =
      allowStrangerDm.value === settings.allowStrangerDm ? undefined : allowStrangerDm.value;
    const policyArg =
      friendRequestPolicy.value === settings.friendRequestPolicy
        ? undefined
        : friendRequestPolicy.value;
    if (allowArg !== undefined || policyArg !== undefined) {
      await api.updateSettings({
        allowStrangerDm: allowArg,
        friendRequestPolicy: policyArg,
      });
    }
    emit("toast", "个人资料已保存", "ok");
    emit("changed");
    await load();
  } catch (error) {
    await handleError(error);
  } finally {
    saving.value = false;
  }
}

function closeDelete() {
  deleteOpen.value = false;
  deletePassword.value = "";
  deleteError.value = null;
  deleteOwnedGroups.value = [];
}

async function submitDeleteAccount() {
  deleteError.value = null;
  deleteOwnedGroups.value = [];
  if (!deletePassword.value) {
    deleteError.value = "请输入密码确认注销账号";
    return;
  }
  deleting.value = true;
  try {
    await api.deleteAccount(deletePassword.value);
    emit("accountDeleted");
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      emit("unauthorized");
      return;
    }
    deletePassword.value = "";
    if (normalized.code === "owned_groups_remain") {
      deleteOwnedGroups.value = Array.isArray(normalized.ownedGroups)
        ? normalized.ownedGroups
        : [];
      deleteError.value = normalized.message;
    } else {
      deleteError.value = normalized.message;
    }
  } finally {
    deleting.value = false;
  }
}

watch(clearLocalLogout, () => {
  clearLocalConfirming.value = false;
});

function openClearLocal() {
  clearLocalOpen.value = true;
  clearLocalLogout.value = false;
  clearLocalConfirming.value = false;
}

function cancelClearLocal() {
  clearLocalOpen.value = false;
  clearLocalLogout.value = false;
  clearLocalConfirming.value = false;
}

function submitClearLocal() {
  // 退出登录必须二次确认；仅清除本地偏好与缓存则直接执行。
  if (clearLocalLogout.value && !clearLocalConfirming.value) {
    clearLocalConfirming.value = true;
    return;
  }
  emit("clearLocal", clearLocalLogout.value);
}

let releaseBack: (() => void) | null = null;
onMounted(() => {
  releaseBack = registerBackDismiss(() => emit("close"));
});
onBeforeUnmount(() => {
  releaseBack?.();
  releaseBack = null;
});
</script>

<template>
  <div class="modal-backdrop" @click.self="emit('close')">
    <section class="modal-card dc-profile-modal" role="dialog" aria-modal="true" :aria-label="isSelf ? '个人资料与隐私设置' : '用户资料卡'">
      <header class="modal-head">
        <h2>{{ isSelf ? "个人资料与隐私设置" : "用户资料卡" }}</h2>
        <button class="dc-icon-btn" type="button" aria-label="关闭" @click="emit('close')">
          <Icon name="x" :size="18" />
        </button>
      </header>

      <div class="modal-body dc-profile-body">
        <div v-if="loading && !profile" class="dc-empty compact">
          <span class="spinner" aria-hidden="true"></span>
          <p>正在加载资料…</p>
        </div>
        <p v-else-if="errorText && !profile" class="dc-profile-error">{{ errorText }}</p>
        <template v-else-if="profile">
          <div class="dc-profile-hero">
            <UserAvatar :user="profile" size="xl" />
            <div class="dc-profile-headline">
              <h3>{{ peerName }}</h3>
              <button class="dc-profile-account" type="button" title="复制账号" @click="copyUsername">
                <span>@{{ profile.username }}</span>
                <Icon name="copy" :size="14" />
              </button>
              <p class="dc-profile-presence">
                <i class="dc-presence-dot" :class="presenceDot(profile.status)"></i>
                {{ presenceLabel(profile.status) }}
              </p>
              <div class="dc-profile-tags">
                <span v-if="!isSelf" class="dc-dm-tag" :class="{ warn: relation !== 'friend' }">
                  {{ relationLabel(relation) }}
                </span>
                <span v-if="profile.inVoice" class="dc-dm-tag voice">语音中</span>
              </div>
            </div>
          </div>

          <div v-if="isSelf" class="dc-profile-avatar-actions">
            <button
              class="dc-btn primary sm"
              type="button"
              :disabled="avatarBusy"
              @click="avatarInput?.click()"
            >
              {{ avatarBusy ? "处理中…" : profile.avatarUpdatedAt ? "更换头像" : "上传头像" }}
            </button>
            <button
              v-if="profile.avatarUpdatedAt"
              class="dc-btn ghost sm"
              type="button"
              :disabled="avatarBusy"
              @click="removeAvatar"
            >
              移除头像
            </button>
            <input
              ref="avatarInput"
              class="dc-file-input"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              @change="handleAvatarPick"
            />
            <span class="dc-profile-hint">PNG、JPEG 或 WebP，不超过 2 MB。</span>
          </div>

          <p class="dc-profile-bio">{{ profile.bio || "这个人很神秘，什么也没写。" }}</p>

          <section class="dc-profile-section">
            <h4>公开群组</h4>
            <div v-if="profile.publicGroups.length > 0" class="dc-profile-groups">
              <span v-for="group in profile.publicGroups" :key="group.id" class="dc-chip">
                {{ group.name }}
              </span>
            </div>
            <p v-else class="dc-profile-muted">没有公开的群组</p>
            <p class="dc-profile-hint">仅展示对方已公开的群组，私密群组不会出现在这里。</p>
          </section>

          <!-- 自己的资料与隐私设置 -->
          <template v-if="isSelf">
            <section class="dc-profile-section">
              <h4>基本资料</h4>
              <label class="dc-field">
                <span>显示名</span>
                <input
                  v-model="displayName"
                  class="dc-input"
                  maxlength="32"
                  placeholder="其他人看到的名字"
                />
              </label>
              <label class="dc-field">
                <span>个性签名</span>
                <textarea
                  v-model="bio"
                  class="dc-input"
                  rows="2"
                  maxlength="200"
                  placeholder="一句话介绍自己（选填）"
                ></textarea>
              </label>
            </section>

            <section class="dc-profile-section">
              <h4>隐私设置</h4>
              <label class="dc-check-row">
                <input v-model="allowStrangerDm" type="checkbox" />
                <span>
                  <strong>允许陌生人私聊</strong>
                  <em>关闭后，非好友只能发送好友申请，无法直接给你发消息。</em>
                </span>
              </label>
              <label class="dc-field">
                <span>拒绝好友申请后的冷却</span>
                <select v-model="friendRequestPolicy" class="dc-input">
                  <option value="1d">{{ policyLabels["1d"] }}</option>
                  <option value="7d">{{ policyLabels["7d"] }}</option>
                  <option value="never">{{ policyLabels.never }}</option>
                </select>
              </label>
              <p class="dc-profile-hint">公开群组由你加入的公开群自动展示。</p>
            </section>

            <section v-if="currentUser.isAdmin" class="dc-profile-section">
              <h4>管理员</h4>
              <p class="dc-profile-hint">
                查看并处理私聊举报与限制记录（仅管理员可见）。
              </p>
              <div class="dc-profile-actions">
                <button class="dc-btn ghost sm" type="button" @click="emit('openAdmin')">
                  <Icon name="shield" :size="15" />
                  <span>打开私聊安全后台</span>
                </button>
              </div>
            </section>

            <div class="dc-profile-actions">
              <button class="dc-btn primary" type="button" :disabled="saving" @click="saveSelf">
                <span v-if="saving" class="spinner sm" aria-hidden="true"></span>
                <span>保存修改</span>
              </button>
              <button class="dc-btn ghost" type="button" @click="emit('close')">取消</button>
            </div>

            <section class="dc-profile-section">
              <h4>本机设置与数据</h4>
              <p class="dc-profile-hint">
                清除这台设备上保存的界面偏好与临时缓存。不会删除服务器上的文字消息、附件，也不会删除你主动保存到本机的文件。
              </p>
              <div v-if="!clearLocalOpen" class="dc-profile-actions">
                <button class="dc-btn ghost sm" type="button" @click="openClearLocal">
                  清除本机设置…
                </button>
              </div>
              <div v-else class="dc-local-box">
                <p class="dc-local-note">将清除本机的以下内容：</p>
                <label class="dc-check-row">
                  <input type="checkbox" checked disabled />
                  <span>
                    <strong>本地偏好与缓存（默认全部清除）</strong>
                    <em>勿扰本机同步、未读与通知游标、回放确认等本机偏好，以及头像、图标等图片缓存与临时附件缓存；文字消息保留在云端。</em>
                  </span>
                </label>
                <label class="dc-check-row">
                  <input v-model="clearLocalLogout" type="checkbox" />
                  <span>
                    <strong>同时退出登录</strong>
                    <em>还会清除本机登录会话，需要重新登录；默认不勾选，勾选后需二次确认。</em>
                  </span>
                </label>
                <p class="dc-profile-hint">不会删除录音、截图等用户主动保存的文件。</p>
                <p v-if="clearLocalConfirming" class="dc-local-confirm">
                  请再次确认：清除本机设置并退出登录？清除后可重新登录，云端文字消息不受影响。
                </p>
                <div class="dc-profile-actions">
                  <button class="dc-btn primary sm" type="button" @click="submitClearLocal">
                    {{ clearLocalConfirming ? "再次确认并退出登录" : clearLocalLogout ? "清除并退出登录…" : "确认清除本机设置" }}
                  </button>
                  <button class="dc-btn ghost sm" type="button" @click="cancelClearLocal">取消</button>
                </div>
              </div>
            </section>

            <section class="dc-profile-section dc-danger-section">
              <h4>注销账号</h4>
              <p class="dc-profile-hint">
                注销后会永久删除你的账号、全部消息与附件，并解除好友关系；此操作不可恢复。
              </p>
              <p class="dc-profile-hint">注销前必须先转让或解散你拥有的所有群组。</p>
              <div v-if="!deleteOpen" class="dc-profile-actions">
                <button class="dc-btn ghost sm danger" type="button" @click="deleteOpen = true">
                  注销账号…
                </button>
              </div>
              <div v-else class="dc-danger-box">
                <p class="dc-danger-warning">
                  确认要永久注销当前账号吗？账号、全部消息、附件与好友关系将被删除，且无法找回。
                </p>
                <label class="dc-field">
                  <span>输入密码确认注销</span>
                  <input
                    v-model="deletePassword"
                    class="dc-input"
                    type="password"
                    autocomplete="current-password"
                    placeholder="当前账号密码"
                    @keyup.enter="submitDeleteAccount"
                  />
                </label>
                <div v-if="deleteOwnedGroups.length > 0" class="dc-danger-groups">
                  <strong>你仍是以下群组的群主，请先转让或解散：</strong>
                  <ul>
                    <li v-for="group in deleteOwnedGroups" :key="group.id">{{ group.name }}</li>
                  </ul>
                </div>
                <p v-if="deleteError" class="dc-danger-error">{{ deleteError }}</p>
                <div class="dc-profile-actions">
                  <button
                    class="dc-btn ghost sm danger"
                    type="button"
                    :disabled="deleting || !deletePassword"
                    @click="submitDeleteAccount"
                  >
                    <span v-if="deleting" class="spinner sm" aria-hidden="true"></span>
                    <span>确认永久注销</span>
                  </button>
                  <button class="dc-btn ghost sm" type="button" :disabled="deleting" @click="closeDelete">
                    取消
                  </button>
                </div>
              </div>
            </section>
          </template>

          <!-- 他人资料卡 -->
          <template v-else>
            <div class="dc-profile-actions">
              <button class="dc-btn primary" type="button" @click="startDm">
                <Icon name="message" :size="16" />
                <span>发消息</span>
              </button>
              <button
                v-if="relation === 'none' || relation === 'rejected'"
                class="dc-btn"
                type="button"
                :disabled="saving"
                @click="addFriend"
              >
                <Icon name="user-plus" :size="16" />
                <span>加好友</span>
              </button>
              <template v-if="relation === 'incoming' && incomingRequest">
                <button
                  class="dc-btn primary"
                  type="button"
                  :disabled="saving"
                  @click="respondIncoming(true)"
                >
                  <Icon name="check" :size="16" />
                  <span>接受申请</span>
                </button>
                <button
                  v-if="!confirmReject"
                  class="dc-btn ghost"
                  type="button"
                  :disabled="saving"
                  @click="confirmReject = true"
                >
                  <Icon name="x" :size="16" />
                  <span>拒绝</span>
                </button>
                <button
                  v-else
                  class="dc-btn ghost danger"
                  type="button"
                  :disabled="saving"
                  @click="respondIncoming(false)"
                >
                  确认拒绝
                </button>
              </template>
              <button
                v-if="relation === 'outgoing' && outgoingRequest"
                class="dc-btn ghost"
                type="button"
                :disabled="saving"
                @click="cancelOutgoing"
              >
                <span>撤销好友申请</span>
              </button>
            </div>

            <p v-if="relation === 'rejected'" class="dc-profile-hint">
              对方曾拒绝你的申请；在对方移除拒绝记录或冷却期结束后可以重新申请。
            </p>

            <section v-if="relation === 'friend'" class="dc-profile-section">
              <h4>好友备注与分组</h4>
              <label class="dc-field">
                <span>备注名</span>
                <input
                  v-model="remark"
                  class="dc-input"
                  maxlength="24"
                  :placeholder="profile.displayName"
                />
              </label>
              <label class="dc-field">
                <span>分组</span>
                <select v-model="groupId" class="dc-input">
                  <option value="">未分组</option>
                  <option v-for="group in friends?.groups ?? []" :key="group.id" :value="group.id">
                    {{ group.name }}
                  </option>
                </select>
              </label>
              <div class="dc-profile-actions">
                <button class="dc-btn primary sm" type="button" :disabled="saving" @click="saveFriend">
                  保存好友设置
                </button>
                <button
                  v-if="!confirmRemove"
                  class="dc-btn ghost sm danger"
                  type="button"
                  :disabled="saving"
                  @click="confirmRemove = true"
                >
                  删除好友
                </button>
                <button
                  v-else
                  class="dc-btn danger sm"
                  type="button"
                  :disabled="saving"
                  @click="removeFriend"
                >
                  确认删除好友
                </button>
              </div>
            </section>
            <p v-if="errorText" class="dc-profile-error">{{ errorText }}</p>
          </template>
        </template>
      </div>
    </section>
  </div>
</template>
