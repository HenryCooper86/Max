import type { AssistantDevice } from "../../shared/agent";
import { detectLanguage } from "../../shared/language";

export type Language = "zh-CN" | "en-US";

export const DEFAULT_LANGUAGE: Language = "zh-CN";
export const LANGUAGE_STORAGE_KEY = "max.ui.language.v1";

const DICTIONARIES = {
  "zh-CN": {
    "settings.title": "设置",
    "settings.assistant": "助手",
    "settings.assistantName": "名称",
    "settings.device": "设备",
    "settings.wakePhrase": "唤醒词",
    "settings.wakeOff": "未启用，直接说话即可",
    "settings.voiceBackend": "语音后端",
    "settings.voiceBackendHelp": "切换后，当前会话会重新连接。",
    "settings.voiceBackendFixed": "由服务器设定",
    "settings.liveBackend": "当前会话使用",
    "settings.liveBackendNone": "会话未开启",
    "settings.needsKey": "需要 API 密钥",
    "settings.needsSetup": "尚未配置",
    "settings.backendKind.demo": "演示",
    "settings.backendKind.live": "实时",
    "settings.backendKind.pipeline": "管线",
    "settings.voice": "语音",
    "settings.languageHelp": "{name} 会说这种语言时，就用它回答。会话进行中切换会重新连接。",
    "settings.voiceHelp": "选择 {name} 的声音和回答风格",
    "settings.ride.helmet": "骑行",
    "settings.ride.glasses": "活动",
    "settings.ride.other": "活动",
    "settings.rideHelp": "模式和当前态势",
    "settings.weather": "天气",
    "settings.weatherHelp": "根据你的位置实时更新",
    "settings.connection": "连接",
    "settings.transport": "语音传输方式",
    "settings.transportHelp": "WebSocket 在任何网络都能用。WebRTC 在网络不好时语音更顺畅；连不上时自动改用 WebSocket。",
    "settings.transportOff": "此服务器未开启 WebRTC，语音将通过 WebSocket 传输。",
    "settings.transportFellBack": "这里用不了 WebRTC，本次会话改用 WebSocket。",
    "settings.transportLive": "本次会话使用",
    "settings.export": "导出对话",
    "settings.clear": "清空对话",
    "settings.done": "完成",
    "settings.doneAria": "完成并关闭设置",
    "settings.testing": "测试",
    "settings.testingHelp": "测试计划、对话记录和反馈",
    "voice.assistantKind.helmet": "头盔语音助手",
    "voice.assistantKind.glasses": "智能眼镜语音助手",
    "voice.assistantKind.other": "可穿戴语音助手",
    "voice.assistantKind.custom": "{device}语音助手",
    "settings.appearance": "外观",
    "settings.appearanceHelp": "只改变这台设备上的界面样式。",
    "settings.template": "设计模板",
    "settings.templatePinned": "由所有者固定",
    "settings.visualizer": "语音显示",
    "settings.visualizerHelp": "镜片里声音的样子。",
    "settings.backendLocal": "本地",
    "settings.backendLocalHelp": "在所有者自己的硬件上运行",
    "settings.equalizer": "均衡器",
    "settings.equalizerHelp": "调整 {name} 的声音。开启的会话会在调整后重新连接。",
    "settings.equalizerFixed": "由服务器设定",
    "settings.equalizerCustom": "自定义",
    "settings.equalizerReset": "恢复默认",
    "settings.equalizerPower": "开启",
    "settings.equalizerPreset": "预设",
    "settings.equalizerPreamp": "前级",
    "login.welcome": "欢迎使用 {product}",
    "language.chinese": "中文",
    "language.english": "EN",
    "language.label": "界面语言",
    "language.englishAria": "切换到英文",
    "language.chineseAria": "切换到中文",
    "voice.viewLabel": "语音助手视图",
    "voice.captions": "聊天",
    "voice.settings": "设置",
    "voice.testing": "测试",
    "voice.connecting": "正在连接免提",
    "voice.cancelStart": "取消",
    "voice.stopHandsFree": "结束免提",
    "voice.startHandsFree": "开始免提",
    "voice.micLive": "麦克风已开启",
    "voice.micOff": "麦克风已关闭",
    "voice.spaceKey": "空格",
    "voice.offline": "离线",
    "voice.offlineHint": "语音连接已断开，正在重试。",
    "voice.sessionConnected": "语音已连接",
    "voice.sessionInactive": "未开启",
    "voice.welcome": "你好，我是 {name}",
    "voice.startHint.helmet": "开启免提，问天气、查路线或开始骑行。",
    "voice.startHint.glasses": "开启免提，问天气、查路线，或问问眼前的东西。",
    "voice.startHint.other": "开启免提，问天气、查路线或随时提问。",
    "voice.wakeHint": "先说“{wake}”，再说你的问题。",
    "voice.openMicHint": "直接说出你的问题。",
    "voice.state.idle": "待机",
    "voice.state.listening": "免提待命 · 请讲话",
    "voice.state.hearing": "正在聆听…",
    "voice.state.thinking": "{name} 思考中…",
    "voice.state.speaking": "{name} 回答中",
    "voice.hazard.caution": "注意路况",
    "voice.hazard.critical": "高风险 · 优先安全",
    "hazard.direction.front": "前方",
    "hazard.direction.rear": "后方",
    "hazard.direction.left": "左侧",
    "hazard.direction.right": "右侧",
    "hazard.direction.left_rear": "左后方",
    "hazard.direction.right_rear": "右后方",
    "voice.assistantLabel.helmet": "{name} 头盔语音助手",
    "voice.assistantLabel.glasses": "{name} 智能眼镜语音助手",
    "voice.assistantLabel.other": "{name} 语音助手",
    "voice.assistantLabel.custom": "{name} {device}语音助手",
    "login.aria": "登录",
    "login.platform": "内部测试平台",
    "login.firstUse": "首次使用：注册第一个账号，该账号将成为管理员。",
    "login.invite": "你收到了一个邀请，注册测试账号即可进入。",
    "login.openRegistration": "登录后进入语音测试；没有账号可以注册（需管理员知晓）。",
    "login.closedRegistration": "登录后进入语音测试。注册已关闭，需要账号请联系管理员。",
    "login.phrase1": "{name}，带我回家",
    "login.phrase2": "{name}，前面天气怎么样？",
    "login.phrase3": "{name}，放点轻松的音乐",
    "login.phrase4": "{name}，我前面是什么？",
    "account.showPassword": "显示密码",
    "account.hidePassword": "隐藏密码",
    "account.working": "请稍候…",
    "account.loginOrRegister": "登录或注册",
    "account.username": "用户名",
    "account.password": "密码",
    "account.passwordMin": "密码（至少 8 位）",
    "account.displayName": "显示名（可选）",
    "account.login": "登录",
    "account.register": "注册",
    "account.haveAccount": "已有账号？登录",
    "account.registerNew": "注册新账号",
    "account.registerAdmin": "注册第一个账号（管理员）",
    "account.copyToken": "复制令牌（App 用）",
    "account.copied": "已复制 ✓",
    "account.changePassword": "修改密码",
    "account.changePasswordAria": "修改密码",
    "account.currentPassword": "当前密码",
    "account.newPassword": "新密码（至少 8 位）",
    "account.confirmPassword": "确认修改",
    "account.changingPassword": "修改中…",
    "account.cancel": "取消",
    "account.passwordChanged": "密码已修改 ✓",
    "account.copyFailed": "无法复制会话令牌。",
    "account.memoryCleared": "记忆已清除 ✓",
    "account.memoryClearFailed": "清除记忆失败",
    "account.confirmMemoryClear": "确认清除记忆?",
    "account.memory": "记忆…",
    "account.memorySummary": "记忆 {turns} 段{facts}",
    "account.memoryFactSuffix": "条重点",
    "profile.title": "{name} 了解的你",
    "profile.empty": "说'我叫…'或'我家在…'，{name} 就会记住。",
    "profile.group.name": "名字",
    "profile.group.place": "地点",
    "profile.group.person": "身边的人",
    "profile.group.preference": "偏好",
    "profile.group.fact": "你告诉过 {name} 的其他事",
    "profile.label.home": "家",
    "profile.label.work": "公司",
    "profile.said": "你说过：{said}",
    "profile.learned": "学到的",
    "profile.learnedHelp": "从一次对话中了解到的",
    "profile.forget": "忘掉",
    "profile.forgetNamed": "忘掉：{value}",
    "profile.confirmForget": "确认忘掉？",
    "profile.confirmForgetNamed": "确认忘掉：{value}",
    "profile.forgotten": "已忘掉 ✓",
    "profile.forgetFailed": "忘掉失败",
    "account.memoryHelp": "清除 {name} 为此账号保存的跨会话记忆",
    "account.passwordChangeFailed": "修改失败，请重试。",
    "account.logout": "退出登录",
    "account.roleAdmin": "管理员",
    "account.roleReviewer": "审核员",
    "account.roleTester": "测试员",
    "transcript.aria": "聊天",
    "transcript.title": "聊天",
    "transcript.you": "你",
    "transcript.live": "实时",
    "transcript.flag": "标记这条对话",
    "transcript.feedbackReasons": "反馈原因",
    "transcript.flag.misheard": "听错了",
    "transcript.flag.wrong": "回答不对",
    "transcript.flag.slow": "太慢",
    "transcript.flag.unsafe": "不安全",
    "transcript.flagged": "已标记 · {reason}",
    "voice.notice.micUnavailable": "无法使用麦克风。请在浏览器中允许麦克风权限，并检查设备后重试。",
    "voice.notice.connectFailed": "无法连接语音服务，请检查网络后重新开启免提。",
    "voice.notice.safetyClips": "安全提示音加载失败，无法开启免提；请检查连接后重试。",
    "voice.notice.safetyTone": "本地安全提示音不可用，已尝试系统语音；请留意屏幕警报。",
    "voice.notice.usageLimit": "本月语音分钟数已用完，暂时无法开启免提。",
    "voice.notice.sessionExpired": "登录已失效，请重新登录。",
    "voice.notice.endedAgent": "对话已结束。开启免提可重新开始。",
    "voice.notice.endedIdle": "你一直没有说话，对话已结束。开启免提可重新开始。",
    "voice.notice.endedLimit": "对话已达到时间上限而结束。开启免提可重新开始。",
    "voice.notice.idle": "会话因闲置已断开。开启免提可重新连接。",
    "chat.composer": "消息",
    "chat.placeholder": "输入消息",
    "chat.send": "发送",
    "chat.stop": "停止回答",
    "chat.count": "{count} / {max}",
    "chat.disabled.handsFree": "结束免提后可打字",
    "chat.disabled.noRelay": "此中继不支持文字聊天",
    "chat.thinking": "{name} 正在思考",
    "chat.sending": "发送中…",
    "chat.failed.notSent": "未发送，点按重试",
    "chat.failed.interrupted": "回复中断，点按重试",
    "chat.speak": "朗读这条消息",
    "chat.stopSpeaking": "停止朗读",
    "chat.voice.loading": "正在准备 Max 的声音",
    "chat.voice.failed": "无法播放 Max 的声音",
    "chat.voice.unavailable": "这个中继没有 Max 的声音",
    "chat.clear": "清空聊天",
    "chat.clear.confirm": "删除保存在此设备上的聊天记录？",
    "chat.clear.yes": "删除",
    "chat.clear.no": "取消",
    "chat.notice.unavailable": "此中继不支持文字聊天",
    "chat.notice.connectFailed": "无法连接，请检查网络后重试。",
    "chat.hint": "在下方打字，或开启免提直接说话。",
    "chat.copy": "复制这条消息",
    "chat.copied": "已复制",
    "chat.jumpToLatest": "回到最新消息",
    "chat.earlier": "显示更早的消息",
    "chat.day.today": "今天",
    "chat.day.yesterday": "昨天",
    "chat.suggest.label": "可以这样问",
    "chat.suggest.abilities": "你能做什么？",
    "chat.suggest.weather": "今天天气怎么样？",
    "chat.suggest.rideTips": "今天骑行有什么建议？",
    "chat.suggest.about": "介绍一下你自己",
    "transcript.greeting": "对话会显示在这里",
    "transcript.help.helmet": "开启免提后直接讲话。我可以帮你查看天气、路线和骑行状态。",
    "transcript.help.glasses": "开启免提后直接讲话。我可以帮你查看天气、路线和周围的情况。",
    "transcript.help.other": "开启免提后直接讲话。我可以帮你查看天气、路线，回答你的问题。"
  },
  "en-US": {
    "settings.title": "Settings",
    "settings.assistant": "Assistant",
    "settings.assistantName": "Name",
    "settings.device": "Device",
    "settings.wakePhrase": "Wake phrase",
    "settings.wakeOff": "Off, just speak",
    "settings.voiceBackend": "Voice backend",
    "settings.voiceBackendHelp": "Switching reconnects the current session.",
    "settings.voiceBackendFixed": "Set by the server",
    "settings.liveBackend": "Session is using",
    "settings.liveBackendNone": "No session",
    "settings.needsKey": "Needs API key",
    "settings.needsSetup": "Not set up yet",
    "settings.backendKind.demo": "Demo",
    "settings.backendKind.live": "Live",
    "settings.backendKind.pipeline": "Pipeline",
    "settings.voice": "Voice",
    "settings.languageHelp":
      "{name} answers in this language when it speaks it. Switching during a session reconnects it.",
    "settings.voiceHelp": "Choose {name}'s voice and response style",
    "settings.ride.helmet": "Ride",
    "settings.ride.glasses": "Activity",
    "settings.ride.other": "Activity",
    "settings.rideHelp": "Mode and current conditions",
    "settings.weather": "Weather",
    "settings.weatherHelp": "Updates from your location",
    "settings.connection": "Connection",
    "settings.transport": "Voice connection",
    "settings.transportHelp":
      "WebSocket works on every network. WebRTC keeps speech smooth on a poor one, and changes to WebSocket where it cannot connect.",
    "settings.transportOff": "This server has WebRTC off, so speech goes over the WebSocket.",
    "settings.transportFellBack": "WebRTC could not be used here, so this session uses the WebSocket.",
    "settings.transportLive": "This session uses",
    "settings.export": "Export conversation",
    "settings.clear": "Clear conversation",
    "settings.done": "Done",
    "settings.doneAria": "Finish and close settings",
    "settings.testing": "Testing",
    "settings.testingHelp": "Test plans, conversations, and feedback",
    "voice.assistantKind.helmet": "Helmet voice assistant",
    "voice.assistantKind.glasses": "Smart-glasses voice assistant",
    "voice.assistantKind.other": "Wearable voice assistant",
    "voice.assistantKind.custom": "{device} voice assistant",
    "settings.appearance": "Appearance",
    "settings.appearanceHelp": "Changes the look on this device only.",
    "settings.template": "Design template",
    "settings.templatePinned": "Pinned by the owner",
    "settings.visualizer": "Voice display",
    "settings.visualizerHelp": "How the voice looks inside the lens.",
    "settings.backendLocal": "Local",
    "settings.backendLocalHelp": "Runs on the owner's own hardware",
    "settings.equalizer": "Equalizer",
    "settings.equalizerHelp": "Shape how {name} sounds. A live session reconnects after a change.",
    "settings.equalizerFixed": "Set by the server",
    "settings.equalizerCustom": "Custom",
    "settings.equalizerReset": "Reset",
    "settings.equalizerPower": "On",
    "settings.equalizerPreset": "Preset",
    "settings.equalizerPreamp": "Pre",
    "login.welcome": "Welcome to {product}",
    "language.chinese": "中文",
    "language.english": "EN",
    "language.label": "Interface language",
    "language.englishAria": "Switch to English",
    "language.chineseAria": "Switch to Chinese",
    "voice.viewLabel": "Voice assistant views",
    "voice.captions": "Chat",
    "voice.settings": "Settings",
    "voice.testing": "Testing",
    "voice.connecting": "Connecting hands-free",
    "voice.cancelStart": "Cancel",
    "voice.stopHandsFree": "End hands-free",
    "voice.startHandsFree": "Start hands-free",
    "voice.micLive": "Microphone on",
    "voice.micOff": "Microphone off",
    "voice.spaceKey": "Space",
    "voice.offline": "Offline",
    "voice.offlineHint": "The voice connection dropped. Retrying.",
    "voice.sessionConnected": "Voice connected",
    "voice.sessionInactive": "Not started",
    "voice.welcome": "Hi, I'm {name}",
    "voice.startHint.helmet": "Start hands-free for weather, routes, and your ride.",
    "voice.startHint.glasses": "Start hands-free for weather, routes, or what's in front of you.",
    "voice.startHint.other": "Start hands-free for weather, routes, or any question.",
    "voice.wakeHint": "Say “{wake}”, then ask your question.",
    "voice.openMicHint": "Just ask your question.",
    "voice.state.idle": "Standby",
    "voice.state.listening": "Hands-free ready · speak now",
    "voice.state.hearing": "Listening…",
    "voice.state.thinking": "{name} is thinking…",
    "voice.state.speaking": "{name} is responding",
    "voice.hazard.caution": "Watch the road",
    "voice.hazard.critical": "High risk · safety first",
    "hazard.direction.front": "Ahead",
    "hazard.direction.rear": "Behind",
    "hazard.direction.left": "Left",
    "hazard.direction.right": "Right",
    "hazard.direction.left_rear": "Left rear",
    "hazard.direction.right_rear": "Right rear",
    "voice.assistantLabel.helmet": "{name} helmet voice assistant",
    "voice.assistantLabel.glasses": "{name} smart-glasses voice assistant",
    "voice.assistantLabel.other": "{name} voice assistant",
    "voice.assistantLabel.custom": "{name}, {device} voice assistant",
    "login.aria": "Sign in",
    "login.platform": "Internal testing platform",
    "login.firstUse": "First use: register the first account; it becomes the administrator.",
    "login.invite": "You received an invitation. Register your tester account to continue.",
    "login.openRegistration":
      "Sign in to start voice testing. You can register an account with administrator approval.",
    "login.closedRegistration":
      "Sign in to start voice testing. Registration is closed; ask an administrator for an account.",
    "login.phrase1": "{name}, take me home",
    "login.phrase2": "{name}, what’s the weather ahead?",
    "login.phrase3": "{name}, play something calm",
    "login.phrase4": "{name}, what’s in front of me?",
    "account.showPassword": "Show password",
    "account.hidePassword": "Hide password",
    "account.working": "One moment…",
    "account.loginOrRegister": "Sign in or register",
    "account.username": "Username",
    "account.password": "Password",
    "account.passwordMin": "Password (8+ characters)",
    "account.displayName": "Display name (optional)",
    "account.login": "Sign in",
    "account.register": "Register",
    "account.haveAccount": "Already have an account? Sign in",
    "account.registerNew": "Register a new account",
    "account.registerAdmin": "Register the first account (administrator)",
    "account.copyToken": "Copy token (App)",
    "account.copied": "Copied ✓",
    "account.changePassword": "Change password",
    "account.changePasswordAria": "Change password",
    "account.currentPassword": "Current password",
    "account.newPassword": "New password (8+ characters)",
    "account.confirmPassword": "Confirm change",
    "account.changingPassword": "Changing…",
    "account.cancel": "Cancel",
    "account.passwordChanged": "Password changed ✓",
    "account.copyFailed": "Unable to copy the session token.",
    "account.memoryCleared": "Memory cleared ✓",
    "account.memoryClearFailed": "Memory clear failed",
    "account.confirmMemoryClear": "Confirm clearing memory?",
    "account.memory": "Memory…",
    "account.memorySummary": "Memory {turns} turns{facts}",
    "account.memoryFactSuffix": "key facts",
    "profile.title": "What {name} knows about you",
    "profile.empty": "Say 'My name is…' or 'My home is at…' and {name} will remember.",
    "profile.group.name": "Name",
    "profile.group.place": "Places",
    "profile.group.person": "People",
    "profile.group.preference": "Preferences",
    "profile.group.fact": "Other things you told {name}",
    "profile.label.home": "Home",
    "profile.label.work": "Work",
    "profile.said": "You said: {said}",
    "profile.learned": "learned",
    "profile.learnedHelp": "Picked up from a conversation",
    "profile.forget": "Forget",
    "profile.forgetNamed": "Forget: {value}",
    "profile.confirmForget": "Confirm forget?",
    "profile.confirmForgetNamed": "Confirm forget: {value}",
    "profile.forgotten": "Forgotten ✓",
    "profile.forgetFailed": "Could not forget that",
    "account.memoryHelp": "Clear {name}'s saved cross-session memory for this account",
    "account.passwordChangeFailed": "Password change failed. Please try again.",
    "account.logout": "Sign out",
    "account.roleAdmin": "Administrator",
    "account.roleReviewer": "Reviewer",
    "account.roleTester": "Tester",
    "transcript.aria": "Chat",
    "transcript.title": "Chat",
    "transcript.you": "You",
    "transcript.live": "Live",
    "transcript.flag": "Flag this conversation",
    "transcript.feedbackReasons": "Feedback reasons",
    "transcript.flag.misheard": "Misheard",
    "transcript.flag.wrong": "Wrong answer",
    "transcript.flag.slow": "Too slow",
    "transcript.flag.unsafe": "Unsafe",
    "transcript.flagged": "Flagged · {reason}",
    "voice.notice.micUnavailable":
      "Microphone unavailable. Allow microphone access in your browser, check your device, then try again.",
    "voice.notice.connectFailed":
      "Could not reach the voice service. Check your connection, then turn hands-free on again.",
    "voice.notice.safetyClips":
      "The safety sounds did not load, so hands-free cannot start. Check your connection and try again.",
    "voice.notice.safetyTone":
      "The built-in safety sound is unavailable; the system voice was tried instead. Watch the on-screen alerts.",
    "voice.notice.usageLimit": "Your voice minutes are used up, so hands-free cannot start for now.",
    "voice.notice.sessionExpired": "Your session has expired. Sign in again.",
    "voice.notice.endedAgent": "The conversation has ended. Turn hands-free on to start again.",
    "voice.notice.endedIdle": "The conversation ended because you were quiet. Turn hands-free on to start again.",
    "voice.notice.endedLimit": "The conversation reached its time limit. Turn hands-free on to start again.",
    "voice.notice.idle": "The session closed after sitting idle. Turn hands-free on to reconnect.",
    "chat.composer": "Message",
    "chat.placeholder": "Type a message",
    "chat.send": "Send",
    "chat.stop": "Stop the answer",
    "chat.count": "{count} / {max}",
    "chat.disabled.handsFree": "End hands-free to type",
    "chat.disabled.noRelay": "This relay has no text chat",
    "chat.thinking": "{name} is thinking",
    "chat.sending": "Sending…",
    "chat.failed.notSent": "Not sent. Tap to retry",
    "chat.failed.interrupted": "The reply was cut off. Tap to retry",
    "chat.speak": "Read this message aloud",
    "chat.stopSpeaking": "Stop reading aloud",
    "chat.voice.loading": "Getting Max's voice",
    "chat.voice.failed": "Couldn't play Max's voice",
    "chat.voice.unavailable": "Max's voice isn't available on this relay",
    "chat.clear": "Clear chat",
    "chat.clear.confirm": "Delete the chat history stored on this device?",
    "chat.clear.yes": "Delete",
    "chat.clear.no": "Cancel",
    "chat.notice.unavailable": "Text chat is not available on this relay",
    "chat.notice.connectFailed": "Could not connect. Check your network and try again.",
    "chat.hint": "Type below, or turn on hands-free to talk.",
    "chat.copy": "Copy this message",
    "chat.copied": "Copied",
    "chat.jumpToLatest": "Jump to latest message",
    "chat.earlier": "Show earlier messages",
    "chat.day.today": "Today",
    "chat.day.yesterday": "Yesterday",
    "chat.suggest.label": "Things to ask",
    "chat.suggest.abilities": "What can you do?",
    "chat.suggest.weather": "What's the weather like today?",
    "chat.suggest.rideTips": "Any tips for today's ride?",
    "chat.suggest.about": "Tell me about yourself",
    "transcript.greeting": "Your conversation appears here",
    "transcript.help.helmet":
      "Turn on hands-free and speak naturally. I can help with weather, routes, and ride status.",
    "transcript.help.glasses":
      "Turn on hands-free and speak naturally. I can help with weather, routes, and what's around you.",
    "transcript.help.other":
      "Turn on hands-free and speak naturally. I can help with weather, routes, and your questions."
  }
} as const;

