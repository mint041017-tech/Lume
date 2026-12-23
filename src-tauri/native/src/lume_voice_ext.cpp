// Lume voice extras native implementation. Owned by teammate `voice-native`.
//
// Windows-only pieces (WASAPI device enumeration / capture, Agora device and
// audio-recording control) live behind _WIN32; other platforms merely get the
// same C ABI with "unsupported" return values so the shared build stays green.
#include "lume_voice_ext.h"

#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#if defined(_WIN32) && defined(LUME_HAVE_AGORA_SDK)
#define LUME_VOICE_WIN 1
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <objbase.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <propsys.h>
#include <functiondiscoverykeys_devpkey.h>
#include <chrono>
#include <cmath>
#include "lume_agora.h"
#include "IAgoraRtcEngine.h"
#else
#define LUME_VOICE_WIN 0
#endif

namespace {

#if LUME_VOICE_WIN

using namespace agora::rtc;

// ---- COM / string helpers -------------------------------------------------

struct ComHolder {
  HRESULT hr;
  ComHolder() : hr(CoInitializeEx(nullptr, COINIT_MULTITHREADED)) {}
  ~ComHolder() {
    if (SUCCEEDED(hr)) CoUninitialize();
  }
  bool ok() const { return SUCCEEDED(hr) || hr == RPC_E_CHANGED_MODE; }
};

std::wstring utf8_to_wide(const std::string& text) {
  if (text.empty()) return std::wstring();
  int len = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
  if (len <= 0) return std::wstring();
  std::wstring out(static_cast<size_t>(len), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), &out[0], len);
  return out;
}

std::string wide_to_utf8(const wchar_t* text) {
  if (!text || !*text) return std::string();
  int len = WideCharToMultiByte(CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
  if (len <= 1) return std::string();
  std::string out(static_cast<size_t>(len - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, text, -1, &out[0], len - 1, nullptr, nullptr);
  return out;
}

void copy_cstr(char* dst, size_t cap, const std::string& src) {
  if (!dst || cap == 0) return;
  size_t n = src.size();
  if (n >= cap) n = cap - 1;
  if (n) std::memcpy(dst, src.data(), n);
  dst[n] = '\0';
}

std::string friendly_name(IMMDevice* device) {
  if (!device) return std::string();
  IPropertyStore* store = nullptr;
  if (FAILED(device->OpenPropertyStore(STGM_READ, &store)) || !store) return std::string();
  PROPVARIANT value;
  PropVariantInit(&value);
  std::string name;
  if (SUCCEEDED(store->GetValue(PKEY_Device_FriendlyName, &value)) &&
      value.vt == VT_LPWSTR && value.pwszVal) {
    name = wide_to_utf8(value.pwszVal);
  }
  PropVariantClear(&value);
  store->Release();
  return name;
}

IRtcEngine* engine_from_handle(void* handle) {
  if (!handle) return nullptr;
  void* ptr = lume_agora_engine_ptr(static_cast<LumeAgora*>(handle));
  return static_cast<IRtcEngine*>(ptr);
}

// ---- WASAPI capture (used by replay sample + mic-level meter) -------------

struct CaptureSession {
  IAudioClient* client = nullptr;
  IAudioCaptureClient* capture = nullptr;
  uint32_t block_align = 2;
  uint32_t sample_rate = 48000;
  uint16_t channels = 1;
  uint16_t bits = 16;

  void close() {
    if (capture) {
      capture->Release();
      capture = nullptr;
    }
    if (client) {
      client->Release();
      client = nullptr;
    }
  }
};

bool open_capture(CaptureSession& s, const std::string& device_id) {
  IMMDeviceEnumerator* enumerator = nullptr;
  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                __uuidof(IMMDeviceEnumerator),
                                reinterpret_cast<void**>(&enumerator));
  if (FAILED(hr) || !enumerator) return false;

  IMMDevice* device = nullptr;
  if (!device_id.empty()) {
    std::wstring wide = utf8_to_wide(device_id);
    hr = enumerator->GetDevice(wide.c_str(), &device);
  }
  if (FAILED(hr) || !device) {
    hr = enumerator->GetDefaultAudioEndpoint(eCapture, eConsole, &device);
  }
  enumerator->Release();
  if (FAILED(hr) || !device) return false;

  hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                        reinterpret_cast<void**>(&s.client));
  device->Release();
  if (FAILED(hr) || !s.client) return false;

  WAVEFORMATEX fmt;
  std::memset(&fmt, 0, sizeof(fmt));
  fmt.wFormatTag = WAVE_FORMAT_PCM;
  fmt.nChannels = 1;
  fmt.nSamplesPerSec = 48000;
  fmt.wBitsPerSample = 16;
  fmt.nBlockAlign = static_cast<WORD>(fmt.nChannels * fmt.wBitsPerSample / 8);
  fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;
  fmt.cbSize = 0;

  const DWORD flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
  hr = s.client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 10000000, 0, &fmt, nullptr);
  if (FAILED(hr)) {
    s.close();
    return false;
  }

  hr = s.client->GetService(__uuidof(IAudioCaptureClient),
                            reinterpret_cast<void**>(&s.capture));
  if (FAILED(hr) || !s.capture) {
    s.close();
    return false;
  }
  s.block_align = fmt.nBlockAlign;
  s.sample_rate = fmt.nSamplesPerSec;
  s.channels = fmt.nChannels;
  s.bits = fmt.wBitsPerSample;
  return true;
}

