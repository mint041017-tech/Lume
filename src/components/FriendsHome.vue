<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import {
  api,
  formatDateTime,
  normalizeError,
  presenceDot,
  presenceLabel,
  type FriendsResponse,
  type FriendEntry,
  type SearchUser,
  type User,
} from "../lib/api";
import Icon from "./Icon.vue";
import UserAvatar from "./UserAvatar.vue";
import type { FriendsTab } from "../lib/api";
import { registerBackDismiss } from "../lib/backGuard";

const props = defineProps<{
  friends: FriendsResponse | null;
  loading: boolean;
  tab: FriendsTab;
  currentUser: User;
}>();

const emit = defineEmits<{
  tabChange: [tab: FriendsTab];
  openProfile: [userId: string];
  openDm: [peerId: string];
  friendsChanged: [];
  toast: [message: string, tone?: "ok" | "bad"];
  unauthorized: [];
  back: [];
}>();

const query = ref("");
const searching = ref(false);
const searched = ref(false);
const results = ref<SearchUser[]>([]);
const busy = ref<string | null>(null);

const groupsOpen = ref(false);
const newGroupName = ref("");
const editingGroupId = ref<string | null>(null);
const editingGroupName = ref("");

let releaseGroupsBack: (() => void) | null = null;
watch(groupsOpen, (open) => {
  if (open) {
    releaseGroupsBack = registerBackDismiss(() => {
      groupsOpen.value = false;
    });
  } else {
    releaseGroupsBack?.();
    releaseGroupsBack = null;
  }
});
onBeforeUnmount(() => {
  releaseGroupsBack?.();
  releaseGroupsBack = null;
});

const groupedFriends = computed(() => {
  const data = props.friends;
  if (!data) return [];
  const groups = [
    ...data.groups.map((group) => ({
      id: group.id,
      name: group.name,
      friends: data.friends.filter((entry) => entry.groupId === group.id),
    })),
    {
      id: "",
      name: "未分组",
      friends: data.friends.filter(
        (entry) => !entry.groupId || !data.groups.some((group) => group.id === entry.groupId),
      ),
    },
  ];
  return groups.filter((group) => group.name === "未分组" ? group.friends.length > 0 : true);
});

const hasRequests = computed(() => {
  const data = props.friends;
  if (!data) return false;
  return (
    data.incoming.length > 0 || data.outgoing.length > 0 || data.rejectedForMe.length > 0
  );
});

function friendName(entry: FriendEntry): string {
  return entry.remark || entry.user.displayName;
}

function relationLabel(relation: string): string {
  switch (relation) {
    case "friend":
      return "已是好友";
    case "incoming":
      return "对方已发来申请";
    case "outgoing":
      return "已发送申请";
    case "rejected":
      return "对方曾拒绝你的申请";
    case "self":
      return "这是你自己";
    case "pending":
      return "等待处理";
    default:
      return "";
  }
}

async function handleError(error: unknown) {
  const normalized = normalizeError(error);
  if (normalized.code === "unauthorized") {
    emit("unauthorized");
    return;
  }
  emit("toast", normalized.message, "bad");
}

async function searchUsers() {
  const text = query.value.trim();
  if (!text) {
    emit("toast", "请输入用户名或显示名", "bad");
    return;
  }
  searching.value = true;
  try {
    results.value = await api.searchUsers(text);
    searched.value = true;
  } catch (error) {
    await handleError(error);
  } finally {
    searching.value = false;
  }
}

async function addFriend(user: SearchUser) {
  busy.value = user.id;
  try {
    await api.createFriendRequest(user.id);
    emit("toast", `已向 ${user.displayName} 发送好友申请`, "ok");
    results.value = results.value.map((item) =>
      item.id === user.id ? { ...item, relation: "outgoing" } : item,
    );
    emit("friendsChanged");
  } catch (error) {
    await handleError(error);
  } finally {
    busy.value = null;
  }
}

