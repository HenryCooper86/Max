/*
 *  Copyright (c) 2012 The WebRTC project authors. All Rights Reserved.
 *
 *  Use of this source code is governed by a BSD-style license
 *  that can be found in the LICENSE file in the root of the source
 *  tree. An additional intellectual property rights grant can be found
 *  in the file PATENTS.  All contributing project authors may
 *  be found in the AUTHORS file in the root of the source tree.
 */
//
// A trimmed copy of api/audio/audio_device.h and api/audio/audio_device_defines.h from webrtc-sdk/webrtc at
// 45da21b2e48019b9b7c4ef158e73aad7cfb7793e, the source of io.github.webrtc-sdk:android 150.7871.10: the classes
// this app's audio device implements and calls, declared exactly as WebRTC was built with them for Android, so the
// virtual tables match. Only the includes changed, and what is built for Apple platforms alone was left out.
// android/scripts/check-webrtc-abi.py compares this file with the source of the WebRTC version the app uses.

#ifndef MAX_WEBRTC_AUDIO_DEVICE_ABI_H_
#define MAX_WEBRTC_AUDIO_DEVICE_ABI_H_

#include <cstddef>
#include <cstdint>
#include <optional>

namespace webrtc {

// api/ref_count.h
enum class RefCountReleaseStatus { kDroppedLastRef, kOtherRefsRemained };

class RefCountInterface {
 public:
  virtual void AddRef() const = 0;
  virtual RefCountReleaseStatus Release() const = 0;

 protected:
  virtual ~RefCountInterface() {}
};

// api/audio/audio_device_defines.h
static const int kAdmMaxDeviceNameSize = 128;
static const int kAdmMaxGuidSize = 128;

class AudioTransport {
 public:
  // TODO(bugs.webrtc.org/13620) Deprecate this function
  virtual int32_t RecordedDataIsAvailable(const void* audioSamples,
                                          size_t nSamples,
                                          size_t nBytesPerSample,
                                          size_t nChannels,
                                          uint32_t samplesPerSec,
                                          uint32_t totalDelayMS,
                                          int32_t clockDrift,
                                          uint32_t currentMicLevel,
                                          bool keyPressed,
                                          uint32_t& newMicLevel) = 0;  // NOLINT

  virtual int32_t RecordedDataIsAvailable(
      const void* audioSamples,
      size_t nSamples,
      size_t nBytesPerSample,
      size_t nChannels,
      uint32_t samplesPerSec,
      uint32_t totalDelayMS,
      int32_t clockDrift,
      uint32_t currentMicLevel,
      bool keyPressed,
      uint32_t& newMicLevel,
      std::optional<int64_t> /* estimatedCaptureTimeNS */) {  // NOLINT
    // TODO(webrtc:13620) Make the default behaver of the new API to behave as
    // the old API. This can be pure virtual if all uses of the old API is
    // removed.
    return RecordedDataIsAvailable(
        audioSamples, nSamples, nBytesPerSample, nChannels, samplesPerSec,
        totalDelayMS, clockDrift, currentMicLevel, keyPressed, newMicLevel);
  }

  // Implementation has to setup safe values for all specified out parameters.
  virtual int32_t NeedMorePlayData(size_t nSamples,
                                   size_t nBytesPerSample,
                                   size_t nChannels,
                                   uint32_t samplesPerSec,
                                   void* audioSamples,
                                   size_t& nSamplesOut,  // NOLINT
                                   int64_t* elapsed_time_ms,
                                   int64_t* ntp_time_ms) = 0;  // NOLINT

  // Method to pull mixed render audio data from all active VoE channels.
  // The data will not be passed as reference for audio processing internally.
  virtual void PullRenderData(int bits_per_sample,
                              int sample_rate,
                              size_t number_of_channels,
                              size_t number_of_frames,
                              void* audio_data,
                              int64_t* elapsed_time_ms,
                              int64_t* ntp_time_ms) = 0;

 protected:
  virtual ~AudioTransport() {}
};

class AudioParameters;
class AudioDeviceObserver;

// api/audio/audio_device.h
class AudioDeviceModule : public RefCountInterface {
 public:
  enum AudioLayer {
    kPlatformDefaultAudio = 0,
    kWindowsCoreAudio,
    kWindowsCoreAudio2,
    kLinuxAlsaAudio,
    kLinuxPulseAudio,
    kAndroidJavaAudio,
    kAndroidOpenSLESAudio,
    kAndroidJavaInputAndOpenSLESOutputAudio,
    kAndroidAAudioAudio,
    kAndroidJavaInputAndAAudioOutputAudio,
    kDummyAudio,
  };

  enum WindowsDeviceType { kDefaultCommunicationDevice = -1, kDefaultDevice = -2 };

  // Only supported on iOS.

  enum SpeechActivityEvent {
    kStarted = 0,
    kEnded,
  };