bool capture_pcm16(const std::string& device_id, int duration_ms,
                   std::vector<uint8_t>& pcm) {
  pcm.clear();
  if (duration_ms <= 0) duration_ms = 4000;
  if (duration_ms > 15000) duration_ms = 15000;
  if (duration_ms < 50) duration_ms = 50;

  ComHolder com;
  if (!com.ok()) return false;

  CaptureSession s;
  if (!open_capture(s, device_id)) return false;

  UINT32 init_frames = static_cast<UINT32>(s.sample_rate / 100);
  pcm.reserve(static_cast<size_t>(duration_ms) * s.sample_rate / 1000 * s.block_align + 4096);

  HRESULT hr = s.client->Start();
  if (FAILED(hr)) {
    s.close();
    return false;
  }

  const auto started = std::chrono::steady_clock::now();
  for (;;) {
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                             std::chrono::steady_clock::now() - started)
                             .count();
    if (elapsed >= duration_ms) break;

    UINT32 packet = 0;
    hr = s.capture->GetNextPacketSize(&packet);
    if (FAILED(hr)) break;
    while (packet > 0) {
      BYTE* data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      hr = s.capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
      if (hr == AUDCLNT_S_BUFFER_EMPTY) break;
      if (FAILED(hr)) break;
      if (frames > 0) {
        const size_t bytes = static_cast<size_t>(frames) * s.block_align;
        if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
          pcm.insert(pcm.end(), bytes, 0);
        } else if (data) {
          pcm.insert(pcm.end(), reinterpret_cast<const uint8_t*>(data),
                     reinterpret_cast<const uint8_t*>(data) + bytes);
        }
      }
      s.capture->ReleaseBuffer(frames);
      hr = s.capture->GetNextPacketSize(&packet);
      if (FAILED(hr)) break;
    }
    Sleep(5);
  }
  s.client->Stop();
  s.close();
  (void)init_frames;
  return !pcm.empty();
}

void push_u16(std::vector<uint8_t>& out, uint16_t v) {
  out.push_back(static_cast<uint8_t>(v & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
}

void push_u32(std::vector<uint8_t>& out, uint32_t v) {
  out.push_back(static_cast<uint8_t>(v & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 16) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 24) & 0xFF));
}

std::vector<uint8_t> make_wav(const std::vector<uint8_t>& pcm) {
  const uint32_t sample_rate = 48000;
  const uint16_t channels = 1;
  const uint16_t bits = 16;
  const uint16_t block_align = static_cast<uint16_t>(channels * bits / 8);
  const uint32_t data_size = static_cast<uint32_t>(pcm.size());
  std::vector<uint8_t> wav;
  wav.reserve(44 + pcm.size());
  const char riff[4] = {'R', 'I', 'F', 'F'};
  const char wave[4] = {'W', 'A', 'V', 'E'};
  const char fmtc[4] = {'f', 'm', 't', ' '};
  const char datac[4] = {'d', 'a', 't', 'a'};
  wav.insert(wav.end(), riff, riff + 4);
  push_u32(wav, 36 + data_size);
  wav.insert(wav.end(), wave, wave + 4);
  wav.insert(wav.end(), fmtc, fmtc + 4);
  push_u32(wav, 16);
  push_u16(wav, 1);  // WAVE_FORMAT_PCM
  push_u16(wav, channels);
  push_u32(wav, sample_rate);
  push_u32(wav, sample_rate * block_align);
  push_u16(wav, block_align);
  push_u16(wav, bits);
  wav.insert(wav.end(), datac, datac + 4);
  push_u32(wav, data_size);
  wav.insert(wav.end(), pcm.begin(), pcm.end());
  return wav;
}