async function respondRequest(requestId: string, accept: boolean) {
  busy.value = requestId;
  try {
    if (accept) await api.acceptFriendRequest(requestId);
    else await api.rejectFriendRequest(requestId);
    emit("toast", accept ? "已接受好友申请" : "已拒绝好友申请", "ok");
    emit("friendsChanged");
  } catch (error) {
    await handleError(error);
  } finally {
    busy.value = null;
  }
}

async function cancelRequest(requestId: string) {
  busy.value = requestId;
  try {
    await api.cancelFriendRequest(requestId);
    emit("toast", "已撤销好友申请", "ok");
    emit("friendsChanged");
  } catch (error) {
    await handleError(error);
  } finally {
    busy.value = null;
  }
}

async function dismissRejection(applicantId: string) {
  busy.value = `rej-${applicantId}`;
  try {
    await api.deleteRejection(applicantId);
    emit("toast", "已移除拒绝记录，对方可以重新申请", "ok");
    emit("friendsChanged");
  } catch (error) {
    await handleError(error);
  } finally {
    busy.value = null;
  }
}

async function createGroup() {
  const name = newGroupName.value.trim();
  if (!name) {
    emit("toast", "请输入分组名称", "bad");
    return;
  }
  busy.value = "new-group";
  try {
    await api.createFriendGroup(name);
    newGroupName.value = "";
    emit("toast", `分组「${name}」已创建`, "ok");
    emit("friendsChanged");
  } catch (error) {
    await handleError(error);
  } finally {
    busy.value = null;
  }
}

function startEditGroup(groupId: string, name: string) {
  editingGroupId.value = groupId;
  editingGroupName.value = name;
}

async function saveGroup(groupId: string) {
  const name = editingGroupName.value.trim();
  if (!name) {
    emit("toast", "请输入分组名称", "bad");
    return;
  }
  busy.value = groupId;
  try {
    await api.updateFriendGroup(groupId, name);
    editingGroupId.value = null;
    emit("toast", "分组已重命名", "ok");
    emit("friendsChanged");
  } catch (error) {
    await handleError(error);
  } finally {
    busy.value = null;
  }
}

