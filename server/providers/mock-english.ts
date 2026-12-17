import type { DemoScenario } from "../../shared/ride";

/**
 * The scripted demo's lines in English, by the Chinese ones in `mock.ts`: what an app set to English is sent. The
 * rider's lines that ask for something keep a wording the relay's own parser understands, because the demo runs
 * them through it as it does the Chinese ones.
 */
export const MOCK_ENGLISH: Readonly<Record<string, string>> = {
  // commute
  "城市快速路，距离出口 3.2 km": "City expressway, 3.2 km to the exit",
  晴间多云: "Partly cloudy",
  "天气风险较低，保持正常安全骑行。": "Low weather risk. Ride as usual.",
  "Max，导航去科技园": "Max, navigate to Science Park",
  "好的，开始导航，全程约 3 公里。": "OK, starting navigation. It's about 3 km.",
  "Max，打开手电筒": "Max, turn on the torch",
  "好的，手电筒已经打开。": "OK, the torch is on.",
  "Max，拍照": "Max, take a photo",
  "好的，拍好了。": "Done, I took a photo.",
  "你是谁开发的？": "Who made you?",
  "我的开发者是 Henry，在网络安全圈里大家叫他 cooph2o，是他打造了我。":
    "I was built by Henry, known as cooph2o in the security community.",
  "前面堵吗？": "Is there traffic ahead?",
  "前方 1.4 公里轻微拥堵。我会提前提示变道。":
    "Light traffic 1.4 km ahead. I'll tell you in good time when to change lanes.",
  "导航提示保持简短。": "Keep the directions short.",
  "已切换极简提示。只报下一动作和距离。": "Short directions on: just the next move and the distance.",
  你能看到什么: "What can you see?",
  "前方视野清楚，路况正常。": "The view ahead is clear and the road looks fine.",
  前面那个路牌写的什么: "What does that sign ahead say?",
  "我看看，稍后告诉你路牌上写的什么。": "Let me look. I'll tell you what the sign says in a moment.",
  看看我刚拍的视频: "Look at the video I just took",
  "我看看，稍后告诉你视频里都拍了什么。": "Let me look. I'll tell you what's in the video in a moment.",
  看看我刚拍的照片: "Look at the photo I just took",
  "我看看，稍后告诉你照片里都拍了什么。": "Let me look. I'll tell you what's in the photo in a moment.",
  开启环境观察: "Start watching the road",
  "好的，我开始帮你留意路况。": "OK, I'll keep an eye on the road for you.",
  // wind
  "跨桥路段，侧风暴露区": "Bridge section, exposed to crosswind",
  多云: "Cloudy",
  "保持更大车距，注意横风和低附着路面。": "Leave a bigger gap. Watch for crosswind and slippery patches.",
  "风变大了，帮我看一下。": "The wind is picking up. Can you check?",
  "当前横风偏强。建议降速到 60，避开大车侧后方。":
    "Strong crosswind right now. Slow to 60 and keep well clear of trucks.",
  "过桥有什么提醒？": "Anything to watch for on the bridge?",
  "上桥前收稳油门，双手放松握把，避免急打方向。":
    "Ease off before the bridge, keep a loose grip and avoid sudden steering.",
  "继续导航。": "Keep navigating.",
  "继续直行 2 公里。桥面横风段剩余约 900 米。": "Straight on for 2 km. About 900 m of crosswind left on the bridge.",
  // fuel
  "高速路，低油量寻找停靠点": "Highway, low on fuel, looking for a stop",
  晴: "Clear",
  "帮我找最近的加油站。": "Find me the nearest petrol station.",
  "最近加油站在前方 2.1 公里服务区，靠右进入。":
    "The nearest one is at the service area 2.1 km ahead. Keep right to enter.",
  "还有更近的吗？": "Is there anything closer?",
  "没有更近站点。建议保持当前车道，准备 1.4 公里后靠右。":
    "Nothing closer. Stay in this lane and get ready to keep right in 1.4 km.",
  "到了提醒我。": "Tell me when we're close.",
  "会在 800 米和 300 米各提醒一次。": "I'll remind you at 800 m and again at 300 m.",
  // group
  "小队骑行，队形巡航": "Group ride, cruising in formation",
  阴: "Overcast",
  "把我的预计到达时间发给骑行小队。": "Send my arrival time to the group.",
  "预计 18:42 到达。已准备发送，停车后可确认。":
    "You'll arrive at 18:42. It's ready to send. Confirm once you've stopped.",
  "前车距离提醒打开。": "Turn on following-distance alerts.",
  "已开启小队距离提醒。当前跟车距离正常。": "Group distance alerts are on. Your gap is fine right now.",
  "提醒大家下个路口右转。": "Tell everyone to turn right at the next junction.",
  "已生成小队提示：下个路口右转，距离 600 米。": "Group message ready: right turn at the next junction, in 600 m.",
  // emergency
  靠边减速中: "Slowing down and pulling over",
  小雨: "Light rain",
  "建议降低速度，尽快寻找安全地点停车等待。": "Slow down and find a safe place to stop and wait.",
  "我需要靠边，车辆有异响。": "I need to pull over. The bike is making a strange noise.",
  "先减速，打开双闪。前方 120 米有安全停车带。":
    "Slow down first and put your hazard lights on. There's a safe lay-by 120 m ahead.",
  "帮我记录位置。": "Save my location.",
  "已记录当前位置。停车后我可以帮你整理求助信息。":
    "Location saved. Once you've stopped, I can help you put together a call for help.",
  "现在怎么办？": "What now?",
  "保持直线，靠右停车，离开车道后再检查车辆。":
    "Keep straight, stop on the right, and check the bike once you're off the road.",
  // adas
  "城市道路，主动安全预警演示": "City road, safety alert demo",
  "保持警觉，留意周围车辆与盲区。": "Stay alert. Watch the vehicles around you and your blind spots.",
  "周围有什么要注意的吗？": "Anything around me I should know about?",
  "我在帮你盯着前后方和盲区，有危险会立刻提醒。":
    "I'm watching ahead, behind and your blind spots. I'll warn you right away.",
  "继续。": "Carry on.",
  "好的，保持当前车道，注意车距。": "OK. Stay in this lane and mind the gap.",
  // crash
  "事故演示 — 练习取消与升级": "Crash demo: practise cancelling and escalation",
  "演示：几秒后触发疑似摔车，练习「我没事」取消或等待升级。":
    'Demo: a suspected crash comes in a few seconds. Say "I\'m OK" to cancel it, or wait and see it escalate.',
  "刚才发生了什么？": "What just happened?",
  "刚才是事故演示。检测到疑似摔车后我会先问你还好吗；你不回应就会拉响警报，最后通知紧急联系人。":
    "That was a crash demo. After a suspected crash I ask if you're OK. If you don't answer, I sound an alarm, and in the end I alert your emergency contact.",
  // status lines
  正在聆听骑手讲话: "Listening to the rider",
  "Max 正在思考": "Max is thinking",
  "Max 正在回答": "Max is speaking",
  "免提待命，请讲话": "Hands-free ready, speak now",
  免提已暂停: "Hands-free paused",
  "巡游演示一轮结束，重新开始": "Guided tour finished, starting again",
  巡游演示已关闭: "Guided tour off",
  "巡游演示已开启，开启免提后自动巡游场景": "Guided tour on. Start hands-free to tour the scenarios automatically",
  "我看不清。": "I can't see clearly."
};

/** The scenarios' names in the demo's English status lines. */
export const MOCK_SCENARIO_ENGLISH: Readonly<Record<DemoScenario, string>> = {
  commute: "Commute",
  wind: "Crosswind",
  fuel: "Low fuel",
  group: "Group ride",
  emergency: "Emergency",
  adas: "ADAS",
  crash: "Crash"
};