int32_t level_from_pcm(const std::vector<uint8_t>& pcm) {
  if (pcm.size() < 2) return 0;
  double sum = 0.0;
  size_t n = pcm.size() / 2;
  for (size_t i = 0; i < n; ++i) {
    const int16_t sample = static_cast<int16_t>(pcm[i * 2] | (pcm[i * 2 + 1] << 8));
    const double norm = static_cast<double>(sample) / 32768.0;
    sum += norm * norm;
  }
  const double rms = std::sqrt(sum / static_cast<double>(n));
  if (rms <= 0.0) return 0;
  const double db = 20.0 * std::log10(rms);
  double level = (db + 60.0) / 60.0 * 100.0;
  if (level < 0.0) level = 0.0;
  if (level > 100.0) level = 100.0;
  return static_cast<int32_t>(level);
}

#endif  // LUME_VOICE_WIN

}  // namespace

extern "C" {

int32_t lume_voice_list_devices(int32_t kind, LumeVoiceDeviceInfo* out, int32_t capacity) {
#if LUME_VOICE_WIN
  if (kind != 0 && kind != 1) return -1;
  ComHolder com;
  if (!com.ok()) return -2;

  IMMDeviceEnumerator* enumerator = nullptr;
  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                __uuidof(IMMDeviceEnumerator),
                                reinterpret_cast<void**>(&enumerator));
  if (FAILED(hr) || !enumerator) return -3;

  const EDataFlow flow = kind == 0 ? eCapture : eRender;
  IMMDeviceCollection* collection = nullptr;
  hr = enumerator->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &collection);
  if (FAILED(hr) || !collection) {
    enumerator->Release();
    return -4;
  }

  UINT count = 0;
  collection->GetCount(&count);

  std::wstring default_ids[2];
  for (int role = 0; role < 2; ++role) {
    IMMDevice* def = nullptr;
    const EDataFlow f = flow;
    const ERole r = role == 0 ? eConsole : eCommunications;
    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(f, r, &def)) && def) {
      LPWSTR id = nullptr;
      if (SUCCEEDED(def->GetId(&id)) && id) {
        default_ids[role] = id;
        CoTaskMemFree(id);
      }
      def->Release();
    }
  }

  int32_t written = 0;
  for (UINT i = 0; i < count; ++i) {
    IMMDevice* device = nullptr;
    if (FAILED(collection->Item(i, &device)) || !device) continue;
    LPWSTR id = nullptr;
    if (SUCCEEDED(device->GetId(&id)) && id) {
      const std::wstring wid = id;
      const std::string id_utf8 = wide_to_utf8(id);
      std::string name = friendly_name(device);
      if (name.empty()) name = id_utf8;
      bool is_default = false;
      for (int role = 0; role < 2; ++role) {
        if (!default_ids[role].empty() && default_ids[role] == wid) is_default = true;
      }
      if (out && written < capacity) {
        std::memset(&out[written], 0, sizeof(out[written]));
        copy_cstr(out[written].id, sizeof(out[written].id), id_utf8);
        copy_cstr(out[written].name, sizeof(out[written].name), name);
        out[written].is_default = is_default ? 1 : 0;
        ++written;
      }
      CoTaskMemFree(id);
    }
    device->Release();
  }

  collection->Release();
  enumerator->Release();
  return static_cast<int32_t>(count);
#else
  (void)kind; (void)out; (void)capacity;
  return -1;
#endif
}

int32_t lume_voice_apply_audio_device(void* engine_handle, int32_t kind,
                                      const char* device_id) {
#if LUME_VOICE_WIN
  IRtcEngine* engine = engine_from_handle(engine_handle);
  if (!engine) return -1;
  if (kind != 0 && kind != 1) return -1;
  AAudioDeviceManager manager(engine);
  IAudioDeviceManager* dm = manager.get();
  if (!dm) return -2;
  const std::string id = device_id ? device_id : "";
  if (kind == 0) {
    if (id.empty()) {
      int r = dm->setRecordingDevice("");
      if (r == 0) return 0;
      dm->followSystemRecordingDevice(true);
      return 0;
    }
    int r = dm->setRecordingDevice(id.c_str());
    if (r == 0) dm->followSystemRecordingDevice(false);
    return r;
  }
  if (id.empty()) {
    int r = dm->setPlaybackDevice("");
    if (r == 0) return 0;
    dm->followSystemPlaybackDevice(true);
    return 0;
  }
  int r = dm->setPlaybackDevice(id.c_str());
  if (r == 0) dm->followSystemPlaybackDevice(false);
  return r;
#else
  (void)engine_handle; (void)kind; (void)device_id;
  return -1;
#endif
}

