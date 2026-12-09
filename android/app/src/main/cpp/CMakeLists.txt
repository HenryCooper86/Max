# The relay's WebRTC audio device (relay_audio_device.cpp). It links against nothing of WebRTC's: WebRTC calls it,
# and it calls WebRTC back, through the virtual interfaces in webrtc_audio_device_abi.h.
cmake_minimum_required(VERSION 3.22.1)
project(maxrelayaudio CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(maxrelayaudio SHARED relay_audio_device.cpp)
# Compiled as WebRTC is: no RTTI or exceptions. On arm64 WebRTC's Chromium build lays virtual tables out as 32-bit
# offsets (relative vtables), and a virtual call there reads one: this device's tables must be laid out the same way,
# or WebRTC's first call into it jumps nowhere. The other ABIs use ordinary tables. check-webrtc-abi.py checks both.
target_compile_options(maxrelayaudio PRIVATE -Wall -Wextra -Werror -Wno-unused-parameter -fvisibility=hidden
  -fno-rtti -fno-exceptions)
if(ANDROID_ABI STREQUAL "arm64-v8a")
  target_compile_options(maxrelayaudio PRIVATE -fexperimental-relative-c++-abi-vtables)
endif()
# 16 KB pages (Android 15+ devices that use them, and Play's requirement).
target_link_options(maxrelayaudio PRIVATE "-Wl,-z,max-page-size=16384")
