// WebRTC's audio device for the relay's WebRTC transport (agent/WebRtcRelaySocket.kt), with no hardware behind it:
// the app keeps its own microphone, player, echo cancellation and siren, as over the WebSocket. Kotlin's clock
// (RelayAudioDevice.kt) calls tick() every 10 ms with the microphone audio that waits, and takes 10 ms of the
// agent's voice in return. WebRTC turns playout and recording on and off; while either is off, a tick skips it.
//
// The Android counterpart of RelayAudioDevice in ios/MaxHelmet/Agent/WebRTCRelaySocket.swift, which WebRTC's
// Objective-C API lets the iOS app write in Swift. WebRTC's Java API has no such device, hence this one.

#include <jni.h>

#include <pthread.h>

#include <atomic>
#include <cstring>

#include "webrtc_audio_device_abi.h"

namespace {

// A plain pthread mutex: nothing of the C++ library's (whose classes have ordinary virtual tables) is used here.
class Lock {
 public:
  explicit Lock(pthread_mutex_t& mutex) : mutex_(mutex) { pthread_mutex_lock(&mutex_); }
  ~Lock() { pthread_mutex_unlock(&mutex_); }
  Lock(const Lock&) = delete;
  Lock& operator=(const Lock&) = delete;

 private:
  pthread_mutex_t& mutex_;
};

constexpr uint32_t kInputRate = 16000;
constexpr uint32_t kOutputRate = 24000;
constexpr size_t kInputSamples = kInputRate / 100;
constexpr size_t kOutputSamples = kOutputRate / 100;
constexpr size_t kMaxInputChunks = 2;

constexpr jint kRecording = 1;
constexpr jint kPlaying = 2;

class RelayAudioDevice final : public webrtc::AudioDeviceModule {
 public:
  // The reference Kotlin holds until RelayAudioDevice.release().
  RelayAudioDevice() = default;

  void AddRef() const override { refs_.fetch_add(1, std::memory_order_relaxed); }

  webrtc::RefCountReleaseStatus Release() const override {
    if (refs_.fetch_sub(1, std::memory_order_acq_rel) == 1) {
      delete this;
      return webrtc::RefCountReleaseStatus::kDroppedLastRef;
    }
    return webrtc::RefCountReleaseStatus::kOtherRefsRemained;
  }

  // One 10 ms step, under the lock WebRTC's stop calls take: once StopPlayout, StopRecording or Terminate returns,
  // no tick is inside WebRTC's callbacks, and none goes in again until it starts them again.
  jint Tick(const int16_t* input, size_t input_chunks, int16_t* output) {
    Lock hold(mutex_);
    jint flags = 0;
    if (recording_ && transport_ != nullptr) {
      flags |= kRecording;
      for (size_t chunk = 0; chunk < input_chunks; ++chunk) {
        uint32_t new_mic_level = 0;
        transport_->RecordedDataIsAvailable(input + chunk * kInputSamples, kInputSamples, sizeof(int16_t), 1,
                                            kInputRate, 0, 0, 0, false, new_mic_level);
      }
    }
    if (playing_ && transport_ != nullptr) {
      size_t written = 0;
      int64_t elapsed_ms = -1;
      int64_t ntp_ms = -1;
      transport_->NeedMorePlayData(kOutputSamples, sizeof(int16_t), 1, kOutputRate, output, written, &elapsed_ms,
                                   &ntp_ms);
      if (written < kOutputSamples) std::memset(output + written, 0, (kOutputSamples - written) * sizeof(int16_t));
      flags |= kPlaying;
    }
    return flags;
  }

  int32_t ActiveAudioLayer(AudioLayer* audio_layer) const override {
    *audio_layer = kDummyAudio;
    return 0;
  }

  int32_t RegisterAudioCallback(webrtc::AudioTransport* transport) override {
    Lock hold(mutex_);
    transport_ = transport;
    return 0;
  }

  int32_t Init() override {
    initialized_ = true;
    return 0;
  }