int32_t lume_voice_set_listen_only(void* engine_handle, int32_t enabled, int32_t muted) {
#if LUME_VOICE_WIN
  IRtcEngine* engine = engine_from_handle(engine_handle);
  if (!engine) return -1;
  if (enabled) {
    int a = engine->enableLocalAudio(false);
    int b = engine->muteLocalAudioStream(true);
    return a != 0 ? a : b;
  }
  int a = engine->enableLocalAudio(true);
  int b = engine->muteLocalAudioStream(muted != 0);
  return a != 0 ? a : b;
#else
  (void)engine_handle; (void)enabled; (void)muted;
  return -1;
#endif
}

int32_t lume_voice_start_audio_recording(void* engine_handle, const char* file_path) {
#if LUME_VOICE_WIN
  IRtcEngine* engine = engine_from_handle(engine_handle);
  if (!engine) return -1;
  if (!file_path || !*file_path) return -1;
  AudioRecordingConfiguration config;
  config.filePath = file_path;
  config.encode = true;
  config.sampleRate = 48000;
  config.fileRecordingType = AUDIO_FILE_RECORDING_MIXED;
  config.quality = AUDIO_RECORDING_QUALITY_MEDIUM;
  config.recordingChannel = 1;
  return engine->startAudioRecording(config);
#else
  (void)engine_handle; (void)file_path;
  return -1;
#endif
}

int32_t lume_voice_stop_audio_recording(void* engine_handle) {
#if LUME_VOICE_WIN
  IRtcEngine* engine = engine_from_handle(engine_handle);
  if (!engine) return -1;
  return engine->stopAudioRecording();
#else
  (void)engine_handle;
  return -1;
#endif
}

int32_t lume_voice_create_data_stream(void* engine_handle, int32_t* out_stream_id) {
#if LUME_VOICE_WIN
  IRtcEngine* engine = engine_from_handle(engine_handle);
  if (!engine || !out_stream_id) return -1;
  int stream_id = 0;
  int ret = engine->createDataStream(&stream_id, true, true);
  if (ret == 0) *out_stream_id = stream_id;
  return ret;
#else
  (void)engine_handle; (void)out_stream_id;
  return -1;
#endif
}

int32_t lume_voice_send_stream_message(void* engine_handle, int32_t stream_id,
                                       const char* data, int32_t length) {
#if LUME_VOICE_WIN
  IRtcEngine* engine = engine_from_handle(engine_handle);
  if (!engine || !data || length <= 0) return -1;
  return engine->sendStreamMessage(stream_id, data, static_cast<size_t>(length));
#else
  (void)engine_handle; (void)stream_id; (void)data; (void)length;
  return -1;
#endif
}

void* lume_voice_replay_record(const char* device_id, int32_t duration_ms,
                               int32_t* out_len) {
#if LUME_VOICE_WIN
  if (out_len) *out_len = 0;
  try {
    std::vector<uint8_t> pcm;
    if (!capture_pcm16(device_id ? device_id : "", duration_ms, pcm)) return nullptr;
    std::vector<uint8_t> wav = make_wav(pcm);
    void* result = std::malloc(wav.size());
    if (!result) return nullptr;
    std::memcpy(result, wav.data(), wav.size());
    if (out_len) *out_len = static_cast<int32_t>(wav.size());
    return result;
  } catch (...) {
    return nullptr;
  }
#else
  (void)device_id; (void)duration_ms; (void)out_len;
  return nullptr;
#endif
}

void lume_voice_free(void* ptr) {
  if (ptr) std::free(ptr);
}

int32_t lume_voice_sample_level(const char* device_id, int32_t duration_ms) {
#if LUME_VOICE_WIN
  try {
    std::vector<uint8_t> pcm;
    if (!capture_pcm16(device_id ? device_id : "", duration_ms, pcm)) return -1;
    return level_from_pcm(pcm);
  } catch (...) {
    return -1;
  }
#else
  (void)device_id; (void)duration_ms;
  return -1;
#endif
}

}  // extern "C"