async function deleteGroup(groupId: string, name: string) {
  busy.value = groupId;
  try {
    await api.deleteFriendGroup(groupId);
    emit("toast", `分组「${name}」已删除，好友已移至未分组`, "ok");
    emit("friendsChanged");
  } catch (error) {
    await handleError(error);
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <section class="dc-main dc-friends-main">
    <header class="dc-chat-head dc-friends-head">
      <button class="dc-icon-btn dc-mobile-back" type="button" aria-label="返回" @click="emit('back')">
        <Icon name="arrow-left" :size="20" />
      </button>
      <div class="dc-head-hash">
        <Icon :name="tab === 'friends' ? 'users' : tab === 'pending' ? 'inbox' : 'user-plus'" :size="22" />
      </div>
      <div class="dc-head-text">
        <h1>{{ tab === "friends" ? "好友" : tab === "pending" ? "待处理" : "添加好友" }}</h1>
        <span v-if="tab === 'friends' && friends">
          {{ friends.friends.length }} 位好友
        </span>
        <span v-else-if="tab === 'pending'">
          好友申请与拒绝记录
        </span>
        <span v-else>通过用户名或显示名查找用户</span>
      </div>
      <div v-if="tab === 'friends'" class="dc-head-actions">
        <button class="dc-btn ghost sm" type="button" @click="groupsOpen = true">
          <Icon name="settings" :size="15" />
          <span>分组管理</span>
        </button>
      </div>
    </header>

    <div class="dc-friends-scroll">
      <!-- 好友列表 -->
      <template v-if="tab === 'friends'">
        <div v-if="loading && !friends" class="dc-empty">
          <span class="spinner" aria-hidden="true"></span>
          <p>正在加载好友…</p>
        </div>
        <div v-else-if="friends && friends.friends.length === 0" class="dc-empty">
          <span class="dc-empty-mark" aria-hidden="true"><Icon name="users" :size="30" /></span>
          <h2>还没有好友</h2>
          <p>搜索用户名或从群成员资料卡发送好友申请，通过后就能在这里看到对方。</p>
          <button class="dc-btn primary" type="button" @click="emit('tabChange', 'add')">
            <Icon name="user-plus" :size="16" />
            <span>添加好友</span>
          </button>
        </div>
        <template v-else>
          <section v-for="group in groupedFriends" :key="group.id || 'ungrouped'" class="dc-fs-group">
            <h2 class="dc-fs-group-title">
              <span>{{ group.name }}</span>
              <span class="dc-fs-group-count">{{ group.friends.length }}</span>
            </h2>
            <div class="dc-fs-list">
              <article v-for="entry in group.friends" :key="entry.user.id" class="dc-fs-row">
                <button
                  class="dc-fs-row-main"
                  type="button"
                  :title="`查看 ${friendName(entry)} 的资料`"
                  @click="emit('openProfile', entry.user.id)"
                >
                  <UserAvatar
                    :user="{ ...entry.user, displayName: friendName(entry) }"
                    size="md"
                  >
                    <span v-if="entry.inVoice" class="dc-avatar-voice" title="语音中">
                      <Icon name="speaker" :size="10" />
                    </span>
                  </UserAvatar>
                  <span class="dc-fs-row-text">
                    <strong>{{ friendName(entry) }}</strong>
                    <span>
                      <i class="dc-presence-dot" :class="presenceDot(entry.user.status)"></i>
                      {{ presenceLabel(entry.user.status) }} · @{{ entry.user.username }}
                      <em v-if="entry.inVoice" class="dc-fs-voice-tag">语音中</em>
                    </span>
                  </span>
                </button>
                <div class="dc-fs-row-actions">
                  <button
                    class="dc-icon-btn"
                    type="button"
                    title="发消息"
                    aria-label="发消息"
                    @click="emit('openDm', entry.user.id)"
                  >
                    <Icon name="message" :size="17" />
                  </button>
                  <button
                    class="dc-icon-btn"
                    type="button"
                    title="资料卡"
                    aria-label="资料卡"
                    @click="emit('openProfile', entry.user.id)"
                  >
                    <Icon name="users" :size="17" />
                  </button>
                </div>
              </article>
            </div>
          </section>
        </template>
      </template>

      <!-- 待处理 -->
      <template v-else-if="tab === 'pending'">
        <div v-if="loading && !friends" class="dc-empty">
          <span class="spinner" aria-hidden="true"></span>
          <p>正在加载申请…</p>
        </div>
        <div v-else-if="!hasRequests" class="dc-empty">
          <span class="dc-empty-mark" aria-hidden="true"><Icon name="inbox" :size="30" /></span>
          <h2>没有待处理的申请</h2>
          <p>收到的申请、发出的申请以及被拒绝的记录都会显示在这里。</p>
        </div>
        <template v-else-if="friends">
          <section v-if="friends.incoming.length > 0" class="dc-fs-section">
            <h2 class="dc-fs-group-title">
              <span>收到的申请</span>
              <span class="dc-fs-group-count">{{ friends.incoming.length }}</span>
            </h2>
            <article v-for="request in friends.incoming" :key="request.id" class="dc-fs-row">
              <button class="dc-fs-row-main" type="button" @click="emit('openProfile', request.profile.id)">
                <UserAvatar :user="request.profile" size="md" />
                <span class="dc-fs-row-text">
                  <strong>{{ request.profile.displayName }}</strong>
                  <span>@{{ request.profile.username }} · {{ formatDateTime(request.createdAt) }}</span>
                </span>
              </button>
              <div class="dc-fs-row-actions">
                <button
                  class="dc-btn primary sm"
                  type="button"
                  :disabled="busy === request.id"
                  @click="respondRequest(request.id, true)"
                >
                  <Icon name="check" :size="15" />
                  <span>接受</span>
                </button>
                <button
                  class="dc-btn ghost sm"
                  type="button"
                  :disabled="busy === request.id"
                  @click="respondRequest(request.id, false)"
                >
                  <Icon name="x" :size="15" />
                  <span>拒绝</span>
                </button>
              </div>
            </article>
          </section>

          <section v-if="friends.outgoing.length > 0" class="dc-fs-section">
            <h2 class="dc-fs-group-title">
              <span>已发送的申请</span>
              <span class="dc-fs-group-count">{{ friends.outgoing.length }}</span>
            </h2>
            <article v-for="request in friends.outgoing" :key="request.id" class="dc-fs-row">
              <button class="dc-fs-row-main" type="button" @click="emit('openProfile', request.profile.id)">
                <UserAvatar :user="request.profile" size="md" />
                <span class="dc-fs-row-text">
                  <strong>{{ request.profile.displayName }}</strong>
                  <span>@{{ request.profile.username }} · 等待对方处理</span>
                </span>
              </button>
              <div class="dc-fs-row-actions">
                <button
                  class="dc-btn ghost sm"
                  type="button"
                  :disabled="busy === request.id"
                  @click="cancelRequest(request.id)"
                >
                  <span>撤销</span>
                </button>
              </div>
            </article>
          </section>

          <section v-if="friends.rejectedForMe.length > 0" class="dc-fs-section">
            <h2 class="dc-fs-group-title">
              <span>我拒绝的申请</span>
              <span class="dc-fs-group-count">{{ friends.rejectedForMe.length }}</span>
            </h2>
            <article v-for="entry in friends.rejectedForMe" :key="entry.requestId" class="dc-fs-row">
              <button class="dc-fs-row-main" type="button" @click="emit('openProfile', entry.profile.id)">
                <UserAvatar :user="entry.profile" size="md" />
                <span class="dc-fs-row-text">
                  <strong>{{ entry.profile.displayName }}</strong>
                  <span>@{{ entry.profile.username }} · 你已拒绝对方的申请</span>
                </span>
              </button>
              <div class="dc-fs-row-actions">
                <button
                  class="dc-btn ghost sm"
                  type="button"
                  :disabled="busy === `rej-${entry.profile.id}`"
                  title="移除后对方可以再次发送申请"
                  @click="dismissRejection(entry.requestId)"
                >
                  <span>移除记录</span>
                </button>
              </div>
            </article>
          </section>
        </template>
      </template>

      <!-- 添加好友 -->
      <template v-else>
        <div class="dc-fs-add">
          <h2>添加好友</h2>
          <p>输入对方的用户名或显示名进行搜索。对方关闭了陌生人私聊时，仍需成为好友才能私聊。</p>
          <form class="dc-fs-search" @submit.prevent="searchUsers">
            <label class="dc-fs-search-box">
              <Icon name="search" :size="17" />
              <input
                v-model="query"
                type="search"
                maxlength="64"
                placeholder="用户名或显示名"
                aria-label="搜索用户"
              />
            </label>
            <button class="dc-btn primary" type="submit" :disabled="searching">
              <span v-if="searching" class="spinner sm" aria-hidden="true"></span>
              <span>搜索</span>
            </button>
          </form>

          <div v-if="searched && results.length === 0 && !searching" class="dc-empty compact">
            <h2>没有找到用户</h2>
            <p>请检查用户名是否正确，或让对方先注册 Lume。</p>
          </div>

          <div v-if="results.length > 0" class="dc-fs-list">
            <article v-for="item in results" :key="item.id" class="dc-fs-row">
              <button
                class="dc-fs-row-main"
                type="button"
                :title="`查看 ${item.displayName} 的资料`"
                @click="emit('openProfile', item.id)"
              >
                <UserAvatar :user="item" size="md" />
                <span class="dc-fs-row-text">
                  <strong>{{ item.displayName }}</strong>
                  <span>
                    <i class="dc-presence-dot" :class="presenceDot(item.status)"></i>
                    {{ presenceLabel(item.status) }} · @{{ item.username }}
                    <em v-if="item.inVoice" class="dc-fs-voice-tag">语音中</em>
                  </span>
                  <span v-if="item.publicGroups.length > 0" class="dc-fs-groups">
                    公开群组：{{ item.publicGroups.map((group) => group.name).join("、") }}
                  </span>
                </span>
              </button>
              <div class="dc-fs-row-actions">
                <span v-if="relationLabel(item.relation)" class="dc-fs-relation">
                  {{ relationLabel(item.relation) }}
                </span>
                <button
                  v-if="item.relation === 'none'"
                  class="dc-btn primary sm"
                  type="button"
                  :disabled="busy === item.id"
                  @click="addFriend(item)"
                >
                  <Icon name="user-plus" :size="15" />
                  <span>加好友</span>
                </button>
                <button
                  v-else-if="item.relation === 'incoming'"
                  class="dc-btn ghost sm"
                  type="button"
                  @click="emit('tabChange', 'pending')"
                >
                  <span>去待处理</span>
                </button>
                <button
                  class="dc-btn ghost sm"
                  type="button"
                  @click="emit('openProfile', item.id)"
                >
                  <span>资料</span>
                </button>
              </div>
            </article>
          </div>
        </div>
      </template>
    </div>

    <!-- 分组管理 -->
    <div v-if="groupsOpen" class="modal-backdrop" @click.self="groupsOpen = false">
      <section class="modal-card dc-fs-groups-modal" role="dialog" aria-modal="true" aria-label="好友分组管理">
        <header class="modal-head">
          <h2>好友分组</h2>
          <button class="dc-icon-btn" type="button" aria-label="关闭" @click="groupsOpen = false">
            <Icon name="x" :size="18" />
          </button>
        </header>
        <div class="modal-body dc-fs-groups-body">
          <p class="dc-fs-groups-hint">分组只对自己可见，用来整理你的好友列表。删除分组不会删除好友。</p>
          <div v-for="group in friends?.groups ?? []" :key="group.id" class="dc-fs-group-row">
            <template v-if="editingGroupId === group.id">
              <input
                v-model="editingGroupName"
                class="dc-input"
                maxlength="24"
                aria-label="分组名称"
                @keyup.enter="saveGroup(group.id)"
              />
              <button
                class="dc-btn primary sm"
                type="button"
                :disabled="busy === group.id"
                @click="saveGroup(group.id)"
              >
                保存
              </button>
              <button class="dc-btn ghost sm" type="button" @click="editingGroupId = null">取消</button>
            </template>
            <template v-else>
              <span class="dc-fs-group-row-name">{{ group.name }}</span>
              <button
                class="dc-btn ghost sm"
                type="button"
                @click="startEditGroup(group.id, group.name)"
              >
                重命名
              </button>
              <button
                class="dc-btn ghost sm danger"
                type="button"
                :disabled="busy === group.id"
                @click="deleteGroup(group.id, group.name)"
              >
                删除
              </button>
            </template>
          </div>
          <p v-if="!friends || friends.groups.length === 0" class="dc-fs-groups-empty">
            还没有分组，在下方新建一个。
          </p>
          <form class="dc-fs-group-row" @submit.prevent="createGroup">
            <input
              v-model="newGroupName"
              class="dc-input"
              maxlength="24"
              placeholder="新分组名称"
              aria-label="新分组名称"
            />
            <button class="dc-btn primary sm" type="submit" :disabled="busy === 'new-group'">
              新建分组
            </button>
          </form>
        </div>
      </section>
    </div>
  </section>
</template>