export type TranslationKey = keyof (typeof DICTIONARIES)["zh-CN"];
export type Translator = (key: TranslationKey, params?: Record<string, string | number>) => string;

type DeviceCopyPrefix =
  "voice.assistantKind" | "voice.startHint" | "voice.assistantLabel" | "settings.ride" | "transcript.help";

/** Copy that differs by wearable (helmet, glasses, other) lives under
 *  `<prefix>.<device>`; every prefix here has all three variants. */
export function deviceCopyKey(prefix: DeviceCopyPrefix, device: AssistantDevice): TranslationKey {
  return `${prefix}.${device}` as TranslationKey;
}

/** Client names for the relay's built-in device profiles (mirrors
 *  server/device-presets.ts), used when the relay's deviceLabel is written in
 *  the other UI language. Custom profiles keep the relay's label as is. */
const DEVICE_PROFILE_LABELS: Record<string, { zh: string; en: string }> = {
  "motorcycle-helmet": { zh: "摩托车头盔", en: "motorcycle helmet" },
  "bicycle-helmet": { zh: "自行车头盔", en: "bicycle helmet" },
  sunglasses: { zh: "智能太阳镜", en: "smart sunglasses" },
  "smart-glasses": { zh: "智能眼镜", en: "smart glasses" },
  "assistive-glasses": { zh: "助视眼镜", en: "assistive glasses" },
  "ar-headset": { zh: "AR 眼镜", en: "AR glasses" },
  "vr-headset": { zh: "VR 头显", en: "VR headset" },
  wearable: { zh: "可穿戴设备", en: "wearable" }
};

