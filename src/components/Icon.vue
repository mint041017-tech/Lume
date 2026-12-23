<script setup lang="ts">
import { computed, type Component } from "vue";
import {
  AlertCircle,
  AlertTriangle,
  AppWindow,
  ArrowRight,
  Check,
  CheckCircle2,
  Circle,
  CircleDot,
  Copy,
  ExternalLink,
  Globe,
  Headphones,
  Image,
  Info,
  LogIn,
  LogOut,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Minus,
  Monitor,
  Moon,
  MoreVertical,
  Music2,
  Pause,
  Pencil,
  PictureInPicture2,
  Play,
  Plus,
  RefreshCw,
  ScreenShare,
  Search,
  Shield,
  SlidersHorizontal,
  Square,
  Sun,
  User,
  Volume1,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from "lucide-vue-next";

const props = withDefaults(
  defineProps<{
    name: string;
    size?: number;
    strokeWidth?: number;
  }>(),
  { size: 18, strokeWidth: 1.9 },
);

const icons: Record<string, Component> = {
  "alert-circle": AlertCircle,
  "alert-triangle": AlertTriangle,
  "app-window": AppWindow,
  "arrow-right": ArrowRight,
  check: Check,
  "check-circle": CheckCircle2,
  "circle-dot": CircleDot,
  copy: Copy,
  "external-link": ExternalLink,
  globe: Globe,
  headphones: Headphones,
  image: Image,
  info: Info,
  "log-in": LogIn,
  logout: LogOut,
  maximize: Square,
  "maximize-2": Maximize2,
  mic: Mic,
  "mic-off": MicOff,
  minimize: Minus,
  "minimize-2": Minimize2,
  minus: Minus,
  monitor: Monitor,
  moon: Moon,
  "more-vertical": MoreVertical,
  music: Music2,
  pause: Pause,
  pencil: Pencil,
  "picture-in-picture": PictureInPicture2,
  play: Play,
  plus: Plus,
  refresh: RefreshCw,
  restore: Copy,
  "screen-share": ScreenShare,
  search: Search,
  shield: Shield,
  sliders: SlidersHorizontal,
  square: Square,
  sun: Sun,
  user: User,
  "volume-1": Volume1,
  "volume-2": Volume2,
  "volume-x": VolumeX,
  "wifi-off": WifiOff,
  x: X,
};

const icon = computed<Component>(() => icons[props.name] ?? Circle);
</script>

<template>
  <component
    :is="icon"
    class="lume-icon"
    :size="size"
    :stroke-width="strokeWidth"
    aria-hidden="true"
    focusable="false"
  />
</template>

<style scoped>
.lume-icon {
  flex: none;
  display: inline-block;
  vertical-align: -0.15em;
}
</style>