  // Keep numeric values in sync with the Java and ObjC API enums because
  // diagnostics pass these values across language boundaries.
  enum class PlatformAudioProcessingTopology {
    // Platform AEC, NS, and AGC can be controlled independently.
    kIndependent = 0,
    // Platform AEC and NS are exposed through one shared voice-processing
    // bypass switch. Platform AGC has a separate switch, but only has an
    // effect while the shared AEC/NS voice-processing path is active. Enabling
    // either AEC or NS may activate the shared platform path for both effects.
    // AGC alone must not activate that shared path, so AGC falls back to
    // software unless AEC or NS already made the shared path active.
    kEchoCancellationAndNoiseSuppressionCoupled = 1,
  };

  struct PlatformAudioProcessingState {
    PlatformAudioProcessingTopology topology = PlatformAudioProcessingTopology::kIndependent;

    // Capability for the ADM to turn each platform effect on.
    bool is_echo_cancellation_available = false;
    bool is_noise_suppression_available = false;
    bool is_auto_gain_control_available = false;

    // Last component state requested through EnableBuiltInAEC, EnableBuiltInNS,
    // or EnableBuiltInAGC when the ADM can store it.
    std::optional<bool> is_echo_cancellation_requested;
    std::optional<bool> is_noise_suppression_requested;
    std::optional<bool> is_auto_gain_control_requested;

    // Live OS effect state when the ADM can read it back. Empty means unknown,
    // not false.
    std::optional<bool> is_echo_cancellation_active;
    std::optional<bool> is_noise_suppression_active;
    std::optional<bool> is_auto_gain_control_active;

    // Apple Voice Processing I/O state when the ADM exposes it.
    std::optional<bool> is_voice_processing_enabled_requested;
    std::optional<bool> is_voice_processing_bypassed_requested;
    std::optional<bool> is_voice_processing_agc_enabled_requested;

    std::optional<bool> is_voice_processing_enabled_active;
    std::optional<bool> is_voice_processing_bypassed_active;
    std::optional<bool> is_voice_processing_agc_enabled_active;
  };

  struct Stats {
    // The fields below correspond to similarly-named fields in the WebRTC stats
    // spec. https://w3c.github.io/webrtc-stats/#playoutstats-dict*
    double synthesized_samples_duration_s = 0;
    uint64_t synthesized_samples_events = 0;
    double total_samples_duration_s = 0;
    double total_playout_delay_s = 0;
    uint64_t total_samples_count = 0;

    // Capture stats.
    double dropped_samples_duration_s = 0;
    uint64_t dropped_samples_events = 0;
    double total_capture_samples_duration_s = 0;
    double total_capture_delay_s = 0;
    uint64_t total_capture_samples_count = 0;
  };

 public:

  // Retrieve the currently utilized audio layer
  virtual int32_t ActiveAudioLayer(AudioLayer* audioLayer) const = 0;

  // Full-duplex transportation of PCM audio
  virtual int32_t RegisterAudioCallback(AudioTransport* audioCallback) = 0;

  // Main initialization and termination
  virtual int32_t Init() = 0;
  virtual int32_t Terminate() = 0;
  virtual bool Initialized() const = 0;

  // Device enumeration
  virtual int16_t PlayoutDevices() = 0;
  virtual int16_t RecordingDevices() = 0;
  virtual int32_t PlayoutDeviceName(uint16_t index, char name[kAdmMaxDeviceNameSize],
                                    char guid[kAdmMaxGuidSize]) = 0;
  virtual int32_t RecordingDeviceName(uint16_t index, char name[kAdmMaxDeviceNameSize],
                                      char guid[kAdmMaxGuidSize]) = 0;

  // Device selection
  virtual int32_t SetPlayoutDevice(uint16_t index) = 0;
  virtual int32_t SetPlayoutDevice(WindowsDeviceType device) = 0;
  virtual int32_t SetRecordingDevice(uint16_t index) = 0;
  virtual int32_t SetRecordingDevice(WindowsDeviceType device) = 0;

  // Audio transport initialization
  virtual int32_t PlayoutIsAvailable(bool* available) = 0;
  virtual int32_t InitPlayout() = 0;
  virtual bool PlayoutIsInitialized() const = 0;
  virtual int32_t RecordingIsAvailable(bool* available) = 0;
  virtual int32_t InitRecording() = 0;
  virtual bool RecordingIsInitialized() const = 0;

  // Audio transport control
  virtual int32_t StartPlayout() = 0;
  virtual int32_t StopPlayout() = 0;
  virtual bool Playing() const = 0;
  virtual int32_t StartRecording() = 0;
  virtual int32_t StopRecording() = 0;
  virtual bool Recording() const = 0;

  // Audio mixer initialization
  virtual int32_t InitSpeaker() = 0;
  virtual bool SpeakerIsInitialized() const = 0;
  virtual int32_t InitMicrophone() = 0;
  virtual bool MicrophoneIsInitialized() const = 0;