type DeviceIdentity = { device: AssistantDevice; deviceProfile?: string; deviceLabel?: string };

function deviceLabelIn(language: Language, assistant: DeviceIdentity): string | undefined {
  const label = assistant.deviceLabel;
  if (!label) return undefined;
  const wanted = language === "en-US" ? "en" : "zh";
  if (detectLanguage(label) === wanted) return label;
  return DEVICE_PROFILE_LABELS[assistant.deviceProfile ?? ""]?.[wanted] ?? label;
}

/** An "X voice assistant" line. The relay's own name for the device
 *  (assistant.deviceLabel, e.g. "bicycle helmet") wins over the generic
 *  helmet/glasses/other copy when it is provided. */
export function deviceAssistantCopy(
  t: Translator,
  language: Language,
  prefix: "voice.assistantKind" | "voice.assistantLabel",
  assistant: DeviceIdentity,
  params: Record<string, string | number> = {}
): string {
  const device = deviceLabelIn(language, assistant);
  if (!device) return t(deviceCopyKey(prefix, assistant.device), params);
  const line = t(`${prefix}.custom`, { ...params, device });
  // "bicycle helmet voice assistant" opens a line in the kind copy.
  return prefix === "voice.assistantKind" ? line.charAt(0).toUpperCase() + line.slice(1) : line;
}

