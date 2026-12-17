import Foundation

extension LocalizationTable {
    /// The Chat card (the Captions entry became Chat): the composer's states, a
    /// message that is waiting or failed, reading a reply aloud, and clearing.
    static let textChatRows: [(String, String, String)] = [
        ("chat.disabled.endHandsFree", "结束免提后可打字", "End hands-free to type"),
        ("chat.disabled.noTextChat", "此中继不支持文字聊天", "This relay has no text chat"),
        ("chat.unavailableRelay", "此中继暂不能文字聊天", "Text chat is not available on this relay"),
        ("chat.sending", "发送中…", "Sending…"),
        ("chat.failed", "未发出 · 点按重试", "Not sent · Tap to retry"),
        ("chat.replyLost", "{name} 没能答完 · 点按重试", "{name} didn't finish answering · Tap to retry"),
        ("chat.thinking", "{name} 正在思考", "{name} is thinking"),
        ("chat.speak", "朗读这条消息", "Read this message aloud"),
        ("chat.speak.stop", "停止朗读", "Stop reading"),
        ("chat.speak.failed", "无法播放 Max 的声音", "Couldn't play Max's voice"),
        ("chat.speak.unavailable", "这个中继没有 Max 的声音", "Max's voice isn't available on this relay"),
        ("chat.clear", "清空聊天", "Clear chat"),
        ("chat.clear.title", "清空这台设备上的聊天记录？", "Clear the chat history on this device?"),
        ("chat.clear.confirm", "清空", "Clear"),
        ("chat.relayRefused", "中继拒绝了连接（{status}）", "The relay refused the connection ({status})"),
    ]
}