  int32_t Terminate() override {
    Lock hold(mutex_);
    playing_ = false;
    recording_ = false;
    initialized_ = false;
    return 0;
  }

  bool Initialized() const override { return initialized_; }

  int16_t PlayoutDevices() override { return 1; }
  int16_t RecordingDevices() override { return 1; }

  int32_t PlayoutDeviceName(uint16_t index, char name[webrtc::kAdmMaxDeviceNameSize],
                            char guid[webrtc::kAdmMaxGuidSize]) override {
    return DeviceName(index, name, guid);
  }

  int32_t RecordingDeviceName(uint16_t index, char name[webrtc::kAdmMaxDeviceNameSize],
                              char guid[webrtc::kAdmMaxGuidSize]) override {
    return DeviceName(index, name, guid);
  }

  int32_t SetPlayoutDevice(uint16_t index) override { return index == 0 ? 0 : -1; }
  int32_t SetPlayoutDevice(WindowsDeviceType) override { return 0; }
  int32_t SetRecordingDevice(uint16_t index) override { return index == 0 ? 0 : -1; }
  int32_t SetRecordingDevice(WindowsDeviceType) override { return 0; }

  int32_t PlayoutIsAvailable(bool* available) override {
    *available = true;
    return 0;
  }

  int32_t InitPlayout() override {
    playout_initialized_ = true;
    return 0;
  }

  bool PlayoutIsInitialized() const override { return playout_initialized_; }

  int32_t RecordingIsAvailable(bool* available) override {
    *available = true;
    return 0;
  }

  int32_t InitRecording() override {
    recording_initialized_ = true;
    return 0;
  }

  bool RecordingIsInitialized() const override { return recording_initialized_; }

  int32_t StartPlayout() override {
    Lock hold(mutex_);
    playing_ = true;
    return 0;
  }

  int32_t StopPlayout() override {
    Lock hold(mutex_);
    playing_ = false;
    return 0;
  }

  bool Playing() const override { return playing_; }

  int32_t StartRecording() override {
    Lock hold(mutex_);
    recording_ = true;
    return 0;
  }

  int32_t StopRecording() override {
    Lock hold(mutex_);
    recording_ = false;
    return 0;
  }

  bool Recording() const override { return recording_; }

  int32_t InitSpeaker() override { return 0; }
  bool SpeakerIsInitialized() const override { return true; }
  int32_t InitMicrophone() override { return 0; }
  bool MicrophoneIsInitialized() const override { return true; }

  // Volume, mute and stereo belong to the app's own audio, not to WebRTC.
  int32_t SpeakerVolumeIsAvailable(bool* available) override { return Unavailable(available); }
  int32_t SetSpeakerVolume(uint32_t) override { return -1; }
  int32_t SpeakerVolume(uint32_t*) const override { return -1; }
  int32_t MaxSpeakerVolume(uint32_t*) const override { return -1; }
  int32_t MinSpeakerVolume(uint32_t*) const override { return -1; }
  int32_t MicrophoneVolumeIsAvailable(bool* available) override { return Unavailable(available); }
  int32_t SetMicrophoneVolume(uint32_t) override { return -1; }
  int32_t MicrophoneVolume(uint32_t*) const override { return -1; }
  int32_t MaxMicrophoneVolume(uint32_t*) const override { return -1; }
  int32_t MinMicrophoneVolume(uint32_t*) const override { return -1; }
  int32_t SpeakerMuteIsAvailable(bool* available) override { return Unavailable(available); }
  int32_t SetSpeakerMute(bool) override { return -1; }
  int32_t SpeakerMute(bool*) const override { return -1; }
  int32_t MicrophoneMuteIsAvailable(bool* available) override { return Unavailable(available); }
  int32_t SetMicrophoneMute(bool) override { return -1; }
  int32_t MicrophoneMute(bool*) const override { return -1; }