export function localized(language: Language, chinese: string, english: string): string {
  return language === "en-US" ? english : chinese;
}

/**
 * A line the relay sends in English and, when it has one, in Chinese (a backend's description): the viewer's
 * language when the relay has that one, otherwise the English. Neither: undefined.
 */
export function relayLine(
  language: Language,
  english: string | undefined,
  chinese: string | undefined
): string | undefined {
  return language === "zh-CN" && chinese ? chinese : english;
}

/** The key of the line an unconfigured backend shows: a local backend needs its settings, any other a key. */
export function backendMissingKey(backend: { local?: boolean }): "settings.needsSetup" | "settings.needsKey" {
  return backend.local ? "settings.needsSetup" : "settings.needsKey";
}

/** The languages the browser says its user reads, the first the most wanted; none where there is no browser. */
function browserLanguages(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) return navigator.languages;
  return typeof navigator.language === "string" && navigator.language ? [navigator.language] : [];
}

/**
 * The language of someone who has not chosen one: their system's, as in the phone apps. Chinese when the
 * language they want most is Chinese, English when it is any other, and the page's own default where the
 * browser names none.
 */
export function systemLanguage(preferred: readonly string[] = browserLanguages()): Language {
  const first = preferred[0]?.trim().toLowerCase();
  if (!first) return DEFAULT_LANGUAGE;
  return first === "zh" || first.startsWith("zh-") || first.startsWith("zh_") ? "zh-CN" : "en-US";
}

