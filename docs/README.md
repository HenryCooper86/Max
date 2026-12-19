# Documentation

## Build with it

| Guide                                         | Read it when                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [Templates](../templates/README.md)           | You want a working agent in a minute: `npm create max-agent`, three starting points         |
| [Getting started](getting-started.md)         | You are new: from clone to a voice agent in your app, then production                       |
| [Architecture](architecture.md)               | How every part fits together: components, data flows, storage and deployment, with diagrams |
| [Web SDK](../sdk/README.md)                   | You are adding the agent to a web page or a React app                                       |
| [Troubleshooting the SDK](troubleshooting.md) | The widget or SDK fails: HTTPS, microphone, blocked origins, close codes, iOS               |
| [Tools](tools.md)                             | The agent should read your data or take actions                                             |
| [Running a conversation](conversations.md)    | You want check-ins, handoff between agents, resume, memory, analysis or traces              |
| [Phone calls](telephony.md)                   | You want people to phone the assistant, or the assistant to phone them                      |
| [WebRTC transport](webrtc.md)                 | Your users are on mobile or poor networks and the agent's voice stalls                      |
| [Testing your agent](testing-agents.md)       | You want scripted or simulated conversations to check prompts, tools and flows              |
| [Test sets](evals.md)                         | You want to check, or add a case to, what the relay does with the user's words              |
| [Configuration](configuration.md)             | You are shaping the assistant or setting environment variables                              |
| [Voice backends](backends.md)                 | You are choosing a model, or adding your own backend                                        |
| [Protocol](protocol.md)                       | You are writing a client in another language, an app or a device                            |
| [Security](security.md)                       | Before you put the relay on the internet                                                    |
| [Deployment](deployment.md)                   | You are running it in production: Docker, TLS, scaling                                      |
| [Chat](chat.md)                               | You want to know what typing to the assistant does in the web, iPhone and Android apps      |
| [App updates](updates.md)                     | You are shipping a new Android, iOS or helmet board build to people who already have it     |
| [Usage and billing](usage-and-billing.md)     | You want to cap or bill your users' voice minutes                                           |
| [Pricing and licensing](pricing.md)           | You want to know what is free and what Max Cloud and Enterprise add                         |
| [How Max compares](comparison.md)             | You are choosing between Max and a hosted agent platform or another framework               |
| [Running Max Cloud](cloud.md)                 | You run the hosted service: accounts, projects, top-ups, WeChat Pay and Alipay              |

## Devices and audio

| Guide                                               | Read it when                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [Hardware and audio](audio/README.md)               | You are putting the agent on your own microphone and speaker                                |
| [Audio contract](audio/contract.md)                 | You need the exact audio formats and timing a client and the relay agree on                 |
| [Audio test bench](audio/test-bench.md)             | You want to measure your device's audio path against the contract                           |
| [Device hardware](audio/hardware.md)                | You are choosing a microphone, speaker and board                                            |
| [Running locally](local-models.md)                  | You want open-weight models on your own machine, offline                                    |
| [Deploying Max Speech](speech-server-deployment.md) | You want Max Speech, the local speech server, on a Mac, in Docker or behind a reverse proxy |
| [Python device client](../examples/device-client/)  | You want a working reference client for a Linux device                                      |
| [Examples](../examples/README.md)                   | You want a runnable web shop, an ESP32 client or a local text-to-speech server              |

## The reference assistant

[Max helmet](max-helmet.md) documents the motorcycle-helmet assistant the kit grew out of: its iOS, Android and
embedded clients, navigation, camera, hazard alerts, and the QA framework used to release it. Its design notes are in
[superpowers/](superpowers/).

| Guide                                                                 | Read it when                                                                                 |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Live agent testing](live-agent-testing.md)                           | You are testing the helmet agent function by function, on the mock relay or with live Doubao |
| [Voice test plan](voice-test-plan.md) ([中文](voice-test-plan.zh.md)) | You want to speak every utterance yourself through the live Doubao provider                  |
| [iOS / Android feature parity](mobile-parity.md)                      | You change one of the helmet's mobile apps and want to know how the other one behaves        |
| [QQ Music](qq-music.md)                                               | You are changing music playback in the Android, iOS or web app                               |
| [Phone navigation on the RDK display](rdk-hud-casting.md)             | You are casting the phone's navigation onto the helmet's display                             |
| [RDK + iOS companion acceptance](rdk-ios-companion-acceptance.md)     | You are releasing the RDK and iOS pair and need the evidence record                          |