  // Speaker volume controls
  virtual int32_t SpeakerVolumeIsAvailable(bool* available) = 0;
  virtual int32_t SetSpeakerVolume(uint32_t volume) = 0;
  virtual int32_t SpeakerVolume(uint32_t* volume) const = 0;
  virtual int32_t MaxSpeakerVolume(uint32_t* maxVolume) const = 0;
  virtual int32_t MinSpeakerVolume(uint32_t* minVolume) const = 0;

  // Microphone volume controls
  virtual int32_t MicrophoneVolumeIsAvailable(bool* available) = 0;
  virtual int32_t SetMicrophoneVolume(uint32_t volume) = 0;
  virtual int32_t MicrophoneVolume(uint32_t* volume) const = 0;
  virtual int32_t MaxMicrophoneVolume(uint32_t* maxVolume) const = 0;
  virtual int32_t MinMicrophoneVolume(uint32_t* minVolume) const = 0;

  // Speaker mute control
  virtual int32_t SpeakerMuteIsAvailable(bool* available) = 0;
  virtual int32_t SetSpeakerMute(bool enable) = 0;
  virtual int32_t SpeakerMute(bool* enabled) const = 0;

  // Microphone mute control
  virtual int32_t MicrophoneMuteIsAvailable(bool* available) = 0;
  virtual int32_t SetMicrophoneMute(bool enable) = 0;
  virtual int32_t MicrophoneMute(bool* enabled) const = 0;

  // Stereo support
  virtual int32_t StereoPlayoutIsAvailable(bool* available) const = 0;
  virtual int32_t SetStereoPlayout(bool enable) = 0;
  virtual int32_t StereoPlayout(bool* enabled) const = 0;
  virtual int32_t StereoRecordingIsAvailable(bool* available) const = 0;
  virtual int32_t SetStereoRecording(bool enable) = 0;
  virtual int32_t StereoRecording(bool* enabled) const = 0;

  // Playout delay
  virtual int32_t PlayoutDelay(uint16_t* delayMS) const = 0;

  // Built-in processing hooks are implemented by ADMs that expose platform
  // AEC, AGC, or NS. Unsupported ADMs report false and return -1 from enable
  // calls. Availability means the effect can be enabled, not that it is active.
  virtual bool BuiltInAECIsAvailable() const = 0;
  virtual bool BuiltInAGCIsAvailable() const = 0;
  virtual bool BuiltInNSIsAvailable() const = 0;

  // Describes whether the ADM can switch built-in components independently.
  virtual PlatformAudioProcessingTopology GetPlatformAudioProcessingTopology() const {
    return PlatformAudioProcessingTopology::kIndependent;
  }

  // Coupled ADMs may need to create or remove a platform voice-processing path
  // before individual built-in effects can be toggled. Independent ADMs expose
  // component effects directly and do not use this hook.
  virtual bool PlatformVoiceProcessingPathIsAvailable() const { return false; }
  virtual int32_t EnablePlatformVoiceProcessingPath(bool) { return -1; }

  // Returns a diagnostic snapshot for platform audio processing. Requested fields
  // describe what the ADM was last asked to use. Active fields describe live OS
  // effect state when the ADM can read it back. Unsupported fields remain empty
  // because most platforms cannot read every component.
  virtual PlatformAudioProcessingState GetPlatformAudioProcessingState() const {
    PlatformAudioProcessingState state;
    state.topology = GetPlatformAudioProcessingTopology();
    state.is_echo_cancellation_available = BuiltInAECIsAvailable();
    state.is_noise_suppression_available = BuiltInNSIsAvailable();
    state.is_auto_gain_control_available = BuiltInAGCIsAvailable();
    return state;
  }

  // Enables or disables built-in audio effects when the ADM supports them.
  virtual int32_t EnableBuiltInAEC(bool enable) = 0;
  virtual int32_t EnableBuiltInAGC(bool enable) = 0;
  virtual int32_t EnableBuiltInNS(bool enable) = 0;

  // Play underrun count. Only supported on Android.
  // TODO(alexnarest): Make it abstract after upstream projects support it.
  virtual int32_t GetPlayoutUnderrunCount() const { return -1; }

  // Used to generate RTC stats. If not implemented, RTCAudioPlayoutStats will
  // not be present in the stats.
  virtual std::optional<Stats> GetStats() const { return std::nullopt; }

  // Whether to stop recording when all streams are muted.
  virtual bool IsStopOnMuteModeEnabled() const { return true; }

// Only supported on iOS.

  virtual int32_t SetObserver(AudioDeviceObserver* observer) { return -1; }
  virtual int32_t GetPlayoutDevice() const { return -1; }
  virtual int32_t GetRecordingDevice() const { return -1; }

 protected:
  ~AudioDeviceModule() override {}
};

}  // namespace webrtc

#endif  // MAX_WEBRTC_AUDIO_DEVICE_ABI_H_