/** The language chosen with the toggle; the system's until one has been (see systemLanguage). */
export function readStoredLanguage(
  storage: Storage | undefined = typeof window === "undefined" ? undefined : window.localStorage,
  preferred?: readonly string[]
): Language {
  try {
    const value = storage?.getItem(LANGUAGE_STORAGE_KEY);
    if (value === "en-US" || value === "zh-CN") return value;
  } catch {
    // Storage that cannot be read holds no choice.
  }
  return systemLanguage(preferred);
}

export function createTranslator(language: Language): Translator {
  return (key, params = {}) => {
    const template = DICTIONARIES[language][key] ?? DICTIONARIES[DEFAULT_LANGUAGE][key];
    return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`));
  };
}

export function persistLanguage(
  language: Language,
  storage: Storage | undefined = typeof window === "undefined" ? undefined : window.localStorage
) {
  try {
    storage?.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // UI preference persistence is best effort; the active language still applies.
  }
}

/** Tells assistive technology which language the page is in. index.html ships
 *  declaring Chinese; a visitor who chose English must not have the page read
 *  as Chinese. Does nothing where there is no document (tests, SSR). */
export function applyDocumentLanguage(
  language: Language,
  root: { lang: string } | undefined = typeof document === "undefined" ? undefined : document.documentElement
): void {
  if (root) root.lang = language;
}