  int32_t StereoPlayoutIsAvailable(bool* available) const override { return Unavailable(available); }
  int32_t SetStereoPlayout(bool enable) override { return enable ? -1 : 0; }
  int32_t StereoPlayout(bool* enabled) const override { return Unavailable(enabled); }
  int32_t StereoRecordingIsAvailable(bool* available) const override { return Unavailable(available); }
  int32_t SetStereoRecording(bool enable) override { return enable ? -1 : 0; }
  int32_t StereoRecording(bool* enabled) const override { return Unavailable(enabled); }

  int32_t PlayoutDelay(uint16_t* delay_ms) const override {
    *delay_ms = 0;
    return 0;
  }

  // The app's microphone has the phone's echo canceller and noise suppressor already; WebRTC adds none.
  bool BuiltInAECIsAvailable() const override { return false; }
  bool BuiltInAGCIsAvailable() const override { return false; }
  bool BuiltInNSIsAvailable() const override { return false; }
  int32_t EnableBuiltInAEC(bool) override { return -1; }
  int32_t EnableBuiltInAGC(bool) override { return -1; }
  int32_t EnableBuiltInNS(bool) override { return -1; }

 private:
  ~RelayAudioDevice() override = default;

  static int32_t DeviceName(uint16_t index, char* name, char* guid) {
    if (index != 0) return -1;
    std::strncpy(name, "relay", webrtc::kAdmMaxDeviceNameSize);
    if (guid != nullptr) guid[0] = '\0';
    return 0;
  }

  static int32_t Unavailable(bool* flag) {
    *flag = false;
    return 0;
  }

  mutable std::atomic<int> refs_{1};
  pthread_mutex_t mutex_ = PTHREAD_MUTEX_INITIALIZER;
  webrtc::AudioTransport* transport_ = nullptr;
  std::atomic<bool> initialized_{false};
  std::atomic<bool> playout_initialized_{false};
  std::atomic<bool> recording_initialized_{false};
  std::atomic<bool> playing_{false};
  std::atomic<bool> recording_{false};
};

RelayAudioDevice* FromHandle(jlong handle) {
  return static_cast<RelayAudioDevice*>(reinterpret_cast<webrtc::AudioDeviceModule*>(handle));
}

}  // namespace

extern "C" {

JNIEXPORT jlong JNICALL Java_io_github_henrycooper86_max_agent_RelayAudioDevice_nativeCreate(JNIEnv*, jclass) {
  webrtc::AudioDeviceModule* device = new RelayAudioDevice();
  return reinterpret_cast<jlong>(device);
}

JNIEXPORT void JNICALL Java_io_github_henrycooper86_max_agent_RelayAudioDevice_nativeRelease(JNIEnv*, jclass,
                                                                                              jlong handle) {
  if (handle != 0) FromHandle(handle)->Release();
}

// `input` holds `input_bytes` of PCM16 mono at 16 kHz, a whole number of 10 ms chunks (at most two); `output`
// receives 10 ms of PCM16 mono at 24 kHz when playout is on. Returns which of the two ran.
JNIEXPORT jint JNICALL Java_io_github_henrycooper86_max_agent_RelayAudioDevice_nativeTick(JNIEnv* env, jclass,
                                                                                           jlong handle,
                                                                                           jbyteArray input,
                                                                                           jint input_bytes,
                                                                                           jbyteArray output) {
  int16_t in[kInputSamples * kMaxInputChunks];
  int16_t out[kOutputSamples];
  size_t chunks = 0;
  if (input != nullptr && input_bytes > 0) {
    chunks = static_cast<size_t>(input_bytes) / (kInputSamples * sizeof(int16_t));
    if (chunks > kMaxInputChunks) chunks = kMaxInputChunks;
    env->GetByteArrayRegion(input, 0, static_cast<jsize>(chunks * kInputSamples * sizeof(int16_t)),
                            reinterpret_cast<jbyte*>(in));
  }
  jint flags = FromHandle(handle)->Tick(in, chunks, out);
  if (flags & kPlaying) {
    env->SetByteArrayRegion(output, 0, static_cast<jsize>(sizeof(out)), reinterpret_cast<const jbyte*>(out));
  }
  return flags;
}

}  // extern "C"
